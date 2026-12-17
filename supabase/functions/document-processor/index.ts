import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { logSystemError } from '../_shared/errorLogger.ts';

import { processBase64File, enhancedBatchProcessing } from './processors/pipeline.ts';
import { saveFileToDatabase, supabase } from './storage.ts';
import { ENHANCED_PROCESSING_CONFIG } from './config.ts';

// ============================================================================
// CORS
// ============================================================================

const getCorsHeaders = (origin = '*') => ({
  'Access-Control-Allow-Origin':      origin,
  'Access-Control-Allow-Headers':     'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods':     'POST, OPTIONS',
  'Access-Control-Allow-Credentials': 'true',
  'Vary':                             'Origin',
});

// ============================================================================
// SERVER
// ============================================================================

serve(async (req) => {
  const origin = req.headers.get('origin') ?? '*';

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: getCorsHeaders(origin) });
  }

  const startTime           = Date.now();
  const files: any[]          = [];
  let userId: string | null = null;
  const uploadedDocumentIds: string[] = [];

  try {
    // ── Validate Content-Type ──────────────────────────────────────────────
    if (!req.headers.get('content-type')?.includes('application/json')) {
      return new Response(
        JSON.stringify({ error: 'Unsupported Content-Type. Please send application/json.' }),
        { status: 400, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
      );
    }

    console.log('[dp] v3 – handler invoked');
    const requestData      = await req.json();
    userId                 = requestData.userId;
    const incomingFilesData: any[] = requestData.files;
    const skipDbSave       = requestData.skipDbSave === true;
    const queueMode        = requestData.mode === 'queue';
    const action           = typeof requestData.action === 'string' ? requestData.action : null;

    if (!userId) {
      return new Response(
        JSON.stringify({ error: 'Missing required parameter: userId' }),
        { status: 400, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
      );
    }

    // ── Discard action: remove unsent draft documents + their stored files ──
    if (action === 'discard') {
      const ids: string[] = Array.isArray(requestData.documentIds)
        ? requestData.documentIds.filter((x: any) => typeof x === 'string')
        : [];
      const discarded: string[] = [];
      if (ids.length > 0) {
        const { data: rows } = await supabase
          .from('documents')
          .select('id, file_url, processing_metadata')
          .eq('user_id', userId)
          .in('id', ids);
        for (const row of (rows ?? [])) {
          try {
            const rawMeta = row.processing_metadata;
            const meta = typeof rawMeta === 'string'
              ? (() => { try { return JSON.parse(rawMeta); } catch { return null; } })()
              : rawMeta;
            const chunkPaths: string[] = Array.isArray(meta?.chunk_paths)
              ? meta.chunk_paths.map(String)
              : [];
            const byBucket: Record<string, string[]> = {};
            if (row.file_url) {
              const match = String(row.file_url).match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+)$/);
              if (match) {
                const path = decodeURIComponent(match[2].split('?')[0]);
                (byBucket[match[1]] ||= []).push(path);
              }
            }
            if (chunkPaths.length > 0) (byBucket['documents'] ||= []).push(...chunkPaths);
            for (const [bucket, paths] of Object.entries(byBucket)) {
              try { await supabase.storage.from(bucket).remove(paths); } catch { /* best effort */ }
            }
          } catch { /* best effort */ }
          const { error: deleteError } = await supabase
            .from('documents')
            .delete()
            .eq('id', row.id)
            .eq('user_id', userId);
          if (!deleteError) discarded.push(row.id);
        }
      }
      return new Response(
        JSON.stringify({ message: 'Draft documents discarded.', action: 'discard', discarded }),
        { headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
      );
    }

    if (!Array.isArray(incomingFilesData) || incomingFilesData.length === 0) {
      return new Response(
        JSON.stringify({ error: 'No files provided for processing.' }),
        { status: 400, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
      );
    }

    // ── Intake files ───────────────────────────────────────────────────────
    for (const fileData of incomingFilesData) {
      const processedFile = await processBase64File(fileData);
      if (processedFile) files.push(processedFile);
    }

    // ── Persist initial records early so clients can poll during long processing ─
    // skipDbSave: when true, only extract content — do not create any DB rows.
    // Used by GeminiApiService.analyzeFile() which only needs text extraction.
    if (!skipDbSave) {
      for (const file of files) {
        if (queueMode) {
          // Register only: text files may already be complete from intake;
          // everything else is marked partial so /resume-processing extracts it.
          const prevMeta = file.processing_metadata ?? {};
          const customInstruction = file.customInstruction ?? prevMeta.customInstruction ?? null;
          const alreadyComplete = file.processing_status === 'completed';
          if (!alreadyComplete) {
            file.processing_status = 'partial';
            file.processing_error = null;
          }
          file.processing_metadata = {
            ...prevMeta,
            draft: true,
            needsResumeProcessing: !alreadyComplete,
            customInstruction,
            resume_cursor: prevMeta.resume_cursor ?? (file.mimeType === 'application/pdf'
              ? { type: 'pdf_pages', lastPage: 0, totalPages: null, windowsProcessed: 0 }
              : null),
          };
        } else {
          // Mark as processing so the DB shows work in progress and a killed
          // worker leaves rows the watchdog can rescue (not stuck as `pending`).
          // Keep `partial` / `completed` produced at intake as-is.
          if (!file.processing_status || file.processing_status === 'pending') {
            file.processing_status = 'processing';
          }
          file.processing_error = file.processing_error ?? null;
        }
        const id = await saveFileToDatabase(file, userId);
        if (id) {
          uploadedDocumentIds.push(id);
        }
        // even if the early save failed we continue; final save will report failure
      }
    }

    // ── Queue mode: return registered document IDs immediately ──────────────
    if (queueMode) {
      const savedDocuments: any[] = [];
      for (const file of files) {
        let documentId: string | null = file.id ?? null;
        if (!documentId) documentId = await saveFileToDatabase(file, userId);
        if (documentId) {
          if (!uploadedDocumentIds.includes(documentId)) uploadedDocumentIds.push(documentId);
          savedDocuments.push(buildSavedDoc(file, userId));
        } else {
          savedDocuments.push({
            ...buildSavedDoc(file, userId),
            id: file.id ?? null,
            file_url: file.file_url ?? null,
            processing_status: 'failed',
            processing_error: file.processing_error ?? 'Failed to save to database',
          });
        }
      }
      const queuePartial = savedDocuments
        .filter((d) => d.processing_status === 'partial' && d.id)
        .map((d) => ({
          documentId: d.id,
          fileName:   d.file_name,
          message:    'Queued for background extraction. POST {"userId","documentId"} to /resume-processing to continue.',
        }));
      return new Response(
        JSON.stringify({
          message:             'Files queued for background extraction.',
          mode:                'queue',
          processingTime:      Date.now() - startTime,
          filesProcessedCount: files.length,
          uploadedDocumentIds,
          partialDocuments:    queuePartial,
          processingResults:   files.map(fileToResult),
          documents:           savedDocuments,
        }),
        { headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
      );
    }

    // ── AI processing ──────────────────────────────────────────────────────
    const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
    if (!geminiApiKey) throw new Error('GEMINI_API_KEY environment variable is not configured.');

    // Progressive persistence: save each file as soon as it settles so a
    // timeout or worker kill never loses already-finished results.
    const persistedFinalIds = new Set<string>();
    const persistSettledFile = async (file: any) => {
      if (skipDbSave) return;
      const existingId = file.id as string | undefined;
      if (existingId && persistedFinalIds.has(existingId)) return;
      const documentId = await saveFileToDatabase(file, userId);
      if (documentId) {
        persistedFinalIds.add(documentId);
        if (!uploadedDocumentIds.includes(documentId)) uploadedDocumentIds.push(documentId);
      }
    };

    // Budget is measured from handler start so intake/early-save time counts
    // against the worker's 150s wall-clock limit too.
    const elapsedMs = Date.now() - startTime;
    const batchBudgetMs = ENHANCED_PROCESSING_CONFIG.PROCESSOR_WALL_CLOCK_BUDGET_MS - elapsedMs;

    await enhancedBatchProcessing(files, geminiApiKey, userId, {
      budgetMs: batchBudgetMs,
      onFileSettled: persistSettledFile,
    });

    // ── Persist final results to database ────────────────────────────────────
    const savedDocuments: any[] = [];

    if (!skipDbSave) {
      for (const file of files) {
        let documentId: string | null = file.id ?? null;
        if (!documentId || !persistedFinalIds.has(documentId)) {
          documentId = await saveFileToDatabase(file, userId); // will update existing record if id present
          if (documentId) persistedFinalIds.add(documentId);
        }

        if (documentId) {
          // make sure id is tracked even if it was already pushed earlier
          if (!uploadedDocumentIds.includes(documentId)) uploadedDocumentIds.push(documentId);
          savedDocuments.push(buildSavedDoc(file, userId));
        } else {
          savedDocuments.push({
            ...buildSavedDoc(file, userId),
            id: file.id ?? null,
            file_url: file.file_url ?? null,
            processing_status: 'failed',
            processing_error: file.processing_error ?? 'Failed to save to database',
          });
        }
      }
    } else {
      // skipDbSave: return extraction results without persisting
      for (const file of files) {
        savedDocuments.push(buildSavedDoc(file, userId));
      }
    }

    // Identify any files that need resuming so the client knows to call /resume-processing
    const partialDocuments = savedDocuments
      .filter((d) => d.processing_status === 'partial' && d.id)
      .map((d) => ({
        documentId: d.id,
        fileName:   d.file_name,
        message:    'Partial extraction saved. POST {"userId","documentId"} to /resume-processing to continue.',
      }));

    const processingTime = Date.now() - startTime;

    return new Response(
      JSON.stringify({
        message:               'Files processed with enhanced zero-truncation system.',
        processingTime,
        filesProcessedCount:   files.length,
        uploadedDocumentIds,
        partialDocuments,        // ← files that need /resume-processing
        processingResults:     files.map(fileToResult),
        documents:             savedDocuments,
      }),
      { headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
    );
  } catch (error: any) {
    // ── Error logging ──────────────────────────────────────────────────────
    try {
      const logClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
      await logSystemError(logClient, {
        severity: 'error',
        source:   'document-processor',
        message:  error?.message ?? String(error),
        details:  { stack: error?.stack },
      });
    } catch (logErr) {
      console.error('[document-processor] Error logging failed:', logErr);
    }

    return new Response(
      JSON.stringify({
        error:               error.message ?? 'Internal Server Error',
        processingTime:      Date.now() - startTime,
        filesProcessedCount: files.length,
        processingResults:   files.map((f) => ({
          ...fileToResult(f),
          status: f.processing_status ?? 'failed',
          error:  f.processing_error  ?? error.message,
        })),
      }),
      { status: 500, headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) } },
    );
  }
});

// ============================================================================
// HELPERS
// ============================================================================

function buildSavedDoc(file: any, userId: string) {
  return {
    id:                file.id,
    title:             file.name,
    file_name:         file.name,
    file_url:          file.file_url,
    file_type:         file.mimeType,
    file_size:         file.size,
    content_extracted: file.content,
    type:              file.type,
    processing_status: file.processing_status,
    processing_error:  file.processing_error,
    processing_metadata: file.processing_metadata ?? null,
    created_at:        new Date().toISOString(),
    updated_at:        new Date().toISOString(),
    user_id:           userId,
  };
}

function fileToResult(f: any) {
  return {
    id:               f.id,
    name:             f.name,
    type:             f.type,
    mimeType:         f.mimeType,
    status:           f.processing_status,
    error:            f.processing_error,
    fileUrl:          f.file_url,
    contentExtracted: f.content,
    processingTimeMs: f.total_processing_time_ms,
    extractionModel:  f.extraction_model_used,
  };
}