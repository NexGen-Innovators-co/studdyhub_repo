// tutor-engine.test.ts — deterministic checks for the tutoring architecture.
// Run with: web/node_modules/.bin/esbuild ... --bundle --platform=node | node

import {
  createInitialTutorState,
  emptyTutorProfile,
  runTutorTurn,
  parseDirectorDecision,
  finalizeTutorStateAfterReply,
  validateTutorReply,
  shouldActivateTutor,
  parseTimeBudgetMinutes,
  extractRuleLines,
  retrieveEvidence,
  updateTutorProfile,
  buildCompactDocumentReference,
  type TutorDocument,
  type TutorDecision,
} from './tutor-engine.ts';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const doc: TutorDocument = {
  id: 'doc-1',
  title: 'OR Combined Lecture Notes.pdf',
  content: `--- Page 1 ---
Operations Research Lecture Notes
Contents: Linear Programming, Simplex Method, Transportation Problem, Simulation, Network Scheduling.

--- Page 4 ---
Introduction to Linear Programming
Linear programming is a method to find the best outcome in a mathematical model whose requirements are linear.
The decision variables are the quantities we choose. The objective function is what we want to maximise or minimise.
A feasible region is the set of all points that satisfy every constraint at the same time.

--- Page 5 ---
Slack variables are added to convert a less-than-or-equal constraint into an equation.
An optimal solution is a feasible solution that gives the best objective value.
The corner points of the feasible region are where the optimum is usually found.`,
};

function decision(partial: Partial<TutorDecision>): TutorDecision {
  return {
    diagnosis: { answerQuality: 'off_topic', note: '' },
    stateUpdates: {},
    move: 'teach',
    targetConcept: null,
    objective: '',
    evidenceQueries: [],
    mustDo: [],
    mustNotDo: [],
    nextQuestion: null,
    brief: '',
    ...partial,
  };
}

