import mammoth from 'https://esm.sh/mammoth@1.6.0';
import * as XLSX  from 'https://esm.sh/xlsx@0.18.5';
import JSZIP      from 'https://esm.sh/jszip@3.10.1';
import xml2js     from 'https://esm.sh/xml2js@0.5.0';

// pdf.js must be imported statically. Supabase bundles each function into an eszip at deploy
// time, so only statically-analysable specifiers are included; a runtime `await import(url)`
// of the worker resolves over HTTP locally but fails in production with "Module not found".
// `external=canvas` keeps esm.sh from pulling pdf.js's optional native canvas binding, which
// resolves to a canvas.node binary esm.sh does not host and breaks the deploy outright.
import * as pdfjs from 'https://esm.sh/pdfjs-dist@4.0.379/legacy/build/pdf.mjs?target=denonext&external=canvas';
import * as pdfjsWorkerModule from 'https://esm.sh/pdfjs-dist@4.0.379/legacy/build/pdf.worker.mjs?target=denonext&external=canvas';

import { ENHANCED_PROCESSING_CONFIG } from '../config.ts';

// ============================================================================
// PDF (chunked, resumable) — pdf.js primary, Gemini fallback
// ============================================================================

let _pdfGetDocument: any = null;

function getPdfGetDocument() {
  if (!_pdfGetDocument) {
    // pdf.js's fake-worker path checks globalThis.pdfjsWorker.WorkerMessageHandler BEFORE it
    // tries to dynamically import workerSrc. Publishing the statically-imported worker module
    // there is what keeps it in-process on Deno Deploy:
    //   - workerSrc = null/''  -> falsy -> 'No "GlobalWorkerOptions.workerSrc" specified'
    //   - workerSrc = <url>    -> runtime import not in the eszip bundle -> 'Module not found'
    //   - workerPort = module  -> not a MessagePort -> 'e.addEventListener is not a function'
    const g = globalThis as any;
    if (!g.pdfjsWorker) {
      g.pdfjsWorker = (pdfjsWorkerModule as any).WorkerMessageHandler
        ? pdfjsWorkerModule
        : { WorkerMessageHandler: (pdfjsWorkerModule as any).default?.WorkerMessageHandler };
    }
    _pdfGetDocument = pdfjs.getDocument;
  }
  return _pdfGetDocument;
}

// pdf.js asks its font factory for non-embedded standard fonts (FoxitSerif,
// LiberationSans, …) while translating page resources. With no
// standardFontDataUrl those fetches throw and log a warning on every page (the
// failure isn't cached), which is what flooded production logs and burned the
// isolate's CPU budget. Returning null makes pdf.js keep its built-in font
// metrics and move on without logging anything.
class NullStandardFontDataFactory {
  constructor(_options?: any) {}
  fetch(_data: any): Promise<null> {
    return Promise.resolve(null);
  }
}

export interface PdfExtractionResult {
  fullText: string;
  lastPageProcessed: number;
  isComplete: boolean;
  totalPages: number;
  hitCharLimit: boolean;
}

interface PdfExtractionOptions {
  startPage?: number;
  endPage?: number | null;
  prevText?: string;
  customInstruction?: string | null;
  maxPages?: number;
  budgetMs?: number;
  maxChars?: number;
}

/**
 * Gemini-based PDF text extraction — used as a fallback when pdf.js fails
 * in the Deno Deploy runtime.
 */
