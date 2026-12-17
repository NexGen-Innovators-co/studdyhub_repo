import { ENHANCED_FILE_TYPES, ENHANCED_PROCESSING_CONFIG, TEXT_MIME_TYPES } from '../config.ts';
import { arrayBufferToBase64 } from '../utils.ts';
import { processTextFileWithChunking, processStructuredFileWithChunking } from './text.ts';
import {
  processWithMultipleLibraries,
  processDocumentWithExtractionAndChunking,
} from './documents.ts';
import {
  processImageWithVision,
  processAudioWithTranscription,
  processVideoWithFrameAnalysis,
  processArchiveWithMetadata,
} from './media.ts';
import { callEnhancedGeminiAPI } from '../geminiApi.ts';

// ============================================================================
// VALIDATION
// ============================================================================

export function validateFile(
  file: any,
  fileType: string,
): { valid: boolean; error?: string; warnings?: string[] } {
  const config = ENHANCED_FILE_TYPES[file.mimeType];
  if (!config) return { valid: false, error: `Unsupported file type: ${fileType}` };

  if (file.size > config.maxSize) {
    return {
      valid: false,
      error: `File size (${Math.round(file.size / 1024 / 1024)}MB) exceeds limit for ${fileType} files (${Math.round(config.maxSize / 1024 / 1024)}MB)`,
    };
  }

  const warnings: string[] = [];
  if (file.size > config.maxSize * 0.7) warnings.push('Large file may take longer to process');

  return { valid: true, warnings };
}

// ============================================================================
// SINGLE FILE PROCESSING
// ============================================================================

export async function enhancedFileProcessing(
  file: any,
  geminiApiKey: string,
  options: { budgetMs?: number } = {},
): Promise<void> {
  const fileConfig = ENHANCED_FILE_TYPES[file.mimeType];
  if (!fileConfig) {
    file.processing_status = 'failed';
    file.processing_error  = `Unsupported file type: ${file.mimeType}`;
    return;
  }

  const startTime = Date.now();

  try {
    file.processing_status     = 'processing';
    file.processing_started_at = new Date().toISOString();
    file.extraction_model_used = fileConfig.strategy === 'vision_analysis' || fileConfig.strategy === 'transcription' || fileConfig.strategy === 'frame_analysis'
      ? 'gemini-3.5-flash'
      : 'local';

    switch (fileConfig.strategy) {
      case 'chunk_text':            await processTextFileWithChunking(file, geminiApiKey);            break;
      case 'enhanced_structured':   await processStructuredFileWithChunking(file, geminiApiKey);      break;
      case 'extract_and_chunk':     await processDocumentWithExtractionAndChunking(file, geminiApiKey); break;
      case 'enhanced_local_extract': await processWithMultipleLibraries(file, geminiApiKey);           break;
      case 'vision_analysis':       await processImageWithVision(file, geminiApiKey, options.budgetMs);                 break;
      case 'transcription':         await processAudioWithTranscription(file, geminiApiKey, options.budgetMs);          break;
      case 'frame_analysis':        await processVideoWithFrameAnalysis(file, geminiApiKey, options.budgetMs);          break;
      case 'metadata_only':         processArchiveWithMetadata(file);                                 break;
      default:
        throw new Error(`Unknown processing strategy: ${fileConfig.strategy}`);
    }

    const instruction = typeof file.customInstruction === 'string' ? file.customInstruction.trim() : '';
    const locallyExtracted = ['chunk_text', 'enhanced_structured', 'extract_and_chunk', 'enhanced_local_extract']
      .includes(fileConfig.strategy);
    // Partial documents are continued by /resume-processing, which appends raw
    // pages — rewriting just the partial slice here would desync that content.
    if (instruction && locallyExtracted && file.content && file.processing_status !== 'partial') {
      const response = await callEnhancedGeminiAPI(
        [{
          role: 'user',
          parts: [{ text: `Apply the following custom instruction to the extracted document content. Return only the resulting content.\n\nCUSTOM INSTRUCTION:\n${instruction}\n\nEXTRACTED DOCUMENT CONTENT:\n${String(file.content).slice(0, 900000)}` }],
        }],
        geminiApiKey,
        options.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {},
      );
      if (!response.success || !response.content) {
        throw new Error(response.error ?? 'Failed to apply custom document instruction');
      }
      file.content = response.content;
      file.extraction_model_used = response.finishReason === 'OPENROUTER' ? 'openrouter/free' : 'gemini-with-fallbacks';
    }

    // If status is still 'processing' after strategy, then mark as completed.
    // If strategy intentionally left it partial/failed, preserve that value.
    if (file.processing_status === 'processing') file.processing_status = 'completed';

    file.processing_completed_at  = new Date().toISOString();
    file.total_processing_time_ms = Date.now() - startTime;
    file.processing_metadata = {
      ...(file.processing_metadata ?? {}),
      chunkCount:    Array.isArray(file.chunks) ? file.chunks.length : 0,
      geminiApiCalls: 1,
      contentLength: file.content?.length ?? 0,
    };
  } catch (error: any) {
    // Media analysis failures are usually transient (model timeout / quota),
    // so keep them resumable (`partial`) instead of terminal `failed`. Local
    // extraction failures are deterministic (corrupt/unsupported payload).
    const isMediaStrategy = ['vision_analysis', 'transcription', 'frame_analysis']
      .includes(fileConfig.strategy);
    file.processing_status        = isMediaStrategy ? 'partial' : 'failed';
    file.processing_error         = `Processing error: ${error.message}`;
    file.processing_completed_at  = new Date().toISOString();
    file.total_processing_time_ms = Date.now() - startTime;
    if (isMediaStrategy) {
      file.processing_metadata = {
        ...(file.processing_metadata ?? {}),
        needsResumeProcessing: true,
      };
    }
  }
}

