import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { supabase, supabaseUrl } from '../../../integrations/supabase/client';
import { useAppContext } from '../../../hooks/useAppContext';

// ============================================================================
// Chat attachment preflight
//
// Registers attachments as soon as they are picked, drives extraction rounds
// until each document is ready, and exposes per-attachment progress/status.
// The chat send waits for every attachment to be `ready`, then passes only the
// document IDs to gemini-chat — no base64 payload on send.
// ============================================================================

export type ChatAttachmentStage = 'uploading' | 'registering' | 'extracting' | 'ready' | 'failed';

export interface ChatAttachmentJob {
  id: string;
  fileName: string;
  fileSize: number;
  userId: string;
  stage: ChatAttachmentStage;
  percent: number;
  detail: string | null;
  docId: string | null;
  error: string | null;
}

export interface AttachInput {
  id: string;
  file: File;
}

const CHUNK_SIZE = 20 * 1024 * 1024;
const CHUNK_UPLOAD_THRESHOLD = 5 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 2;
const POLL_INTERVAL_MS = 3000;
const MAX_RESUME_FAILURES = 3;
const MAX_RESUME_ROUNDS = 80;
const STALE_PROCESSING_MS = 5 * 60 * 1000;
const MAX_TRANSIENT_ROUNDS = 3;
const DRAFT_KEY_PREFIX = 'chat-attachment-drafts:';

interface StoredDraft {
  id: string;
  docId: string;
  fileName: string;
  fileSize: number;
}

function draftKey(userId: string) {
  return `${DRAFT_KEY_PREFIX}${userId}`;
}

function readDrafts(userId: string): StoredDraft[] {
  try {
    const raw = localStorage.getItem(draftKey(userId));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeDrafts(userId: string, drafts: StoredDraft[]) {
  try {
    localStorage.setItem(draftKey(userId), JSON.stringify(drafts));
  } catch { /* ignore quota errors */ }
}

async function getAccessToken(): Promise<string> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error('Session expired — please sign in again.');
  return session.access_token;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

async function uploadInChunks(
  file: File,
  uid: string,
  onChunkDone: (done: number, total: number) => void,
): Promise<string[]> {
  const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const basePath = `${uid}/uploads/${Date.now()}_${safeName}`;
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
  const paths: string[] = [];
  const partType = file.type || 'application/octet-stream';

  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE;
    const end = Math.min(start + CHUNK_SIZE, file.size);
    const part = file.slice(start, end, partType);
    const path = `${basePath}/part_${String(i).padStart(3, '0')}`;

    let uploadError: { message: string } | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { error } = await supabase.storage.from('documents').upload(path, part, {
        upsert: true,
        contentType: partType,
      });
      if (!error) { uploadError = null; break; }
      uploadError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }

    if (uploadError) {
      if (paths.length > 0) {
        try { await supabase.storage.from('documents').remove(paths); } catch { /* ignore */ }
      }
      throw new Error(`Upload failed on part ${i + 1}/${totalChunks}: ${uploadError.message}`);
    }

    paths.push(path);
    onChunkDone(i + 1, totalChunks);
  }

  return paths;
}

