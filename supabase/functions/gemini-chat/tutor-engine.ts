// tutor-engine.ts
// General tutoring architecture for Professor Ollie.
//
// Core loop for each turn:
//   1. OBSERVE  – load persisted learner state + conversation + source library.
//   2. DIAGNOSE – a small "tutor director" model updates the learner model from
//                 the student's last reply and chooses ONE pedagogical move.
//   3. GROUND   – retrieve only the source pages needed for this turn.
//   4. BRIEF    – give the main teaching model a strict director brief.
//   5. VERIFY   – check the generated reply against the plan and save state.
//
// The director is optional: if it fails, a deterministic policy still chooses a
// safe move so tutoring never stalls.

export type TutorPhase = 'orient' | 'diagnose' | 'teach' | 'practice' | 'review' | 'exam' | 'wrap';

export type TutorMove =
  | 'orient'
  | 'diagnose'
  | 'teach'
  | 'explain'
  | 'example'
  | 'check'
  | 'feedback_correct'
  | 'feedback_partial'
  | 'feedback_wrong'
  | 'reteach'
  | 'practice'
  | 'review'
  | 'answer_meta'
  | 'wrap';

export type AnswerQuality = 'correct' | 'partial' | 'incorrect' | 'no_answer' | 'asks_to_learn' | 'meta' | 'off_topic';

export interface TutorConcept {
  name: string;
  status: 'unseen' | 'taught' | 'needs_review' | 'mastered';
  evidence?: string;
  updatedAt: string;
}

export interface PendingQuestion {
  concept: string;
  question: string;
  expectedAnswer?: string;
  kind: 'check' | 'exam' | 'preference';
  askedAtTurn: number;
}

export interface TutorState {
  version: 1;
  startedAt: string;
  updatedAt: string;
  subject: string | null;
  currentTopic: string | null;
  currentObjective: string | null;
  phase: TutorPhase;
  goals: string[];
  rules: string[];
  timeBudgetMinutes: number | null;
  concepts: TutorConcept[];
  pendingQuestion: PendingQuestion | null;
  misconceptions: string[];
  documentIds: string[];
  lastMove: TutorMove | null;
  turnCount: number;
}

export interface TutorProfile {
  strengths: string[];
  gaps: string[];
  updatedAt?: string;
}

export interface TutorDecision {
  diagnosis: { answerQuality: AnswerQuality; note: string };
  stateUpdates: {
    subject?: string | null;
    topic?: string | null;
    objective?: string | null;
    timeBudgetMinutes?: number | null;
    rules?: string[];
    conceptsTaught?: string[];
    conceptsMastered?: string[];
    misconceptions?: string[];
    resolvedMisconceptions?: string[];
  };
  move: TutorMove;
  targetConcept: string | null;
  objective: string;
  evidenceQueries: string[];
  fullDocumentNeeded?: boolean;
  mustDo: string[];
  mustNotDo: string[];
  nextQuestion: { concept: string; question: string; expectedAnswer?: string; kind?: 'check' | 'exam' } | null;
  brief: string;
}

export interface TutorDocument {
  id: string;
  title: string;
  content: string;
}

export interface SourceChunk {
  docId: string;
  docTitle: string;
  page: number | null;
  text: string;
}

export interface EvidenceChunk extends SourceChunk {
  score: number;
}

export interface TutorTurnInput {
  state: TutorState | null;
  profile: TutorProfile | null;
  recentMessages: Array<{ role: string; content: string }>;
  userMessage: string;
  documents: TutorDocument[];
  documentIds: string[];
  now?: Date;
  /** Calls the director model with a system prompt and a user prompt. */
  director: (systemInstruction: string, userPrompt: string) => Promise<string | null>;
}

export interface TutorTurnResult {
  state: TutorState;
  decision: TutorDecision;
  evidence: EvidenceChunk[];
  brief: string;
  profile: TutorProfile;
  director: 'llm' | 'fallback';
}

const TUTOR_MOVES: TutorMove[] = [
  'orient', 'diagnose', 'teach', 'explain', 'example', 'check',
  'feedback_correct', 'feedback_partial', 'feedback_wrong', 'reteach',
  'practice', 'review', 'answer_meta', 'wrap',
];

const ANSWER_QUALITIES: AnswerQuality[] = [
  'correct', 'partial', 'incorrect', 'no_answer', 'asks_to_learn', 'meta', 'off_topic',
];

const PHASE_BY_MOVE: Record<TutorMove, TutorPhase> = {
  orient: 'orient',
  diagnose: 'diagnose',
  teach: 'teach',
  explain: 'teach',
  example: 'teach',
  check: 'practice',
  feedback_correct: 'practice',
  feedback_partial: 'practice',
  feedback_wrong: 'practice',
  reteach: 'teach',
  practice: 'practice',
  review: 'review',
  answer_meta: 'orient',
  wrap: 'wrap',
};

const TEACHING_MOVES = new Set<TutorMove>(['teach', 'explain', 'example', 'reteach']);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'what', 'when', 'where', 'which',
  'your', 'you', 'are', 'was', 'were', 'can', 'could', 'would', 'should', 'about', 'into',
  'them', 'then', 'than', 'but', 'not', 'all', 'any', 'how', 'why', 'who', 'does', 'did',
  'please', 'explain', 'tell', 'show', 'give', 'help', 'teach', 'learn', 'study', 'student',
  'page', 'pages', 'document', 'documents', 'notes', 'note', 'handout',
]);