async function extractPdfTextWithGemini(
  buffer: Uint8Array,
  options: { startPage?: number; prevText?: string; customInstruction?: string | null } = {},
): Promise<{ fullText: string; lastPageProcessed: number; isComplete: boolean; totalPages: number }> {
  const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY not set — cannot fall back to Gemini for PDF extraction');
  }

  // Gemini receives the whole PDF inline as base64 inside a single request.
  // Fail fast instead of burning CPU/models on a payload the API must reject.
  if (!buffer || buffer.byteLength === 0) {
    throw new Error('PDF binary is empty — cannot extract with Gemini');
  }
  const maxInlineBytes = ENHANCED_PROCESSING_CONFIG.GEMINI_INLINE_PDF_MAX_BYTES;
  if (buffer.byteLength > maxInlineBytes) {
    const sizeMB = (buffer.byteLength / 1024 / 1024).toFixed(1);
    throw new Error(
      `PDF is ${sizeMB}MB — too large for inline Gemini extraction (limit ${Math.round(maxInlineBytes / 1024 / 1024)}MB)`,
    );
  }

  const { prevText = '' } = options;

  function uint8ToBase64(bytes: Uint8Array): string {
    let binary = '';
    const chunkSize = 32768;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(
        ...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)),
      );
    }
    return btoa(binary);
  }

  const base64 = uint8ToBase64(buffer);

  // Enough depth to survive quota exhaustion before hitting OpenRouter fallback.
  const models = [
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
  ];

  const prompt =
    `Extract ALL text content from this PDF document. ` +
    `Preserve the original structure, headings, paragraphs, lists, and formatting as much as possible. ` +
    `Output ONLY the extracted text — no commentary, no summaries, no markdown formatting beyond ` +
    `what exists in the document. If there are code blocks, preserve them. ` +
    `If there are tables, format them readably.` +
    (options.customInstruction ? `\n\nCUSTOM USER INSTRUCTION:\n${options.customInstruction}\n\nFollow this instruction while preserving complete extraction fidelity.` : '');

  for (const model of models) {
    try {
      const apiUrl =
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;

      const resp = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { inline_data: { mime_type: 'application/pdf', data: base64 } },
              { text: prompt },
            ],
          }],
          generationConfig: {
            temperature: 0.05,
            maxOutputTokens: 65536,
          },
        }),
      });

      if (!resp.ok) {
        const errText = await resp.text();
        console.warn(`[pdf-gemini] ${model} returned ${resp.status}: ${errText.slice(0, 200)}`);
        continue;
      }

      const data = await resp.json();
      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts?.[0]?.text;
      const finishReason = candidate?.finishReason;

      if (!text) {
        console.warn(`[pdf-gemini] ${model} returned no text content (finishReason: ${finishReason})`);
        continue;
      }

      const combined = prevText
        ? prevText + '\n\n---GEMINI EXTRACTED---\n\n' + text
        : text;

      const cap = ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT;
      const safeTruncated = combined.length > cap
        ? combined.slice(0, cap) + '\n\n[CONTENT TRUNCATED]'
        : combined;

      const hitTokenCap = finishReason === 'MAX_TOKENS';

      if (hitTokenCap) {
        console.warn(
          `[pdf-gemini] ${model} hit MAX_TOKENS — extraction is incomplete. ` +
          `Extracted ${text.length} chars. Document will be marked partial.`,
        );
      } else {
        console.log(`[pdf-gemini] ${model} extracted ${text.length} chars successfully`);
      }

      return {
        fullText: safeTruncated.trim(),
        lastPageProcessed: hitTokenCap ? 0 : 9999,
        isComplete: !hitTokenCap,
        totalPages: 0,
      };

    } catch (err: any) {
      console.warn(`[pdf-gemini] ${model} error: ${err.message}`);
      continue;
    }
  }

  throw new Error('All Gemini models failed for PDF extraction');
}