// ============================================================================
// FILE SIZE TIER
// ============================================================================

export type FileTier = 'small' | 'medium' | 'large';

export function getFileTier(file: any): FileTier {
  const b64len = file.data?.length ?? 0;
  if (b64len <= ENHANCED_PROCESSING_CONFIG.TIER_SMALL_MAX)  return 'small';
  if (b64len <= ENHANCED_PROCESSING_CONFIG.TIER_MEDIUM_MAX) return 'medium';
  return 'large';
}

// ============================================================================
// BATCH PROCESSING
// ============================================================================

export interface BatchProcessingOptions {
  /**
   * Wall-clock budget for the whole batch. Defaults to
   * ENHANCED_PROCESSING_CONFIG.PROCESSOR_WALL_CLOCK_BUDGET_MS.
   */
  budgetMs?: number;
  /**
   * Called as soon as each file settles (completed / partial / failed) so the
   * caller can persist progress before the worker is killed. Any files not
   * reached before the budget expires are marked `partial` with
   * `needsResumeProcessing` and also passed here.
   */
  onFileSettled?: (file: any) => Promise<void> | void;
}

export async function enhancedBatchProcessing(
  files: any[],
  geminiApiKey: string,
  _userId: string,
  options: BatchProcessingOptions = {},
): Promise<void> {
  const filesToProcess = files.filter(
    (f) =>
      (f.processing_status === 'pending' || f.processing_status === 'processing') &&
      ENHANCED_FILE_TYPES[f.mimeType],
  );

  if (filesToProcess.length === 0) return;

  // Sort by priority then size — process smallest + highest priority first
  filesToProcess.sort((a, b) => {
    const aP = ENHANCED_FILE_TYPES[a.mimeType].priority;
    const bP = ENHANCED_FILE_TYPES[b.mimeType].priority;
    return aP !== bP ? aP - bP : a.size - b.size;
  });

  // MIME types whose content can be fully extracted by local libraries.
  // Window-slicing base64 of ZIP-based binary formats (DOCX, XLSX, PPTX)
  // produces invalid data that Gemini cannot parse — always use local extraction.
  const LOCAL_EXTRACT_MIMES = new Set([
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/rtf',
  ]);

  const budgetMs = options.budgetMs ?? ENHANCED_PROCESSING_CONFIG.PROCESSOR_WALL_CLOCK_BUDGET_MS;
  const deadline = Date.now() + Math.max(0, budgetMs);
  const reserveMs = ENHANCED_PROCESSING_CONFIG.BATCH_SAVE_RESERVE_MS;
  const minAttemptMs = ENHANCED_PROCESSING_CONFIG.GEMINI_MIN_ATTEMPT_TIMEOUT_MS;

  const settle = async (file: any) => {
    try {
      await options.onFileSettled?.(file);
    } catch (err: any) {
      console.error(`[batch] onFileSettled failed for ${file.name}:`, err?.message ?? err);
    }
  };

  // Leave the row resumable instead of stuck in a non-terminal state.
  const deferForResume = (file: any, reason: string) => {
    const prevStatus = file.processing_status;
    file.processing_status = 'partial';
    file.processing_error = `Deferred for resume-processing: ${reason}.`;
    file.processing_completed_at = null;
    file.processing_metadata = {
      ...(file.processing_metadata ?? {}),
      needsResumeProcessing: true,
      deferredAt: new Date().toISOString(),
      deferReason: reason,
      ...(prevStatus ? { deferredFromStatus: prevStatus } : {}),
    };
  };

  // Sequential — one file at a time to avoid memory spikes
  for (const file of filesToProcess) {
    const remaining = deadline - Date.now() - reserveMs;
    if (remaining < minAttemptMs) {
      console.warn(`[batch] Wall-clock budget reached before ${file.name} (${Math.max(0, Math.round(remaining))}ms usable left) — deferring to /resume-processing`);
      deferForResume(file, `batch wall-clock budget reached (${Math.max(0, Math.round(remaining))}ms usable left)`);
      file.data = null;
      await settle(file);
      continue;
    }

    const fileBudgetMs = Math.min(ENHANCED_PROCESSING_CONFIG.GEMINI_CALL_BUDGET_MS, remaining);

    try {
      const tier = getFileTier(file);

      if (LOCAL_EXTRACT_MIMES.has(file.mimeType)) {
        // ── Structured Office formats: always local extraction ────────────────
        // Binary window-slicing corrupts ZIP-based formats; local libs handle any size.
        await enhancedFileProcessing(file, geminiApiKey, { budgetMs: fileBudgetMs });
      } else if (tier === 'small') {
        // ── Normal full processing ────────────────────────────────────────────
        await enhancedFileProcessing(file, geminiApiKey, { budgetMs: fileBudgetMs });
      } else if (tier === 'medium') {
        // ── Chunked: process first window, mark partial, queue rest ──────────
        await processLargeFileTiered(file, geminiApiKey, false);
      } else {
        // ── Very large: first window only, flag for external resume ──────────
        await processLargeFileTiered(file, geminiApiKey, true);
      }

      // Safety net: a strategy must leave a terminal status. Never persist
      // "still processing/pending" after the call returned.
      if (file.processing_status === 'processing' || file.processing_status === 'pending') {
        file.processing_status = 'completed';
      }
    } catch (err: any) {
      console.error(`[batch] ${file.name} failed:`, err?.message ?? err);
      file.processing_status = 'failed';
      file.processing_error = `Processing error: ${err?.message ?? String(err)}`;
      file.processing_completed_at = new Date().toISOString();
    } finally {
      // Free base64 immediately after processing regardless of tier
      file.data = null;
      await settle(file);
    }

    await new Promise((r) => setTimeout(r, ENHANCED_PROCESSING_CONFIG.RATE_LIMIT_DELAY));
  }
}

