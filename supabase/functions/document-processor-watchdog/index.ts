/**
 * document-processor-watchdog/index.ts
 *
 * Scheduled cleanup function — rescues documents stuck in 'processing' or 'partial'.
 *
 * Invoke via:
 *   - Supabase cron: every 5 minutes  →  POST /document-processor-watchdog
 *   - Manual admin call for ad-hoc rescue
 *
 * Logic:
 *   1. Stuck 'processing' (> STUCK_MINUTES old)
 *      → continuation_attempt < MAX  →  flip to 'partial' + set resume cursor
 *      → continuation_attempt >= MAX →  flip to 'failed'
 *   2. Idle 'partial' (> STUCK_MINUTES old, has file_url)
 *      → continuation_attempt < MAX  →  call /resume-processing for each
 *      → continuation_attempt >= MAX →  flip to 'failed'
 */

import { serve }        from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { logSystemError } from '../_shared/errorLogger.ts';

// ============================================================================
// CONFIG
// ============================================================================

const STUCK_MINUTES       = 10;   // minutes before a doc is considered stuck
const MAX_AUTO_ATTEMPTS   = 3;    // max watchdog-triggered resumes before giving up
// Cap server-side resume rounds per watchdog invocation: each round may run an
// AI call, so a huge unbounded loop would itself hit the 150s worker limit.
const MAX_PARTIAL_RESUMES_PER_RUN = 6;
// Wall-clock guards inside the watchdog invocation (worker hard limit ~150s).
// A media resume round can spend up to ~50s in Gemini, so only start another
// round while an entire one still fits; failed-doc retries can spend the full
// document-processor budget (~95s), so only start one early in the run.
const PARTIAL_RESUME_START_CUTOFF_MS = 70_000;
const FAILED_RETRY_START_CUTOFF_MS   = 20_000;

// ============================================================================
// CORS
// ============================================================================

const getCorsHeaders = (origin = '*') => ({
  'Access-Control-Allow-Origin':  origin,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
});

// ============================================================================
// SERVER
// ============================================================================

const supabaseUrl        = Deno.env.get('SUPABASE_URL')!;
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