async function extractPdfWithFallback(
  buffer: Uint8Array,
  options: PdfExtractionOptions,
): Promise<PdfExtractionResult> {
  const originalByteLength = buffer?.byteLength ?? 0;
  let pdfjsError: any = null;

  // Try pdf.js first
  try {
    return await _extractPdfTextWithPdfjs(buffer, options);
  } catch (err: any) {
    pdfjsError = err;
    console.warn(`[pdf] pdf.js failed (${err?.message ?? String(err)}), falling back to Gemini…`);
  }

  // Fallback: Gemini. It sends the whole PDF inline, so skip it when the file
  // is too large (or the buffer is gone) instead of failing every model.
  if (originalByteLength > ENHANCED_PROCESSING_CONFIG.GEMINI_INLINE_PDF_MAX_BYTES) {
    throw new Error(
      `pdf.js failed (${pdfjsError?.message ?? 'unknown error'}) and PDF is too large for inline Gemini fallback`,
    );
  }
  if (buffer.byteLength === 0) {
    throw new Error(
      `pdf.js failed (${pdfjsError?.message ?? 'unknown error'}) and the PDF buffer is no longer available`,
    );
  }

  const result = await extractPdfTextWithGemini(buffer, {
    startPage: options.startPage,
    prevText: options.prevText,
    customInstruction: options.customInstruction,
  });
  return { ...result, hitCharLimit: false };
}

/**
 * Extracts one chunk (up to PDF_PAGES_PER_CHUNK pages, capped by the
 * per-invocation CPU budget) starting at `startPage`. Used by
 * /resume-processing for each continuation round. Falls back to Gemini when
 * pdf.js throws.
 */
export async function extractPdfTextWithPdfjsChunked(
  buffer: Uint8Array,
  options: { startPage?: number; endPage?: number | null; prevText?: string; customInstruction?: string | null } = {},
): Promise<PdfExtractionResult> {
  return await extractPdfWithFallback(buffer, {
    ...options,
    maxPages: ENHANCED_PROCESSING_CONFIG.PDF_PAGES_PER_CHUNK,
    budgetMs: ENHANCED_PROCESSING_CONFIG.PDF_INVOCATION_BUDGET_MS,
  });
}

/**
 * Extracts pages from a single open of the PDF until the document is finished,
 * the per-invocation CPU budget runs out, or the content cap is reached.
 * Always processes at least one page before checking the budget, so
 * lastPageProcessed is a cursor that advances on every invocation.
 */
export async function extractPdfTextForInvocation(
  buffer: Uint8Array,
  options: { startPage?: number; customInstruction?: string | null } = {},
): Promise<PdfExtractionResult> {
  return await extractPdfWithFallback(buffer, {
    startPage: options.startPage ?? 1,
    customInstruction: options.customInstruction,
    maxPages: Number.MAX_SAFE_INTEGER,
    budgetMs: ENHANCED_PROCESSING_CONFIG.PDF_INVOCATION_BUDGET_MS,
    maxChars: ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT,
  });
}