export function createInitialTutorState(opts: { documentIds?: string[]; now?: Date } = {}): TutorState {
  const iso = (opts.now || new Date()).toISOString();
  return {
    version: 1,
    startedAt: iso,
    updatedAt: iso,
    subject: null,
    currentTopic: null,
    currentObjective: null,
    phase: 'orient',
    goals: [],
    rules: [],
    timeBudgetMinutes: null,
    concepts: [],
    pendingQuestion: null,
    misconceptions: [],
    documentIds: uniqueStrings(opts.documentIds || []),
    lastMove: null,
    turnCount: 0,
  };
}

export function emptyTutorProfile(): TutorProfile {
  return { strengths: [], gaps: [] };
}

export function normalizeTutorState(raw: any, fallbackDocumentIds: string[] = []): TutorState {
  if (!raw || typeof raw !== 'object') return createInitialTutorState({ documentIds: fallbackDocumentIds });
  const base = createInitialTutorState({ documentIds: fallbackDocumentIds });
  const state: TutorState = {
    ...base,
    ...raw,
    version: 1,
    phase: (raw.phase && ['orient', 'diagnose', 'teach', 'practice', 'review', 'exam', 'wrap'].includes(raw.phase)) ? raw.phase : base.phase,
    goals: uniqueStrings(Array.isArray(raw.goals) ? raw.goals : []),
    rules: uniqueStrings(Array.isArray(raw.rules) ? raw.rules : []),
    misconceptions: uniqueStrings(Array.isArray(raw.misconceptions) ? raw.misconceptions : []),
    documentIds: uniqueStrings([...(Array.isArray(raw.documentIds) ? raw.documentIds : []), ...fallbackDocumentIds]),
    concepts: Array.isArray(raw.concepts) ? raw.concepts.filter((c: any) => c && typeof c.name === 'string' && c.name.trim()) : [],
    pendingQuestion: raw.pendingQuestion && typeof raw.pendingQuestion === 'object' && raw.pendingQuestion.concept
      ? raw.pendingQuestion
      : null,
    lastMove: raw.lastMove && TUTOR_MOVES.includes(raw.lastMove) ? raw.lastMove : null,
    turnCount: Number.isFinite(raw.turnCount) ? Math.max(0, Number(raw.turnCount)) : 0,
  };
  return state;
}

