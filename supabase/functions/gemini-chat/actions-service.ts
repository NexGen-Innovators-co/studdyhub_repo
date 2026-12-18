// actions-service.ts
import { createClient } from 'npm:@supabase/supabase-js@2.92.0';
import { DB_SCHEMA_DEFINITION } from './db_schema.ts';
import { parseConstraintViolation } from './sanitize.ts';

export type { ConstraintViolation } from './sanitize.ts';

// Tables whose rows belong to exactly one user. Queries on these tables are
// always scoped to the requesting user, even though the service client uses
// the service-role key (which bypasses RLS).
const USER_SCOPED_TABLES = new Set([
    'notes', 'documents', 'document_folders', 'flashcards', 'flashcard_stats',
    'quizzes', 'quiz_attempts', 'schedule_items', 'user_learning_goals',
    'class_recordings', 'ai_podcasts', 'ai_user_memory', 'chat_sessions',
    'chat_messages', 'chat_tutor_states', 'chat_session_memory_stats',
    'user_stats', 'achievements', 'course_enrollments', 'calendar_integrations',
    'kid_roadmap_steps', 'podcast_credit_transactions', 'podcast_credits',
    'podcast_recordings', 'user_education_profiles', 'user_activity_tracking',
    'user_daily_activity', 'user_session_digests'
]);

// Turn a model-style OR/AND group such as
//   { or: [ { subject: { ilike: '%math%' } }, { title: { ilike: '%math%' } } ] }
// into PostgREST logic-tree syntax: "subject.ilike.%math%,title.ilike.%math%".
function buildLogicFilterExpression(raw: any): string | null {
    const formatValue = (v: any): string => {
        const s = String(v ?? '');
        if (/[,()]/.test(s)) return `"${s.replace(/"/g, '\\"')}"`;
        return s;
    };
    if (typeof raw === 'string') return raw.trim() || null;
    if (!Array.isArray(raw)) return null;
    const clauses: string[] = [];
    for (const entry of raw) {
        if (!entry) continue;
        if (typeof entry === 'string') { clauses.push(entry); continue; }
        if (typeof entry !== 'object') continue;
        for (const [col, val] of Object.entries(entry)) {
            if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
                for (const [opRaw, opVal] of Object.entries(val as any)) {
                    const op = opRaw.replace(/^[$_]/, '');
                    if (op === 'in' && Array.isArray(opVal)) {
                        clauses.push(`${col}.in.(${opVal.map(formatValue).join(',')})`);
                    } else if (opVal !== undefined && opVal !== null) {
                        clauses.push(`${col}.${op}.${formatValue(opVal)}`);
                    }
                }
            } else {
                clauses.push(`${col}.eq.${formatValue(val)}`);
            }
        }
    }
    return clauses.length > 0 ? clauses.join(',') : null;
}

export class StuddyHubActionsService {
    supabase: any;
    private userAuthToken: string | null = null;

    constructor(supabaseUrl: string, supabaseKey: string) {
        this.supabase = createClient(supabaseUrl, supabaseKey);
    }

    setUserAuthToken(token: string | null) {
        this.userAuthToken = token;
    }

    private getAuthHeaders(): Record<string, string> {
        if (this.userAuthToken) {
            return { 'Authorization': `Bearer ${this.userAuthToken}` };
        }
        return {};
    }