// ============================================================================
// LARGE FILE TIERED PROCESSOR
// ============================================================================

/**
 * Processes a large file in safe-sized windows — PDF only.
 *
 * Non-PDF binary formats (DOCX, XLSX, PPTX) are routed through local
 * library extraction in enhancedBatchProcessing regardless of size,
 * so this function only handles PDFs via page-chunked extraction.
 *
 * Each invocation extracts from one open of the PDF only until the
 * per-invocation CPU budget or content cap is reached, then records a
 * `pdf_pages` resume cursor for /resume-processing.
 *
 * @param firstWindowOnly  When true (LARGE tier), only one budget-sized
 *                         window is wanted — the same single-pass extraction
 *                         already guarantees that.
 */
async function processLargeFileTiered(
  file: any,
  _geminiApiKey: string,
  firstWindowOnly: boolean,
): Promise<void> {
  const startTime = Date.now();
  file.processing_started_at = new Date().toISOString();
  file.extraction_model_used = 'local_pdfjs';

  const totalB64Len = (file.data as string)?.length ?? 0;
  const fileSizeMB  = Math.round((totalB64Len / 1024 / 1024) * 10) / 10;

  console.log(
    `[large-file] ${file.name} is ${fileSizeMB}MB base64, firstWindowOnly=${firstWindowOnly}`,
  );

  const allExtracted: string[] = [];
  let windowsProcessed = 0;
  let isComplete = false;

  if (file.mimeType === 'application/pdf') {
    // Decode the whole file once (pdf.js needs the full document), then extract
    // pages from a single open until the invocation's CPU budget or content cap
    // is reached. firstWindowOnly no longer needs its own loop: the budget
    // already bounds this invocation to one window and returns a resume cursor.
    let buffer: Uint8Array | null = Uint8Array.from(atob(file.data as string), (c) => c.charCodeAt(0));
    // Free base64 now that we have the buffer
    file.data = null;
    const { extractPdfTextForInvocation } = await import('./documents.ts');

    const resumeCursor = file.processing_metadata?.resume_cursor;
    const startPage = resumeCursor?.lastPage ? resumeCursor.lastPage + 1 : 1;

    const result = await extractPdfTextForInvocation(buffer, { startPage });
    allExtracted.push(result.fullText);
    windowsProcessed = 1;
    isComplete = result.isComplete;

    // Budget or content cap reached before the last page — persist a cursor so
    // /resume-processing continues from the next page.
    if (!isComplete) {
      file.processing_metadata = {
        ...(file.processing_metadata ?? {}),
        resume_cursor: {
          type: 'pdf_pages',
          lastPage: result.lastPageProcessed,
          totalPages: result.totalPages,
          windowsProcessed: (resumeCursor?.windowsProcessed ?? 0) + 1,
        },
        needsResumeProcessing: true,
      };
    }

    // Explicitly release the buffer
    buffer = null;

  } else {
    // Non-PDF large files: decode to buffer and use local extraction.
    // This handles text-based large files that somehow bypass the local extract set.
    const { extractTextFromZip } = await import('./documents.ts');
    const buffer = Uint8Array.from(atob(file.data as string), (c) => c.charCodeAt(0));
    file.data = null;

    const text = await extractTextFromZip(buffer, file.name);
    allExtracted.push(text);
    windowsProcessed = 1;
    isComplete = true;
  }

  // ── Assemble result ────────────────────────────────────────────────────────
  const cap = ENHANCED_PROCESSING_CONFIG.MAX_SINGLE_FILE_CONTENT;
  let combined = allExtracted.join('\n\n');
  if (combined.length > cap) {
    // Truncation is not a resume signal by itself: if every page was extracted
    // the document is complete, just capped (and the DB column caps further).
    combined = combined.slice(0, cap) + '\n\n[CONTENT CAP REACHED]';
  }

  file.content              = combined;
  file.processing_status    = isComplete ? 'completed' : 'partial';
  file.processing_error     = isComplete
    ? null
    : `Partial extraction: ${windowsProcessed} chunk(s) processed. ` +
      `Call /resume-processing with document_id to continue.`;
  file.processing_completed_at  = new Date().toISOString();
  file.total_processing_time_ms = Date.now() - startTime;
  file.processing_metadata = {
    ...(file.processing_metadata ?? {}),
    fileSizeMB,
    windowsProcessed,
    isComplete,
    contentLength: combined.length,
  };
}