export function normalizeTutorProfile(raw: any): TutorProfile {
  if (!raw || typeof raw !== 'object') return emptyTutorProfile();
  return {
    strengths: uniqueStrings(Array.isArray(raw.strengths) ? raw.strengths : []),
    gaps: uniqueStrings(Array.isArray(raw.gaps) ? raw.gaps : []),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// DECISION (LLM director)
// ─────────────────────────────────────────────────────────────────────────────

export function buildDirectorPrompt(input: {
  state: TutorState;
  profile: TutorProfile;
  recentMessages: Array<{ role: string; content: string }>;
  userMessage: string;
  documents: TutorDocument[];
  now: Date;
}): { systemInstruction: string; userPrompt: string } {
  const { state, profile, recentMessages, userMessage, documents, now } = input;
  const systemInstruction = `You are the pedagogical director for Professor Ollie, a human-like AI tutor.
You do NOT write the student-facing reply. You decide the single best next teaching move.
Return ONLY a valid JSON object. No markdown, no prose outside JSON.

HOW A REAL HUMAN TUTOR THINKS:
1. OBSERVE the student's last message against the pending question. Did they answer correctly, partially, wrongly, ask for help, or change topic?
2. UPDATE the learner model with evidence. Never mark a concept mastered from one lucky answer.
3. CHOOSE ONE MOVE. Teach one small idea before asking the student to use it. Never quiz a concept that has not been taught in this session, unless the student explicitly asked for a diagnostic, mock exam, or exam mode.
4. SHRINK THE STEP when the student is confused, rushed, or says they were never taught. Apologise briefly in the brief and re-teach from a simpler base with a concrete example.
5. ADVANCE when the student shows understanding: brief specific praise, then either harder practice or the next concept.
6. RESPECT the student's rules, time budget, and document scope. Use the current time to track time spent.
7. GROUND everything in the attached source. Write evidenceQueries (1-4 short search queries) so the server can fetch the exact pages needed. Do not ask for the whole document unless the student wants whole-document work.
8. ONE question at a time. The nextQuestion is the single check question the tutor may ask at the end of this turn. It can be null if this turn should only explain or orient.
9. A real tutor is warm, concise, patient, and uses the student's interests. It reacts to what the student actually said.

JSON SCHEMA:
{
  "diagnosis": { "answerQuality": "correct|partial|incorrect|no_answer|asks_to_learn|meta|off_topic", "note": "one sentence of evidence" },
  "stateUpdates": {
    "subject": "string or null (only change when clear)",
    "topic": "string or null (only change when clear)",
    "objective": "string or null",
    "timeBudgetMinutes": "number or null (e.g. 180 when student says 3 hours)",
    "rules": ["student rules to remember for the whole session"],
    "conceptsTaught": ["concepts this turn teaches"],
    "conceptsMastered": ["concepts the student just showed mastery of"],
    "misconceptions": ["misconceptions shown by the student"],
    "resolvedMisconceptions": ["misconceptions now fixed"]
  },
  "move": "${TUTOR_MOVES.join('|')}",
  "targetConcept": "concept being taught/checked, or null for orient/meta",
  "objective": "one sentence goal for THIS turn",
  "evidenceQueries": ["short source queries for this turn"],
  "fullDocumentNeeded": false,
  "mustDo": ["specific actions the reply must take"],
  "mustNotDo": ["specific pitfalls the reply must avoid"],
  "nextQuestion": { "concept": "name", "question": "one short question", "expectedAnswer": "short", "kind": "check|exam" } or null,
  "brief": "2-4 sentence natural-language lesson plan for the tutor model"
}`;

  const history = recentMessages.slice(-10).map((m) => {
    const role = m.role === 'assistant' || m.role === 'model' ? 'TUTOR' : 'STUDENT';
    return `${role}: ${truncate(cleanText(m.content), 700)}`;
  }).join('\n');

  const docOutlines = documents.length > 0
    ? documents.map((d) => `- ${d.title} (${countPages(d.content)} pages; ${d.content.length} chars)\n${truncate(cleanText(d.content), 700)}`).join('\n\n')
    : '(no attached library documents)';

  const userPrompt = `CURRENT TIME: ${now.toISOString()} (${now.toUTCString()})

LEARNER STATE:
${JSON.stringify(state, null, 2)}

CROSS-SESSION LEARNER PROFILE:
${JSON.stringify(profile, null, 2)}

ATTACHED SOURCES (outline only — request pages with evidenceQueries):
${docOutlines}

RECENT CONVERSATION:
${history || '(no previous turns)'}

STUDENT'S NEW MESSAGE:
"${cleanText(userMessage)}"

Decide the single best next tutoring move now. Return only the JSON object.`;

  return { systemInstruction, userPrompt };
}

const META_QUESTION_RE = /\b(decides?\s+whether\s+your\s+answer|whether\s+your\s+answer\s+is\s+correct|your\s+answer\s+(?:to\s+.+?)?\s*is\s+correct|is\s+your\s+answer\s+correct)\b/i;

function isUsableCheckQuestion(question: string): boolean {
  const q = (question || '').trim();
  if (q.length < 4 || q.length > 300) return false;
  if (META_QUESTION_RE.test(q)) return false;
  return true;
}

export function parseDirectorDecision(raw: string | null | undefined): TutorDecision | null {
  if (!raw || typeof raw !== 'string') return null;
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  let obj: any;
  try {
    obj = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const move = typeof obj.move === 'string' && TUTOR_MOVES.includes(obj.move as TutorMove)
    ? (obj.move as TutorMove)
    : null;
  if (!move) return null;

  const su = obj.stateUpdates && typeof obj.stateUpdates === 'object' ? obj.stateUpdates : {};
  const diagnosisRaw = obj.diagnosis && typeof obj.diagnosis === 'object' ? obj.diagnosis : {};
  const answerQuality = typeof diagnosisRaw.answerQuality === 'string' && ANSWER_QUALITIES.includes(diagnosisRaw.answerQuality as AnswerQuality)
    ? (diagnosisRaw.answerQuality as AnswerQuality)
    : 'off_topic';

  const nextQ = obj.nextQuestion && typeof obj.nextQuestion === 'object' && typeof obj.nextQuestion.concept === 'string' && typeof obj.nextQuestion.question === 'string' && String(obj.nextQuestion.concept).trim() && isUsableCheckQuestion(String(obj.nextQuestion.question))
    ? {
        concept: String(obj.nextQuestion.concept).trim(),
        question: String(obj.nextQuestion.question).trim(),
        expectedAnswer: typeof obj.nextQuestion.expectedAnswer === 'string' ? obj.nextQuestion.expectedAnswer.trim() : undefined,
        kind: obj.nextQuestion.kind === 'exam' ? 'exam' as const : 'check' as const,
      }
    : null;

  const decision: TutorDecision = {
    diagnosis: {
      answerQuality,
      note: typeof diagnosisRaw.note === 'string' ? diagnosisRaw.note.trim() : '',
    },
    stateUpdates: {
      subject: typeof su.subject === 'string' && su.subject.trim() ? su.subject.trim() : undefined,
      topic: typeof su.topic === 'string' && su.topic.trim() ? su.topic.trim() : undefined,
      objective: typeof su.objective === 'string' && su.objective.trim() ? su.objective.trim() : undefined,
      timeBudgetMinutes: Number.isFinite(su.timeBudgetMinutes) ? Math.max(1, Math.min(600, Number(su.timeBudgetMinutes))) : undefined,
      rules: stringArray(su.rules),
      conceptsTaught: stringArray(su.conceptsTaught),
      conceptsMastered: stringArray(su.conceptsMastered),
      misconceptions: stringArray(su.misconceptions),
      resolvedMisconceptions: stringArray(su.resolvedMisconceptions),
    },
    move,
    targetConcept: typeof obj.targetConcept === 'string' && obj.targetConcept.trim() ? obj.targetConcept.trim() : null,
    objective: typeof obj.objective === 'string' ? obj.objective.trim() : '',
    evidenceQueries: stringArray(obj.evidenceQueries),
    fullDocumentNeeded: obj.fullDocumentNeeded === true,
    mustDo: stringArray(obj.mustDo),
    mustNotDo: stringArray(obj.mustNotDo),
    nextQuestion: nextQ,
    brief: typeof obj.brief === 'string' ? obj.brief.trim() : '',
  };
  return decision;
}

// ─────────────────────────────────────────────────────────────────────────────
// DETERMINISTIC FALLBACK POLICY
// ─────────────────────────────────────────────────────────────────────────────

const CONFUSION_RE = /\b(i\s*(?:do\s*not|don'?t|dont)\s*know|no\s*idea|not\s*sure|i\s*am\s*confused|i'?m\s*confused|confused|lost|stuck|haven'?t\s*(?:read|opened|learned|learnt|studied)|have\s*not\s*(?:read|opened|learned|learnt|studied)|never\s*(?:taught|learned|learnt|seen)|you\s*(?:never|didn'?t|did\s*not|haven'?t)\s*teach)/i;
const EXPLAIN_RE = /\b(explain|what\s+does|what\s+is|what\s+are|how\s+do|why|meaning|define|hint|help|example|again|simpler|slow(?:er)?)\b/i;
const META_RE = /\b(time|hours?|minutes?|schedule|plan|how\s+long|syllabus|exam\s+date|study\s+plan)\b/i;

export function buildFallbackDecision(input: {
  state: TutorState;
  userMessage: string;
  now?: Date;
}): TutorDecision {
  const { state, userMessage } = input;
  const msg = cleanText(userMessage);
  const pending = state.pendingQuestion;
  const timeBudget = parseTimeBudgetMinutes(msg);
  const rules = extractRuleLines(msg);

  if (pending) {
    if (CONFUSION_RE.test(msg)) {
      return {
        diagnosis: { answerQuality: 'asks_to_learn', note: 'Student is unsure or says the concept was not taught.' },
        stateUpdates: {
          conceptsTaught: [pending.concept],
          timeBudgetMinutes: timeBudget,
          rules,
        },
        move: 'reteach',
        targetConcept: pending.concept,
        objective: `Re-teach ${pending.concept} from the basics with one simple example.`,
        evidenceQueries: [pending.concept, msg].filter(Boolean),
        mustDo: [
          'Apologise briefly if the student says the concept was not taught.',
          `Explain ${pending.concept} from the start with one concrete example.`,
          'Ask one simple check question about the example.',
        ],
        mustNotDo: ['Do not blame the student.', 'Do not ask more than one question.'],
        nextQuestion: {
          concept: pending.concept,
          question: `In your own words, what is ${pending.concept}?`,
          kind: 'check',
        },
        brief: `The student is stuck on ${pending.concept}. Slow down and re-teach it from first principles with one worked example before asking a simpler check question.`,
      };
    }
    if (EXPLAIN_RE.test(msg)) {
      return {
        diagnosis: { answerQuality: 'asks_to_learn', note: 'Student asked for an explanation or hint.' },
        stateUpdates: {
          conceptsTaught: [pending.concept],
          timeBudgetMinutes: timeBudget,
          rules,
        },
        move: 'explain',
        targetConcept: pending.concept,
        objective: `Explain ${pending.concept} clearly, then check understanding.`,
        evidenceQueries: [pending.concept, msg].filter(Boolean),
        mustDo: [
          `Give a short, clear explanation of ${pending.concept} with an example from the source.`,
          'End with one short check question.',
        ],
        mustNotDo: ['Do not dump many facts at once.', 'Do not ask more than one question.'],
        nextQuestion: {
          concept: pending.concept,
          question: `Can you explain ${pending.concept} in one sentence?`,
          kind: 'check',
        },
        brief: `Answer the student's question about ${pending.concept} with one clear explanation and one example from the source.`,
      };
    }
    return {
      diagnosis: { answerQuality: 'partial', note: 'Student replied to the pending question.' },
      stateUpdates: {
        conceptsMastered: [],
        timeBudgetMinutes: timeBudget,
        rules,
      },
      move: 'feedback_partial',
      targetConcept: pending.concept,
      objective: `Respond to the student's answer about ${pending.concept}, then check again.`,
      evidenceQueries: [pending.concept, msg].filter(Boolean),
      mustDo: [
        `Give warm, specific feedback on the student's answer about ${pending.concept}.`,
        'Correct any error and explain the reason in one step.',
        'Ask one short follow-up question.',
      ],
      mustNotDo: ['Do not move to a new topic yet.', 'Do not ask more than one question.'],
      nextQuestion: {
        concept: pending.concept,
        question: `So, in one sentence, how would you describe ${pending.concept}?`,
        kind: 'check',
      },
      brief: `Give clear feedback on the student's answer about ${pending.concept}, fix the weak point, and ask one check question.`,
    };
  }

  const target = state.currentTopic || state.subject || state.currentObjective || topicFromMessage(msg) || 'the main topic';
  if (state.concepts.some((c) => c.status === 'taught' || c.status === 'mastered') && EXPLAIN_RE.test(msg)) {
    return {
      diagnosis: { answerQuality: 'asks_to_learn', note: 'Student is asking a question about the material.' },
      stateUpdates: {
        conceptsTaught: [target],
        timeBudgetMinutes: timeBudget,
        rules,
        topic: msg.length <= 80 ? null : state.currentTopic,
      },
      move: 'explain',
      targetConcept: target,
      objective: `Explain what the student asked about ${target}.`,
      evidenceQueries: [msg, target].filter(Boolean),
      mustDo: [
        'Answer the student\'s exact question first.',
        'Use one concrete example from the source and cite the page when the source gives one.',
        'End with one short check question.',
      ],
      mustNotDo: ['Do not restart the lesson.', 'Do not ask more than one question.'],
      nextQuestion: {
        concept: target,
        question: `Can you say in your own words what we just covered about ${target}?`,
        kind: 'check',
      },
      brief: `The student asked: "${truncate(msg, 160)}". Answer it directly for ${target}, using the source evidence, then ask one check question.`,
    };
  }

  return {
    diagnosis: { answerQuality: 'off_topic', note: 'No pending question. Start or continue the lesson.' },
    stateUpdates: {
      conceptsTaught: [target],
      timeBudgetMinutes: timeBudget,
      rules,
      topic: state.currentTopic || topicFromMessage(msg) || undefined,
      objective: state.currentObjective || `Help the student understand ${target}.`,
    },
    move: 'teach',
    targetConcept: target,
    objective: `Teach the first useful piece of ${target} with one example, then check.`,
    evidenceQueries: [msg, target].filter(Boolean),
    mustDo: [
      `Teach one small, useful idea about ${target} from the source.`,
      'Use the student\'s interests or a simple real-world example.',
      'Cite the page when the source gives one.',
      'End with ONE short check question on what you just taught.',
    ],
    mustNotDo: [
      'Do not quiz anything you have not taught in this session.',
      'Do not introduce the document again or restart the plan.',
      'Do not ask more than one question.',
    ],
    nextQuestion: {
      concept: target,
      question: `Which idea about ${target} did we just cover?`,
      kind: 'check',
    },
    brief: `Start or continue the lesson on ${target}. Teach one small concept with a concrete example from the source, then ask one simple check question.`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// STATE UPDATES
// ─────────────────────────────────────────────────────────────────────────────

function upsertConcept(state: TutorState, name: string, status: TutorConcept['status'], evidence: string | undefined, iso: string): void {
  const key = normalizeKey(name);
  const existing = state.concepts.find((c) => normalizeKey(c.name) === key);
  if (existing) {
    const rank = { unseen: 0, taught: 1, needs_review: 2, mastered: 3 };
    if (rank[status] >= rank[existing.status] || status === 'needs_review') {
      existing.status = status;
    }
    if (evidence) existing.evidence = evidence;
    existing.updatedAt = iso;
  } else {
    state.concepts.push({ name: name.trim(), status, evidence, updatedAt: iso });
  }
  if (state.concepts.length > 60) state.concepts = state.concepts.slice(-60);
}

export function applyTutorDecision(state: TutorState, decision: TutorDecision, now: Date = new Date()): TutorState {
  const iso = now.toISOString();
  const s: TutorState = JSON.parse(JSON.stringify(state));
  s.updatedAt = iso;
  s.lastMove = decision.move;
  s.phase = PHASE_BY_MOVE[decision.move];
  const su = decision.stateUpdates || {};

  if (su.subject) s.subject = su.subject;
  if (su.topic) s.currentTopic = su.topic;
  if (su.objective) s.currentObjective = su.objective;
  if (typeof su.timeBudgetMinutes === 'number') s.timeBudgetMinutes = su.timeBudgetMinutes;
  if (su.rules?.length) s.rules = uniqueStrings([...s.rules, ...su.rules]).slice(-12);

  // Consume the pending question with the diagnosis.
  if (s.pendingQuestion && decision.diagnosis) {
    const pc = s.pendingQuestion.concept;
    const q = decision.diagnosis.answerQuality;
    const note = decision.diagnosis.note || undefined;
    if (q === 'correct') upsertConcept(s, pc, 'mastered', note, iso);
    else if (q === 'partial' || q === 'incorrect') upsertConcept(s, pc, 'needs_review', note, iso);
    else if (q === 'asks_to_learn' || q === 'no_answer') upsertConcept(s, pc, 'taught', note, iso);
    if (q === 'incorrect' && note) s.misconceptions = uniqueStrings([...s.misconceptions, `${pc}: ${note}`]);
    if (q === 'correct' || q === 'partial' || q === 'incorrect' || q === 'asks_to_learn' || q === 'no_answer') {
      s.pendingQuestion = null;
    }
  }

  for (const c of su.conceptsTaught || []) upsertConcept(s, c, 'taught', undefined, iso);
  for (const c of su.conceptsMastered || []) upsertConcept(s, c, 'mastered', 'Director marked as mastered', iso);
  for (const m of su.misconceptions || []) s.misconceptions = uniqueStrings([...s.misconceptions, m]).slice(-20);
  for (const m of su.resolvedMisconceptions || []) {
    const key = normalizeKey(m);
    s.misconceptions = s.misconceptions.filter((x) => normalizeKey(x) !== key && !normalizeKey(x).includes(key));
  }

  // Teaching moves mean the target concept is now taught this session.
  if (decision.targetConcept && TEACHING_MOVES.has(decision.move)) {
    upsertConcept(s, decision.targetConcept, 'taught', undefined, iso);
  }

  if (decision.nextQuestion) {
    const concept = decision.nextQuestion.concept || decision.targetConcept || s.currentTopic || 'the topic';
    s.pendingQuestion = {
      concept,
      question: decision.nextQuestion.question,
      expectedAnswer: decision.nextQuestion.expectedAnswer,
      kind: decision.nextQuestion.kind || 'check',
      askedAtTurn: s.turnCount + 1,
    };
    // The director may plan a question on a concept it is teaching this turn.
    if (TEACHING_MOVES.has(decision.move)) upsertConcept(s, concept, 'taught', undefined, iso);
  }

  s.turnCount += 1;
  return s;
}

/**
 * Align the saved state with what the reply actually asked. If the reply has
 * no question, do not leave a ghost pending question in the learner model.
 */
export function finalizeTutorStateAfterReply(
  state: TutorState,
  replyText: string,
  decision: TutorDecision,
  now: Date = new Date(),
): { state: TutorState; askedQuestion: string | null; violations: string[] } {
  const s: TutorState = JSON.parse(JSON.stringify(state));
  const asked = extractLastQuestion(replyText);
  const violations = validateTutorReply(replyText, s, decision);

  if (asked && s.pendingQuestion) {
    s.pendingQuestion.question = asked;
  } else if (!asked) {
    s.pendingQuestion = null;
  }
  // If the reply asks a question, the concept should be marked taught only if
  // the director planned it as part of teaching; otherwise keep the plan state.
  s.updatedAt = now.toISOString();
  return { state: s, askedQuestion: asked, violations };
}

export function validateTutorReply(replyText: string, state: TutorState, decision: TutorDecision): string[] {
  const violations: string[] = [];
  const text = replyText || '';

  if (state.turnCount > 1) {
    const restartRe = /\b(now that (?:we|i) (?:have|'ve got|see) (?:your|the) [^.!?\n]{0,70}?\b(?:document|pdf|lecture|notes|handout|material)|let'?s (?:start|begin) (?:again|from the beginning|from scratch)|welcome back to (?:the|our) (?:lesson|session))\b/i;
    if (restartRe.test(text)) violations.push('reply_restarts_lesson');
  }

  if (decision.nextQuestion && !['diagnose', 'orient', 'exam'].includes(decision.move)) {
    const conceptKey = normalizeKey(decision.nextQuestion.concept);
    const taught = state.concepts.some((c) =>
      (c.status === 'taught' || c.status === 'mastered') &&
      (normalizeKey(c.name) === conceptKey || normalizeKey(c.name).includes(conceptKey) || conceptKey.includes(normalizeKey(c.name)))
    );
    if (!taught) violations.push(`quizzes_untaught_concept:${decision.nextQuestion.concept}`);
  }

  const questionCount = (text.match(/\?/g) || []).length;
  if (questionCount > 3) violations.push('asks_too_many_questions');
  return violations;
}

export function updateTutorProfile(profile: TutorProfile | null, state: TutorState, now: Date = new Date()): TutorProfile {
  const p = normalizeTutorProfile(profile);
  const mastered = state.concepts.filter((c) => c.status === 'mastered').map((c) => c.name);
  const weak = state.concepts.filter((c) => c.status === 'needs_review').map((c) => c.name);
  p.strengths = uniqueStrings([...p.strengths, ...mastered]).slice(-20);
  p.gaps = uniqueStrings([...p.gaps.filter((g) => !p.strengths.some((s) => sameConcept(s, g))), ...weak]).slice(-20);
  p.updatedAt = now.toISOString();
  return p;
}

// ─────────────────────────────────────────────────────────────────────────────
// SOURCE RETRIEVAL
// ─────────────────────────────────────────────────────────────────────────────

export function parseDocumentPages(doc: TutorDocument): SourceChunk[] {
  const content = doc.content || '';
  const chunks: SourceChunk[] = [];
  const pageRe = /---\s*Page\s+(\d+)\s*---/gi;
  const marks: Array<{ page: number; start: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = pageRe.exec(content)) !== null) {
    marks.push({ page: Number(m[1]), start: m.index, end: m.index + m[0].length });
  }
  if (marks.length > 0) {
    for (let i = 0; i < marks.length; i++) {
      const textStart = marks[i].end;
      const textEnd = i + 1 < marks.length ? marks[i + 1].start : content.length;
      const text = content.slice(textStart, textEnd).trim();
      if (!text) continue;
      // Long pages become multiple overlapping-style windows, all with the same page number.
      const windows = splitLongText(text, 1800);
      for (const w of windows) chunks.push({ docId: doc.id, docTitle: doc.title, page: marks[i].page, text: w });
    }
    return chunks;
  }
  const windows = splitLongText(content.trim(), 1800);
  for (let i = 0; i < windows.length; i++) {
    chunks.push({ docId: doc.id, docTitle: doc.title, page: null, text: windows[i] });
  }
  return chunks;
}

export function retrieveEvidence(
  documents: TutorDocument[],
  queries: string[],
  opts: { maxChunks?: number; maxCharsPerChunk?: number } = {},
): EvidenceChunk[] {
  const maxChunks = opts.maxChunks ?? 5;
  const maxChars = opts.maxCharsPerChunk ?? 1600;
  const chunks: SourceChunk[] = [];
  for (const doc of documents) chunks.push(...parseDocumentPages(doc));
  if (chunks.length === 0) return [];

  const queryTokens = uniqueStrings(
    queries.flatMap((q) => tokenize(q)),
  );
  if (queryTokens.length === 0) return [];

  const scored: EvidenceChunk[] = [];
  for (const chunk of chunks) {
    const lower = chunk.text.toLowerCase();
    const tokens = new Set(tokenize(chunk.text));
    let score = 0;
    for (const qt of queryTokens) {
      if (!tokens.has(qt)) continue;
      score += Math.min(3, countOccurrences(lower, qt));
      if (lower.includes(qt)) score += 0.5;
    }
    // Phrase bonus
    for (const q of queries) {
      const phrase = cleanText(q).toLowerCase();
      if (phrase.length >= 8 && lower.includes(phrase)) score += 4;
    }
    if (chunk.page !== null && chunk.page <= 4) score += 0.2; // course outlines are useful
    if (score > 0) scored.push({ ...chunk, score, text: truncate(chunk.text, maxChars) });
  }

  scored.sort((a, b) => b.score - a.score || (a.page ?? 9999) - (b.page ?? 9999));
  const picked: EvidenceChunk[] = [];
  const seen = new Set<string>();
  for (const item of scored) {
    const key = `${item.docId}:${item.page}:${item.text.slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(item);
    if (picked.length >= maxChunks) break;
  }
  return picked;
}

export function formatEvidenceForPrompt(evidence: EvidenceChunk[]): string {
  if (evidence.length === 0) return '(no source excerpts matched this turn — use only what is in the conversation, and do not invent citations)';
  return evidence.map((e, i) => {
    const loc = e.page !== null ? `page ${e.page}` : 'section';
    return `[S${i + 1}] ${e.docTitle}, ${loc}:\n${e.text}`;
  }).join('\n\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// BRIEF BUILDER
// ─────────────────────────────────────────────────────────────────────────────

export function buildTutorBrief(state: TutorState, decision: TutorDecision, evidence: EvidenceChunk[], profile: TutorProfile): string {
  const taught = state.concepts.filter((c) => c.status === 'taught' || c.status === 'mastered').map((c) => c.name);
  const weak = state.concepts.filter((c) => c.status === 'needs_review').map((c) => c.name);
  const nextQ = state.pendingQuestion
    ? `${state.pendingQuestion.question} (concept: ${state.pendingQuestion.concept}${state.pendingQuestion.expectedAnswer ? `; expected: ${state.pendingQuestion.expectedAnswer}` : ''})`
    : '(none — do NOT ask the student a question this turn)';

  const lines = [
    '═══════════════════════════════════════════════',
    'TUTOR DIRECTOR BRIEF — follow this exactly',
    '═══════════════════════════════════════════════',
    `Turn: ${state.turnCount} | Phase: ${state.phase} | Move: ${decision.move}`,
    `Target concept: ${decision.targetConcept || '(none)'}`,
    `Objective for this reply: ${decision.objective || decision.brief || 'Continue the lesson.'}`,
    `Learner model: taught=[${taught.join(', ') || 'none'}] mastered=[${state.concepts.filter(c => c.status === 'mastered').map(c => c.name).join(', ') || 'none'}] needs_review=[${weak.join(', ') || 'none'}]`,
    `Cross-session profile: strengths=[${profile.strengths.join(', ') || 'none'}] gaps=[${profile.gaps.join(', ') || 'none'}]`,
    `Student rules for this session: ${state.rules.length ? state.rules.join(' | ') : '(none)'}`,
    `Time budget: ${state.timeBudgetMinutes ? `${state.timeBudgetMinutes} minutes` : '(none given)'} | Session started: ${state.startedAt}`,
    `Director diagnosis: ${decision.diagnosis.answerQuality}${decision.diagnosis.note ? ` — ${decision.diagnosis.note}` : ''}`,
    `Director plan: ${decision.brief || decision.objective}`,
    '',
    'MUST DO:',
    ...(decision.mustDo.length ? decision.mustDo : ['Teach or respond in the chosen move.']).map((x) => `- ${x}`),
    'MUST NOT DO:',
    ...(decision.mustNotDo.length ? decision.mustNotDo : []).map((x) => `- ${x}`),
    '- Do not mention this brief, the director, learner state, or internal systems.',
    '- Do not restart the lesson or reintroduce the source document.',
    '- Ask at most ONE question, and only the one below.',
    '',
    `NEXT CHECK QUESTION (ask only if this turn should check understanding): ${nextQ}`,
    '',
    'SOURCE EVIDENCE (cite only when a page number is shown; write the citation once inside one pair of parentheses, for example (Title, p. 2) — never add a second pair of parentheses around it):',
    formatEvidenceForPrompt(evidence),
    '',
    'Write the reply in natural Markdown like a warm, patient human tutor. Keep it focused on this one move.',
  ];
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN ORCHESTRATOR
// ─────────────────────────────────────────────────────────────────────────────

export async function runTutorTurn(input: TutorTurnInput): Promise<TutorTurnResult> {
  const now = input.now || new Date();
  let state = normalizeTutorState(
    input.state || createInitialTutorState({ documentIds: input.documentIds, now }),
    input.documentIds,
  );
  // Add any newly attached documents.
  state.documentIds = uniqueStrings([...state.documentIds, ...input.documentIds]);
  const profile = normalizeTutorProfile(input.profile);

  let decision: TutorDecision | null = null;
  let director: 'llm' | 'fallback' = 'fallback';

  try {
    const prompts = buildDirectorPrompt({
      state,
      profile,
      recentMessages: input.recentMessages,
      userMessage: input.userMessage,
      documents: input.documents,
      now,
    });
    const raw = await input.director(prompts.systemInstruction, prompts.userPrompt);
    decision = parseDirectorDecision(raw);
    if (decision) director = 'llm';
  } catch (err) {
    console.warn('[TutorEngine] Director call failed; using fallback policy.', String(err));
    decision = null;
  }

  if (!decision) decision = buildFallbackDecision({ state, userMessage: input.userMessage, now });

  state = applyTutorDecision(state, decision, now);

  const queries = uniqueStrings([
    ...decision.evidenceQueries,
    decision.targetConcept || '',
    input.userMessage,
  ].filter(Boolean));

  const evidence = retrieveEvidence(input.documents, queries, { maxChunks: decision.fullDocumentNeeded ? 8 : 5 });
  const brief = buildTutorBrief(state, decision, evidence, profile);

  return { state, decision, evidence, brief, profile, director };
}

// ─────────────────────────────────────────────────────────────────────────────
// ACTIVATION
// ─────────────────────────────────────────────────────────────────────────────

export function isActionCommand(message: string): boolean {
  const m = (message || '').toLowerCase();
  const verb = /\b(create|make|add|save|delete|remove|edit|update|schedule|post|like|comment|bookmark|upload|generate)\b/.test(m);
  const object = /\b(note|notes|document|documents|flashcard|flashcards|quiz|quizzes|schedule|event|events|post|podcast|image|diagram|reminder|goal)\b/.test(m);
  return verb && object;
}

export function shouldActivateTutor(opts: {
  state: TutorState | null;
  message: string;
  hasAttachments: boolean;
  queryType: string;
  isAwaitingConfirmation?: boolean;
}): boolean {
  const { state, message, hasAttachments, queryType, isAwaitingConfirmation } = opts;
  if (isAwaitingConfirmation) return false;
  const m = message || '';
  if (isActionCommand(m)) return false;
  if (state && state.turnCount > 0) return true;
  if (hasAttachments && queryType !== 'app-specific') return true;
  if (queryType === 'study-help') return true;
  if (/\b(teach|tutor|explain|lesson|learn|study|revise|review|practice|quiz me|test me|walk me through|help me understand)\b/i.test(m)) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

export function parseTimeBudgetMinutes(message: string): number | undefined {
  const m = (message || '').toLowerCase();
  const hourMatch = m.match(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/);
  if (hourMatch) {
    const hours = Number(hourMatch[1]);
    if (Number.isFinite(hours) && hours > 0 && hours <= 10) return Math.round(hours * 60);
  }
  const minMatch = m.match(/\b(\d+)\s*(?:minutes?|mins?|m)\b/);
  if (minMatch) {
    const mins = Number(minMatch[1]);
    if (Number.isFinite(mins) && mins > 0 && mins <= 600) return mins;
  }
  return undefined;
}

export function extractRuleLines(message: string): string[] {
  const lines = (message || '').split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const rules: string[] = [];
  for (const line of lines) {
    if (/^(?:[-*•]\s*)?(?:rule|rules|always|never|do not|don't|must|only|ask me|use only|track|time|tutor rules?)\b/i.test(line) && line.length <= 240) {
      rules.push(line.replace(/^[-*•]\s*/, ''));
    }
  }
  return uniqueStrings(rules).slice(-8);
}

export function extractLastQuestion(text: string): string | null {
  if (!text) return null;
  const matches = [...text.matchAll(/([^?!.\n]{6,300}\?)/g)];
  if (matches.length === 0) return null;
  const last = matches[matches.length - 1][1].trim();
  return last.replace(/^[-*•>\d.)\s]+/, '').trim();
}

export function buildCompactDocumentReference(documents: TutorDocument[]): string {
  if (documents.length === 0) return '';
  return documents.map((d) => {
    const pages = countPages(d.content);
    const outline = retrieveEvidence([d], ['table of contents', 'introduction', 'outline'], { maxChunks: 2, maxCharsPerChunk: 1200 });
    const outlineText = outline.map((c) => `[p. ${c.page ?? '?'}] ${c.text}`).join('\n');
    return `Document: ${d.title} (${pages} pages)\nOutline/opening excerpt:\n${truncate(outlineText || cleanText(d.content), 2400)}`;
  }).join('\n\n');
}

function countPages(content: string): number {
  const matches = (content || '').match(/---\s*Page\s+\d+\s*---/gi);
  if (matches && matches.length > 0) return matches.length;
  return Math.max(1, Math.ceil((content || '').length / 2500));
}

function splitLongText(text: string, maxLen: number): string[] {
  if (!text) return [];
  if (text.length <= maxLen) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxLen);
    if (end < text.length) {
      const cut = text.lastIndexOf('\n', end);
      if (cut > start + maxLen * 0.6) end = cut;
    }
    out.push(text.slice(start, end).trim());
    start = end;
  }
  return out.filter(Boolean);
}

function tokenize(text: string): string[] {
  return cleanText(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function topicFromMessage(message: string): string | null {
  const cleaned = cleanText(message)
    .replace(/^(?:please\s+)?(?:can you\s+)?(?:teach|tutor|explain|help me(?: understand)?|let'?s (?:learn|study)|i want to (?:learn|study)|teach me)\s+(?:me\s+)?(?:about\s+)?/i, '')
    .trim();
  if (!cleaned || cleaned.length < 2) return null;
  const firstSentence = cleaned.split(/[.!?\n]/)[0].trim();
  return truncate(firstSentence, 80) || null;
}

function stringArray(v: any): string[] {
  if (!Array.isArray(v)) return [];
  return uniqueStrings(v.filter((x) => typeof x === 'string' && x.trim().length > 0).map((x: string) => truncate(x.trim(), 160)));
}

function uniqueStrings(arr: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (!item || typeof item !== 'string') continue;
    const key = normalizeKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item.trim());
  }
  return out;
}

function sameConcept(a: string, b: string): boolean {
  const ka = normalizeKey(a);
  const kb = normalizeKey(b);
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

function normalizeKey(s: string): string {
  return (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function cleanText(s: string): string {
  return (s || '').replace(/\s+/g, ' ').trim();
}

function truncate(s: string, n: number): string {
  const t = s || '';
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

