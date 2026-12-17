# PDF Upload Processing Flow

How a PDF moves through `document-processor` and `resume-processing` after the CPU-budget fix.

> Diagrams use Mermaid. GitHub renders them automatically. In VS Code use **Markdown Preview Enhanced** or **Markdown Preview Mermaid Support**, then press `Ctrl+Shift+V`.

---

## 1. Upload → first extraction attempt

```mermaid
flowchart TD
    U["Upload PDF"] --> Q{"Arrival"}
    Q -->|"base64 in request"| A["document-processor<br/>early storage + DB row"]
    Q -->|"chunkPaths or<br/>large file_url"| B["Saved as partial<br/>cursor.lastPage = 0"]

    A --> T{"Tier by base64 size"}
    T -->|"≤ 10 MB"| S["SMALL<br/>processWithMultipleLibraries"]
    T -->|"10–40 MB"| M["MEDIUM<br/>processLargeFileTiered"]
    T -->|"> 40 MB"| L["LARGE<br/>processLargeFileTiered"]

    S --> X["extractPdfTextForInvocation<br/>open PDF once"]
    M --> X
    L --> X

    X --> P["pdf.js page loop<br/>400ms budget<br/>always ≥ 1 page<br/>stop at page boundary"]

    P --> D{"Stopped because"}
    D -->|"last page reached"| C["completed"]
    D -->|"400ms budget spent"| R["partial<br/>save text + cursor<br/>lastPage / totalPages"]
    D -->|"2MB text cap"| K["small: completed + truncated<br/>medium/large: partial + cursor"]

    R --> L2["Client drives<br/>/resume-processing"]
    B --> L2
    C --> E["Document ready"]
```

---

## 2. What one invocation does with its 400ms budget

```text
Invocation starts
│
├─ open PDF once with pdf.js (in-process)
│    → NullStandardFontDataFactory: no font fetches
│    → verbosity: 0: no warning spam
│
├─ page 1  [always processed]
├─ clock < 400ms? → page 2
├─ clock < 400ms? → page 3
├─ clock < 400ms? → page 4
├─ ...
├─ clock ≥ 400ms? → STOP at page boundary
│
├─ release page resources, destroy PDF
└─ return { fullText, lastPageProcessed,
            totalPages, isComplete }
```

`isComplete = (lastPageProcessed == totalPages)`

### Example: 23-page PDF

```text
Upload request : pages  1– 6  → budget spent → partial, cursor  6/23
Resume round 1 : pages  7–11  → 5-page cap   → partial, cursor 11/23
Resume round 2 : pages 12–16  → 5-page cap   → partial, cursor 16/23
Resume round 3 : pages 17–21  → 5-page cap   → partial, cursor 21/23
Resume round 4 : pages 22–23  → last page    → completed
```

---

## 3. Resume loop (client-driven)

```mermaid
flowchart TD
    A["Web client polls<br/>partial doc ~4s"] --> B["POST /resume-processing<br/>{ userId, documentId }"]
    B --> C["Claim round lock<br/>round_locked_at"]
    C --> D["Fetch PDF<br/>file_url or assemble chunks"]
    D --> E["startPage = lastPage + 1<br/>max 5 pages AND 400ms budget<br/>always ≥ 1 page"]
    E --> F["Append text<br/>1MB DB cap<br/>update cursor"]
    F --> G{"Last page?"}
    G -->|"No"| H["status = partial<br/>try again next round"]
    H -.-> A
    G -->|"Yes"| I["status = completed"]
```

---

## 4. Document status lifecycle

```mermaid
stateDiagram-v2
    [*] --> Active: upload / early save
    Active --> Completed: all pages done
    Active --> Partial: budget stop<br/>or chunked/large intake
    Active --> Failed: extraction error
    Partial --> Partial: resume round<br/>cursor advances
    Partial --> Completed: last page reached
    Partial --> Failed: 5 failed attempts
    Completed --> [*]
    Failed --> [*]
```

The watchdog also flips rows stuck in `processing` to `partial` with a cursor after the stale timeout, and auto-resumes idle `partial` rows that have a cursor and file URL.

---

## 5. Failure / fallback behavior

- **pdf.js throws:** falls back to Gemini inline extraction only when the PDF is ≤ 14 MB and the buffer is still intact. Larger PDFs fail fast with a clear error instead of sending an oversized payload.
- **Gemini hits MAX_TOKENS:** returns partial with `lastPage = 0`; the client gives up after 3 stalled rounds.
- **No progress:** failed rounds increment `processing_attempts`; status becomes `failed` after 5 failed attempts. The client fails the job after 3 rounds with an unchanged cursor/status/error.
- **Stuck `processing` rows:** watchdog rescues them to `partial` with a cursor.

---

## 6. Key numbers

- **`PDF_INVOCATION_BUDGET_MS` = 400ms** — max pdf.js work per request/round; checked between pages.
- **`PDF_PAGES_PER_CHUNK` = 5** — max pages extracted per resume round (still budget-limited).
- **Guaranteed progress = ≥ 1 page** — every invocation advances `lastPage`, so the client never sees a stalled round.
- **`MAX_SINGLE_FILE_CONTENT` = 2 MB** — extracted-text cap inside the function.
- **DB content cap = 1 MB** — `content_extracted` column truncation.
- **`GEMINI_INLINE_PDF_MAX_BYTES` = 14 MB** — Gemini fallback ceiling.
- **Tiers:** SMALL ≤ 10 MB, MEDIUM 10–40 MB, LARGE > 40 MB (base64 size).
- **Client poll:** ~4s per round; fails after 3 no-progress rounds.

---

## 7. Why the old crash is gone

**Before:** one request parsed the whole PDF while retrying failed standard-font fetches on every page → 2.3s+ CPU and 97 warning lines → `546 CPU Time exceeded`.

**Now:** pdf.js never fetches standard fonts, each invocation does at most ~400ms of pdf.js work, and any remaining pages continue through the resumable cursor flow in later rounds.