async function _extractPdfTextWithPdfjs(
  buffer: Uint8Array,
  options: PdfExtractionOptions = {},
): Promise<PdfExtractionResult> {
  const {
    startPage = 1,
    endPage = null,
    prevText = '',
    maxPages = ENHANCED_PROCESSING_CONFIG.PDF_PAGES_PER_CHUNK,
    budgetMs = 0,
    maxChars = ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT,
  } = options;

  // Wall-clock is a safe proxy for CPU here: pdf.js's fake worker runs in this
  // isolate and every awaited step is synchronous work on this thread.
  const deadline = budgetMs > 0 ? Date.now() + budgetMs : Infinity;
  const firstPage = Math.max(1, startPage);

  const getDocument = await getPdfGetDocument();
  // pdf.js transfers (and therefore detaches) the Uint8Array passed as `data`.
  // Hand it a disposable copy whenever the original may still be needed for the
  // Gemini fallback or another chunk; only pass the original for PDFs too large
  // for inline Gemini anyway (copying those would risk the memory limit).
  const canFallbackToGemini = buffer.byteLength <= ENHANCED_PROCESSING_CONFIG.GEMINI_INLINE_PDF_MAX_BYTES;
  const pdf = await getDocument({
    data: canFallbackToGemini ? buffer.slice() : buffer,
    isEvalSupported: false,
    // Deno Deploy has no worker/canvas/font-file access. Without these, pdf.js tries
    // to fetch standard fonts and cmaps through worker plumbing and throws before any
    // text comes back.
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    // Never fetch non-embedded standard fonts (see NullStandardFontDataFactory).
    StandardFontDataFactory: NullStandardFontDataFactory,
    // pdf.js logs warnings through console.log; keep production logs free of
    // per-page font/cmap noise.
    verbosity: 0,
  }).promise;

  try {
    const totalPages = pdf.numPages;
    const stopPage   = Math.min(
      endPage ?? firstPage + Math.max(1, maxPages) - 1,
      totalPages,
    );

    // Use an array and join once — avoids repeated string concatenation in heap
    const pageTexts: string[] = prevText ? [prevText] : [];
    let lastPageProcessed = firstPage - 1;
    let extractedChars = 0;
    let hitCharLimit = false;

    for (let pageNum = firstPage; pageNum <= stopPage; pageNum++) {
      // Always process the first page so the resume cursor advances; after that
      // stop at a page boundary once the invocation budget is spent.
      if (pageNum > firstPage && Date.now() >= deadline) break;

      let pageText: string;
      try {
        const page        = await pdf.getPage(pageNum);
        try {
          const textContent = await page.getTextContent();
          const lines: string[] = [`\n--- Page ${pageNum} ---`];

          const items = textContent.items.sort((a: any, b: any) => {
            const yDiff = Math.abs(a.transform[5] - b.transform[5]);
            if (yDiff > 5) return b.transform[5] - a.transform[5];
            return a.transform[4] - b.transform[4];
          });

          let currentY: number | null = null;
          let lineBuffer = '';
          for (const item of items) {
            if ('str' in item && 'transform' in item) {
              const y = Math.round(item.transform[5]);
              if (currentY !== null && Math.abs(currentY - y) > 5) {
                lines.push(lineBuffer);
                lineBuffer = '';
              }
              lineBuffer += item.str + ' ';
              currentY    = y;
            }
          }
          if (lineBuffer) lines.push(lineBuffer);

          pageText = lines.join('\n');
        } finally {
          // Release page resources immediately — critical for large PDFs
          page.cleanup();
        }
      } catch (err: any) {
        pageText = `\n[Error processing page ${pageNum}: ${err?.message ?? String(err)}]`;
      }

      pageTexts.push(pageText);
      extractedChars += pageText.length;
      lastPageProcessed = pageNum;

      // Stop at a page boundary once the content cap is reached instead of
      // decoding the rest of the document only to truncate it.
      if (pageNum < totalPages && prevText.length + extractedChars >= maxChars) {
        hitCharLimit = true;
        break;
      }
    }

    const fullText = pageTexts.join('\n');

    // Truncate total extracted text if it exceeds the configured cap
    const safeTruncated = fullText.length > maxChars
      ? fullText.slice(0, maxChars) + '\n\n[CONTENT TRUNCATED: document exceeded memory-safe extraction limit]'
      : fullText;

    return {
      fullText: safeTruncated.trim(),
      lastPageProcessed,
      isComplete: lastPageProcessed >= totalPages,
      totalPages,
      hitCharLimit,
    };
  } finally {
    // Cleanup PDF document from memory even if a page threw unexpectedly
    try { pdf.cleanup(); } catch { /* ignore */ }
    try { await pdf.destroy(); } catch { /* ignore */ }
  }
}

// ============================================================================
// DOCX
// ============================================================================