    // ========== GENERIC DB ACTION EXECUTOR ==========
    async executeDbAction(
        userId: string,
        table: string,
        operation: 'INSERT' | 'UPDATE' | 'DELETE' | 'SELECT',
        data: any = {},
        filters: any = {},
        order: any = null,
        limit: number | null = null
    ): Promise<{ success: boolean; data?: any; error?: string; constraintViolation?: any }> {
        let targetTable = (table || '').trim().toLowerCase();

        // 1. Table Singular/Plural/Alias Normalization
        const TABLE_ALIASES: Record<string, string> = {
            'note': 'notes',
            'document': 'documents',
            'flashcard': 'flashcards',
            'quiz': 'quizzes',
            'schedule': 'schedule_items',
            'schedule_item': 'schedule_items',
            'calendar': 'schedule_items',
            'calendar_event': 'schedule_items',
            'calendar_events': 'schedule_items',
            'recording': 'class_recordings',
            'class_recording': 'class_recordings',
            'lecture': 'class_recordings',
            'podcast': 'ai_podcasts',
            'ai_podcast': 'ai_podcasts',
            'user_memory': 'ai_user_memory',
            'memory': 'ai_user_memory',
            'goal': 'user_learning_goals',
            'goals': 'user_learning_goals',
            'learning_goal': 'user_learning_goals',
            'learning_goals': 'user_learning_goals',
            'user_learning_goal': 'user_learning_goals',
            'chat_session': 'chat_sessions',
            'chat_sessions': 'chat_sessions',
            'conversation': 'chat_sessions',
            'conversations': 'chat_sessions',
            'chat_history': 'chat_sessions',
            'chat': 'chat_sessions',
            'chat_message': 'chat_messages',
            'chat_messages': 'chat_messages'
        };

        if (TABLE_ALIASES[targetTable]) {
            targetTable = TABLE_ALIASES[targetTable];
        }

        // Introspection tables are not reachable through PostgREST (PGRST205).
        if (targetTable.startsWith('information_schema.') || targetTable.startsWith('pg_catalog.')) {
            return { success: false, error: `Table '${targetTable}' cannot be queried via the REST API. Use only tables listed in the provided DB schema.` };
        }

        // 2. Smart Redirection: If 'documents' is requested for saving a note/text summary, redirect to 'notes'
        if (targetTable === 'documents' && data) {
            const documentType = String(data.document_type || data.type || '').toLowerCase();
            const hasFileMeta = Boolean(data.file_url || data.file_name || data.file_size);
            const containsNoteFields = Boolean(data.content || data.content_text || data.category || documentType === 'note');

            if (containsNoteFields && !hasFileMeta) {
                console.log("[ActionsService] Redirecting requested table 'documents' -> 'notes' based on note fields.");
                targetTable = 'notes';
            }
        }

        console.log(`[ActionsService] Executing ${operation} on ${targetTable} (requested: ${table})`);
        // Derive allowed tables from DB_SCHEMA_DEFINITION if possible, fallback to hardcoded list
        let allowedTables: string[] = [];
        try {
            const schemaText = typeof DB_SCHEMA_DEFINITION === 'string' ? DB_SCHEMA_DEFINITION : JSON.stringify(DB_SCHEMA_DEFINITION);
            const regex = /^\s*\d+\.\s*([a-z0-9_]+)/gim;
            const tables = new Set<string>();
            let m: RegExpExecArray | null;
            while ((m = regex.exec(schemaText)) !== null) {
                if (m[1]) tables.add(m[1].trim());
            }
            if (tables.size > 0) allowedTables = Array.from(tables);
        } catch (e) {
            // ignore and fallback
        }

        // Helper to recursively replace "auth.uid" with actual userId
        const replaceAuthUid = (obj: any): any => {
            if (typeof obj === 'string') {
                const lower = obj.toLowerCase();
                if (lower === 'auth.uid' || lower === 'auth.uid()' || lower === 'user_id') {
                    return userId;
                }
                return obj;
            }
            if (Array.isArray(obj)) {
                return obj.map(replaceAuthUid);
            }
            if (typeof obj === 'object' && obj !== null) {
                const newObj: any = {};
                for (const key in obj) {
                    newObj[key] = replaceAuthUid(obj[key]);
                }
                return newObj;
            }
            return obj;
        };
        
        // Normalize recurrence days arrays and other scheduling-specific fields
        const normalizeRecurrenceDays = (days: any): number[] | null => {
            if (!days) return null;
            if (!Array.isArray(days)) return null;

            const map: Record<string, number> = {
                sunday: 0,
                monday: 1,
                tuesday: 2,
                wednesday: 3,
                thursday: 4,
                friday: 5,
                saturday: 6
            };

            const normalized: number[] = [];
            for (const d of days) {
                if (d == null) continue;
                if (typeof d === 'number' && Number.isInteger(d)) {
                    normalized.push(d);
                    continue;
                }
                const s = String(d).trim().toLowerCase();
                if (map.hasOwnProperty(s)) {
                    normalized.push(map[s]);
                    continue;
                }
                const short = s.slice(0, 3);
                for (const [k, v] of Object.entries(map)) {
                    if (k.slice(0, 3) === short) {
                        normalized.push(v);
                        break;
                    }
                }
                const n = parseInt(s, 10);
                if (!Number.isNaN(n)) normalized.push(n);
            }
            return normalized.length ? normalized : null;
        };

        const sanitizeForTable = (tbl: string, obj: any): any => {
            if (obj == null) return obj;
            if (typeof obj === 'string' || typeof obj === 'number' || typeof obj === 'boolean') return obj;
            if (Array.isArray(obj)) return obj.map((v) => sanitizeForTable(tbl, v));
            if (typeof obj === 'object') {
                const out: any = {};
                for (const key of Object.keys(obj)) {
                    const val = obj[key];
                    if (key === 'recurrence_days') {
                        out[key] = normalizeRecurrenceDays(val);
                        continue;
                    }
                    out[key] = sanitizeForTable(tbl, val);
                }
                return out;
            }
            return obj;
        };

        const replacedData = replaceAuthUid(data);
        const replacedFilters = replaceAuthUid(filters);

        const cleanData = sanitizeForTable(targetTable, replacedData);
        let cleanFilters = sanitizeForTable(targetTable, replacedFilters);

        const isUserScopedTable = USER_SCOPED_TABLES.has(targetTable);
        const withUserScope = (filtersObj: any) => {
            if (!isUserScopedTable) return filtersObj;
            return { ...(filtersObj || {}), user_id: userId };
        };

        // Resolve runtime placeholder tokens (e.g. date.today_start) into
        // concrete ISO timestamps so Postgres receives valid values.
        const resolveDatePlaceholders = (val: any): any => {
            const now = new Date();
            const y = now.getUTCFullYear();
            const mo = now.getUTCMonth();
            const d = now.getUTCDate();

            const isoStartToday = new Date(Date.UTC(y, mo, d, 0, 0, 0)).toISOString();
            const isoEndToday = new Date(Date.UTC(y, mo, d, 23, 59, 59, 999)).toISOString();

            const walk = (x: any): any => {
                if (x == null) return x;
                if (typeof x === 'string') {
                    if (x === 'date.today_start') return isoStartToday;
                    if (x === 'date.today_end') return isoEndToday;
                    if (x === 'date.today') return isoStartToday;
                    return x;
                }
                if (Array.isArray(x)) return x.map(walk);
                if (typeof x === 'object') {
                    const out: any = {};
                    for (const k of Object.keys(x)) out[k] = walk(x[k]);
                    return out;
                }
                return x;
            };

            try {
                return walk(val);
            } catch (e) {
                console.warn('[ActionsService] Failed resolving date placeholders', e);
                return val;
            }
        };

        cleanFilters = resolveDatePlaceholders(cleanFilters);

        const applyFiltersToQuery = (q: any, filtersObj: any) => {
            if (!filtersObj || typeof filtersObj !== 'object') {
                console.log('[applyFiltersToQuery] No filters to apply or invalid filtersObj:', filtersObj);
                return q;
            }

            const RESERVED_QUERY_KEYS = new Set(['select', 'order', 'orderBy', 'order_by', 'limit', 'offset', 'columns']);

            for (const fk of Object.keys(filtersObj)) {
                const fv = filtersObj[fk];
                if (RESERVED_QUERY_KEYS.has(fk)) {
                    console.log(`[applyFiltersToQuery] Skipping reserved query control key '${fk}'`);
                    continue;
                }

                if (fk === 'or' || fk === 'and') {
                    const expression = buildLogicFilterExpression(fv);
                    if (expression && typeof q[fk] === 'function') {
                        try { q[fk](expression); }
                        catch (e) { console.warn(`[applyFiltersToQuery] ${fk} group failed`, { e }); }
                    } else {
                        console.warn(`[applyFiltersToQuery] Unsupported ${fk} filter shape; skipping.`, fv);
                    }
                    continue;
                }

                try {
                    console.log('[applyFiltersToQuery] Processing filter', { key: fk, value: fv, qType: typeof q });
                } catch (e) {
                    // ignore logging failures
                }

                const isBuilder = (obj: any) => obj && obj.url && typeof obj.fetch === 'function';
                if (!isBuilder(q)) {
                    console.error('[applyFiltersToQuery][CRITICAL] q does not match expected PostgrestQueryBuilder shape. Skipping filter application.', { fk, fv, q });
                    return q;
                }

                if (fv && typeof fv === 'object' && !Array.isArray(fv)) {
                    const ops: Record<string, any> = {};
                    for (const k of Object.keys(fv)) {
                        const nk = k.startsWith('$') ? k.slice(1) : (k.startsWith('_') ? k.slice(1) : k);
                        ops[nk] = fv[k];
                    }

                    try { if (ops.gte !== undefined && typeof q.gte === 'function') q.gte(fk, ops.gte); } catch (e) { console.warn('[applyFiltersToQuery] gte failed', { fk, e }); }
                    try { if (ops.lte !== undefined && typeof q.lte === 'function') q.lte(fk, ops.lte); } catch (e) { console.warn('[applyFiltersToQuery] lte failed', { fk, e }); }
                    try { if (ops.gt !== undefined && typeof q.gt === 'function') q.gt(fk, ops.gt); } catch (e) { console.warn('[applyFiltersToQuery] gt failed', { fk, e }); }
                    try { if (ops.lt !== undefined && typeof q.lt === 'function') q.lt(fk, ops.lt); } catch (e) { console.warn('[applyFiltersToQuery] lt failed', { fk, e }); }
                    try { if (ops.in !== undefined && Array.isArray(ops.in) && typeof q.in === 'function') q.in(fk, ops.in); } catch (e) { console.warn('[applyFiltersToQuery] in failed', { fk, e }); }
                    if (ops.contains !== undefined) {
                        try {
                            if (typeof q.contains === 'function') q.contains(fk, ops.contains);
                            else if (typeof q.eq === 'function') q.eq(fk, ops.contains);
                        } catch (e) { console.warn('[applyFiltersToQuery] contains/eq fallback failed', { fk, e }); }
                    }
                    try { if (ops.ilike !== undefined && typeof q.ilike === 'function') q.ilike(fk, ops.ilike); } catch (e) { console.warn('[applyFiltersToQuery] ilike failed', { fk, e }); }
                    try { if (ops.neq !== undefined && typeof q.neq === 'function') q.neq(fk, ops.neq); } catch (e) { console.warn('[applyFiltersToQuery] neq failed', { fk, e }); }

                    const recognized = ['gte','lte','gt','lt','in','contains','ilike','neq'];
                    const hasRecognized = Object.keys(ops).some(k => recognized.includes(k));
                    if (!hasRecognized) {
                        try {
                            if (typeof q.eq === 'function') q.eq(fk, fv);
                            else console.warn('[applyFiltersToQuery] No eq function available for fallback equality', { fk });
                        } catch (e) { console.warn('[applyFiltersToQuery] eq fallback failed', { fk, e }); }
                    }
                } else if (Array.isArray(fv)) {
                    try {
                        if (typeof q.contains === 'function') q.contains(fk, fv);
                        else if (typeof q.eq === 'function') q.eq(fk, fv);
                        else console.warn('[applyFiltersToQuery] Neither contains nor eq available for array filter', { fk });
                    } catch (e) {
                        console.log('[applyFiltersToQuery] array filter application failed', { fk, fv, err: String(e) });
                    }
                } else {
                    try {
                        if (typeof q.eq === 'function') q.eq(fk, fv);
                        else console.warn('[applyFiltersToQuery] eq function not available for simple equality', { fk });
                    } catch (e) {
                        console.warn('[applyFiltersToQuery] simple equality application failed', { fk, e });
                    }
                }
            }
            return q;
        };
 

        try {
            if (operation === 'INSERT') {
                if (isUserScopedTable || !cleanData.user_id) {
                    cleanData.user_id = userId;
                }

                let insertPayload = cleanData;
                if (targetTable === 'notes') {
                    const rawContent = cleanData.content || cleanData.content_text || cleanData.content_extracted || cleanData.text || cleanData.body || '';
                    const rawTitle = cleanData.title || 'Untitled Note';
                    const rawCategory = cleanData.category || 'General';
                    const rawTags = Array.isArray(cleanData.tags) ? cleanData.tags : (cleanData.tags ? [cleanData.tags] : []);
                    insertPayload = {
                        user_id: userId,
                        title: rawTitle,
                        content: rawContent,
                        category: rawCategory,
                        tags: rawTags,
                        ai_summary: cleanData.ai_summary || null
                    };
                } else if (targetTable === 'documents') {
                    if (!cleanData.content_extracted && cleanData.content) {
                        cleanData.content_extracted = cleanData.content;
                        delete cleanData.content;
                    }
                    const rawFileUrl = String(cleanData.file_url || '');
                    const looksLikeRealUrl = /^https?:\/\//i.test(rawFileUrl) || /^[0-9a-fA-F-]{36}\//.test(rawFileUrl) || /^\w+\//.test(rawFileUrl);
                    if (cleanData.content_extracted && rawFileUrl && rawFileUrl !== 'internal_text_document' && !looksLikeRealUrl) {
                        try {
                            const safeName = String(cleanData.file_name || 'inline.txt').replace(/[^\w.\- ]/g, '_');
                            const path = `${userId}/${Date.now()}_${safeName}`;
                            const { error: upErr } = await this.supabase.storage.from('documents').upload(
                                path,
                                new Blob([cleanData.content_extracted], { type: 'text/plain' }),
                                { contentType: 'text/plain', upsert: true }
                            );
                            if (!upErr) {
                                cleanData.file_url = path;
                                console.log('[ActionsService] P4-1: uploaded inline text to storage:', path);
                            } else {
                                console.warn('[ActionsService] P4-1: storage upload failed, keeping placeholder:', upErr.message);
                            }
                        } catch (upEx) {
                            console.warn('[ActionsService] P4-1: storage upload exception (non-fatal):', String(upEx));
                        }
                    }
                }

                if (targetTable === 'social_posts') {
                    try {
                        console.log('[ActionsService] Routing social_posts creation to create-social-post function');
                        const invokeRes = await this.supabase.functions.invoke('create-social-post', {
                            headers: this.getAuthHeaders(),
                            body: insertPayload
                        });

                        if (invokeRes && invokeRes.data) {
                            return { success: true, data: invokeRes.data };
                        }

                        if (invokeRes && invokeRes.error) {
                            throw invokeRes.error;
                        }

                        return { success: false, error: 'create-social-post returned no data' };
                    } catch (err: any) {
                        console.error('[ActionsService] Error invoking create-social-post function:', err);
                        return { success: false, error: err?.message || String(err) };
                    }
                }

                const { data: result, error } = await this.supabase
                    .from(targetTable)
                    .insert(insertPayload)
                    .select();
                if (error) throw error;
                return { success: true, data: result };

            } else if (operation === 'UPDATE') {
                if (Object.keys(cleanFilters).length === 0) {
                    return { success: false, error: 'UPDATE operation requires filters (e.g. { id: ... })' };
                }

                if (targetTable === 'schedule_items' && cleanFilters.title && !cleanFilters.id) {
                    try {
                        const origTitle = String(cleanFilters.title || '');
                        const titleVal = origTitle.trim();
                        console.log('[ActionsService] Resolving schedule_items title to id for update:', titleVal);

                        let findRes = await this.supabase
                            .from('schedule_items')
                            .select('id')
                            .eq('user_id', userId)
                            .eq('title', titleVal)
                            .limit(1)
                            .single();

                        if (findRes.error || !findRes.data) {
                            findRes = await this.supabase
                                .from('schedule_items')
                                .select('id')
                                .eq('user_id', userId)
                                .ilike('title', titleVal)
                                .limit(1)
                                .single();
                        }

                        if (findRes.error || !findRes.data) {
                            findRes = await this.supabase
                                .from('schedule_items')
                                .select('id')
                                .eq('user_id', userId)
                                .ilike('title', `%${titleVal}%`)
                                .limit(1)
                                .single();
                        }

                        if (findRes.error || !findRes.data) {
                            const normalized = titleVal.replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
                            if (normalized && normalized !== titleVal) {
                                findRes = await this.supabase
                                    .from('schedule_items')
                                    .select('id, title')
                                    .eq('user_id', userId)
                                    .ilike('title', `%${normalized}%`)
                                    .limit(1)
                                    .single();
                            }
                        }

                        if (!findRes.error && findRes.data && (findRes.data as any).id) {
                            cleanFilters = { id: (findRes.data as any).id };
                            console.log('[ActionsService] Resolved schedule_items title to id for update');
                        } else {
                            try {
                                const { data: candidates } = await this.supabase
                                    .from('schedule_items')
                                    .select('id,title')
                                    .eq('user_id', userId)
                                    .ilike('title', `%${titleVal}%`)
                                    .limit(5);
                                console.log('[ActionsService] Could not resolve title to schedule_items id; candidates:', candidates || []);
                            } catch (e) {
                                console.log('[ActionsService] Could not resolve title and candidate lookup failed');
                            }
                        }
                    } catch (err) {
                        console.warn('[ActionsService] Error resolving schedule_items title to id:', err);
                    }
                }

                // ── Notes title-to-ID resolution (mirrors schedule_items) ──
                // The planner often sends `filters: { title: "..." }` for notes UPDATE.
                // Without resolving the title to an id, `applyFiltersToQuery` applies an
                // exact `eq('title', ...)` filter that silently matches 0 rows when the
                // title has slight case/whitespace differences — the UPDATE succeeds with
                // an empty result array and the AI falsely reports success.
                if (targetTable === 'notes' && cleanFilters.title && !cleanFilters.id) {
                    try {
                        const origTitle = String(cleanFilters.title || '');
                        const titleVal = origTitle.trim();
                        console.log('[ActionsService] Resolving notes title to id for update:', titleVal);

                        let findRes = await this.supabase
                            .from('notes')
                            .select('id')
                            .eq('user_id', userId)
                            .eq('title', titleVal)
                            .limit(1)
                            .single();

                        if (findRes.error || !findRes.data) {
                            findRes = await this.supabase
                                .from('notes')
                                .select('id')
                                .eq('user_id', userId)
                                .ilike('title', titleVal)
                                .limit(1)
                                .single();
                        }

                        if (findRes.error || !findRes.data) {
                            // Partial match: "Genetics" matches "Genetics Notes 2024"
                            findRes = await this.supabase
                                .from('notes')
                                .select('id')
                                .eq('user_id', userId)
                                .ilike('title', `%${titleVal}%`)
                                .limit(1)
                                .single();
                        }

                        if (!findRes.error && findRes.data && (findRes.data as any).id) {
                            cleanFilters = { id: (findRes.data as any).id };
                            console.log('[ActionsService] Resolved notes title to id for update:', (findRes.data as any).id);
                        } else {
                            console.warn('[ActionsService] Could not resolve notes title to id:', titleVal);
                        }
                    } catch (err) {
                        console.warn('[ActionsService] Error resolving notes title to id:', err);
                    }
                }

                // Always stamp updated_at on UPDATE so clients can detect changes.
                if (targetTable === 'notes') {
                    cleanData.updated_at = new Date().toISOString();
                }
                console.log('[ActionsService] UPDATE payload:', JSON.stringify({ table: targetTable, dataKeys: Object.keys(cleanData), hasContent: 'content' in cleanData, contentLength: (cleanData.content || '').length, filters: cleanFilters }));
                let query: any = this.supabase.from(targetTable).update(cleanData);
                query = applyFiltersToQuery(query, withUserScope(cleanFilters));
                const { data: result, error } = await query.select();
                if (error) throw error;

                // Validate that the UPDATE actually affected at least 1 row.
                // PostgREST returns an empty array when the filter matched nothing,
                // which looks like success to the caller but means nothing was written.
                if (Array.isArray(result) && result.length === 0) {
                    console.warn(`[ActionsService] UPDATE ${targetTable} matched 0 rows — no content was changed. Filters:`, cleanFilters);
                    return { success: false, error: `No matching ${targetTable} found to update. The title or filter may not match any existing record.` };
                }
                return { success: true, data: result };

            } else if (operation === 'DELETE') {
            if (Object.keys(cleanFilters).length === 0) {
                return { success: false, error: 'DELETE operation requires filters' };
            }

            let query = this.supabase.from(targetTable).delete();
            query = applyFiltersToQuery(query, withUserScope(cleanFilters));
            
            const { error } = await query;
            if (error) throw error;
            return { success: true, data: { status: 'deleted' } };
        } else if (operation === 'SELECT') {
                const HEAVY_COLUMNS: Record<string, string[]> = {
                    notes: ['content'],
                    documents: ['content_extracted'],
                    chat_messages: ['content', 'conversation_context'],
                };
                const MAX_SELECT_LIMIT = 50;
                const effectiveLimit = Math.min(
                    (limit !== null && limit !== undefined) ? Number(limit) : 10,
                    MAX_SELECT_LIMIT
                );
                const isListing = effectiveLimit > 1;
                const heavyCols = HEAVY_COLUMNS[targetTable] || [];

                const selectCols = '*';
                if (isListing && heavyCols.length > 0) {
                    console.log(`[ActionsService] Listing mode for '${targetTable}': will strip [${heavyCols.join(', ')}] from results`);
                }

                let query = this.supabase.from(targetTable).select(selectCols);
                query = applyFiltersToQuery(query, withUserScope(cleanFilters));
                
                if (order) {
                    let column = '';
                    let ascending = true;

                    if (typeof order === 'string') {
                      let normalized = order.trim();
                      if (normalized.includes(' ')) {
                        const parts = normalized.split(/\s+/);
                        if (parts.length === 2) {
                          const [col, dir] = parts;
                          if (dir.toLowerCase() === 'desc' || dir.toLowerCase() === 'asc') {
                            normalized = `${col}.${dir.toLowerCase()}`;
                          }
                        }
                      }
                      if (normalized.includes('.')) {
                        const [col, dir] = normalized.split('.');
                        column = col;
                        ascending = dir.toLowerCase() !== 'desc';
                      } else {
                        column = normalized;
                        ascending = true;
                      }
                    } else if (typeof order === 'object' && (order.column || order.field)) {
                        column = order.column || order.field;
                        ascending = order.direction !== 'desc';
                    }

                    if (column) {
                        console.log(`[ActionsService] Ordering by ${column} (${ascending ? 'asc' : 'desc'})`);
                        if (query && typeof query.order === 'function') {
                            try { query.order(column, { ascending }); } catch (e) { console.error('[ActionsService] order call failed', e); }
                        } else {
                            console.error('[ActionsService] query.order is not a function; skipping ordering. Logging query for debugging.', { table, operation, order, query });
                        }
                    }
                }
                
                if (!Number.isNaN(effectiveLimit) && effectiveLimit > 0) {
                    if (query && typeof query.limit === 'function') {
                        try { query.limit(effectiveLimit); } catch (e) { console.error('[ActionsService] limit call failed', e); }
                    }
                } else {
                    if (query && typeof query.limit === 'function') try { query.limit(10); } catch (e) {}
                }

                try {
                    const execRes: any = await query;
                    let result = execRes.data;
                    const selectError = execRes.error;
                    if (selectError) throw selectError;

                    if (isListing && heavyCols.length > 0 && Array.isArray(result)) {
                        result = result.map((row: any) => {
                            const slim = { ...row };
                            for (const col of heavyCols) {
                                if (slim[col] && typeof slim[col] === 'string') {
                                    slim[col] = slim[col].substring(0, 150) + (slim[col].length > 150 ? `... [${slim[col].length} chars total]` : '');
                                }
                            }
                            return slim;
                        });
                    }

                    let totalCount: number | null = null;

                    if (Array.isArray(result) && result.length === 0) {
                        const TEXT_FILTER_KEYS = ['title', 'name', 'goal_text', 'subject'];
                        const retryKey = TEXT_FILTER_KEYS.find(k => typeof cleanFilters[k] === 'string' && String(cleanFilters[k]).trim().length > 0);
                        if (retryKey) {
                            const rawVal = String(cleanFilters[retryKey]);
                            const normalized = rawVal.replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
                            if (normalized.length > 0) {
                                const retryFilters: any = { ...cleanFilters };
                                delete retryFilters[retryKey];
                                retryFilters[retryKey] = { ilike: `%${normalized}%` };
                                try {
                                    const retryRes = await this.executeDbAction(userId, targetTable, 'SELECT', {}, retryFilters, order, limit);
                                    if (retryRes.success && Array.isArray(retryRes.data) && retryRes.data.length > 0) {
                                        result = retryRes.data;
                                        console.log(`[ActionsService] B5 retry: exact '${retryKey}' returned 0 rows; ilike partial match found ${result.length}.`);
                                    }
                                } catch (e) {
                                    console.warn('[ActionsService] B5 ilike retry failed (non-fatal)', e);
                                }
                            }
                        }
                    }

                    if (Array.isArray(result) && result.length >= effectiveLimit) {
                        try {
                            let countQuery = this.supabase.from(targetTable).select('*', { count: 'exact', head: true });
                            countQuery = applyFiltersToQuery(countQuery, withUserScope(cleanFilters));
                            const countRes: any = await countQuery;
                            if (countRes.count !== null && countRes.count !== undefined) {
                                totalCount = countRes.count;
                                console.log(`[ActionsService] Total matching rows for ${targetTable}: ${totalCount} (returned ${result.length})`);
                            }
                        } catch (countErr) {
                            console.warn('[ActionsService] Count query failed (non-fatal):', countErr);
                        }
                    }

                    const response: any = { success: true, data: result };
                    if (totalCount !== null && totalCount > effectiveLimit) {
                        response.total_count = totalCount;
                        response.showing = effectiveLimit;
                        response.note = `Showing ${effectiveLimit} of ${totalCount} total records. Ask the user if they want to see more.`;
                    }
                    return response;
                } catch (e) {
                    console.error('[ActionsService] Error during SELECT execution after building query:', e, { table, operation, filters: cleanFilters, order, limit, query });
                    throw e;
                }
            }

            return { success: false, error: `Unsupported operation: ${operation}` };

        } catch (error: any) {
            console.error(`[ActionsService] Error executing ${operation}:`, error);
            const msg = String(error?.message || error || '');
            const constraintViolation = parseConstraintViolation(msg);
            if (constraintViolation) {
                return { success: false, error: msg, constraintViolation };
            }
            return { success: false, error: msg };
        }
    }

