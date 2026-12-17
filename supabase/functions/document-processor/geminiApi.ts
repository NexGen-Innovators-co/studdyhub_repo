import { callOpenRouterFallback } from '../_shared/openRouterFallback.ts';
import { ENHANCED_PROCESSING_CONFIG } from './config.ts';
import { findOverlapLength, mergeProcessedChunks } from './utils.ts';

// ============================================================================
// MODEL CHAIN
// ============================================================================

// Ordered by capability — latest models first, with enough depth to survive
// quota exhaustion before hitting the OpenRouter fallback.
const DOC_MODEL_CHAIN = [
  'gemini-3-flash-preview',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
];

// ============================================================================
// CORE API CALLER
// ============================================================================

export interface GeminiCallOptions {
  /** Hard wall-clock budget for this call (all models + fallback). */
  budgetMs?: number;
}

function hasInlineMedia(contents: any[]): boolean {
  return contents.some(
    (c: any) =>
      Array.isArray(c?.parts) &&
      c.parts.some((p: any) => p?.inlineData || p?.inline_data || p?.fileData || p?.file_data),
  );
}

export async function callEnhancedGeminiAPI(
  contents: any[],
  geminiApiKey: string,
  options: GeminiCallOptions = {},
): Promise<{ success: boolean; content?: string; finishReason?: string; error?: string }> {
  const {
    GEMINI_MODEL_TIMEOUT_MS,
    GEMINI_MIN_ATTEMPT_TIMEOUT_MS,
    GEMINI_CALL_BUDGET_MS,
  } = ENHANCED_PROCESSING_CONFIG;
  const budgetMs = options.budgetMs && options.budgetMs > 0 ? options.budgetMs : GEMINI_CALL_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const remainingMs = () => deadline - Date.now();

  const requestBody = {
    contents,
    generationConfig: {
      temperature: 0.05,
      maxOutputTokens: ENHANCED_PROCESSING_CONFIG.MAX_OUTPUT_TOKENS,
      topK: 20,
      topP: 0.8,
    },
  };

  for (let attempt = 0; attempt < DOC_MODEL_CHAIN.length; attempt++) {
    const model = DOC_MODEL_CHAIN[attempt];

    const budgetLeft = remainingMs();
    if (budgetLeft < GEMINI_MIN_ATTEMPT_TIMEOUT_MS) {
      console.warn(`[geminiApi] [BUDGET] Stopping model chain before ${model} (remaining=${Math.max(0, budgetLeft)}ms)`);
      break;
    }

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;
    const controller = new AbortController();
    const attemptTimeoutMs = Math.min(GEMINI_MODEL_TIMEOUT_MS, budgetLeft);
    const attemptStart = Date.now();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (response.ok) {
        const data = await response.json();
        const candidate      = data.candidates?.[0];
        // Gemini may split the visible answer across several parts and can
        // interleave thought parts; join every non-thought text part.
        const parts          = candidate?.content?.parts ?? [];
        const extractedContent = parts
          .filter((p: any) => typeof p?.text === 'string' && p?.thought !== true)
          .map((p: any) => p.text)
          .join('');
        // finishReason values: "STOP" | "MAX_TOKENS" | "SAFETY" | "RECITATION" | "OTHER"
        const finishReason   = candidate?.finishReason ?? 'UNKNOWN';
        console.log(`[geminiApi] [SUCCESS] model=${model} finishReason=${finishReason} parts=${parts.length} contentLength=${extractedContent?.length ?? 0} promptTokens=${data.usageMetadata?.promptTokenCount ?? '?'} outputTokens=${data.usageMetadata?.candidatesTokenCount ?? '?'} thoughtTokens=${data.usageMetadata?.thoughtsTokenCount ?? '?'}`);

        if (extractedContent) {
          if (finishReason === 'MAX_TOKENS') {
            console.warn(`[geminiApi] [TRUNCATED] ${model} hit MAX_TOKENS with ${extractedContent.length} chars visible output`);
          }
          return { success: true, content: extractedContent, finishReason };
        }
        console.warn(`[geminiApi] No content from ${model} (finishReason=${finishReason})`);
        continue;
      }

      const errorText = await response.text();

      if (response.status === 429 || response.status === 503) {
        console.warn(`[geminiApi] ${response.status} from ${model}, switching to next model...`);
        const left = remainingMs();
        if (left <= GEMINI_MIN_ATTEMPT_TIMEOUT_MS) break;
        const delay = Math.min(
          Math.pow(2, attempt) * ENHANCED_PROCESSING_CONFIG.RATE_LIMIT_DELAY + Math.random() * 1000,
          Math.max(0, left - GEMINI_MIN_ATTEMPT_TIMEOUT_MS),
        );
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      if (response.status === 400 || response.status === 404) {
        console.error(`[geminiApi] ${response.status} from ${model}: ${errorText.substring(0, 200)}`);
        continue;
      }

      return { success: false, error: `API error ${response.status}: ${errorText}` };
    } catch (error: any) {
      const duration = Date.now() - attemptStart;
      if (error?.name === 'AbortError') {
        console.warn(`[geminiApi] [TIMEOUT] ${model} hung for ${duration}ms (limit=${attemptTimeoutMs}ms) — skipping.`);
      } else {
        console.error(`[geminiApi] Network error with ${model}:`, error?.message ?? error);
      }
      const left = remainingMs();
      if (left > GEMINI_MIN_ATTEMPT_TIMEOUT_MS && attempt < DOC_MODEL_CHAIN.length - 1) {
        const delay = Math.min(
          (attempt + 1) * 1000,
          Math.max(0, left - GEMINI_MIN_ATTEMPT_TIMEOUT_MS),
        );
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // OpenRouter fallback — bounds the remaining call budget and is only useful
  // for text: the converter drops inline media parts, so a "success" for an
  // image/audio request would be hallucinated text. Skip it for media.
  const fallbackLeft = remainingMs();
  if (fallbackLeft >= GEMINI_MIN_ATTEMPT_TIMEOUT_MS) {
    if (hasInlineMedia(contents)) {
      console.warn('[geminiApi] Skipping OpenRouter fallback for inline media request (text-only fallback).');
    } else {
      const orResult = await callOpenRouterFallback(contents, {
        source: 'document-processor',
        timeoutMs: fallbackLeft,
      });
      if (orResult.success && orResult.content) {
        return { success: true, content: orResult.content, finishReason: 'OPENROUTER' };
      }
    }
  } else {
    console.warn(`[geminiApi] [BUDGET] Skipping OpenRouter fallback (remaining=${Math.max(0, fallbackLeft)}ms)`);
  }

  return { success: false, error: 'All AI models failed (Gemini + OpenRouter)' };
}

// ============================================================================
// CHUNKED PROCESSING
// ============================================================================

/** Process multiple text chunks through Gemini and merge results.
 *  Each chunk automatically continues if Gemini returns MAX_TOKENS. */
export async function processChunkedContent(
  chunks: string[],
  prompt: string,
  geminiApiKey: string,
): Promise<string> {
  const processedChunks: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunkPrompt = `${prompt}

CHUNK PROCESSING INSTRUCTIONS:
- This is chunk ${i + 1} of ${chunks.length} total chunks
- Extract ALL content from this chunk with complete fidelity
${i === 0 ? '- This is the first chunk of the document' : '- Continue from previous chunk context'}
${i === chunks.length - 1 ? '- This is the final chunk of the document' : '- More chunks will follow'}
When you reach the end of this chunk write: [END OF CHUNK]

CHUNK CONTENT:
${chunks[i]}`;

    // Initial call for this chunk
    const response = await callEnhancedGeminiAPI(
      [{ role: 'user', parts: [{ text: chunkPrompt }] }],
      geminiApiKey,
    );

    let chunkResult     = response.success ? (response.content ?? '') : `[ERROR CHUNK ${i + 1}: ${response.error}]`;
    let finishReason    = response.finishReason ?? 'STOP';
    let contCount       = 0;
    const maxContPerChunk = 10;

    // Continue the chunk if Gemini hit its token limit
    while (finishReason === 'MAX_TOKENS' && contCount < maxContPerChunk) {
      contCount++;
      const tail = chunkResult.slice(-300);

      const contPrompt = `Continue extracting from chunk ${i + 1} of ${chunks.length}.
Previous extraction ended with:
"""
${tail}
"""
Continue from EXACTLY where it ended without repeating. Write [END OF CHUNK] when done.`;

      const contResp = await callEnhancedGeminiAPI(
        [{ role: 'user', parts: [{ text: contPrompt }] }],
        geminiApiKey,
      );

      if (!contResp.success || !contResp.content) break;

      const newPart       = contResp.content;
      finishReason        = contResp.finishReason ?? 'STOP';
      const reachedEnd    = newPart.includes('[END OF CHUNK]');
      const cleanPart     = newPart.replace('[END OF CHUNK]', '').trim();

      const overlap       = findOverlapLength(chunkResult.slice(-200), cleanPart.slice(0, 200));
      chunkResult        += '\n' + (overlap > 20 ? cleanPart.slice(overlap) : cleanPart);

      if (reachedEnd || finishReason === 'STOP') break;
      await new Promise((r) => setTimeout(r, ENHANCED_PROCESSING_CONFIG.RATE_LIMIT_DELAY));
    }

    // Strip [END OF CHUNK] marker before storing
    processedChunks.push(chunkResult.replace('[END OF CHUNK]', '').trim());

    if (i < chunks.length - 1) {
      await new Promise((r) => setTimeout(r, ENHANCED_PROCESSING_CONFIG.RATE_LIMIT_DELAY));
    }
  }

  return mergeProcessedChunks(processedChunks);
}