export async function extractDocxTextEnhanced(buffer: Uint8Array): Promise<string> {
  try {
    const zip         = await JSZIP.loadAsync(buffer);
    const documentXml = await zip.file('word/document.xml').async('string');
    const result      = await xml2js.parseStringPromise(documentXml);
    const body        = result['w:document']['w:body'][0];
    let extractedText = '';

    for (const paragraph of (body['w:p'] ?? [])) {
      let paragraphText = '';
      for (const run of (paragraph['w:r'] ?? [])) {
        for (const textNode of (run['w:t'] ?? [])) {
          paragraphText += typeof textNode === 'string' ? textNode : (textNode._ ?? '');
        }
      }
      if (paragraphText.trim()) extractedText += paragraphText + '\n';
    }

    for (const table of (body['w:tbl'] ?? [])) {
      extractedText += '\n[TABLE]\n';
      for (const row of (table['w:tr'] ?? [])) {
        let rowText = '';
        for (const cell of (row['w:tc'] ?? [])) {
          let cellText = '';
          for (const cellPara of (cell['w:p'] ?? [])) {
            for (const cellRun of (cellPara['w:r'] ?? [])) {
              for (const cellTextNode of (cellRun['w:t'] ?? [])) {
                cellText += typeof cellTextNode === 'string' ? cellTextNode : (cellTextNode._ ?? '');
              }
            }
          }
          rowText += cellText + '\t';
        }
        extractedText += rowText.trim() + '\n';
      }
      extractedText += '[/TABLE]\n\n';
    }

    return extractedText;
  } catch {
    // Fallback to mammoth
    const result = await mammoth.extractRawText({ arrayBuffer: buffer });
    return result.value;
  }
}

// ============================================================================
// XLSX
// ============================================================================

export function extractXlsxText(buffer: Uint8Array): string {
  try {
    const workbook = XLSX.read(buffer, { type: 'array' });
    let extractedText = '';

    workbook.SheetNames.forEach((sheetName: string, index: number) => {
      const sheet = workbook.Sheets[sheetName];
      extractedText += `\n--- Sheet ${index + 1}: ${sheetName} ---\n`;

      const jsonData: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
      if (jsonData.length > 0) {
        jsonData.forEach((row, rowIndex) => {
          if (row.some((cell) => cell !== '')) {
            extractedText += `Row ${rowIndex + 1}: ${row.join('\t')}\n`;
          }
        });
      } else {
        extractedText += XLSX.utils.sheet_to_txt(sheet);
      }

      extractedText += '\n';
    });

    return extractedText;
  } catch {
    // Basic fallback
    const workbook = XLSX.read(buffer, { type: 'array' });
    let extractedText = '';
    workbook.SheetNames.forEach((sheetName: string, index: number) => {
      const sheet = workbook.Sheets[sheetName];
      extractedText += `Sheet ${index + 1}: ${sheetName}\n`;
      extractedText += XLSX.utils.sheet_to_txt(sheet) + '\n\n';
    });
    return extractedText;
  }
}

// ============================================================================
// PPTX
// ============================================================================

export async function extractPptxText(buffer: Uint8Array): Promise<string> {
  const zip = await JSZIP.loadAsync(buffer);

  const slideFiles = Object.keys(zip.files)
    .filter((f) => f.startsWith('ppt/slides/slide'))
    .sort((a, b) => {
      const aNum = parseInt(a.split('slide')[1].split('.xml')[0], 10);
      const bNum = parseInt(b.split('slide')[1].split('.xml')[0], 10);
      return aNum - bNum;
    });

  let text = '';

  for (const slideFile of slideFiles) {
    const xml    = await zip.file(slideFile).async('string');
    const result = await xml2js.parseStringPromise(xml);
    text += `Slide: ${slideFile.match(/slide(\d+)\.xml/)![1]}\n`;

    const shapes = result['p:sld']?.['p:cSld']?.[0]?.['p:spTree']?.[0]?.['p:sp'] ?? [];
    for (const shape of shapes) {
      const paragraphs = shape['p:txBody']?.[0]?.['a:p'] ?? [];
      for (const paragraph of paragraphs) {
        for (const run of (paragraph['a:r'] ?? [])) {
          text += run['a:t']?.[0] ?? '';
        }
        text += '\n';
      }
      text += '\n';
    }
    text += '\n---\n\n';
  }

  return text.trim();
}

// ============================================================================
// RTF
// ============================================================================