    // ========== HELPER METHODS ==========
    private async getNoteIdByTitle(userId: string, noteTitle: string): Promise<string | null> {
        try {
            const { data: note, error } = await this.supabase
                .from('notes')
                .select('id')
                .eq('user_id', userId)
                .eq('title', noteTitle)
                .single();

            if (error || !note) {
                const { data: notes } = await this.supabase
                    .from('notes')
                    .select('id')
                    .eq('user_id', userId)
                    .ilike('title', `%${noteTitle}%`)
                    .limit(1);

                return notes?.[0]?.id || null;
            }
            return note.id;
        } catch (error) {
            console.error('[ActionService] Error finding note:', error);
            return null;
        }
    }

    private async getDocumentIdByTitle(userId: string, documentTitle: string): Promise<string | null> {
        try {
            const { data: document, error } = await this.supabase
                .from('documents')
                .select('id')
                .eq('user_id', userId)
                .eq('title', documentTitle)
                .single();

            if (error || !document) {
                const { data: documents } = await this.supabase
                    .from('documents')
                    .select('id')
                    .eq('user_id', userId)
                    .ilike('title', `%${documentTitle}%`)
                    .limit(1);

                return documents?.[0]?.id || null;
            }
            return document.id;
        } catch (error) {
            console.error('[ActionService] Error finding document:', error);
            return null;
        }
    }

    private async getFolderIdByName(userId: string, folderName: string): Promise<string | null> {
        try {
            const { data: folder, error } = await this.supabase
                .from('document_folders')
                .select('id')
                .eq('user_id', userId)
                .eq('name', folderName)
                .single();

            if (error || !folder) {
                const { data: folders } = await this.supabase
                    .from('document_folders')
                    .select('id')
                    .eq('user_id', userId)
                    .ilike('name', `%${folderName}%`)
                    .limit(1);

                return folders?.[0]?.id || null;
            }
            return folder.id;
        } catch (error) {
            console.error('[ActionService] Error finding folder:', error);
            return null;
        }
    }

    private async getQuizIdByTitle(userId: string, quizTitle: string): Promise<string | null> {
        try {
            const { data: quiz, error } = await this.supabase
                .from('quizzes')
                .select('id')
                .eq('user_id', userId)
                .eq('title', quizTitle)
                .single();

            if (error || !quiz) {
                const { data: quizzes } = await this.supabase
                    .from('quizzes')
                    .select('id')
                    .eq('user_id', userId)
                    .ilike('title', `%${quizTitle}%`)
                    .limit(1);

                return quizzes?.[0]?.id || null;
            }
            return quiz.id;
        } catch (error) {
            console.error('[ActionService] Error finding quiz:', error);
            return null;
        }
    }

    private async getLearningGoalByText(userId: string, goalText: string): Promise<any | null> {
        try {
            const { data: goal, error } = await this.supabase
                .from('user_learning_goals')
                .select('*')
                .eq('user_id', userId)
                .eq('goal_text', goalText)
                .single();

            if (error || !goal) {
                const { data: goals } = await this.supabase
                    .from('user_learning_goals')
                    .select('*')
                    .eq('user_id', userId)
                    .ilike('goal_text', `%${goalText}%`)
                    .limit(1);

                return goals?.[0] || null;
            }
            return goal;
        } catch (error) {
            console.error('[ActionService] Error finding learning goal:', error);
            return null;
        }
    }

    private async getScheduleItemByTitle(userId: string, itemTitle: string): Promise<any | null> {
        try {
            const { data: item, error } = await this.supabase
                .from('schedule_items')
                .select('*')
                .eq('user_id', userId)
                .eq('title', itemTitle)
                .single();

            if (error || !item) {
                const { data: items } = await this.supabase
                    .from('schedule_items')
                    .select('*')
                    .eq('user_id', userId)
                    .ilike('title', `%${itemTitle}%`)
                    .limit(1);

                return items?.[0] || null;
            }
            return item;
        } catch (error) {
            console.error('[ActionService] Error finding schedule item:', error);
            return null;
        }
    }

    // ========== NOTE OPERATIONS ==========
    async generateImage(userId: string, prompt: string) {
        try {
            console.log(`[ActionService] Generating image for prompt: "${prompt}"`);

            const { data, error } = await this.supabase.functions.invoke('generate-image-from-text', {
                headers: this.getAuthHeaders(),
                body: {
                    description: prompt,
                    userId: userId
                }
            });

            if (error) {
                console.error('[ActionService] Error generating image:', error);
                return { success: false, error: `Image generation failed: ${error.message || 'Unknown error'}` };
            }

            if (!data || !data.imageUrl) {
                console.error('[ActionService] No image URL in response:', data);
                return { success: false, error: 'No image was generated' };
            }

            return {
                success: true,
                imageUrl: data.imageUrl,
                message: `🎨 Generated image for: "${prompt}"`,
                prompt: prompt
            };
        } catch (error: any) {
            console.error('[ActionService] Exception generating image:', error);
            return { success: false, error: `Failed to generate image: ${error.message}` };
        }
    }

