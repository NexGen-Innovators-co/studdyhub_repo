/**
 * Shared OpenRouter fallback helper.
 *
 * When all Gemini models are exhausted (429 / 503 / etc.), call OpenRouter's
 * free tier as a last resort so the user still gets a response.
 *
 * Usage:
 *   import { callOpenRouterFallback } from '../_shared/openRouterFallback.ts';
 *
 *   // After Gemini model chain fails:
 *   const orResult = await callOpenRouterFallback(geminiContents, { maxTokens: 4096 });
 *   if (orResult.success) { /* use orResult.content * / }
 */

// ── Types ──────────────────────────────────────────────────────────────────────
export interface OpenRouterResult {
  success: boolean;
  content?: string;
  error?: string;
}

interface OpenRouterOptions {
  /** System prompt to prepend as a system message */
  systemPrompt?: string;
  /** Max tokens to generate (capped at 4096 for free tier) */
  maxTokens?: number;
  /** Sampling temperature */
  temperature?: number;
  /** Optional source label for logging */
  source?: string;
  /** Optional wall-clock budget for the whole fallback chain (Groq + OpenRouter). */
  timeoutMs?: number;
}

// ── Constants ──────────────────────────────────────────────────────────────────
const OPENROUTER_MAX_MSG_CHARS = 30_000;   // Truncate individual messages
const OPENROUTER_MAX_TOTAL_CHARS = 800_000; // ~200k tokens budget

// ── Groq Model Circuit Breaker ────────────────────────────────────────────────
const groqModelCooldowns = new Map<string, number>();
const GROQ_COOLDOWN_MS = 60_000; // 1 minute cooldown for rate-limited Groq models

function isGroqModelExhausted(model: string): boolean {
  const expiry = groqModelCooldowns.get(model);
  if (expiry === undefined) return false;
  if (Date.now() > expiry) { groqModelCooldowns.delete(model); return false; }
  return true;
}

function markGroqModelExhausted(model: string): void {
  groqModelCooldowns.set(model, Date.now() + GROQ_COOLDOWN_MS);
  console.log(`[GroqCircuitBreaker] ${model} marked exhausted for ${GROQ_COOLDOWN_MS / 1000}s`);
}

// ── Converter: Gemini contents → OpenRouter (OpenAI) messages ──────────────────
function convertGeminiContentsToMessages(
  contents: Array<{ role: string; parts: Array<{ text?: string; inlineData?: any }> }>,
  systemPrompt?: string,
): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [];

  // System prompt
  if (systemPrompt) {
    const capped =
      systemPrompt.length > OPENROUTER_MAX_MSG_CHARS * 2
        ? systemPrompt.substring(0, OPENROUTER_MAX_MSG_CHARS * 2) + '\n... [system prompt truncated]'
        : systemPrompt;
    messages.push({ role: 'system', content: capped });
  }

  // Convert contents (skip binary/inlineData parts)
  const converted: Array<{ role: string; content: string }> = [];
  for (const entry of contents) {
    const role = entry.role === 'model' ? 'assistant' : (entry.role || 'user');
    const textParts = (entry.parts || [])
      .map((p: any) => p.text || '')
      .filter(Boolean);
    if (textParts.length > 0) {
      let content = textParts.join('\n');
      if (content.length > OPENROUTER_MAX_MSG_CHARS) {
        content = content.substring(0, OPENROUTER_MAX_MSG_CHARS) + '\n... [truncated]';
      }
      converted.push({ role, content });
    }
  }

  // Budget: keep system message, fill from the end (recent messages first)
  const sysChars = messages.reduce((s, m) => s + m.content.length, 0);
  let budget = OPENROUTER_MAX_TOTAL_CHARS - sysChars;
  const selected: Array<{ role: string; content: string }> = [];
  for (let i = converted.length - 1; i >= 0; i--) {
    const len = converted[i].content.length;
    if (budget - len < 0 && selected.length > 0) break;
    budget -= len;
    selected.unshift(converted[i]);
  }

  messages.push(...selected);
  return messages;
}

// ── Public helper ──────────────────────────────────────────────────────────────
/**
 * Call OpenRouter free tier as fallback after Gemini model chain exhaustion.
 *
 * Accepts either:
 *  • Gemini `contents` array (auto-converted to OpenRouter messages)
 *  • A plain prompt string
 */