serve(async (req) => {
  const origin = req.headers.get('origin') ?? '*';

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: getCorsHeaders(origin) });
  }

  const supabase  = createClient(supabaseUrl, supabaseServiceKey);
  const startTime = Date.now();
  const results   = { stuck_rescued: 0, pending_rescued: 0, partial_resumed: 0, gave_up: 0, errors: 0 };

  let partialLimit = MAX_PARTIAL_RESUMES_PER_RUN;
  try {
    const body = await req.json();
    const requested = Number(body?.limit);
    if (Number.isFinite(requested) && requested > 0) {
      partialLimit = Math.max(1, Math.min(15, Math.floor(requested)));
    }
  } catch {
    // cron invokes this with no body
  }

  try {
    const stuckCutoff = new Date(Date.now() - STUCK_MINUTES * 60 * 1000).toISOString();

    // ── 1. Rescue docs stuck in 'processing' or stale 'pending' ────────────────
    // 'processing': worker crashed/timed out after the early DB write but before
    // the final write. 'pending': legacy early-save rows created before the
    // early save switched to 'processing' — nothing ever processed them.
    const { data: stuckDocs, error: stuckErr } = await supabase
      .from('documents')
      .select('id, user_id, file_url, file_type, file_name, title, type, processing_status, continuation_attempt, processing_metadata')
      .in('processing_status', ['processing', 'pending'])
      .lt('updated_at', stuckCutoff)
      .order('updated_at', { ascending: true })
      .limit(50);

    if (stuckErr) throw new Error(`Stuck query failed: ${stuckErr.message}`);

    for (const doc of (stuckDocs ?? [])) {
      const attempts = doc.continuation_attempt ?? 0;
      const statusLabel = doc.processing_status === 'pending' ? 'pending' : 'processing';
      const meta = parseJsonMeta(doc.processing_metadata);

      try {
        if (attempts >= MAX_AUTO_ATTEMPTS) {
          // Exhausted retries — give up cleanly
          await supabase.from('documents').update({
            processing_status: 'failed',
            processing_error:  `Watchdog: stuck in '${statusLabel}' after ${attempts} auto-rescue attempts. Use the retry button to try again.`,
            updated_at:        new Date().toISOString(),
          }).eq('id', doc.id);
          results.gave_up++;
          console.log(`[watchdog] Gave up on stale '${statusLabel}' doc ${doc.id} after ${attempts} attempts`);
        } else {
          // Flip to 'partial' so /resume-processing can continue it
          const existingCursor = meta?.resume_cursor;
          const resumeCursor = existingCursor ?? (
            doc.file_type === 'application/pdf'
              ? { type: 'pdf_pages', lastPage: 0, totalPages: null, windowsProcessed: 0 }
              : null
          );

          if (!resumeCursor && !doc.file_url) {
            // Cannot resume without a cursor or file_url — fail it immediately
            await supabase.from('documents').update({
              processing_status: 'failed',
              processing_error:  `Watchdog: stuck in '${statusLabel}' with no resume cursor or file URL. Cannot recover.`,
              updated_at:        new Date().toISOString(),
            }).eq('id', doc.id);
            results.gave_up++;
            continue;
          }

          await supabase.from('documents').update({
            processing_status:  'partial',
            processing_error:   `Watchdog: rescued from stale '${statusLabel}'. Auto-resume attempt ${attempts + 1}/${MAX_AUTO_ATTEMPTS}.`,
            continuation_attempt: attempts + 1,
            processing_metadata: {
              ...(meta ?? {}),
              resume_cursor:        resumeCursor,
              needsResumeProcessing: true,
              watchdog_rescued_at:  new Date().toISOString(),
            },
            updated_at: new Date().toISOString(),
          }).eq('id', doc.id);
          results.stuck_rescued++;
          if (doc.processing_status === 'pending') results.pending_rescued++;
          console.log(`[watchdog] Rescued stale '${statusLabel}' doc ${doc.id} (attempt ${attempts + 1})`);
        }
      } catch (err: any) {
        results.errors++;
        console.error(`[watchdog] Error handling stale '${statusLabel}' doc ${doc.id}:`, err.message);
      }
    }

    // ── 2. Auto-resume idle 'partial' docs ────────────────────────────────────
    // These docs have a resume_cursor and a file_url but nobody has called
    // /resume-processing for them (client disconnected, session expired, etc.).
    const { data: partialDocs, error: partialErr } = await supabase
      .from('documents')
      .select('id, user_id, file_url, continuation_attempt, processing_metadata')
      .eq('processing_status', 'partial')
      .lt('updated_at', stuckCutoff)
      .not('file_url', 'is', null)
      .neq('file_url', '')
      .order('updated_at', { ascending: true })
      .limit(partialLimit);

    if (partialErr) throw new Error(`Partial query failed: ${partialErr.message}`);

    for (const doc of (partialDocs ?? [])) {
      const attempts = doc.continuation_attempt ?? 0;

      if (Date.now() - startTime > PARTIAL_RESUME_START_CUTOFF_MS) {
        console.warn('[watchdog] Wall-clock cutoff reached — deferring remaining partial resumes to next run');
        break;
      }

      try {
        if (attempts >= MAX_AUTO_ATTEMPTS) {
          await supabase.from('documents').update({
            processing_status: 'failed',
            processing_error:  `Watchdog: max auto-resume attempts (${MAX_AUTO_ATTEMPTS}) reached. Use the retry button to try again.`,
            updated_at:        new Date().toISOString(),
          }).eq('id', doc.id);
          results.gave_up++;
          console.log(`[watchdog] Gave up on partial doc ${doc.id} after ${attempts} attempts`);
          continue;
        }

        // Kick off a resume call server-side (uses service role — no user session needed)
        const resumeUrl = `${supabaseUrl}/functions/v1/resume-processing`;
        const resp = await fetch(resumeUrl, {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'Authorization': `Bearer ${supabaseServiceKey}`,
            'apikey':        supabaseServiceKey,
          },
          body: JSON.stringify({ userId: doc.user_id, documentId: doc.id }),
        });

        if (resp.ok) {
          results.partial_resumed++;
          console.log(`[watchdog] Triggered resume for partial doc ${doc.id}`);
        } else {
          const errBody = await resp.json().catch(() => ({}));
          console.error(`[watchdog] resume-processing returned ${resp.status} for doc ${doc.id}:`, errBody);
          results.errors++;
        }
      } catch (err: any) {
        results.errors++;
        console.error(`[watchdog] Error resuming partial doc ${doc.id}:`, err.message);
      }
    }

    // ── 3. Retry idle 'failed' docs ─────────────────────────────────────────
    // Documents stuck in 'failed' (e.g. Gemini 429 on all models). Re-invoke
    // document-processor so its model-fallback chain gets another shot.
    const { data: failedDocs, error: failedErr } = await supabase
      .from('documents')
      .select('id, user_id, file_url, file_type, file_name, title, file_size, continuation_attempt')
      .eq('processing_status', 'failed')
      .lt('updated_at', stuckCutoff)
      .not('file_url', 'is', null)
      .neq('file_url', '')
      .order('updated_at', { ascending: true })
      // One synchronous re-run per invocation: document-processor can itself
      // consume its full wall-clock budget.
      .limit(1);

    if (failedErr) throw new Error(`Failed query failed: ${failedErr.message}`);

    const results2 = { failed_retried: 0, ...results };

    if ((failedDocs ?? []).length > 0 && Date.now() - startTime > FAILED_RETRY_START_CUTOFF_MS) {
      console.warn('[watchdog] Skipping failed-doc retries this run — not enough wall-clock budget left for document-processor');
    } else for (const doc of (failedDocs ?? [])) {
      const attempts = doc.continuation_attempt ?? 0;

      try {
        if (attempts >= MAX_AUTO_ATTEMPTS) {
          // Already retried too many times — leave as 'failed'
          console.log(`[watchdog] Skipping failed doc ${doc.id} — max attempts (${attempts}) reached`);
          continue;
        }

        // Flip to 'processing' so the edge function knows to re-extract
        await supabase.from('documents').update({
          processing_status:  'processing',
          continuation_attempt: attempts + 1,
          updated_at:         new Date().toISOString(),
        }).eq('id', doc.id);

        // Re-invoke document-processor with service role
        const dpUrl = `${supabaseUrl}/functions/v1/document-processor`;
        const resp = await fetch(dpUrl, {
          method: 'POST',
          headers: {
            'Content-Type':  'application/json',
            'Authorization': `Bearer ${supabaseServiceKey}`,
            'apikey':        supabaseServiceKey,
          },
          body: JSON.stringify({
            userId:     doc.user_id,
            documentId: doc.id,
            files: [{
              id:         doc.id,
              idToUpdate: doc.id,
              name:       doc.file_name ?? doc.title ?? `document-${doc.id}`,
              mimeType:   doc.file_type,
              file_url:   doc.file_url,
              size:       doc.file_size ?? 0,
            }],
          }),
        });

        if (resp.ok) {
          results2.failed_retried++;
          console.log(`[watchdog] Retried failed doc ${doc.id} (attempt ${attempts + 1}/${MAX_AUTO_ATTEMPTS})`);
        } else {
          const errBody = await resp.json().catch(() => ({}));
          console.error(`[watchdog] document-processor returned ${resp.status} for failed doc ${doc.id}:`, errBody);
          // Flip back to 'failed' so we don't keep trying
          await supabase.from('documents').update({
            processing_status: 'failed',
            processing_error:  `Watchdog retry failed: HTTP ${resp.status}`,
            updated_at:        new Date().toISOString(),
          }).eq('id', doc.id);
          results2.errors++;
        }
      } catch (err: any) {
        results2.errors++;
        console.error(`[watchdog] Error retrying failed doc ${doc.id}:`, err.message);
        // Flip back to 'failed' on network error too
        await supabase.from('documents').update({
          processing_status: 'failed',
          processing_error:  `Watchdog retry error: ${err.message}`,
          updated_at:        new Date().toISOString(),
        }).eq('id', doc.id);
      }
    }

    const summary = {
      success:          true,
      processingTimeMs: Date.now() - startTime,
      stuckDocsFound:   (stuckDocs ?? []).length,
      partialDocsFound: (partialDocs ?? []).length,
      failedDocsFound:  (failedDocs ?? []).length,
      ...results2,
    };

    console.log('[watchdog] Run complete:', summary);

    return new Response(JSON.stringify(summary), {
      headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) },
    });

  } catch (err: any) {
    try {
      await logSystemError(createClient(supabaseUrl, supabaseServiceKey), {
        severity: 'error',
        source:   'document-processor-watchdog',
        message:  err?.message ?? String(err),
        details:  { stack: err?.stack },
      });
    } catch { /* ignore logging failure */ }

    return new Response(JSON.stringify({ error: err.message ?? 'Internal Server Error' }), {
      status:  500,
      headers: { 'Content-Type': 'application/json', ...getCorsHeaders(origin) },
    });
  }
});

function parseJsonMeta(raw: unknown): any {
  if (raw && typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return raw ?? null;
}