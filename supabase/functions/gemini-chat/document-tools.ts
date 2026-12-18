// document-tools.ts
// Lazy document access for chat.
//
// Documents attached to a chat session stay available for the whole session,
// but their full text is NOT pasted into every prompt. Instead the model gets
// a short outline (id, title, page count, small preview) and can call the
// read_document tool only when the answer needs the real text. This keeps the
// context small for messages that do not need the document.

export interface LazyDocument {
  id: string;
  title: string;
  content: string;
}

const SMALL_DOC_CHARS = 6000;
const PREVIEW_CHARS = 700;
const MAX_EXCERPT_CHARS = 6000;
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where', 'which',
  'from', 'have', 'has', 'are', 'was', 'were', 'you', 'your', 'about', 'into',
  'can', 'could', 'would', 'should', 'does', 'did', 'how', 'why', 'who', 'not',
  'but', 'all', 'any', 'more', 'most', 'some', 'there', 'their', 'they', 'them',
]);

function clean(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function truncate(text: string, max: number): string {
  const t = text || '';
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function tokenize(text: string): string[] {
  return clean(text).toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
}

export function countDocumentPages(content: string): number {
  const matches = (content || '').match(/---\s*Page\s+\d+\s*---/gi);
  if (matches && matches.length > 0) return matches.length;
  return Math.max(1, Math.ceil((content || '').length / 2500));
}

interface DocChunk {
  page: number | null;
  text: string;
}

function splitIntoChunks(content: string): DocChunk[] {
  const text = content || '';
  if (!text.trim()) return [];
  const marker = /---\s*Page\s+(\d+)\s*---/gi;
  const marks: Array<{ index: number; page: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = marker.exec(text)) !== null) {
    marks.push({ index: m.index, page: Number(m[1]) || marks.length + 1 });
  }
  if (marks.length > 0) {
    const out: DocChunk[] = [];
    for (let i = 0; i < marks.length; i++) {
      const start = marks[i].index + text.slice(marks[i].index).match(/^---\s*Page\s+\d+\s*---/i)![0].length;
      const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
      const pageText = text.slice(start, end).trim();
      if (!pageText) continue;
      for (let pos = 0; pos < pageText.length; pos += 2400) {
        out.push({ page: marks[i].page, text: pageText.slice(pos, pos + 2400).trim() });
      }
    }
    return out.filter((c) => c.text);
  }
  const out: DocChunk[] = [];
  for (let pos = 0; pos < text.length; pos += 2400) {
    out.push({ page: null, text: text.slice(pos, pos + 2400).trim() });
  }
  return out.filter((c) => c.text);
}

function pageList(content: string): Array<{ page: number | null; text: string }> {
  // group consecutive chunks that share a page number
  const chunks = splitIntoChunks(content);
  const pages: Array<{ page: number | null; text: string }> = [];
  for (const c of chunks) {
    const last = pages[pages.length - 1];
    if (last && last.page !== null && last.page === c.page) {
      last.text = `${last.text}\n${c.text}`;
    } else {
      pages.push({ page: c.page, text: c.text });
    }
  }
  return pages;
}

/**
 * Short, token-cheap description of attached documents. Long documents list
 * only a preview and tell the model to use read_document when it needs details.
 */
export function buildLazyDocumentContext(documents: LazyDocument[]): string {
  const docs = (documents || []).filter((d) => d && d.id && (d.content || '').trim());
  if (docs.length === 0) return '';
  const blocks: string[] = [];
  let hasLongDoc = false;
  for (const doc of docs) {
    const pages = countDocumentPages(doc.content);
    const chars = doc.content.length;
    if (chars <= SMALL_DOC_CHARS) {
      blocks.push(
        `Document id: ${doc.id}\nTitle: ${doc.title}\nPages: ${pages}\nContent:\n${doc.content}`
      );
    } else {
      hasLongDoc = true;
      blocks.push(
        `Document id: ${doc.id}\nTitle: ${doc.title}\nPages: ${pages}\nCharacters: ${chars}\nPreview (start of document only):\n${truncate(clean(doc.content), PREVIEW_CHARS)}`
      );
    }
  }
  let header = '=== ATTACHED SESSION DOCUMENTS ===\n';
  if (hasLongDoc) {
    header += 'Long documents show only a short preview. To read the real text of a long document, call the read_document tool with its document id and a query (what you need) or a page number. Call it only when the answer needs that document. Never claim you read a part you did not read.\n\n';
  }
  return `${header}${blocks.join('\n\n---\n\n')}`;
}

/**
 * Execute the read_document tool. The model passes a document id (or title)
 * and either a query or a page. Only documents attached to this chat session
 * and owned by the user are readable.
 */
export async function executeReadDocumentTool(
  supabase: any,
  userId: string,
  allowedDocumentIds: string[],
  args: any,
): Promise<any> {
  try {
    const allowed = Array.from(new Set((allowedDocumentIds || []).filter(Boolean)));
    const allowedSet = new Set(allowed);

    const rawDoc = String(args?.document_id || args?.documentId || args?.document || args?.title || '').trim();
    const queryText = String(args?.query || args?.question || '').trim();
    const rawPage = args?.page ?? args?.page_number ?? null;
    const pageNum = rawPage !== null && rawPage !== undefined && Number.isFinite(Number(rawPage))
      ? Math.max(1, Math.floor(Number(rawPage)))
      : null;

    // A document to read can be attached to this chat OR any other document in
    // the user's library. Always scope every query to the user's own rows.
    const { data: metaRows, error: metaError } = await supabase
      .from('documents')
      .select('id, title, file_name, updated_at')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false })
      .limit(300);
    if (metaError) return { success: false, error: `Could not load documents: ${metaError.message}` };

    const metas = (metaRows || []).filter((d: any) => d && d.id);
    if (metas.length === 0) {
      return { success: false, error: 'You have no documents in your library to read.' };
    }
    // Prefer documents attached to this session when two files share a name.
    const ordered = [
      ...metas.filter((d: any) => allowedSet.has(d.id)),
      ...metas.filter((d: any) => !allowedSet.has(d.id)),
    ];
    const names = (d: any) => [String(d.title || ''), String(d.file_name || '')].filter(Boolean);
    const hasName = (d: any, needle: string) =>
      names(d).some((n) => n.toLowerCase() === needle);
    const nameIncludes = (d: any, needle: string) =>
      names(d).some((n) => {
        const l = n.toLowerCase();
        return l.includes(needle) || (l.length >= 3 && needle.includes(l));
      });

    let chosen: any = null;
    if (rawDoc) {
      const needle = rawDoc.toLowerCase();
      chosen = ordered.find((d: any) => d.id === rawDoc)
        || ordered.find((d: any) => hasName(d, needle))
        || (needle.length >= 3 ? ordered.find((d: any) => nameIncludes(d, needle)) : null)
        || null;
    }
    if (!chosen && !rawDoc) {
      if (allowed.length > 0) {
        chosen = ordered.find((d: any) => d.id === allowed[0]) || ordered[0];
      } else if (ordered.length === 1) {
        chosen = ordered[0];
      }
    }
    if (!chosen) {
      const list = ordered.slice(0, 20)
        .map((d: any) => `${d.title || d.file_name || 'Document'} (id: ${d.id})`)
        .join('; ');
      return {
        success: false,
        error: rawDoc
          ? `Document "${rawDoc}" is not in the user's library. Pick the id or title from this list: ${list}`
          : `Which document do you want to read? Pass document_id. Documents: ${list}`,
      };
    }

    const { data: docRow, error } = await supabase
      .from('documents')
      .select('id, title, file_name, content_extracted')
      .eq('user_id', userId)
      .eq('id', chosen.id)
      .maybeSingle();
    if (error) return { success: false, error: `Could not load document: ${error.message}` };
    if (!docRow || typeof docRow.content_extracted !== 'string' || !docRow.content_extracted.trim()) {
      return { success: false, error: `Document "${chosen.title || chosen.file_name || chosen.id}" has no extracted text to read.` };
    }
    const doc: LazyDocument = {
      id: docRow.id,
      title: docRow.title || docRow.file_name || 'Document',
      content: String(docRow.content_extracted),
    };

    const pages = pageList(doc.content);
    const pageCount = countDocumentPages(doc.content);

    // Page read: return the requested page (and the next page when short).
    if (pageNum !== null && !queryText) {
      const hitIdx = pages.findIndex((p) => p.page === pageNum);
      let picked: Array<{ page: number | null; text: string }> = [];
      if (hitIdx >= 0) {
        picked = [pages[hitIdx]];
        const next = pages[hitIdx + 1];
        if (next && picked[0].text.length < 2500) picked.push(next);
      } else {
        // Fall back to a positional slice when the document has no page marks.
        const chunk = pages[pageNum - 1];
        if (chunk) picked = [chunk];
      }
      if (picked.length === 0) {
        return {
          success: false,
          error: `Page ${pageNum} is outside this document (it has ${pageCount} pages).`,
        };
      }
      const excerpt = truncate(
        picked.map((p) => (p.page !== null ? `[Page ${p.page}]\n${p.text}` : p.text)).join('\n\n'),
        MAX_EXCERPT_CHARS,
      );
      return {
        success: true,
        data: {
          document_id: doc.id,
          title: doc.title,
          page_count: pageCount,
          page: pageNum,
          excerpt,
        },
      };
    }

    // Query read: rank chunks by keyword overlap and return the best matches.
    if (queryText) {
      const queryTokens = Array.from(new Set(tokenize(queryText)));
      const chunks = splitIntoChunks(doc.content);
      if (queryTokens.length === 0 || chunks.length === 0) {
        return {
          success: true,
          data: {
            document_id: doc.id,
            title: doc.title,
            page_count: pageCount,
            excerpt: truncate(clean(doc.content), 1500),
            note: 'No search words matched; showing the start of the document.',
          },
        };
      }
      const scored = chunks.map((chunk) => {
        const lower = chunk.text.toLowerCase();
        const tokens = new Set(tokenize(chunk.text));
        let score = 0;
        for (const t of queryTokens) {
          if (tokens.has(t)) score += 1;
        }
        const phrase = clean(queryText).toLowerCase();
        if (phrase.length >= 8 && lower.includes(phrase)) score += 4;
        return { ...chunk, score };
      }).filter((c) => c.score > 0);
      scored.sort((a, b) => b.score - a.score || (a.page ?? 9999) - (b.page ?? 9999));
      if (scored.length === 0) {
        return {
          success: true,
          data: {
            document_id: doc.id,
            title: doc.title,
            page_count: pageCount,
            excerpt: truncate(clean(doc.content), 1500),
            note: 'No part matched those words; showing the start of the document. Try another query or a page number.',
          },
        };
      }
      const picked: string[] = [];
      const seen = new Set<string>();
      let total = 0;
      for (const item of scored) {
        const key = `${item.page}:${item.text.slice(0, 60)}`;
        if (seen.has(key)) continue;
        const label = item.page !== null ? `[Page ${item.page}]\n` : '';
        const block = `${label}${item.text}`;
        if (picked.length >= 4 || total + block.length > MAX_EXCERPT_CHARS) break;
        seen.add(key);
        picked.push(block);
        total += block.length;
      }
      return {
        success: true,
        data: {
          document_id: doc.id,
          title: doc.title,
          page_count: pageCount,
          excerpt: truncate(picked.join('\n\n---\n\n'), MAX_EXCERPT_CHARS),
        },
      };
    }

    // No query and no page: return an outline (page starts) and the opening.
    const outline = pages.slice(0, 30).map((p, i) => {
      const firstLine = clean(p.text).slice(0, 120);
      return `${p.page !== null ? `p. ${p.page}` : `part ${i + 1}`}: ${firstLine}`;
    }).join('\n');
    return {
      success: true,
      data: {
        document_id: doc.id,
        title: doc.title,
        page_count: pageCount,
        outline,
        excerpt: truncate(clean(doc.content), 1200),
        note: 'Ask with a query or a page number to read a specific part.',
      },
    };
  } catch (e: any) {
    return { success: false, error: `read_document failed: ${e?.message || String(e)}` };
  }
}