export function useChatAttachmentPreflight(userId?: string | null) {
  const { forceRefreshDocuments } = useAppContext();
  const [jobs, setJobs] = useState<ChatAttachmentJob[]>([]);

  const jobsRef = useRef<ChatAttachmentJob[]>(jobs);
  jobsRef.current = jobs;

  const filesRef = useRef<Map<string, File>>(new Map());
  const cancelledRef = useRef<Set<string>>(new Set());
  const resumeInFlightRef = useRef<Set<string>>(new Set());
  const failCountsRef = useRef<Map<string, number>>(new Map());
  const noProgressRef = useRef<Map<string, number>>(new Map());
  const roundCountRef = useRef<Map<string, number>>(new Map());
  const lastSigRef = useRef<Map<string, string>>(new Map());
  const activeRegistrationsRef = useRef<number>(0);
  const registrationQueueRef = useRef<Array<() => void>>([]);
  const restoredForUserRef = useRef<string | null>(null);

  const patchJob = useCallback((id: string, patch: Partial<ChatAttachmentJob>) => {
    setJobs(prev => prev.map(job => {
      if (job.id !== id) return job;
      const next = { ...job, ...patch };
      if (patch.percent !== undefined && patch.stage === undefined) {
        next.percent = Math.max(job.percent, patch.percent);
      }
      return next;
    }));
  }, []);

  const upsertDraft = useCallback((job: ChatAttachmentJob) => {
    if (!job.userId || !job.docId) return;
    const drafts = readDrafts(job.userId).filter(d => d.id !== job.id && d.docId !== job.docId);
    drafts.push({ id: job.id, docId: job.docId, fileName: job.fileName, fileSize: job.fileSize });
    writeDrafts(job.userId, drafts);
  }, []);

  const removeDraft = useCallback((uid: string | null | undefined, jobId: string, docId?: string | null) => {
    if (!uid) return;
    const drafts = readDrafts(uid).filter(d => d.id !== jobId && (!docId || d.docId !== docId));
    writeDrafts(uid, drafts);
  }, []);

  const markReady = useCallback((jobId: string, docId: string) => {
    lastSigRef.current.delete(docId);
    noProgressRef.current.delete(docId);
    failCountsRef.current.delete(docId);
    patchJob(jobId, { stage: 'ready', percent: 100, detail: 'Ready', error: null });
    void forceRefreshDocuments?.();
  }, [patchJob, forceRefreshDocuments]);

  const markFailed = useCallback((jobId: string, error: string, docId?: string | null) => {
    const job = jobsRef.current.find(j => j.id === jobId);
    if (job) removeDraft(job.userId, jobId, docId ?? job.docId);
    patchJob(jobId, { stage: 'failed', error });
  }, [patchJob, removeDraft]);

  const runResumeRound = useCallback(async (job: ChatAttachmentJob) => {
    const docId = job.docId as string;
    if (resumeInFlightRef.current.has(docId)) return;
    resumeInFlightRef.current.add(docId);
    const sigBefore = lastSigRef.current.get(docId) ?? null;
    let roundResult: any = null;

    try {
      const token = await getAccessToken();
      const resp = await fetch(
        `${supabaseUrl}/functions/v1/resume-processing`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ userId: job.userId, documentId: docId }),
        },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const body = await resp.json().catch(() => null);
      roundResult = Array.isArray(body?.documents) ? body.documents[0] : body;
      failCountsRef.current.delete(docId);

      if (roundResult?.status === 'completed' || roundResult?.isComplete === true) {
        markReady(job.id, docId);
        return;
      }
      if (roundResult?.status === 'failed' && roundResult?.canResumeAgain !== true) {
        markFailed(job.id, roundResult?.error || 'Extraction failed', docId);
        return;
      }
    } catch (err: any) {
      const fails = (failCountsRef.current.get(docId) ?? 0) + 1;
      failCountsRef.current.set(docId, fails);
      if (fails >= MAX_RESUME_FAILURES) {
        markFailed(job.id, `Extraction rounds failed: ${err?.message ?? 'unknown error'}`, docId);
        toast.error(`Processing of "${job.fileName}" failed after ${fails} rounds.`);
        return;
      }
    } finally {
      resumeInFlightRef.current.delete(docId);
    }

    if (roundResult && roundResult.skippedBusy !== true) {
      const rounds = (roundCountRef.current.get(docId) ?? 0) + 1;
      roundCountRef.current.set(docId, rounds);
      if (rounds >= MAX_RESUME_ROUNDS) {
        markFailed(job.id, 'Extraction is taking too long — remove and retry.', docId);
        return;
      }
      // A round that comes back with an unchanged cursor and the same error
      // would be re-fired forever — count those and fail instead.
      try {
        const { data: row } = await supabase
          .from('documents')
          .select('processing_status, processing_metadata, processing_error')
          .eq('id', docId)
          .single();
        if (row) {
          const raw: any = row.processing_metadata;
          const m: any = typeof raw === 'string'
            ? (() => { try { return JSON.parse(raw); } catch { return {}; } })()
            : (raw ?? {});
          const sigAfter = `${row.processing_status}|${m?.audio_cursor?.nextPart ?? m?.resume_cursor?.lastPage ?? 0}|${row.processing_error ?? ''}`;
          if (sigAfter === sigBefore) {
            const np = (noProgressRef.current.get(docId) ?? 0) + 1;
            noProgressRef.current.set(docId, np);
            if (np >= MAX_TRANSIENT_ROUNDS) {
              markFailed(job.id, row.processing_error || 'Extraction stalled — no progress', docId);
              toast.error(`Processing of "${job.fileName}" stalled with no progress.`);
            }
          } else {
            noProgressRef.current.delete(docId);
          }
        }
      } catch { /* observation is best effort */ }
    }
  }, [markReady, markFailed]);

  const startRegistration = useCallback(async (jobId: string, file: File, uid: string) => {
    const run = async () => {
      if (!uid || cancelledRef.current.has(jobId)) return;

      try {
        patchJob(jobId, { stage: 'uploading', percent: 2, detail: 'Preparing…', error: null });

        const safeMimeType = file.type ||
          (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
        const payloadFile: any = { name: file.name, mimeType: safeMimeType, size: file.size };

        if (file.size > CHUNK_UPLOAD_THRESHOLD) {
          const chunkPaths = await uploadInChunks(file, uid, (done, total) => {
            patchJob(jobId, {
              stage: 'uploading',
              percent: 5 + Math.round((done / total) * 80),
              detail: `Uploading part ${done}/${total}`,
            });
          });
          if (cancelledRef.current.has(jobId)) return;
          payloadFile.chunkPaths = chunkPaths;
        } else {
          payloadFile.data = await fileToBase64(file);
          if (cancelledRef.current.has(jobId)) return;
          patchJob(jobId, { stage: 'uploading', percent: 60, detail: 'Uploaded' });
        }

        patchJob(jobId, { stage: 'registering', percent: 90, detail: 'Registering…' });
        const token = await getAccessToken();
        const resp = await fetch(`${supabaseUrl}/functions/v1/document-processor`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            userId: uid,
            mode: 'queue',
            files: [payloadFile],
          }),
        });

        if (!resp.ok) {
          const errText = await resp.text().catch(() => '');
          throw new Error(errText ? `Registration failed (${resp.status}): ${errText.slice(0, 200)}` : `Registration failed (${resp.status})`);
        }

        const result = await resp.json().catch(() => null);
        if (cancelledRef.current.has(jobId)) {
          const orphanId = result?.uploadedDocumentIds?.[0] ?? result?.documents?.[0]?.id ?? null;
          if (orphanId) {
            void fetch(`${supabaseUrl}/functions/v1/document-processor`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({ userId: uid, action: 'discard', documentIds: [orphanId] }),
            }).catch(() => { /* ignore */ });
          }
          return;
        }

        const doc = result?.documents?.[0] ?? null;
        const docId: string | null = doc?.id ?? result?.uploadedDocumentIds?.[0] ?? null;
        if (!docId) {
          throw new Error(doc?.processing_error || 'Document was not registered');
        }

        const docStatus = String(doc?.processing_status ?? '');
        if (docStatus === 'completed') {
          markReady(jobId, docId);
          const current = jobsRef.current.find(j => j.id === jobId);
          if (current) upsertDraft({ ...current, docId });
          return;
        }
        if (docStatus === 'failed') {
          markFailed(jobId, doc?.processing_error || 'Processing failed', docId);
          return;
        }

        patchJob(jobId, {
          stage: 'extracting',
          docId,
          percent: Math.max(5, 0),
          detail: 'Starting extraction…',
        });
        const updated = jobsRef.current.find(j => j.id === jobId);
        if (updated) upsertDraft({ ...updated, docId });
      } catch (err: any) {
        if (cancelledRef.current.has(jobId)) return;
        markFailed(jobId, err?.message || 'Failed to attach file');
      }
    };

    // Bounded concurrency: at most UPLOAD_CONCURRENCY registrations at once.
    const pump = () => {
      if (activeRegistrationsRef.current >= UPLOAD_CONCURRENCY) {
        registrationQueueRef.current.push(pump);
        return;
      }
      activeRegistrationsRef.current += 1;
      run().finally(() => {
        activeRegistrationsRef.current -= 1;
        const next = registrationQueueRef.current.shift();
        if (next) next();
      });
    };
    pump();
  }, [patchJob, markReady, markFailed, upsertDraft]);

  const attachFiles = useCallback((uid: string, items: AttachInput[]) => {
    if (!uid || items.length === 0) return;
    const newJobs: ChatAttachmentJob[] = [];
    for (const item of items) {
      filesRef.current.set(item.id, item.file);
      cancelledRef.current.delete(item.id);
      newJobs.push({
        id: item.id,
        fileName: item.file.name,
        fileSize: item.file.size,
        userId: uid,
        stage: 'uploading',
        percent: 0,
        detail: 'Queued…',
        docId: null,
        error: null,
      });
    }
    if (newJobs.length === 0) return;
    setJobs(prev => {
      const existing = new Set(prev.map(j => j.id));
      return [...prev, ...newJobs.filter(j => !existing.has(j.id))];
    });
    // Wait one microtask so jobsRef reflects the new jobs before running.
    setTimeout(() => {
      for (const item of items) {
        startRegistration(item.id, item.file, uid);
      }
    }, 0);
  }, [startRegistration]);

  const discardDoc = useCallback(async (uid: string | null | undefined, docId: string) => {
    if (!uid || !docId) return;
    try {
      const token = await getAccessToken();
      await fetch(`${supabaseUrl}/functions/v1/document-processor`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: uid, action: 'discard', documentIds: [docId] }),
      });
      void forceRefreshDocuments?.();
    } catch { /* best effort */ }
  }, [forceRefreshDocuments]);

  const removeJob = useCallback((id: string) => {
    const job = jobsRef.current.find(j => j.id === id);
    cancelledRef.current.add(id);
    filesRef.current.delete(id);
    if (job) {
      removeDraft(job.userId, id, job.docId);
      if (job.docId) {
        lastSigRef.current.delete(job.docId);
        noProgressRef.current.delete(job.docId);
        failCountsRef.current.delete(job.docId);
        roundCountRef.current.delete(job.docId);
        if (job.stage !== 'ready') {
          void discardDoc(job.userId, job.docId);
        }
      }
    }
    setJobs(prev => prev.filter(j => j.id !== id));
  }, [removeDraft, discardDoc]);

  const retryJob = useCallback((id: string) => {
    const job = jobsRef.current.find(j => j.id === id);
    if (!job) return;
    const file = filesRef.current.get(id);
    cancelledRef.current.delete(id);
    failCountsRef.current.delete(id);
    noProgressRef.current.delete(id);
    if (job.docId) {
      // Already registered — resume extraction from the existing row.
      roundCountRef.current.delete(job.docId);
      lastSigRef.current.delete(job.docId);
      patchJob(id, { stage: 'extracting', percent: 5, detail: 'Retrying extraction…', error: null });
      return;
    }
    if (file) {
      patchJob(id, { stage: 'uploading', percent: 0, detail: 'Retrying…', error: null });
      startRegistration(id, file, job.userId);
    }
  }, [patchJob, startRegistration]);

  const clearJobs = useCallback((ids: string[]) => {
    const idSet = new Set(ids);
    for (const id of ids) {
      const job = jobsRef.current.find(j => j.id === id);
      if (job) removeDraft(job.userId, id, job.docId);
      filesRef.current.delete(id);
      cancelledRef.current.add(id);
      if (job?.docId) {
        lastSigRef.current.delete(job.docId);
        noProgressRef.current.delete(job.docId);
        failCountsRef.current.delete(job.docId);
        roundCountRef.current.delete(job.docId);
      }
    }
    setJobs(prev => prev.filter(j => !idSet.has(j.id)));
  }, [removeDraft]);

  // ── Restore registered drafts for this user (refresh resilience) ───────────
  useEffect(() => {
    if (!userId || restoredForUserRef.current === userId) return;
    restoredForUserRef.current = userId;
    const drafts = readDrafts(userId);
    if (drafts.length === 0) return;
    setJobs(prev => {
      const existingIds = new Set(prev.map(j => j.id));
      const existingDocIds = new Set(prev.map(j => j.docId).filter(Boolean));
      const restored: ChatAttachmentJob[] = drafts
        .filter(d => !existingIds.has(d.id) && !existingDocIds.has(d.docId))
        .map(d => ({
          id: d.id,
          fileName: d.fileName,
          fileSize: d.fileSize,
          userId,
          stage: 'extracting' as const,
          percent: 5,
          detail: 'Resuming…',
          docId: d.docId,
          error: null,
        }));
      return restored.length > 0 ? [...prev, ...restored] : prev;
    });
  }, [userId]);

  // ── Observe AND drive extraction for extracting attachments ────────────────
  const extractingSig = jobs
    .filter(j => j.stage === 'extracting' && j.docId)
    .map(j => j.docId)
    .join(',');

  useEffect(() => {
    if (!extractingSig) return;
    let cancelled = false;

    const tick = async () => {
      const active = jobsRef.current.filter(j => j.stage === 'extracting' && j.docId);
      if (active.length === 0) return;
      const ids = active.map(j => j.docId as string);

      try {
        const { data: rows, error } = await supabase
          .from('documents')
          .select('id, processing_status, processing_metadata, processing_error, updated_at')
          .in('id', ids);
        if (cancelled || error || !rows) return;

        for (const job of active) {
          if (cancelled || cancelledRef.current.has(job.id)) continue;
          const row: any = rows.find((r: any) => r.id === job.docId);
          if (!row) {
            markFailed(job.id, 'Document record not found', job.docId);
            continue;
          }

          const status: string = row.processing_status;
          const rawMeta: any = row.processing_metadata;
          const meta: any = typeof rawMeta === 'string'
            ? (() => { try { return JSON.parse(rawMeta); } catch { return {}; } })()
            : (rawMeta ?? {});

          if (status === 'completed') {
            markReady(job.id, job.docId as string);
            continue;
          }
          if (status === 'failed') {
            markFailed(job.id, row.processing_error || 'Processing failed', job.docId);
            continue;
          }

          // status: processing | partial | pending — render honest server state
          const rc = meta.resume_cursor ?? null;
          const ac = meta.audio_cursor ?? null;
          const round = meta.processing_attempts ?? rc?.windowsProcessed ?? 1;
          const percent = ac && ac.totalParts
            ? Math.max(3, Math.min(99, Math.round((ac.nextPart / ac.totalParts) * 100)))
            : rc && rc.totalPages
              ? Math.max(3, Math.min(99, Math.round((rc.lastPage / rc.totalPages) * 100)))
              : job.percent;
          const chars = typeof meta.contentLength === 'number' && meta.contentLength > 0
            ? ` · ${Math.round(meta.contentLength / 1000)}k chars`
            : '';
          const detail = ac && ac.totalParts
            ? `Transcribing part ${ac.nextPart}/${ac.totalParts}`
            : rc && rc.totalPages
              ? `Extracting pages ${rc.lastPage}/${rc.totalPages}`
              : `Extracting content · round ${round}${chars}`;

          lastSigRef.current.set(
            job.docId as string,
            `${status}|${ac?.nextPart ?? rc?.lastPage ?? 0}|${row.processing_error ?? ''}`,
          );
          patchJob(job.id, { percent, detail });

          const staleProcessing = status === 'processing' &&
            row.updated_at &&
            Date.now() - Date.parse(row.updated_at) > STALE_PROCESSING_MS;
          if (status === 'partial' || status === 'pending' || staleProcessing) {
            void runResumeRound(job);
          }
        }
      } catch { /* network hiccup — next tick retries */ }
    };

    void tick();
    const interval = window.setInterval(() => void tick(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [extractingSig, patchJob, runResumeRound, markReady, markFailed]);

  const jobsById = useMemo(() => {
    const map = new Map<string, ChatAttachmentJob>();
    for (const job of jobs) map.set(job.id, job);
    return map;
  }, [jobs]);

  return {
    jobs,
    jobsById,
    attachFiles,
    removeJob,
    retryJob,
    clearJobs,
  };
}