// ============================================================================
// FILE INTAKE HELPERS
// ============================================================================

/** Build a processed file object from a multipart File */
export async function processFile(file: any): Promise<any | null> {
  const mimeType  = file.type;
  const fileConfig = ENHANCED_FILE_TYPES[mimeType];
  if (!fileConfig) return null;

  const validation = validateFile(file, fileConfig.type);
  if (!validation.valid) {
    return makeFailedFile(file.name, fileConfig.type, mimeType, file.size, validation.error!);
  }

  try {
    if (TEXT_MIME_TYPES.includes(fileConfig.type)) {
      const textContent = await file.text();
      return {
        name: file.name, type: fileConfig.type, mimeType,
        content: textContent, data: btoa(textContent), size: file.size,
        processing_status: 'completed', ...nullTimings(),
      };
    } else {
      const base64Data = arrayBufferToBase64(await file.arrayBuffer());
      return {
        name: file.name, type: fileConfig.type, mimeType,
        data: base64Data, content: `[File: ${file.name} - ${file.size} bytes. Processing ${fileConfig.type} content...]`,
        size: file.size, processing_status: 'pending', ...nullTimings(),
      };
    }
  } catch (error: any) {
    return makeFailedFile(file.name, fileConfig.type, mimeType, file.size, `Error processing file: ${error.message}`);
  }
}