export function processRtfEnhanced(content: string): string {
  return content
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\[a-z]+\d*\s?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ============================================================================
// ZIP-BASED TEXT EXTRACTION (ODT, ODS, ODP, and other ZIP-containing formats)
// ============================================================================

/**
 * Extracts text from ZIP-based documents by looking for known XML entry paths.
 * Works for ODT (content.xml), ODS, ODP, and similar formats.
 * No LLM dependency — pure local extraction.
 */
export async function extractTextFromZip(buffer: Uint8Array, fileName: string): Promise<string> {
  try {
    const zip = await JSZIP.loadAsync(buffer);
    const texts: string[] = [];

    // OpenDocument formats store content in content.xml
    const contentXml = zip.file('content.xml');
    if (contentXml) {
      const xml = await contentXml.async('string');
      const result = await xml2js.parseStringPromise(xml);
      const extracted = extractTextFromXmlNode(result);
      if (extracted.trim()) texts.push(extracted);
    }

    // Also check for styles.xml metadata
    const stylesXml = zip.file('styles.xml');
    if (stylesXml) {
      try {
        const xml = await stylesXml.async('string');
        const result = await xml2js.parseStringPromise(xml);
        const headerFooter = extractTextFromXmlNode(result);
        if (headerFooter.trim() && headerFooter.length < 5000) {
          texts.unshift(`[Document metadata/styles]\n${headerFooter}`);
        }
      } catch { /* ignore styles errors */ }
    }

    // Fallback: scan all XML files in the ZIP for text content
    if (texts.length === 0) {
      for (const [path, entry] of Object.entries(zip.files)) {
        if (entry.dir || !path.endsWith('.xml')) continue;
        try {
          const xml = await entry.async('string');
          // Strip all XML tags to get raw text
          const rawText = xml
            .replace(/<[^>]+>/g, ' ')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
            .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
            .replace(/\s+/g, ' ')
            .trim();
          if (rawText.length > 50) texts.push(rawText);
        } catch { /* skip unreadable entries */ }
      }
    }

    if (texts.length === 0) {
      return `[No extractable text found in ZIP-based file: ${fileName}]`;
    }

    const combined = texts.join('\n\n');
    const cap = ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT;
    return combined.length > cap
      ? combined.slice(0, cap) + '\n\n[CONTENT TRUNCATED]'
      : combined;
  } catch {
    return `[Failed to read ZIP-based file: ${fileName}]`;
  }
}

/**
 * Recursively extract text content from a parsed XML node tree.
 */
function extractTextFromXmlNode(node: any): string {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractTextFromXmlNode).join('');

  let text = '';
  if (node && typeof node === 'object') {
    // Direct text content (xml2js stores text in '_')
    if (node._) text += node._ + ' ';

    for (const key of Object.keys(node)) {
      if (key === '_' || key === '$') continue; // skip text-already-read and attributes
      text += extractTextFromXmlNode(node[key]);

      // Add line breaks after paragraph-level elements
      if (key.includes(':p') || key.includes(':h') || key.includes(':table-row')) {
        text += '\n';
      }
    }
  }
  return text;
}

// ============================================================================
// DOCUMENT EXTRACTION (local-first, no LLM)
// ============================================================================

/**
 * Extracts content from a document using local libraries.
 * Used as the `extract_and_chunk` strategy for ODT/ODS/ODP and similar formats.
 * Falls back to ZIP-based text extraction for unsupported types.
 */
export async function processDocumentWithExtractionAndChunking(
  file: any,
  _geminiApiKey: string,
): Promise<void> {
  const buffer = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  file.data = null; // Free base64 immediately

  const extractedContent = await extractTextFromZip(buffer, file.name);

  const contentCap = ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT;
  file.content = extractedContent.length > contentCap
    ? extractedContent.slice(0, contentCap) + '\n\n[CONTENT TRUNCATED]'
    : extractedContent;
  file.processing_metadata = {
    ...(file.processing_metadata ?? {}),
    extractionMethod: 'local_zip_extract',
    contentLength: file.content.length,
  };
}

// ============================================================================
// MULTI-LIBRARY ORCHESTRATOR (PDF, DOCX, XLSX, PPTX, RTF, CSV, HTML)
// ============================================================================