export async function callOpenRouterFallback(
  input: string | Array<{ role: string; parts: Array<{ text?: string; inlineData?: any }> }>,
  options: OpenRouterOptions = {},
): Promise<OpenRouterResult> {
  const tag = options.source ? `[MultiFallback:${options.source}]` : '[MultiFallback]';

  // Build messages
  let messages: Array<{ role: string; content: string }>;
  if (typeof input === 'string') {
    messages = [];
    if (options.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }
    messages.push({ role: 'user', content: input });
  } else {
    messages = convertGeminiContentsToMessages(input, options.systemPrompt);
  }

  if (messages.length === 0) {
    return { success: false, error: 'No text content to send to fallback providers' };
  }

  // Optional total wall-clock budget so a hung fallback provider cannot pin the
  // caller past its edge-function limit. When omitted, behaviour is unchanged.
  const deadline = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? Date.now() + options.timeoutMs
    : null;
  const remainingBudget = (): number | null =>
    deadline == null ? null : deadline - Date.now();
  const budgetExhausted = (): boolean => {
    const rem = remainingBudget();
    return rem !== null && rem <= 0;
  };
  const fetchWithBudget = async (url: string, init: RequestInit): Promise<Response> => {
    const rem = remainingBudget();
    if (deadline != null && (rem == null || rem <= 0)) {
      throw new Error('fallback budget exhausted');
    }
    if (deadline == null) return fetch(url, init);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, rem as number));
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Try Groq API first if GROQ_API_KEY is available (Ultra-fast, high rate limit)
  const rawGroq = Deno.env.get('GROQ_API_KEY') || '';
  const rawXai = Deno.env.get('XAI_API_KEY') || Deno.env.get('GROK_API_KEY') || Deno.env.get('GROK_API_TOKEN') || '';
  const groqApiKey = rawGroq.startsWith('gsk_') ? rawGroq : (rawXai.startsWith('gsk_') ? rawXai : rawGroq);

  if (groqApiKey) {
    const groqModels = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.6-27b', 'groq/compound'];
    const allGroqExhausted = groqModels.every(isGroqModelExhausted);
    for (const model of groqModels) {
      if (budgetExhausted()) {
        console.warn(`${tag} Fallback budget exhausted before Groq model: ${model}`);
        break;
      }
      if (!allGroqExhausted && isGroqModelExhausted(model)) {
        console.log(`${tag} Skipping rate-limited Groq model: ${model}`);
        continue;
      }
      try {
        console.log(`${tag} Trying Groq fallback model: ${model}...`);
        const resp = await fetchWithBudget('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${groqApiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            messages,
            max_tokens: Math.min(options.maxTokens || 4096, 4096),
            temperature: options.temperature ?? 0.7
          })
        });

        if (resp.ok) {
          const data = await resp.json();
          const content = data.choices?.[0]?.message?.content;
          if (content) {
            console.log(`${tag} Groq fallback succeeded with ${model} (${content.length} chars)`);
            return { success: true, content };
          }
        } else {
          const errText = await resp.text();
          console.warn(`${tag} Groq ${model} status ${resp.status}: ${errText.substring(0, 200)}`);
          if (resp.status === 429) markGroqModelExhausted(model);
        }
      } catch (err) {
        console.error(`${tag} Groq exception with ${model}:`, err);
      }
    }
  }

  // 2. Fall back to OpenRouter free tier
  const openRouterApiKey = Deno.env.get('OPENROUTER_API_KEY');
  if (!openRouterApiKey) {
    return { success: false, error: 'No GROQ_API_KEY or OPENROUTER_API_KEY configured' };
  }

  console.log(`${tag} All Groq models unavailable/exhausted. Falling back to OpenRouter (${messages.length} messages)...`);

  const orRem = remainingBudget();
  if (orRem !== null && orRem <= 0) {
    return { success: false, error: 'Fallback budget exhausted before OpenRouter' };
  }

  try {
    const response = await fetchWithBudget('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${openRouterApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'openrouter/free',
        messages,
        max_tokens: Math.min(options.maxTokens || 4096, 4096),
        temperature: options.temperature ?? 0.7,
        transforms: ['middle-out'],
      }),
    });

    if (response.ok) {
      const data = await response.json();
      const content = data.choices?.[0]?.message?.content;
      if (content) {
        console.log(`${tag} OpenRouter fallback succeeded (${content.length} chars)`);
        return { success: true, content };
      }
      console.warn(`${tag} OpenRouter response had no content`);
      return { success: false, error: 'OpenRouter returned empty content' };
    } else {
      const errText = await response.text();
      console.error(`${tag} OpenRouter HTTP ${response.status}: ${errText.substring(0, 300)}`);
      return { success: false, error: `OpenRouter HTTP ${response.status}` };
    }
  } catch (err) {
    console.error(`${tag} OpenRouter network error:`, err);
    return { success: false, error: `OpenRouter network error: ${String(err)}` };
  }
}