/** Build a processed file object from a JSON payload */
export async function processBase64File(fileData: any): Promise<any | null> {
  if (!fileData.name || !fileData.mimeType) return null;

  // ── Chunked upload: the client split a large file into storage parts ──────
  // Parts are already in the bucket; extraction happens later via
  // /resume-processing, which assembles them server-side in safe windows.
  // Never base64 a payload the free plan cannot accept in one request.
  if (Array.isArray(fileData.chunkPaths) && fileData.chunkPaths.length > 0) {
    const fileConfig = ENHANCED_FILE_TYPES[fileData.mimeType];
    if (!fileConfig) return null;

    const validation = validateFile(fileData, fileConfig.type);
    if (!validation.valid) {
      return makeFailedFile(fileData.name, fileConfig.type, fileData.mimeType, fileData.size ?? 0, validation.error!);
    }

    const fileSizeMB = Math.round((fileData.size / 1024 / 1024) * 10) / 10;
    console.log(`[intake] Chunked file ${fileData.name} (${fileSizeMB}MB, ${fileData.chunkPaths.length} parts) — queued for resume-processing`);

    return {
      name: fileData.name,
      type: fileConfig.type,
      mimeType: fileData.mimeType,
      data: null,
      content: `[Large file pending extraction: ${fileData.name} (${fileSizeMB}MB)]`,
      size: fileData.size,
      processing_status: 'partial',
      ...(fileData.idToUpdate ? { id: fileData.idToUpdate } : {}),
      customInstruction: sanitizeInstruction(fileData.customInstruction),
      file_url: fileData.file_url ?? '',
      ...nullTimings(),
      // NOTE: must come after ...nullTimings(), which nulls processing_metadata —
      // otherwise resume-processing loses the chunk paths / PDF cursor.
      processing_metadata: {
        resume_cursor: fileData.mimeType === 'application/pdf'
          ? { type: 'pdf_pages', lastPage: 0, totalPages: null, windowsProcessed: 0 }
          : null,
        needsResumeProcessing: true,
        customInstruction: sanitizeInstruction(fileData.customInstruction),
        chunked: true,
        chunk_paths: fileData.chunkPaths,
        fileSizeMB,
      },
    };
  }

  // For files with a URL that are large, skip fetching into memory entirely.
  // Create a partial record so resume-processing handles extraction in smaller chunks.
  // This avoids OOM: a 14MB file becomes ~18MB base64 + ~14MB decoded buffer + pdf.js overhead.
  const SKIP_FETCH_THRESHOLD = 7 * 1024 * 1024; // 7MB binary
  if (fileData.file_url && typeof fileData.file_url === 'string') {
    if (fileData.size > SKIP_FETCH_THRESHOLD) {
      const fileConfig = ENHANCED_FILE_TYPES[fileData.mimeType];
      if (fileConfig) {
        console.log(`[intake] Skipping fetch for large file ${fileData.name} (${Math.round(fileData.size / 1024 / 1024)}MB) — will use resume-processing`);
        return {
          name: fileData.name,
          type: fileConfig.type,
          mimeType: fileData.mimeType,
          data: null,
          content: `[Large file pending extraction: ${fileData.name} (${Math.round(fileData.size / 1024 / 1024)}MB)]`,
          size: fileData.size,
          processing_status: 'partial',
          file_url: fileData.file_url,
          ...(fileData.idToUpdate ? { id: fileData.idToUpdate } : {}),
          customInstruction: sanitizeInstruction(fileData.customInstruction),
          ...nullTimings(),
          // Must come after ...nullTimings(), which resets processing_metadata —
          // otherwise the resume cursor is wiped on intake.
          processing_metadata: {
            resume_cursor: fileData.mimeType === 'application/pdf'
              ? { type: 'pdf_pages', lastPage: 0, totalPages: null, windowsProcessed: 0 }
              : null,
            needsResumeProcessing: true,
            fileSizeMB: Math.round((fileData.size / 1024 / 1024) * 10) / 10,
          },
        };
      }
    }

    // Small-to-medium file with URL — fetch into memory for in-process extraction
    try {
      const controller = new AbortController();
      const to         = setTimeout(() => controller.abort(), 120_000);
      const resp       = await fetch(fileData.file_url, { signal: controller.signal });
      clearTimeout(to);

      if (resp.ok) {
        const ab      = await resp.arrayBuffer();
        const bytes   = new Uint8Array(ab);
        let binary    = '';
        const chunk   = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any);
        }
        fileData.data = btoa(binary);
        fileData.size = ab.byteLength;
      } else {
        return makeFailedFile(fileData.name, 'unknown', fileData.mimeType, 0,
          `Failed to fetch file_url: ${resp.status} ${resp.statusText}`);
      }
    } catch (err) {
      return makeFailedFile(fileData.name, 'unknown', fileData.mimeType, 0, `Error fetching file_url: ${String(err)}`);
    }
  }

  const fileConfig = ENHANCED_FILE_TYPES[fileData.mimeType];
  if (!fileConfig) return null;

  const validation = validateFile(fileData, fileConfig.type);
  if (!validation.valid) {
    return { ...makeFailedFile(fileData.name, fileConfig.type, fileData.mimeType, fileData.size ?? 0, validation.error!), data: fileData.data };
  }

  let decodedContent = fileData.content;
  if (TEXT_MIME_TYPES.includes(fileConfig.type) && fileData.data && !decodedContent) {
    try { decodedContent = atob(fileData.data); } catch { /* ignore */ }
  }

  return {
    name: fileData.name,
    type: fileConfig.type,
    mimeType: fileData.mimeType,
    data: fileData.data ?? (decodedContent ? btoa(decodedContent) : null),
    content: decodedContent ?? `[File: ${fileData.name}. Processing ${fileConfig.type} content...]`,
    size: fileData.size ?? (decodedContent ? decodedContent.length : 0),
    processing_status: fileData.processing_status ?? (TEXT_MIME_TYPES.includes(fileConfig.type) ? 'completed' : 'pending'),
    ...(fileData.idToUpdate ? { id: fileData.idToUpdate } : {}),
    customInstruction: sanitizeInstruction(fileData.customInstruction),
    file_url: fileData.file_url ?? null,
    ...nullTimings(),
  };
}

function sanitizeInstruction(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const instruction = value.trim().slice(0, 2000);
  return instruction || null;
}

// ============================================================================
// HELPERS
// ============================================================================

function nullTimings() {
  return {
    processing_error: null,
    processing_started_at: null,
    processing_completed_at: null,
    extraction_model_used: null,
    total_processing_time_ms: null,
    processing_metadata: null,
  };
}

function makeFailedFile(name: string, type: string, mimeType: string, size: number, error: string): any {
  return {
    name, type, mimeType, data: null, content: null, size,
    processing_status: 'failed', processing_error: error,
    processing_started_at: null, processing_completed_at: null,
    extraction_model_used: null, total_processing_time_ms: null,
    processing_metadata: null,
  };
}