export async function processWithMultipleLibraries(file: any, _geminiApiKey: string): Promise<void> {
  // Decode base64 → binary once
  const buffer = Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0));
  let extractedText  = '';
  let processingMethod = 'unknown';

  try {
    switch (file.mimeType) {
      case 'application/pdf': {
        // Free base64 immediately — we have the buffer, don't need it anymore
        file.data = null;

        // One invocation = one open of the PDF; extract pages until the
        // per-invocation CPU budget or the content cap is reached. Larger
        // documents stop at a page boundary and /resume-processing continues
        // from the cursor.
        const result = await extractPdfTextForInvocation(buffer, {
          startPage: 1,
          customInstruction: file.customInstruction,
        });
        extractedText = result.fullText;

        const metadata: any = {
          ...(file.processing_metadata ?? {}),
          pdf_progress: {
            lastPageProcessed: result.lastPageProcessed,
            totalPages: result.totalPages,
            truncated: result.hitCharLimit,
          },
        };

        // Content-cap truncation is terminal (the stored text cannot grow past
        // the cap); only a budget stop hands the rest to /resume-processing.
        if (!result.isComplete && !result.hitCharLimit) {
          metadata.resume_cursor = {
            type: 'pdf_pages',
            lastPage: result.lastPageProcessed,
            totalPages: result.totalPages,
            windowsProcessed: 1,
          };
          metadata.needsResumeProcessing = true;
          file.processing_status = 'partial';
          file.processing_error = result.totalPages === 0
            ? `Partial PDF extraction: extraction hit the model output limit. Call /resume-processing to continue.`
            : `Partial PDF extraction: ${result.lastPageProcessed} of ${result.totalPages} pages processed in this invocation. ` +
              `Call /resume-processing to continue.`;
        }

        file.processing_metadata = metadata;
        processingMethod = 'pdfjs_chunked';
        break;
      }

      case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
        try {
          extractedText    = await extractDocxTextEnhanced(buffer);
          processingMethod = 'enhanced_docx';
        } catch {
          try {
            const result  = await mammoth.extractRawText({ arrayBuffer: buffer });
            extractedText  = result.value;
            processingMethod = 'mammoth';
          } catch (e: any) {
            extractedText = `[DOCX extraction failed: ${e?.message ?? 'unknown error'}. File: ${file.name}]`;
            processingMethod = 'failed_local';
          }
        }
        break;

      case 'application/vnd.ms-excel':
      case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
        extractedText    = extractXlsxText(buffer);
        processingMethod = 'xlsx_enhanced';
        break;

      case 'application/vnd.ms-powerpoint':
      case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
        try {
          extractedText    = await extractPptxText(buffer);
          processingMethod = 'pptx_xml';
        } catch (e: any) {
          extractedText = `[PPTX extraction failed: ${e?.message ?? 'unknown error'}. File: ${file.name}]`;
          processingMethod = 'failed_local';
        }
        break;

      case 'application/rtf':
        extractedText    = processRtfEnhanced(new TextDecoder().decode(buffer));
        processingMethod = 'rtf_parser';
        break;

      default:
        // For formats without a local extractor (e.g. ODT), try ZIP-based text extraction
        extractedText = await extractTextFromZip(buffer, file.name);
        processingMethod = extractedText ? 'zip_text_extract' : 'unsupported';
        break;
    }

    // Free base64 string to reclaim memory
    file.data = null;

    file.content = extractedText || `[No extractable text content found in ${file.name}]`;
    file.processing_metadata = {
      ...file.processing_metadata,
      extractionMethod: processingMethod,
      libraryUsed: processingMethod,
      contentLength: file.content.length,
      originalContentLength: extractedText.length,
    };
  } catch (err: any) {
    file.data = null;
    file.content = `[Extraction error for ${file.name}: ${err?.message ?? 'unknown'}]`;
    file.processing_metadata = {
      ...file.processing_metadata,
      extractionMethod: 'error',
      error: err?.message,
    };
  }
}