    async createNote(userId: string, noteData: {
        title: string;
        content?: string;
        category?: 'general' | 'math' | 'science' | 'history' | 'language' | 'other';
        tags?: string[];
        document_id?: string;
    }) {
        try {
            const { data, error } = await this.supabase
                .from('notes')
                .insert({
                    user_id: userId,
                    title: noteData.title || 'Untitled Note',
                    content: noteData.content || '',
                    category: noteData.category || 'general',
                    tags: noteData.tags || [],
                    document_id: noteData.document_id || null,
                    ai_summary: noteData.content ? this.generateAISummary(noteData.content) : '',
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
                .select('id, title, category, tags, content, created_at')
                .single();

            if (error) {
                console.error('[ActionService] Error creating note:', error);
                return { success: false, error: error.message };
            }

            console.log(`[ActionService] Created note: "${data.title}" for user ${userId}`);
            return {
                success: true,
                note: data,
                message: `✅ Created note: "${data.title}" in ${data.category} category`,
                xp_reward: 10
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating note:', error);
            return { success: false, error: 'Failed to create note' };
        }
    }

    async updateNote(userId: string, noteTitle: string, updates: {
        title?: string;
        content?: string;
        category?: string;
        tags?: string[];
    }) {
        try {
            const noteId = await this.getNoteIdByTitle(userId, noteTitle);
            if (!noteId) {
                return { success: false, error: `Note "${noteTitle}" not found` };
            }

            const { data, error } = await this.supabase
                .from('notes')
                .update({
                    ...updates,
                    updated_at: new Date().toISOString()
                })
                .eq('id', noteId)
                .eq('user_id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error updating note:', error);
                return { success: false, error: error.message };
            }

            if (!data) {
                return { success: false, error: `Note "${noteTitle}" not found or no changes applied` };
            }

            return { success: true, note: data, message: `✏️ Updated note: "${data.title}"` };
        } catch (error: any) {
            console.error('[ActionService] Exception updating note:', error);
            return { success: false, error: 'Failed to update note' };
        }
    }

    async deleteNote(userId: string, noteTitle: string) {
        try {
            const noteId = await this.getNoteIdByTitle(userId, noteTitle);
            if (!noteId) {
                return { success: false, error: `Note "${noteTitle}" not found` };
            }

            const { error } = await this.supabase
                .from('notes')
                .delete()
                .eq('id', noteId)
                .eq('user_id', userId);

            if (error) {
                console.error('[ActionService] Error deleting note:', error);
                return { success: false, error: error.message };
            }

            return { success: true, message: `🗑️ Deleted note: "${noteTitle}"`, xp_reward: 5 };
        } catch (error: any) {
            console.error('[ActionService] Exception deleting note:', error);
            return { success: false, error: 'Failed to delete note' };
        }
    }

    async linkDocumentToNote(userId: string, noteTitle: string, documentTitle: string) {
        try {
            const noteId = await this.getNoteIdByTitle(userId, noteTitle);
            const documentId = await this.getDocumentIdByTitle(userId, documentTitle);

            if (!noteId) return { success: false, error: `Note "${noteTitle}" not found` };
            if (!documentId) return { success: false, error: `Document "${documentTitle}" not found` };

            const { data, error } = await this.supabase
                .from('notes')
                .update({
                    document_id: documentId,
                    updated_at: new Date().toISOString()
                })
                .eq('id', noteId)
                .eq('user_id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error linking document:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                message: `📎 Linked "${documentTitle}" to note: "${noteTitle}"`,
                xp_reward: 5
            };
        } catch (error: any) {
            console.error('[ActionService] Exception linking document:', error);
            return { success: false, error: 'Failed to link document' };
        }
    }

    // ========== DOCUMENT FOLDER OPERATIONS ==========
    async createDocumentFolder(userId: string, folderData: {
        name: string;
        description?: string;
        color?: string;
        parent_folder_name?: string;
    }) {
        try {
            let parentFolderId = null;
            if (folderData.parent_folder_name) {
                parentFolderId = await this.getFolderIdByName(userId, folderData.parent_folder_name);
            }

            const { data, error } = await this.supabase
                .from('document_folders')
                .insert({
                    user_id: userId,
                    name: folderData.name,
                    description: folderData.description || '',
                    color: folderData.color || '#3B82F6',
                    parent_folder_id: parentFolderId,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating folder:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                folder: data,
                message: `📁 Created folder: "${data.name}"`,
                xp_reward: 15
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating folder:', error);
            return { success: false, error: 'Failed to create folder' };
        }
    }

    async addDocumentToFolder(userId: string, documentTitle: string, folderName: string) {
        try {
            const documentId = await this.getDocumentIdByTitle(userId, documentTitle);
            const folderId = await this.getFolderIdByName(userId, folderName);

            if (!documentId) return { success: false, error: `Document "${documentTitle}" not found` };
            if (!folderId) return { success: false, error: `Folder "${folderName}" not found` };

            const { data: document } = await this.supabase
                .from('documents')
                .select('folder_ids, title')
                .eq('id', documentId)
                .eq('user_id', userId)
                .single();

            if (!document) {
                return { success: false, error: 'Document not found' };
            }

            const currentFolders = document.folder_ids || [];
            const updatedFolders = [...new Set([...currentFolders, folderId])];

            const { error } = await this.supabase
                .from('documents')
                .update({
                    folder_ids: updatedFolders,
                    updated_at: new Date().toISOString()
                })
                .eq('id', documentId)
                .eq('user_id', userId);

            if (error) {
                console.error('[ActionService] Error adding document to folder:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                message: `📄 Added "${document.title}" to folder "${folderName}"`,
                xp_reward: 5
            };
        } catch (error: any) {
            console.error('[ActionService] Exception adding document to folder:', error);
            return { success: false, error: 'Failed to add document to folder' };
        }
    }

    // ========== SCHEDULE OPERATIONS ==========
    async createScheduleItem(userId: string, scheduleData: {
        title: string;
        subject: string;
        type: 'class' | 'study' | 'assignment' | 'exam' | 'other';
        start_time: string;
        end_time: string;
        description?: string;
        location?: string;
        color?: string;
        is_recurring?: boolean;
        recurrence_pattern?: string;
        recurrence_days?: number[];
        recurrence_end_date?: string;
        recurrence_interval?: number;
    }) {
        try {
            const normalizeRecurrenceDays = (days: any): number[] | null => {
                if (!days) return null;
                if (!Array.isArray(days)) return null;

                const map: Record<string, number> = {
                    sunday: 0,
                    monday: 1,
                    tuesday: 2,
                    wednesday: 3,
                    thursday: 4,
                    friday: 5,
                    saturday: 6
                };

                const normalized: number[] = [];
                for (const d of days) {
                    if (d == null) continue;
                    if (typeof d === 'number' && Number.isInteger(d)) {
                        normalized.push(d);
                        continue;
                    }
                    const s = String(d).trim().toLowerCase();
                    if (map.hasOwnProperty(s)) {
                        normalized.push(map[s]);
                        continue;
                    }
                    const short = s.slice(0, 3);
                    for (const [k, v] of Object.entries(map)) {
                        if (k.slice(0, 3) === short) {
                            normalized.push(v);
                            break;
                        }
                    }
                    const n = parseInt(s, 10);
                    if (!Number.isNaN(n)) normalized.push(n);
                }

                return normalized.length ? normalized : null;
            };

            const validTypes = ['class', 'study', 'assignment', 'exam', 'other'];
            const type = validTypes.includes(scheduleData.type) ? scheduleData.type : 'study';
            const recurrenceDays = normalizeRecurrenceDays((scheduleData as any).recurrence_days);
            const { data, error } = await this.supabase
                .from('schedule_items')
                .insert({
                    user_id: userId,
                    title: scheduleData.title,
                    subject: scheduleData.subject,
                    type: type,
                    start_time: scheduleData.start_time,
                    end_time: scheduleData.end_time,
                    description: scheduleData.description || '',
                    location: scheduleData.location || '',
                    color: scheduleData.color || '#3B82F6',
                    created_at: new Date().toISOString(),
                    calendar_event_id: null,
                    is_recurring: scheduleData.is_recurring || false,
                    recurrence_pattern: scheduleData.recurrence_pattern || null,
                    recurrence_days: recurrenceDays,
                    recurrence_end_date: scheduleData.recurrence_end_date || null,
                    recurrence_interval: scheduleData.recurrence_interval || 1
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating schedule item:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                item: data,
                message: `📅 Scheduled: "${data.title}" on ${new Date(data.start_time).toLocaleDateString()}`,
                xp_reward: 20
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating schedule item:', error);
            return { success: false, error: 'Failed to create schedule item' };
        }
    }

    async updateScheduleItem(userId: string, itemIdOrTitle: string, updates: any) {
        try {
            let itemId = itemIdOrTitle;
            if (!itemIdOrTitle.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)) {
                const item = await this.getScheduleItemByTitle(userId, itemIdOrTitle);
                if (!item) return { success: false, error: `Schedule item "${itemIdOrTitle}" not found` };
                itemId = item.id;
            }

            if (updates.type) {
                const validTypes = ['class', 'study', 'assignment', 'exam', 'other'];
                if (!validTypes.includes(updates.type)) {
                    delete updates.type;
                }
            }

            const { data, error } = await this.supabase
                .from('schedule_items')
                .update(updates)
                .eq('id', itemId)
                .eq('user_id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error updating schedule item:', error);
                return { success: false, error: error.message };
            }

            return { success: true, item: data, message: `✏️ Updated schedule item: "${data.title}"` };
        } catch (error: any) {
            console.error('[ActionService] Exception updating schedule item:', error);
            return { success: false, error: 'Failed to update schedule item' };
        }
    }

    async deleteScheduleItem(userId: string, itemTitle: string) {
        try {
            const item = await this.getScheduleItemByTitle(userId, itemTitle);
            if (!item) {
                return { success: false, error: `Schedule item "${itemTitle}" not found` };
            }

            const { error } = await this.supabase
                .from('schedule_items')
                .delete()
                .eq('id', item.id)
                .eq('user_id', userId);

            if (error) {
                console.error('[ActionService] Error deleting schedule item:', error);
                return { success: false, error: error.message };
            }

            return { success: true, message: `🗑️ Deleted schedule item: "${itemTitle}"`, xp_reward: 5 };
        } catch (error: any) {
            console.error('[ActionService] Exception deleting schedule item:', error);
            return { success: false, error: 'Failed to delete schedule item' };
        }
    }

    // ========== QUIZ OPERATIONS ==========
    async createQuiz(userId: string, quizData: {
        title: string;
        questions: any[];
        source_type?: 'recording' | 'notes' | 'ai';
        class_id?: string;
    }) {
        try {
            const { data, error } = await this.supabase
                .from('quizzes')
                .insert({
                    user_id: userId,
                    title: quizData.title,
                    questions: quizData.questions,
                    source_type: quizData.source_type || 'ai',
                    class_id: (quizData.class_id === 'null' || !quizData.class_id) ? null : quizData.class_id,
                    created_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating quiz:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                quiz: data,
                message: `📝 Created quiz: "${data.title}" with ${quizData.questions.length} questions`,
                xp_reward: 25
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating quiz:', error);
            return { success: false, error: 'Failed to create quiz' };
        }
    }

    // ========== EDGE FUNCTION CALLERS ==========

    /**
     * Generate a quiz via the generate-ai-quiz edge function (proper format + validation),
     * then save the result to the quizzes table.
     */
    async generateQuizViaEdge(userId: string, params: {
        topics: string[];
        focus_areas?: string[];
        num_questions?: number;
        difficulty?: string;
        title?: string;
        source_type?: string;
        class_id?: string;
    }) {
        try {
            console.log('[ActionService] Calling generate-ai-quiz edge function');
            const invokeRes = await this.supabase.functions.invoke('generate-ai-quiz', {
                headers: this.getAuthHeaders(),
                body: {
                    user_topics: params.topics || ['General Knowledge'],
                    focus_areas: params.focus_areas || [],
                    num_questions: params.num_questions || 8,
                    difficulty: params.difficulty || 'auto',
                    recent_performance: [],
                    learning_style: 'adaptive'
                }
            });

            if (invokeRes?.error) {
                console.error('[ActionService] generate-ai-quiz error:', invokeRes.error);
                return { success: false, error: invokeRes.error.message || 'Quiz generation failed' };
            }

            const quizData = invokeRes?.data;
            if (!quizData?.title || !Array.isArray(quizData.questions) || quizData.questions.length === 0) {
                return { success: false, error: 'Quiz generation returned empty or invalid data' };
            }

            // Normalize questions to include both mobile (`correct`) and web/backend (`correctAnswer`) keys
            const normalizedQuestions = quizData.questions.map((q: any) => {
                const correctIndex = typeof q.correctAnswer === 'number'
                    ? q.correctAnswer
                    : typeof q.correct === 'number'
                        ? q.correct
                        : 0;
                return {
                    question: q.question,
                    options: q.options,
                    correct: correctIndex,
                    correctAnswer: correctIndex,
                    explanation: q.explanation || ''
                };
            });

            // Save to DB
            const quizTitle = params.title || quizData.title;
            const saveResult = await this.createQuiz(userId, {
                title: quizTitle,
                questions: normalizedQuestions,
                source_type: (params.source_type as any) || 'ai',
                class_id: params.class_id
            });

            return {
                ...saveResult,
                quiz: { title: quizTitle, questions: normalizedQuestions },
                message: `📝 Created quiz: "${quizTitle}" with ${normalizedQuestions.length} questions`
            };
        } catch (error: any) {
            console.error('[ActionService] Exception in generateQuizViaEdge:', error);
            return { success: false, error: error?.message || 'Failed to generate quiz' };
        }
    }

    /**
     * Generate flashcards via the generate-flashcards edge function (AI-powered with retry + validation).
     */
    async generateFlashcardsViaEdge(userId: string, noteContent: string, params: {
        noteId?: string;
        numberOfCards?: number;
        difficulty?: string;
        focusAreas?: string[];
    }) {
        try {
            console.log('[ActionService] Calling generate-flashcards edge function');

            // Fetch user profile for learning style
            const { data: profile } = await this.supabase
                .from('profiles')
                .select('learning_style, learning_preferences')
                .eq('id', userId)
                .single();

            const userProfile = {
                learning_style: profile?.learning_style || 'adaptive',
                learning_preferences: profile?.learning_preferences || {}
            };

            const invokeRes = await this.supabase.functions.invoke('generate-flashcards', {
                headers: this.getAuthHeaders(),
                body: {
                    noteContent,
                    noteId: params.noteId || null,
                    userProfile,
                    numberOfCards: params.numberOfCards || 10,
                    difficulty: params.difficulty || 'medium',
                    focusAreas: params.focusAreas || []
                }
            });

            if (invokeRes?.error) {
                console.error('[ActionService] generate-flashcards error:', invokeRes.error);
                return { success: false, error: invokeRes.error.message || 'Flashcard generation failed' };
            }

            const data = invokeRes?.data;
            if (!data?.flashcards || !Array.isArray(data.flashcards)) {
                return { success: false, error: 'Flashcard generation returned invalid data' };
            }

            return {
                success: true,
                flashcards: data.flashcards,
                count: data.flashcards.length,
                message: `🃏 Generated ${data.flashcards.length} flashcards`,
                xp_reward: 15
            };
        } catch (error: any) {
            console.error('[ActionService] Exception in generateFlashcardsViaEdge:', error);
            return { success: false, error: error?.message || 'Failed to generate flashcards' };
        }
    }

    /**
     * Generate a podcast via the generate-podcast edge function.
     * The edge function handles script generation, audio synthesis, and DB storage.
     */
    async generatePodcastViaEdge(userId: string, params: {
        title: string;
        noteIds?: string[];
        documentIds?: string[];
        style?: string;
        duration?: string;
    }) {
        try {
            console.log('[ActionService] Calling generate-podcast edge function');
            const invokeRes = await this.supabase.functions.invoke('generate-podcast', {
                headers: this.getAuthHeaders(),
                body: {
                    noteIds: params.noteIds || [],
                    documentIds: params.documentIds || [],
                    style: params.style || 'educational',
                    duration: params.duration || 'medium'
                }
            });

            if (invokeRes?.error) {
                console.error('[ActionService] generate-podcast error:', invokeRes.error);
                return { success: false, error: invokeRes.error.message || 'Podcast generation failed' };
            }

            const data = invokeRes?.data;
            if (!data) {
                return { success: false, error: 'Podcast generation returned no data' };
            }

            return {
                success: true,
                podcast: data.podcast || data,
                message: `🎙️ Podcast generated: "${data.podcast?.title || params.title}"`,
                xp_reward: 50
            };
        } catch (error: any) {
            console.error('[ActionService] Exception in generatePodcastViaEdge:', error);
            return { success: false, error: error?.message || 'Failed to generate podcast' };
        }
    }

    async recordQuizAttempt(userId: string, quizTitle: string, attemptData: {
        score: number;
        total_questions: number;
        percentage: number;
        time_taken_seconds: number;
        answers: any[];
        xp_earned: number;
    }) {
        try {
            const quizId = await this.getQuizIdByTitle(userId, quizTitle);
            if (!quizId) {
                return { success: false, error: `Quiz "${quizTitle}" not found` };
            }

            const { data, error } = await this.supabase
                .from('quiz_attempts')
                .insert({
                    quiz_id: quizId,
                    user_id: userId,
                    score: attemptData.score,
                    total_questions: attemptData.total_questions,
                    percentage: attemptData.percentage,
                    time_taken_seconds: attemptData.time_taken_seconds,
                    answers: attemptData.answers,
                    xp_earned: attemptData.xp_earned,
                    created_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error recording quiz attempt:', error);
                return { success: false, error: error.message };
            }

            await this.updateUserStats(userId, {
                total_quizzes_attempted: 1,
                total_quizzes_completed: 1,
                total_xp: attemptData.xp_earned
            });

            return {
                success: true,
                attempt: data,
                message: `🏆 Quiz completed! Score: ${attemptData.percentage}% (+${attemptData.xp_earned} XP)`,
                xp_reward: attemptData.xp_earned
            };
        } catch (error: any) {
            console.error('[ActionService] Exception recording quiz attempt:', error);
            return { success: false, error: 'Failed to record quiz attempt' };
        }
    }

    // ========== FLASHCARD OPERATIONS ==========
    async createFlashcardsFromNote(userId: string, noteTitle: string, count: number = 5) {
        try {
            const noteId = await this.getNoteIdByTitle(userId, noteTitle);
            if (!noteId) {
                return { success: false, error: `Note "${noteTitle}" not found` };
            }

            const { data: note } = await this.supabase
                .from('notes')
                .select('content, title')
                .eq('id', noteId)
                .eq('user_id', userId)
                .single();

            if (!note) {
                return { success: false, error: 'Note not found' };
            }

            if (!note.content || note.content.trim().length === 0) {
                return { success: false, error: 'Note has no content to generate flashcards from' };
            }

            // Route through the generate-flashcards edge function for AI-powered generation
            console.log('[ActionService] Routing flashcard generation to generate-flashcards edge function');
            const result = await this.generateFlashcardsViaEdge(userId, note.content, {
                noteId,
                numberOfCards: count,
                difficulty: 'medium',
                focusAreas: []
            });

            if (!result.success) {
                return result;
            }

            return {
                ...result,
                message: `🃏 Generated ${result.count} flashcards from note: "${note.title}"`
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating flashcards:', error);
            return { success: false, error: 'Failed to create flashcards' };
        }
    }

    async createFlashcard(userId: string, flashcardData: {
        note_id?: string;
        front: string;
        back: string;
        category?: string;
        difficulty?: 'easy' | 'medium' | 'hard';
        hint?: string;
    }) {
        try {
            const { data, error } = await this.supabase
                .from('flashcards')
                .insert({
                    user_id: userId,
                    note_id: flashcardData.note_id || null,
                    front: flashcardData.front,
                    back: flashcardData.back,
                    category: flashcardData.category || 'General',
                    difficulty: flashcardData.difficulty || 'medium',
                    hint: flashcardData.hint || null,
                    review_count: 0,
                    last_reviewed_at: null,
                    next_review_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                    ease_factor: 2.5,
                    interval_days: 1,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating flashcard:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                flashcard: data,
                message: `🎴 Created flashcard: "${flashcardData.front.substring(0, 30)}..."`,
                xp_reward: 5
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating flashcard:', error);
            return { success: false, error: 'Failed to create flashcard' };
        }
    }

    async updateFlashcardReview(userId: string, flashcardId: string, reviewData: {
        difficulty_rating: number;
        correct: boolean;
    }) {
        try {
            const { data: flashcard } = await this.supabase
                .from('flashcards')
                .select('*')
                .eq('id', flashcardId)
                .eq('user_id', userId)
                .single();

            if (!flashcard) {
                return { success: false, error: 'Flashcard not found' };
            }

            const newEaseFactor = this.calculateNewEaseFactor(
                flashcard.ease_factor || 2.5,
                reviewData.difficulty_rating
            );

            let newInterval = flashcard.interval_days || 1;
            if (reviewData.correct) {
                newInterval = Math.ceil((flashcard.interval_days || 1) * newEaseFactor);
            } else {
                newInterval = 1;
            }

            const nextReviewDate = new Date();
            nextReviewDate.setDate(nextReviewDate.getDate() + newInterval);

            const { data, error } = await this.supabase
                .from('flashcards')
                .update({
                    review_count: (flashcard.review_count || 0) + 1,
                    last_reviewed_at: new Date().toISOString(),
                    next_review_at: nextReviewDate.toISOString(),
                    ease_factor: newEaseFactor,
                    interval_days: newInterval,
                    updated_at: new Date().toISOString()
                })
                .eq('id', flashcardId)
                .eq('user_id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error updating flashcard review:', error);
                return { success: false, error: error.message };
            }

            return { success: true, flashcard: data };
        } catch (error: any) {
            console.error('[ActionService] Exception updating flashcard review:', error);
            return { success: false, error: 'Failed to update flashcard review' };
        }
    }

    // ========== LEARNING GOALS ==========
    async createLearningGoal(userId: string, goalData: {
        goal_text: string;
        target_date?: string;
        progress?: number;
        category?: string;
    }) {
        try {
            const { data, error } = await this.supabase
                .from('user_learning_goals')
                .insert({
                    user_id: userId,
                    goal_text: goalData.goal_text,
                    target_date: goalData.target_date || null,
                    progress: goalData.progress || 0,
                    category: goalData.category || 'general',
                    is_completed: false,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating learning goal:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                goal: data,
                message: `🎯 Created learning goal: "${data.goal_text}"`,
                xp_reward: 10
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating learning goal:', error);
            return { success: false, error: 'Failed to create learning goal' };
        }
    }

    async updateLearningGoalProgress(userId: string, goalText: string, progress: number) {
        try {
            const goal = await this.getLearningGoalByText(userId, goalText);
            if (!goal) {
                return { success: false, error: `Learning goal "${goalText}" not found` };
            }

            const { data, error } = await this.supabase
                .from('user_learning_goals')
                .update({
                    progress: Math.min(100, Math.max(0, progress)),
                    is_completed: progress >= 100,
                    updated_at: new Date().toISOString()
                })
                .eq('id', goal.id)
                .eq('user_id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error updating learning goal:', error);
                return { success: false, error: error.message };
            }

            let xpReward = 0;
            if (progress >= 100 && !goal.is_completed) {
                xpReward = 50;
            } else if (progress - goal.progress >= 25) {
                xpReward = 10;
            }

            return {
                success: true,
                goal: data,
                message: `🎯 Updated goal progress to ${progress}%`,
                xp_reward: xpReward
            };
        } catch (error: any) {
            console.error('[ActionService] Exception updating learning goal:', error);
            return { success: false, error: 'Failed to update learning goal' };
        }
    }

    // ========== CLASS RECORDINGS ==========
    async createClassRecording(userId: string, recordingData: {
        title: string;
        subject: string;
        audio_url?: string;
        duration: number;
        transcript?: string;
        summary?: string;
        document_title?: string;
    }) {
        try {
            let documentId = null;
            if (recordingData.document_title) {
                documentId = await this.getDocumentIdByTitle(userId, recordingData.document_title);
            }

            const { data, error } = await this.supabase
                .from('class_recordings')
                .insert({
                    user_id: userId,
                    title: recordingData.title,
                    subject: recordingData.subject,
                    audio_url: recordingData.audio_url || null,
                    duration: recordingData.duration,
                    transcript: recordingData.transcript || '',
                    summary: recordingData.summary || '',
                    document_id: documentId,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                })
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error creating recording:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                recording: data,
                message: `🎙️ Created recording: "${data.title}" (${Math.round(data.duration / 60)} minutes)`,
                xp_reward: 30
            };
        } catch (error: any) {
            console.error('[ActionService] Exception creating recording:', error);
            return { success: false, error: 'Failed to create recording' };
        }
    }

    // ========== USER STATS & PROFILE ==========
    async updateUserStats(userId: string, updates: {
        total_xp?: number;
        level?: number;
        current_streak?: number;
        longest_streak?: number;
        total_quizzes_attempted?: number;
        total_quizzes_completed?: number;
        average_score?: number;
        total_study_time_seconds?: number;
        weak_areas?: string[];
        badges_earned?: string[];
    }) {
        try {
            const { data: currentStats } = await this.supabase
                .from('user_stats')
                .select('*')
                .eq('user_id', userId)
                .maybeSingle();

            const baseStats = currentStats || {
                user_id: userId,
                total_xp: 0,
                level: 1,
                current_streak: 0,
                longest_streak: 0,
                total_quizzes_attempted: 0,
                total_quizzes_completed: 0,
                average_score: 0,
                total_study_time_seconds: 0,
                badges_earned: [],
                weak_areas: [],
                created_at: new Date().toISOString()
            };

            const newStats = { ...baseStats };

            if (updates.total_xp !== undefined) newStats.total_xp = (baseStats.total_xp || 0) + updates.total_xp;
            if (updates.total_quizzes_attempted !== undefined) newStats.total_quizzes_attempted = (baseStats.total_quizzes_attempted || 0) + updates.total_quizzes_attempted;
            if (updates.total_quizzes_completed !== undefined) newStats.total_quizzes_completed = (baseStats.total_quizzes_completed || 0) + updates.total_quizzes_completed;
            if (updates.total_study_time_seconds !== undefined) newStats.total_study_time_seconds = (baseStats.total_study_time_seconds || 0) + updates.total_study_time_seconds;

            if (updates.current_streak !== undefined) newStats.current_streak = updates.current_streak;
            if (updates.longest_streak !== undefined) newStats.longest_streak = updates.longest_streak;
            if (updates.average_score !== undefined) newStats.average_score = updates.average_score;
            if (updates.weak_areas !== undefined) newStats.weak_areas = updates.weak_areas;
            if (updates.badges_earned !== undefined) {
                newStats.badges_earned = [...new Set([...(baseStats.badges_earned || []), ...updates.badges_earned])];
            }

            newStats.updated_at = new Date().toISOString();
            newStats.level = Math.floor(newStats.total_xp / 1000) + 1;

            const { data, error } = await this.supabase
                .from('user_stats')
                .upsert(newStats)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error upserting user stats:', error);
                throw error;
            }

            return { success: true, stats: data };
        } catch (error: any) {
            console.error('[ActionService] Exception updating user stats:', error);
            return { success: false, error: 'Failed to update user stats' };
        }
    }

    async updateUserProfile(userId: string, updates: {
        learning_style?: string;
        learning_preferences?: any;
        quiz_preferences?: any;
        is_public?: boolean;
    }) {
        try {
            const { data, error } = await this.supabase
                .from('profiles')
                .update({
                    ...updates,
                    updated_at: new Date().toISOString()
                })
                .eq('id', userId)
                .select()
                .single();

            if (error) {
                console.error('[ActionService] Error updating profile:', error);
                return { success: false, error: error.message };
            }

            return {
                success: true,
                profile: data,
                message: `👤 Updated profile preferences`
            };
        } catch (error: any) {
            console.error('[ActionService] Exception updating profile:', error);
            return { success: false, error: 'Failed to update profile' };
        }
    }

    // ========== SOCIAL OPERATIONS ==========
    async createSocialPost(userId: string, postData: {
        content: string;
        privacy?: 'public' | 'followers' | 'private';
        group_name?: string;
    }) {
        try {
            let groupId = null;
            if (postData.group_name) {
                const { data: group } = await this.supabase
                    .from('social_groups')
                    .select('id')
                    .eq('name', postData.group_name)
                    .single();
                groupId = group?.id || null;
            }

            // Route through the create-social-post edge function
            // which handles moderation, hashtags, notifications, and counts
            console.log('[ActionService] Routing social post to create-social-post edge function');
            const invokeRes = await this.supabase.functions.invoke('create-social-post', {
                headers: this.getAuthHeaders(),
                body: {
                    content: postData.content,
                    privacy: postData.privacy || 'public',
                    group_id: groupId,
                    author_id: userId
                }
            });

            if (invokeRes?.error) {
                console.error('[ActionService] create-social-post edge function error:', invokeRes.error);
                return { success: false, error: invokeRes.error.message || 'Failed to create post' };
            }

            if (invokeRes?.data) {
                return {
                    success: true,
                    post: invokeRes.data.post || invokeRes.data,
                    message: `📱 Posted: "${postData.content.substring(0, 50)}..."`,
                    xp_reward: 20
                };
            }

            return { success: false, error: 'Post creation returned no data' };
        } catch (error: any) {
            console.error('[ActionService] Exception creating social post:', error);
            return { success: false, error: 'Failed to create social post' };
        }
    }

    // ========== ACHIEVEMENTS ==========
    async awardAchievement(userId: string, badgeName: string) {
        try {
            const { data: badge } = await this.supabase
                .from('badges')
                .select('id, name, xp_reward')
                .eq('name', badgeName)
                .single();

            if (!badge) {
                return { success: false, error: `Badge "${badgeName}" not found` };
            }

            const { data, error } = await this.supabase
                .from('achievements')
                .insert({
                    user_id: userId,
                    badge_id: badge.id,
                    earned_at: new Date().toISOString()
                })
                .select(`id, earned_at, badges(name, description, icon, xp_reward)`)
                .single();

            if (error) {
                console.error('[ActionService] Error awarding achievement:', error);
                return { success: false, error: error.message };
            }

            const updates: any = {
                badges_earned: [data.badges?.name || badgeName]
            };

            if (data.badges?.xp_reward) {
                updates.total_xp = data.badges.xp_reward;
            }

            await this.updateUserStats(userId, updates);

            return {
                success: true,
                achievement: data,
                message: `🏆 Earned achievement: ${data.badges?.name}!`,
                xp_reward: data.badges?.xp_reward || 0
            };
        } catch (error: any) {
            console.error('[ActionService] Exception awarding achievement:', error);
            return { success: false, error: 'Failed to award achievement' };
        }
    }

    // ========== AI USER MEMORY ==========
    async updateUserMemory(userId: string, memoryData: {
        fact_type: 'preference' | 'learning_style' | 'personal_fact' | 'skill_level' | 'interest';
        fact_key: string;
        fact_value: any;
        confidence_score?: number;
        source_session_id?: string;
    }) {
        try {
            const { data: existing } = await this.supabase
                .from('ai_user_memory')
                .select('id, confidence_score, referenced_count')
                .eq('user_id', userId)
                .eq('fact_type', memoryData.fact_type)
                .eq('fact_key', memoryData.fact_key)
                .eq('fact_value', memoryData.fact_value)
                .maybeSingle();

            if (existing) {
                const { data, error } = await this.supabase
                    .from('ai_user_memory')
                    .update({
                        confidence_score: Math.min(1.0, existing.confidence_score + 0.1),
                        last_referenced: new Date().toISOString(),
                        referenced_count: (existing.referenced_count || 0) + 1
                    })
                    .eq('id', existing.id)
                    .select()
                    .single();

                if (error) throw error;
                return { success: true, memory: data };
            } else {
                const { data, error } = await this.supabase
                    .from('ai_user_memory')
                    .insert({
                        user_id: userId,
                        fact_type: memoryData.fact_type,
                        fact_key: memoryData.fact_key,
                        fact_value: memoryData.fact_value,
                        confidence_score: memoryData.confidence_score || 0.7,
                        source_session_id: memoryData.source_session_id,
                        last_referenced: new Date().toISOString(),
                        referenced_count: 1,
                        created_at: new Date().toISOString()
                    })
                    .select()
                    .single();

                if (error) throw error;
                return { success: true, memory: data };
            }
        } catch (error: any) {
            console.error('[ActionService] Exception updating user memory:', error);
            return { success: false, error: 'Failed to update user memory' };
        }
    }

    // ========== HELPER METHODS ==========
    private generateAISummary(content: string): string {
        if (content.length <= 200) return content;
        const sentences = content.split(/[.!?]+/);
        return sentences.slice(0, 2).join('. ') + (sentences.length > 2 ? '...' : '');
    }

    private generateFlashcardsFromContent(content: string, count: number): Array<{ front: string, back: string }> {
        const sentences = content.split(/[.!?]+/).filter(s => s.trim().length > 20);
        const flashcards: Array<{ front: string, back: string }> = [];

        for (let i = 0; i < Math.min(count, sentences.length); i++) {
            const sentence = sentences[i].trim();
            const words = sentence.split(' ');

            if (words.length > 5) {
                const blankIndex = Math.floor(words.length / 2);
                const front = [...words];
                front[blankIndex] = '______';

                flashcards.push({
                    front: front.join(' ') + '?',
                    back: sentence
                });
            }
        }

        if (flashcards.length < count) {
            const keyTerms = this.extractKeyTerms(content);
            for (let i = 0; i < Math.min(keyTerms.length, count - flashcards.length); i++) {
                flashcards.push({
                    front: `What is ${keyTerms[i]}?`,
                    back: `Definition or explanation for ${keyTerms[i]}`
                });
            }
        }

        return flashcards;
    }

    private extractKeyTerms(content: string): string[] {
        const words = content.toLowerCase().split(/\s+/);
        const commonWords = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'have', 'from']);
        const terms = new Set<string>();

        for (const word of words) {
            const cleaned = word.replace(/[^\w]/g, '');
            if (cleaned.length > 4 && !commonWords.has(cleaned)) {
                terms.add(cleaned);
            }
        }

        return Array.from(terms).slice(0, 10);
    }

    private calculateNewEaseFactor(currentEaseFactor: number, difficultyRating: number): number {
        let newEF = currentEaseFactor + (0.1 - (5 - difficultyRating) * (0.08 + (5 - difficultyRating) * 0.02));
        if (newEF < 1.3) newEF = 1.3;
        if (newEF > 2.5) newEF = 2.5;
        return newEF;
    }

    // ========== ACTION PARSER ==========
    parseActionFromText(text: string): Array<{
        action: string;
        params: Record<string, any>;
        confidence: number;
        matchedString: string;
    }> {
        const lowerText = text.toLowerCase();

        const actionPatterns = [
            {
                pattern: /ACTION:\s*GENERATE_IMAGE\|([^|\n]+)/,
                action: 'GENERATE_IMAGE',
                extractor: (match: RegExpMatchArray) => ({
                    prompt: match[1].trim()
                })
            },
            {
                pattern: /ACTION:\s*CREATE_NOTE\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_NOTE',
                extractor: (match: RegExpMatchArray) => ({
                    title: match[1].trim(),
                    content: match[2].trim(),
                    category: match[3].trim() as any || 'general',
                    tags: match[4].split(',').map((t: string) => t.trim()).filter((t: string) => t)
                })
            },
            {
                pattern: /ACTION:\s*UPDATE_NOTE\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'UPDATE_NOTE',
                extractor: (match: RegExpMatchArray) => ({
                    noteTitle: match[1].trim(),
                    title: match[2].trim(),
                    content: match[3].trim(),
                    category: match[4].trim(),
                    tags: match[5].split(',').map((t: string) => t.trim()).filter((t: string) => t)
                })
            },
            {
                pattern: /ACTION:\s*DELETE_NOTE\|([^|]+)/,
                action: 'DELETE_NOTE',
                extractor: (match: RegExpMatchArray) => ({
                    noteTitle: match[1].trim()
                })
            },
            {
                pattern: /ACTION:\s*LINK_DOCUMENT_TO_NOTE\|([^|]+)\|([^|]+)/,
                action: 'LINK_DOCUMENT_TO_NOTE',
                extractor: (match: RegExpMatchArray) => ({
                    noteTitle: match[1].trim(),
                    documentTitle: match[2].trim()
                })
            },
            {
                pattern: /ACTION:\s*CREATE_FOLDER\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_FOLDER',
                extractor: (match: RegExpMatchArray) => ({
                    name: match[1].trim(),
                    description: match[2].trim(),
                    color: match[3].trim() || '#3B82F6',
                    parent_folder_name: match[4].trim() || null
                })
            },
            {
                pattern: /ACTION:\s*ADD_DOCUMENT_TO_FOLDER\|([^|]+)\|([^|]+)/,
                action: 'ADD_DOCUMENT_TO_FOLDER',
                extractor: (match: RegExpMatchArray) => ({
                    documentTitle: match[1].trim(),
                    folderName: match[2].trim()
                })
            },
            {
                pattern: /ACTION:\s*CREATE_SCHEDULE\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)(?:\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*))?/,
                action: 'CREATE_SCHEDULE',
                extractor: (match: RegExpMatchArray) => {
                    const params: any = {
                        title: match[1].trim(),
                        subject: match[2].trim(),
                        type: match[3].trim() as any || 'study',
                        start_time: match[4].trim(),
                        end_time: match[5].trim(),
                        description: match[6].trim(),
                        location: match[7].trim(),
                        color: match[8].trim() || '#3B82F6'
                    };

                    if (match[9]) {
                        params.is_recurring = match[9].trim() === 'true';
                        params.recurrence_pattern = match[10]?.trim() !== 'null' ? match[10]?.trim() : null;

                        const daysStr = match[11]?.trim();
                        if (daysStr && daysStr !== 'null' && daysStr.startsWith('[')) {
                            try {
                                params.recurrence_days = JSON.parse(daysStr);
                            } catch (e) {
                                console.warn('[ActionParser] Failed to parse recurrence days:', daysStr);
                                params.recurrence_days = [];
                            }
                        } else {
                            params.recurrence_days = [];
                        }

                        params.recurrence_interval = parseInt(match[12]?.trim() || '1');
                        params.recurrence_end_date = match[13]?.trim() !== 'null' ? match[13]?.trim() : null;
                    }

                    return params;
                }
            },
            {
                pattern: /ACTION:\s*UPDATE_SCHEDULE\|([^|]+)\|([^|]+)/,
                action: 'UPDATE_SCHEDULE',
                extractor: (match: RegExpMatchArray) => ({
                    itemTitle: match[1].trim(),
                    updates: JSON.parse(match[2].trim())
                })
            },
            {
                pattern: /ACTION:\s*DELETE_SCHEDULE\|([^|]+)/,
                action: 'DELETE_SCHEDULE',
                extractor: (match: RegExpMatchArray) => ({
                    itemTitle: match[1].trim()
                })
            },
            {
                pattern: /ACTION:\s*CREATE_FLASHCARDS_FROM_NOTE\|([^|]+)\|(\d+)/,
                action: 'CREATE_FLASHCARDS_FROM_NOTE',
                extractor: (match: RegExpMatchArray) => ({
                    noteTitle: match[1].trim(),
                    count: parseInt(match[2].trim())
                })
            },
            {
                pattern: /ACTION:\s*CREATE_FLASHCARD\|([^|]+)\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_FLASHCARD',
                extractor: (match: RegExpMatchArray) => ({
                    front: match[1].trim(),
                    back: match[2].trim(),
                    category: match[3].trim() || 'General',
                    difficulty: (match[4].trim() as any) || 'medium',
                    hint: match[5].trim() || null
                })
            },
            {
                pattern: /ACTION:\s*CREATE_LEARNING_GOAL\|([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_LEARNING_GOAL',
                extractor: (match: RegExpMatchArray) => ({
                    goal_text: match[1].trim(),
                    target_date: match[2].trim() || null,
                    category: match[3].trim() || 'general',
                    progress: parseInt(match[4].trim()) || 0
                })
            },
            {
                pattern: /ACTION:\s*UPDATE_LEARNING_GOAL\|([^|]+)\|(\d+)/,
                action: 'UPDATE_LEARNING_GOAL',
                extractor: (match: RegExpMatchArray) => ({
                    goalText: match[1].trim(),
                    progress: parseInt(match[2].trim())
                })
            },
            {
                pattern: /ACTION:\s*CREATE_QUIZ\|([^|]+)\|(\d+)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_QUIZ',
                extractor: (match: RegExpMatchArray) => {
                    const classIdRaw = match[4].trim();
                    return {
                        title: match[1].trim(),
                        question_count: parseInt(match[2].trim()),
                        source_type: match[3].trim() || 'ai',
                        class_id: (classIdRaw === 'null' || classIdRaw === '') ? null : classIdRaw
                    };
                }
            },
            {
                pattern: /ACTION:\s*RECORD_QUIZ_ATTEMPT\|([^|]+)\|(\d+)\|(\d+)\|(\d+)\|(\d+)/,
                action: 'RECORD_QUIZ_ATTEMPT',
                extractor: (match: RegExpMatchArray) => ({
                    quizTitle: match[1].trim(),
                    score: parseInt(match[2].trim()),
                    total_questions: parseInt(match[3].trim()),
                    time_taken_seconds: parseInt(match[4].trim()),
                    xp_earned: parseInt(match[5].trim())
                })
            },
            {
                pattern: /ACTION:\s*CREATE_RECORDING\|([^|]+)\|([^|]+)\|(\d+)\|([^|]*)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_RECORDING',
                extractor: (match: RegExpMatchArray) => ({
                    title: match[1].trim(),
                    subject: match[2].trim(),
                    duration: parseInt(match[3].trim()),
                    transcript: match[4].trim(),
                    summary: match[5].trim(),
                    document_title: match[6].trim()
                })
            },
            {
                pattern: /ACTION:\s*UPDATE_PROFILE\|([^|]+)/,
                action: 'UPDATE_PROFILE',
                extractor: (match: RegExpMatchArray) => ({
                    updates: JSON.parse(match[1].trim())
                })
            },
            {
                pattern: /ACTION:\s*UPDATE_STATS\|([^|]+)/,
                action: 'UPDATE_STATS',
                extractor: (match: RegExpMatchArray) => ({
                    updates: JSON.parse(match[1].trim())
                })
            },
            {
                pattern: /ACTION:\s*AWARD_ACHIEVEMENT\|([^|]+)/,
                action: 'AWARD_ACHIEVEMENT',
                extractor: (match: RegExpMatchArray) => ({
                    badgeName: match[1].trim()
                })
            },
            {
                pattern: /ACTION:\s*CREATE_POST\|([^|]+)\|([^|]*)\|([^|]*)/,
                action: 'CREATE_POST',
                extractor: (match: RegExpMatchArray) => ({
                    content: match[1].trim(),
                    privacy: (match[2].trim() as any) || 'public',
                    group_name: match[3].trim() || null
                })
            },
            {
                pattern: /ACTION:\s*UPDATE_USER_MEMORY\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]*)/,
                action: 'UPDATE_USER_MEMORY',
                extractor: (match: RegExpMatchArray) => ({
                    fact_type: match[1].trim() as any,
                    fact_key: match[2].trim(),
                    fact_value: match[3].trim(),
                    confidence_score: parseFloat(match[4].trim()) || 0.7
                })
            }
        ];

        const foundActions: Array<{
            action: string;
            params: Record<string, any>;
            confidence: number;
            matchedString: string;
        }> = [];

        for (const pattern of actionPatterns) {
            try {
                const globalRegex = new RegExp(pattern.pattern.source, 'gi');
                let match: RegExpExecArray | null;

                while ((match = globalRegex.exec(text)) !== null) {
                    console.log(`[ActionParser] Found explicit action: ${pattern.action}`);
                    foundActions.push({
                        action: pattern.action,
                        params: pattern.extractor(match),
                        confidence: 0.95,
                        matchedString: match[0]
                    });
                }
            } catch (error) {
                console.error(`[ActionParser] Error processing pattern for ${pattern.action}:`, error);
            }
        }

        if (foundActions.length > 0) {
            return foundActions;
        }

        if (lowerText.includes('create a note') || lowerText.includes('make a note')) {
            return [{
                action: 'CREATE_NOTE',
                params: {
                    title: this.extractTitle(text) || 'New Note',
                    content: this.extractContent(text) || 'Note content',
                    category: 'general',
                    tags: this.extractTags(text)
                },
                confidence: 0.7,
                matchedString: ''
            }];
        }

        if (lowerText.includes('make flashcards') && lowerText.includes('from note')) {
            const noteMatch = text.match(/from (?:my )?note[:\s]+"?([^"\n]+)"?/i);
            const countMatch = text.match(/(\d+)\s+(?:flashcards?|cards?)/i);

            return [{
                action: 'CREATE_FLASHCARDS_FROM_NOTE',
                params: {
                    noteTitle: noteMatch ? noteMatch[1].trim() : this.extractTitle(text) || 'Recent Note',
                    count: countMatch ? parseInt(countMatch[1]) : 5
                },
                confidence: 0.8,
                matchedString: ''
            }];
        }

        if (lowerText.includes('schedule') || lowerText.includes('calendar')) {
            return [{
                action: 'CREATE_SCHEDULE',
                params: {
                    title: this.extractTitle(text) || 'Study Session',
                    subject: 'Study',
                    type: 'study',
                    start_time: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
                    end_time: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString(),
                    description: this.extractContent(text) || '',
                    location: '',
                    color: '#3B82F6'
                },
                confidence: 0.6,
                matchedString: ''
            }];
        }

        if (lowerText.includes('learning goal') || lowerText.includes('set goal')) {
            return [{
                action: 'CREATE_LEARNING_GOAL',
                params: {
                    goal_text: this.extractGoalText(text) || 'New Learning Goal',
                    target_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
                    category: 'general',
                    progress: 0
                },
                confidence: 0.7,
                matchedString: ''
            }];
        }

        return [];
    }

    private extractTitle(text: string): string | null {
        const match = text.match(/"([^"]+)"/);
        return match ? match[1] : null;
    }

    private extractContent(text: string): string {
        const contentMatch = text.match(/Content:\s*([^\n]+)/);
        return contentMatch ? contentMatch[1] : 'Content extracted from conversation';
    }

    private extractGoalText(text: string): string | null {
        const match = text.match(/goal[:\s]+"?([^"\n]+)"?/i);
        return match ? match[1].trim() : null;
    }

    private extractTags(text: string): string[] {
        const tagsMatch = text.match(/Tags?:\s*([^\n]+)/);
        if (tagsMatch) {
            return tagsMatch[1]
                .split(/[,#\s]+/)
                .map(tag => tag.trim())
                .filter(tag => tag.length > 0 && tag !== 'Tags' && tag !== 'Tag');
        }

        const hashtags = text.match(/#(\w+)/g);
        return hashtags ? hashtags.map(tag => tag.substring(1)) : [];
    }
    
    // ==================================================================
    // 📱 SOCIAL MEDIA ACTIONS
    // ==================================================================

    async createRichSocialPost(userId: string, params: {
        content: string,
        privacy: 'public' | 'followers' | 'private',
        groupId?: string,
        mediaFiles?: { url: string, type: 'image' | 'video' | 'document', mimeType: string }[]
    }) {
        const { data: socialUser } = await this.supabase
            .from('social_users')
            .select('id')
            .eq('id', userId)
            .single();

        if (!socialUser) {
            const { data: profile } = await this.supabase
                .from('profiles')
                .select('full_name, username, email')
                .eq('id', userId)
                .single();

            await this.supabase
                .from('social_users')
                .insert({
                    id: userId,
                    username: profile?.username || `user_${userId.substring(0, 8)}`,
                    display_name: profile?.full_name || 'User',
                    email: profile?.email,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                });
        }

        const { data: post, error: postError } = await this.supabase
            .from('social_posts')
            .insert({
                author_id: userId,
                content: params.content,
                privacy: params.privacy,
                group_id: params.groupId === 'null' ? null : params.groupId,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            })
            .select()
            .single();

        if (postError) throw new Error(`Failed to create post: ${postError.message}`);

        if (params.mediaFiles && params.mediaFiles.length > 0) {
            const mediaInserts = params.mediaFiles.map((file: any) => ({
                post_id: post.id,
                url: file.url,
                type: file.type,
                mime_type: file.mimeType,
                filename: 'attachment',
                size_bytes: 0
            }));

            const { error: mediaError } = await this.supabase
                .from('social_media')
                .insert(mediaInserts);

            if (mediaError) console.error('Error attaching media:', mediaError);
        }

        return { success: true, message: "Social post created successfully", data: post };
    }

    async engageSocial(userId: string, params: any) {
        const p = params || {};
        const targetId = String(p.targetId || p.postId || p.post_id || p.id || '').trim();
        const action = String(p.action || '').toLowerCase();

        if ((action === 'like' || action === 'comment')) {
            if (!targetId) {
                return { success: false, error: 'Missing target post id — SELECT the post from social_posts first to get its id.' };
            }
            const { data: su } = await this.supabase.from('social_users').select('id').eq('id', userId).maybeSingle();
            if (!su) {
                const { data: profile } = await this.supabase.from('profiles').select('full_name, username, email').eq('id', userId).single();
                await this.supabase.from('social_users').upsert({
                    id: userId,
                    username: profile?.username || `user_${userId.substring(0, 8)}`,
                    display_name: profile?.full_name || 'User',
                    email: profile?.email,
                    status: 'active',
                }, { onConflict: 'id' });
            }
        }

        if (action === 'like') {
            const { error } = await this.supabase
                .from('social_likes')
                .insert({ user_id: userId, post_id: targetId });

            if (error && error.code !== '23505') throw new Error(`Like failed: ${error.message}`);
            return { success: true, message: 'Post liked', post_id: targetId };
        }

        if (action === 'comment' && p.content) {
            const { data, error } = await this.supabase.from('social_comments').insert({
                author_id: userId,
                post_id: targetId,
                content: p.content
            }).select().single();
            if (error) throw new Error(`Comment failed: ${error.message}`);
            try {
                const [postResult, actorResult] = await Promise.all([
                    this.supabase.from('social_posts').select('author_id').eq('id', targetId).single(),
                    this.supabase.from('social_users').select('display_name').eq('id', userId).single(),
                ]);
                if (postResult.data && postResult.data.author_id !== userId) {
                    await this.supabase.from('social_notifications').insert({
                        user_id: postResult.data.author_id,
                        actor_id: userId,
                        type: 'comment',
                        title: 'New Comment',
                        message: `${actorResult.data?.display_name || 'Someone'} commented on your post`,
                        post_id: targetId,
                        is_read: false,
                    });
                }
            } catch (_) { /* never fail the comment on notification errors */ }
            return { success: true, message: 'Comment added', comment: data };
        }
        return { success: false, error: 'Invalid action' };
    }

    // ==================================================================
    // 🎙️ PODCAST ACTIONS
    // ==================================================================

    async generatePodcast(userId: string, params: {
        title: string,
        sourceIds: string[],
        style: 'casual' | 'educational' | 'deep-dive'
    }) {
        const { data, error } = await this.supabase.from('ai_podcasts').insert({
            user_id: userId,
            title: params.title,
            sources: params.sourceIds,
            style: params.style,
            status: 'processing',
            script: '',
            audio_segments: {},
            duration_minutes: 0,
            podcast_type: 'audio'
        }).select().single();

        if (error) throw new Error(`Podcast generation failed: ${error.message}`);
        return { success: true, message: "Podcast generation started", data };
    }

    // ==================================================================
    // 👥 GROUP & EVENT ACTIONS
    // ==================================================================

    async createStudyGroup(userId: string, params: { name: string, description: string, category: string }) {
        const { data: group, error } = await this.supabase.from('social_groups').insert({
            name: params.name,
            description: params.description,
            category: params.category,
            created_by: userId,
            privacy: 'public'
        }).select().single();

        if (error) throw new Error(`Group creation failed: ${error.message}`);

        await this.supabase.from('social_group_members').insert({
            group_id: group.id,
            user_id: userId,
            role: 'admin',
            status: 'active'
        });

        return { success: true, message: `Group '${params.name}' created`, data: group };
    }

    async scheduleGroupEvent(userId: string, params: {
        groupId: string,
        title: string,
        startTime: string,
        endTime: string
    }) {
        const { data, error } = await this.supabase.from('social_events').insert({
            organizer_id: userId,
            group_id: params.groupId,
            title: params.title,
            start_date: params.startTime,
            end_date: params.endTime,
            is_online: true
        }).select().single();

        if (error) throw new Error(`Event scheduling failed: ${error.message}`);

        await this.supabase.from('social_event_attendees').insert({
            event_id: data.id,
            user_id: userId,
            status: 'attending'
        });

        return { success: true, message: "Group event scheduled", data };
    }

    // ==================================================================
    // 🎓 COURSE ACTIONS
    // ==================================================================

    async createCourse(userId: string, params: { code: string, title: string, description: string }) {
        const { data, error } = await this.supabase.from('courses').insert({
            code: params.code,
            title: params.title,
            description: params.description
        }).select().single();

        if (error) throw new Error(`Course creation failed: ${error.message}`);
        return { success: true, message: `Course ${params.code} created`, data };
    }

    async getReferralCode(userId: string) {
        const { data } = await this.supabase.from('profiles').select('referral_code').eq('id', userId).single();
        if (data?.referral_code) return { success: true, code: data.referral_code };

        const newCode = `STUDY-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
        await this.supabase.from('profiles').update({ referral_code: newCode }).eq('id', userId);
        return { success: true, code: newCode };
    }

    // ==================================================================
    // 🌐 WEB SEARCH & RESOURCE INGESTION
    // ==================================================================

    async searchWeb(query: string, maxResults: number = 4): Promise<{ success: boolean; results: any[]; error?: string }> {
        const trimmed = (query || '').trim();
        if (!trimmed) return { success: false, results: [], error: 'Search query is empty' };

        console.log(`[searchWeb] Starting search for: "${trimmed}"`);
        const errors: string[] = [];

        // 1. Try Tavily (best quality, requires API key)
        const tavilyKey = Deno.env.get('TAVILY_API_KEY');
        if (tavilyKey) {
            try {
                console.log('[searchWeb] Trying Tavily...');
                const res = await fetch('https://api.tavily.com/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        api_key: tavilyKey,
                        query: trimmed,
                        search_depth: 'basic',
                        include_answer: true,
                        max_results: maxResults
                    })
                });
                if (res.ok) {
                    const data = await res.json();
                    const results = (data.results || []).map((r: any) => ({
                        title: r.title,
                        url: r.url,
                        snippet: r.content || r.snippet,
                        score: r.score
                    }));
                    if (results.length) {
                        console.log(`[searchWeb] Tavily SUCCESS: ${results.length} results`);
                        return { success: true, results };
                    }
                    console.warn('[searchWeb] Tavily returned 0 results');
                } else {
                    const errText = (await res.text()).substring(0, 200);
                    console.warn(`[searchWeb] Tavily HTTP ${res.status}: ${errText}`);
                    errors.push(`Tavily: HTTP ${res.status}`);
                }
            } catch (err: any) {
                console.warn(`[searchWeb] Tavily exception: ${err?.message || err}`);
                errors.push(`Tavily: ${err?.message || 'exception'}`);
            }
        } else {
            console.log('[searchWeb] Tavily: no API key, skipping');
        }

        // 2. DuckDuckGo Instant Answer (free, good snippets)
        try {
            console.log('[searchWeb] Trying DuckDuckGo...');
            const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(trimmed)}&format=json&no_html=1&skip_disambig=1`;
            const ddgRes = await fetch(ddgUrl, { headers: { 'User-Agent': 'StuddyHub-AI/1.0' } });
            console.log(`[searchWeb] DuckDuckGo HTTP ${ddgRes.status}`);
            if (ddgRes.ok) {
                const data = await ddgRes.json();
                const abstractLen = (data.AbstractText || '').length;
                const relatedCount = data.RelatedTopics?.length || 0;
                console.log(`[searchWeb] DuckDuckGo response: AbstractText=${abstractLen} chars, RelatedTopics=${relatedCount}`);
                if (data.AbstractText) {
                    console.log(`[searchWeb] DuckDuckGo SUCCESS: using AbstractText`);
                    return {
                        success: true,
                        results: [{
                            title: data.Heading || trimmed,
                            snippet: data.AbstractText,
                            url: data.AbstractURL || `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`
                        }]
                    };
                }
                if (data.RelatedTopics?.length) {
                    const results = data.RelatedTopics.slice(0, maxResults).map((t: any) => ({
                        title: t.Text?.split(' - ')[0] || trimmed,
                        snippet: t.Text || '',
                        url: t.FirstURL || '#'
                    })).filter((r: any) => r.snippet);
                    if (results.length) {
                        console.log(`[searchWeb] DuckDuckGo SUCCESS: ${results.length} RelatedTopics`);
                        return { success: true, results };
                    }
                }
                console.warn('[searchWeb] DuckDuckGo: no useful data in response');
            } else {
                const errText = (await ddgRes.text()).substring(0, 200);
                console.warn(`[searchWeb] DuckDuckGo HTTP ${ddgRes.status}: ${errText}`);
            }
            errors.push('DuckDuckGo: no results');
        } catch (e: any) {
            console.warn(`[searchWeb] DuckDuckGo exception: ${e?.message || e}`);
            errors.push(`DuckDuckGo: ${e?.message || 'exception'}`);
        }

        // 3. Wikipedia API (free, extracts)
        try {
            console.log('[searchWeb] Trying Wikipedia...');
            const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(trimmed)}&format=json&srlimit=${maxResults}`;
            const wikiRes = await fetch(wikiUrl, { headers: { 'User-Agent': 'StuddyHub-AI/1.0' } });
            console.log(`[searchWeb] Wikipedia HTTP ${wikiRes.status}`);
            if (wikiRes.ok) {
                const data = await wikiRes.json();
                const pages = data.query?.search || [];
                console.log(`[searchWeb] Wikipedia response: ${pages.length} pages`);
                if (pages.length) {
                    const results = pages.map((page: any) => ({
                        title: page.title,
                        snippet: page.snippet.replace(/<[^>]+>/g, ''),
                        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title)}`
                    }));
                    console.log(`[searchWeb] Wikipedia SUCCESS: ${results.length} results`);
                    return { success: true, results };
                }
            } else {
                const errText = (await wikiRes.text()).substring(0, 200);
                console.warn(`[searchWeb] Wikipedia HTTP ${wikiRes.status}: ${errText}`);
            }
            errors.push('Wikipedia: no results');
        } catch (e: any) {
            console.warn(`[searchWeb] Wikipedia exception: ${e?.message || e}`);
            errors.push(`Wikipedia: ${e?.message || 'exception'}`);
        }

        // 4. Gemini Grounding – last resort, using summary text as snippet
        const geminiKey = Deno.env.get('GEMINI_API_KEY');
        if (geminiKey) {
            const models = ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'];
            for (const model of models) {
                try {
                    console.log(`[searchWeb] Trying Gemini ${model}...`);
                    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`;
                    const res = await fetch(apiUrl, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            contents: [{ role: 'user', parts: [{ text: `Summarise the latest news about: ${trimmed}` }] }],
                            tools: [{ googleSearch: {} }]
                        })
                    });
                    console.log(`[searchWeb] Gemini ${model} HTTP ${res.status}`);
                    if (res.ok) {
                        const data = await res.json();
                        const candidate = data.candidates?.[0];
                        const summaryText = candidate?.content?.parts?.map((p: any) => p.text).join(' ') || '';
                        console.log(`[searchWeb] Gemini ${model}: summaryText=${summaryText.length} chars`);
                        if (summaryText) {
                            console.log(`[searchWeb] Gemini ${model} SUCCESS: ${summaryText.substring(0, 100)}...`);
                            return {
                                success: true,
                                results: [{
                                    title: `Search results for: ${trimmed}`,
                                    url: 'https://google.com',
                                    snippet: summaryText.substring(0, 800)
                                }]
                            };
                        }
                    } else {
                        const errText = (await res.text()).substring(0, 200);
                        console.warn(`[searchWeb] Gemini ${model} HTTP ${res.status}: ${errText}`);
                        errors.push(`Gemini ${model}: HTTP ${res.status}`);
                    }
                } catch (e: any) {
                    console.warn(`[searchWeb] Gemini ${model} exception: ${e?.message || e}`);
                    errors.push(`Gemini ${model}: ${e?.message || 'exception'}`);
                }
            }
        } else {
            console.log('[searchWeb] Gemini: no API key, skipping');
        }

        // If all fail, return informative error
        const errorDetail = errors.length > 0 ? ` (${errors.join('; ')})` : '';
        console.warn(`[searchWeb] All backends failed${errorDetail}`);
        return {
            success: false,
            results: [],
            error: `Search temporarily unavailable. Please try again in a few minutes.${errorDetail}`
        };
    }

    async fetchAndSaveWebResource(userId: string, params: { url: string, title?: string }) {
        const targetUrl = (params.url || '').trim();
        if (!targetUrl) return { success: false, error: 'URL is required' };

        const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
        const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
        const endpoint = `${supabaseUrl}/functions/v1/fetch-web-url`;

        const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${serviceKey}`
            },
            body: JSON.stringify({
                userId,
                url: targetUrl,
                title: params.title || ''
            })
        });

        if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            return { success: false, error: errJson.error || `Failed to fetch web resource (HTTP ${res.status})` };
        }

        const data = await res.json();
        return {
            success: true,
            message: `Web resource successfully imported to your course documents!`,
            document: data.documents?.[0] || null
        };
    }
}