async function main() {
  console.log('\n1) Parsing and policy basics');
  const parsed = parseDirectorDecision('```json\n{"move":"teach","diagnosis":{"answerQuality":"no_answer","note":"start"},"stateUpdates":{"conceptsTaught":["feasible region"],"timeBudgetMinutes":180},"targetConcept":"feasible region","objective":"teach feasible region","evidenceQueries":["feasible region"],"mustDo":["explain"],"mustNotDo":["do not quiz"],"nextQuestion":{"concept":"feasible region","question":"What is a feasible region?"},"brief":"Teach it."}\n```');
  check('parses fenced JSON decision', !!parsed && parsed.move === 'teach' && parsed.stateUpdates.timeBudgetMinutes === 180);
  check('parse rejects invalid move', parseDirectorDecision('{"move":"dance_around"}') === null);
  check('time budget parses 3 hours', parseTimeBudgetMinutes('I have 3 hours to study') === 180);
  check('time budget parses 45 minutes', parseTimeBudgetMinutes('45 minutes before class') === 45);
  check('extracts student rules', extractRuleLines('Rules:\n- ask one question at a time\n- only use the document').length >= 2);

  console.log('\n2) Activation');
  const emptyState = createInitialTutorState({ documentIds: ['doc-1'] });
  check('activates on attached study doc', shouldActivateTutor({ state: null, message: 'teach me', hasAttachments: true, queryType: 'study-help' }));
  check('does not activate on action commands', !shouldActivateTutor({ state: emptyState, message: 'create a note from this', hasAttachments: true, queryType: 'app-specific' }));
  check('continues active session', shouldActivateTutor({ state: { ...emptyState, turnCount: 3 }, message: 'ok', hasAttachments: false, queryType: 'general-knowledge' }));
  check('does not activate during confirmation', !shouldActivateTutor({ state: emptyState, message: 'yes', hasAttachments: true, queryType: 'study-help', isAwaitingConfirmation: true }));

  console.log('\n3) Source retrieval with page citations');
  const ev = retrieveEvidence([doc], ['feasible region slack variable']);
  check('retrieves matching chunks', ev.length > 0);
  check('retrieved chunk carries real page number', ev.some((e) => e.page === 4 || e.page === 5), JSON.stringify(ev.map((e) => e.page)));

  console.log('\n4) Turn 1: director teaches before quizzing');
  let state = createInitialTutorState({ documentIds: ['doc-1'] });
  let profile = emptyTutorProfile();
  let turn = await runTutorTurn({
    state,
    profile,
    recentMessages: [],
    userMessage: 'teach me linear programming, I have 3 hours',
    documents: [doc],
    documentIds: ['doc-1'],
    director: async () => JSON.stringify({
      diagnosis: { answerQuality: 'no_answer', note: 'First lesson turn.' },
      stateUpdates: {
        subject: 'Operations Research',
        topic: 'Linear Programming',
        objective: 'Understand feasible region and optimal solution',
        timeBudgetMinutes: 180,
        conceptsTaught: ['feasible region'],
      },
      move: 'teach',
      targetConcept: 'feasible region',
      objective: 'Teach what a feasible region is with one example.',
      evidenceQueries: ['feasible region constraints'],
      mustDo: ['Define feasible region', 'Give one example from the notes', 'Ask one check question'],
      mustNotDo: ['Do not quiz untaught topics'],
      nextQuestion: { concept: 'feasible region', question: 'In your own words, what is a feasible region?', expectedAnswer: 'All points that satisfy all constraints' },
      brief: 'Teach the feasible region as the set of points that satisfy every constraint, using a simple graph example.',
    }),
  });
  check('director used', turn.director === 'llm');
  check('first turn move is teach', turn.decision.move === 'teach');
  check('state records taught concept', turn.state.concepts.some((c) => c.name === 'feasible region' && c.status === 'taught'));
  check('time budget saved', turn.state.timeBudgetMinutes === 180);
  check('brief has plan + evidence + page citation', turn.brief.includes('feasible region') && turn.brief.includes('page 4'));
  check('brief carries next question', turn.brief.includes('what is a feasible region'));

  const reply1 = 'A **feasible region** is every point that satisfies all the constraints at the same time. Imagine a factory that can make at most 10 chairs and 8 tables — the feasible region contains only production plans inside both limits. (OR Combined Lecture Notes.pdf, p. 4)\n\nIn your own words, what is a feasible region?';
  const fin1 = finalizeTutorStateAfterReply(turn.state, reply1, turn.decision);
  check('reply passes checks', fin1.violations.length === 0, fin1.violations.join(', '));
  check('asked question extracted', (fin1.askedQuestion || '').includes('feasible region'));
  state = fin1.state;

  console.log('\n5) Turn 2: correct answer advances the learner model');
  const turn2 = await runTutorTurn({
    state,
    profile,
    recentMessages: [
      { role: 'user', content: 'teach me linear programming, I have 3 hours' },
      { role: 'assistant', content: reply1 },
    ],
    userMessage: 'all points that satisfy every constraint',
    documents: [doc],
    documentIds: ['doc-1'],
    director: async () => JSON.stringify({
      diagnosis: { answerQuality: 'correct', note: 'Student gave the correct definition of feasible region.' },
      stateUpdates: {
        conceptsTaught: ['optimal solution'],
        conceptsMastered: ['feasible region'],
      },
      move: 'teach',
      targetConcept: 'optimal solution',
      objective: 'Praise the answer, then teach optimal solution using the feasible region.',
      evidenceQueries: ['optimal solution corner points'],
      mustDo: ['Give brief specific praise', 'Teach optimal solution', 'Ask one check question'],
      mustNotDo: ['Do not repeat the full definition of feasible region'],
      nextQuestion: { concept: 'optimal solution', question: 'Where does the optimal solution usually lie?', expectedAnswer: 'At a corner point of the feasible region' },
      brief: 'Confirm the student is right. Connect feasible region to optimal solution and corner points.',
    }),
  });
  check('feasible region marked mastered', turn2.state.concepts.some((c) => c.name === 'feasible region' && c.status === 'mastered'));
  check('new concept taught before next question', turn2.state.concepts.some((c) => c.name === 'optimal solution' && c.status === 'taught'));
  check('evidence retrieves optimal solution page', turn2.evidence.some((e) => e.page === 5));
  profile = updateTutorProfile(profile, turn2.state);
  check('profile remembers strength', profile.strengths.includes('feasible region'));
  check('state turn counter advanced', turn2.state.turnCount === 2);

  console.log('\n6) Turn 3: confused student gets re-teaching, not a quiz on untaught work');
  const turn3 = await runTutorTurn({
    state: turn2.state,
    profile,
    recentMessages: [],
    userMessage: 'i havent even opened the handout, you never taught me slack variables',
    documents: [doc],
    documentIds: ['doc-1'],
    director: async () => 'not valid json at all',
  });
  check('bad director output falls back safely', turn3.director === 'fallback');
  check('fallback re-teaches pending concept', turn3.decision.move === 'reteach');
  check('fallback uses pending question concept', turn3.decision.targetConcept === 'optimal solution');

  console.log('\n7) Reply validation guards');
  const restartReply = 'Now that we have your complete OR Combined Lecture Notes.pdf right here, let us start again. What is a feasible region?';
  const v = validateTutorReply(restartReply, { ...turn2.state, turnCount: 3 }, decision({ move: 'check', nextQuestion: null }));
  check('flags lesson restart', v.includes('reply_restarts_lesson'));
  const quizUnseen = validateTutorReply('What is a slack variable?', { ...turn2.state, turnCount: 3, concepts: [{ name: 'feasible region', status: 'taught', updatedAt: new Date().toISOString() }] }, decision({
    move: 'check',
    nextQuestion: { concept: 'slack variable', question: 'What is a slack variable?' },
  }));
  check('flags quiz on untaught concept', quizUnseen.some((x) => x.startsWith('quizzes_untaught_concept')));

  console.log('\n8) Compact reference keeps outline without dumping full document');
  const compact = buildCompactDocumentReference([doc]);
  check('compact reference has title and outline', compact.includes('OR Combined Lecture Notes.pdf') && compact.includes('Contents'));
  check('compact reference is short', compact.length < 3500, String(compact.length));

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
