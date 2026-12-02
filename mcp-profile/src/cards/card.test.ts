/**
 * The flashcard gate: a concept's answer is released only to a student who fixed
 * the bug themselves. Restored from the pre-split flashcard tests (deleted in 91de750)
 * and adapted to the current two-reading gate: the student's pasted test output AND
 * the verifier's own verdict must both be green.
 *
 * The property guarded hardest is structural: while the card is unearned the answer
 * is absent from the payload, not present behind a flag.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { issueCard, readTestOutcome, type Card } from './card.js';
import { conceptForSeat } from '../concepts/fixtures.concepts.js';
import { VERDICT_SCHEMA, type Verdict } from '../shared/contracts.js';

const concept = () => {
  const c = conceptForSeat('pricing', 'backend');
  assert.ok(c, 'the pricing/backend concept is bundled');
  return c;
};

const RED = readTestOutcome('# tests 3\n# pass 2\n# fail 1');
const GREEN = readTestOutcome('# tests 3\n# pass 3\n# fail 0');

function verdict(over: Partial<Verdict> = {}): Verdict {
  return {
    schema: VERDICT_SCHEMA,
    issued_by: 'test',
    student: 'alice',
    project: 'pricing',
    role: 'backend',
    status: 'escalated',
    statement: '',
    checkpoints: [],
    implemented: { reached: 4, total: 4 },
    verified: { reached: 3, total: 3 },
    drift: {
      found: true,
      explanation: 'tax was built before discount',
      origin: {
        component: 'tax', file: 'build/pricing.js', line: 12, shouldFollow: 'discount',
        plannedPosition: 3, actualPosition: 2, dependency: 'direct', at: '2026-01-01T00:00:00Z',
      },
      failure: { test: 'discount then tax', file: 'build/pricing.test.js', line: 40, message: 'expected 108' },
      planned_order: ['validate', 'discount', 'tax', 'total'],
      actual_order: ['validate', 'tax', 'discount', 'total'],
      confidence: 0.91,
      confidence_components: {},
      caveats: [],
    },
    stuck: null,
    concept: { key: concept().key, question: concept().question },
    provenance: 'observed',
    tests_green: true,
    at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

const issue = (over: Partial<Parameters<typeof issueCard>[0]> = {}): Card =>
  issueCard({ concept: concept(), verdict: verdict(), card: null, project: 'pricing', role: 'backend', outcome: GREEN, ...over });

function assertAnswerAbsent(card: Card) {
  assert.equal(card.earned, false);
  assert.ok(!('back' in card), 'the answer must not be present at all, however it is labelled');
  assert.equal(JSON.stringify(card).includes(concept().answer), false, 'answer text leaked into the payload');
  assert.ok(card.front.length > 0, 'the question is still shown: it is what they should be able to answer');
}

test('flashcard: while the pasted tests are red, the answer is ABSENT from the payload', () => {
  const card = issue({ outcome: RED });
  assertAnswerAbsent(card);
  assert.match(card.earned === false ? card.blocking.join(' ') : '', /green/);
});

test('flashcard: green pasted output is not enough while the verifier last saw red', () => {
  // A single boolean travelling over a bridge is the field an attacker would set,
  // so the two readings must agree.
  assertAnswerAbsent(issue({ verdict: verdict({ tests_green: false }) }));
});

test('flashcard: no verdict from the verifier withholds it too', () => {
  assertAnswerAbsent(issue({ verdict: null }));
});

test('flashcard: not having tried to say it yourself withholds it', () => {
  const card = issue({ explainedInOwnWords: false });
  assertAnswerAbsent(card);
  assert.match(card.earned === false ? card.blocking.join(' ') : '', /own words/);
});

test('flashcard: earned when both readings are green, and it cites where the bug was made and where it surfaced', () => {
  const card = issue();
  assert.equal(card.earned, true);
  assert.ok(card.earned && card.back === concept().answer);
  assert.equal(card.earnedBy.origin, 'build/pricing.js:12');
  assert.equal(card.earnedBy.surfaced, 'build/pricing.test.js:40');
  assert.equal(card.earned && card.confidence, 0.91);
});

test('flashcard: a seat with no authored concept issues nothing and says the gap is in the curriculum', () => {
  const card = issue({ concept: null });
  assert.equal(card.earned, false);
  assert.match(card.earned === false ? card.blocking.join(' ') : '', /curriculum/);
});

test('test-output gate: unrecognised output is never treated as passing', () => {
  // Wrongly withholding annoys a student; wrongly issuing hands over the reasoning.
  for (const raw of ['', 'looks fine to me', 'all good, trust me', 'PASSED??']) {
    assert.equal(readTestOutcome(raw).green, false, `"${raw}" was treated as green`);
  }
});

test('test-output gate: reads node:test, pytest and jest verdicts', () => {
  assert.equal(readTestOutcome('# pass 2\n# fail 1').green, false);
  assert.equal(readTestOutcome('# pass 3\n# fail 0').green, true);
  assert.equal(readTestOutcome('# fail 0').runner, 'node:test');
  assert.equal(readTestOutcome('1 failed, 2 passed in 0.04s').green, false);
  assert.equal(readTestOutcome('3 passed in 0.04s').green, true);
  assert.equal(readTestOutcome('Tests:       1 failed, 2 passed, 3 total').green, false);
});

test('test-output gate: a pytest run with errors is not read as clean', () => {
  assert.equal(readTestOutcome('3 passed, 1 error in 0.10s').green, false);
});
