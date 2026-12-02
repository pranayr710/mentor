/**
 * The verify stage: grading a checkpoint spec against the stream of build events.
 *
 * This module replaced the pre-split checkpoint tracker (learn/checkpoints.ts) in
 * commit 91de750 and had no tests. The rules tested here are the ones its header
 * documents: out-of-order work is recorded, never blocked; last write wins per gate;
 * a green whole-suite run passes every acceptance gate; a red one passes none and
 * names none; and the observed history feeds the drift engine unchanged.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildFromEvents, findStuck, latestTestRun, verifyCheckpoints } from './verify.js';
import { findDrift } from '../mentor/drift.js';
import { requirePlan } from '../mentor/fixtures.demo.js';
import {
  BUILD_EVENT_SCHEMA,
  CHECKPOINT_SPEC_SCHEMA,
  type BuildEvent,
  type CheckpointSpec,
  type SpecCheckpoint,
} from '../../shared/contracts.js';

const implement = (seq: number, subject: string, blockedBy: string[]): SpecCheckpoint => ({
  id: `cp-${seq}`, seq, kind: 'implement', subject, title: `Implement ${subject}`,
  proves: subject, blockedBy, evidence: { kind: 'file', hint: 'build/pricing.js' },
});

/** validate -> discount -> tax -> total, then two acceptance criteria. */
function spec(): CheckpointSpec {
  const cps: SpecCheckpoint[] = [
    implement(1, 'validate', []),
    implement(2, 'discount', ['cp-1']),
    implement(3, 'tax', ['cp-1', 'cp-2']),
    implement(4, 'total', ['cp-1', 'cp-2', 'cp-3']),
  ];
  for (const [seq, subject] of [[5, 'tax-after-discount'], [6, 'rounds-to-cents']] as const) {
    cps.push({
      id: `cp-${seq}`, seq, kind: 'verify', subject, title: `Verify ${subject}`, proves: subject,
      blockedBy: ['cp-1', 'cp-2', 'cp-3', 'cp-4'], evidence: { kind: 'test', hint: 'build/pricing.test.js' },
    });
  }
  return {
    schema: CHECKPOINT_SPEC_SCHEMA, issued_by: 'test', project: 'pricing', role: 'backend', student: 'alice',
    checkpoints: cps, definition_of_done: '', owns: ['validate', 'discount', 'tax', 'total'], given: [],
    files: { entry: 'build/pricing.js', tests: 'build/pricing.test.js' },
    concept: { key: 'k', question: 'q' }, plan_digest: 'x', warnings: [],
  } as CheckpointSpec;
}

let clock = 0;
function ev(kind: BuildEvent['kind'], over: Partial<BuildEvent> = {}): BuildEvent {
  clock += 1;
  return {
    schema: BUILD_EVENT_SCHEMA, seq: null, at: `2026-01-01T00:00:${String(clock).padStart(2, '0')}Z`, kind,
    component: null, checkpoint: null, file: 'build/pricing.js', line: null, summary: '',
    outcome: null, test_output: null, source: 'observed', ...over,
  };
}
const built = (component: string, line = 1) => ev('component_built', { component, line });
const suite = (outcome: 'pass' | 'fail') =>
  ev('test_run', { outcome, file: 'build/pricing.test.js', line: outcome === 'fail' ? 40 : null });

const statusOf = (results: ReturnType<typeof verifyCheckpoints>, subject: string) =>
  results.find((r) => r.subject === subject)!;

test('verify: building in the planned order passes each gate with nothing out of order', () => {
  const results = verifyCheckpoints(spec(), ['validate', 'discount', 'tax', 'total'].map((c) => built(c)));
  for (const subject of ['validate', 'discount', 'tax', 'total']) {
    assert.equal(statusOf(results, subject).status, 'pass', subject);
    assert.equal(statusOf(results, subject).out_of_order, false, subject);
  }
});

test('verify: out-of-order work is recorded, never blocked', () => {
  // Refusing the event would erase the mistake the product teaches from.
  const results = verifyCheckpoints(spec(), [built('validate'), built('tax', 12), built('discount'), built('total')]);
  const tax = statusOf(results, 'tax');
  assert.equal(tax.status, 'pass');
  assert.equal(tax.out_of_order, true);
  assert.deepEqual([...tax.should_follow], ['discount']);
  assert.equal(tax.line, 12);
  assert.equal(statusOf(results, 'discount').out_of_order, false);
});

test('verify: a green whole-suite run passes every acceptance gate', () => {
  const results = verifyCheckpoints(spec(), [...['validate', 'discount', 'tax', 'total'].map((c) => built(c)), suite('pass')]);
  for (const subject of ['tax-after-discount', 'rounds-to-cents']) assert.equal(statusOf(results, subject).status, 'pass');
});

test('verify: a red whole-suite run passes no acceptance gate and accuses none by name', () => {
  const results = verifyCheckpoints(spec(), [...['validate', 'discount', 'tax', 'total'].map((c) => built(c)), suite('fail')]);
  for (const subject of ['tax-after-discount', 'rounds-to-cents']) {
    assert.equal(statusOf(results, subject).status, 'not_reached', 'unnamed red must not fail a specific gate');
  }
});

test('verify: last write wins, so a regression after a green run is not masked', () => {
  const steps = ['validate', 'discount', 'tax', 'total'].map((c) => built(c));
  const results = verifyCheckpoints(spec(), [...steps, suite('pass'), suite('fail')]);
  assert.equal(statusOf(results, 'tax-after-discount').status, 'not_reached');

  const named = verifyCheckpoints(spec(), [
    ...steps,
    ev('test_run', { checkpoint: 'cp-5', outcome: 'pass' }),
    ev('test_run', { checkpoint: 'cp-5', outcome: 'fail' }),
  ]);
  assert.equal(statusOf(named, 'tax-after-discount').status, 'fail');
});

test('verify: a failure can be retried; the earlier failure is not permanent', () => {
  const results = verifyCheckpoints(spec(), [
    ev('checkpoint_claimed', { checkpoint: 'cp-1', outcome: 'fail' }),
    ev('checkpoint_claimed', { checkpoint: 'cp-1', outcome: 'pass' }),
  ]);
  assert.equal(statusOf(results, 'validate').status, 'pass');
  assert.equal(statusOf(results, 'validate').attempts, 2);
});

test('stuck: two failed attempts at a gate still not passing is reported, and counted rather than inferred', () => {
  const events = [
    ev('checkpoint_claimed', { checkpoint: 'cp-2', outcome: 'fail' }),
    ev('checkpoint_claimed', { checkpoint: 'cp-2', outcome: 'fail' }),
  ];
  const stuck = findStuck(spec(), events, verifyCheckpoints(spec(), events));
  assert.equal(stuck?.subject, 'discount');
  assert.match(stuck?.why ?? '', /counted, not inferred/);
});

test('stuck: nothing wrong returns null rather than a guess', () => {
  const events = ['validate', 'discount', 'tax', 'total'].map((c) => built(c));
  assert.equal(findStuck(spec(), events, verifyCheckpoints(spec(), events)), null);
});

test('history: the watched build reproduces the pricing drift, with the bug located where it was made', () => {
  const events = [built('validate', 3), built('tax', 12), built('discount', 20), built('total', 30), suite('fail')];
  const build = buildFromEvents(spec(), events);
  assert.equal(build.provenance, 'observed');
  assert.deepEqual(build.steps.filter((s) => s.kind === 'implement').map((s) => s.component), ['validate', 'tax', 'discount', 'total']);
  assert.ok(build.failure, 'the red run is carried as the failure');
  assert.equal(latestTestRun(events)?.green, false);

  const drift = findDrift(requirePlan('pricing'), build);
  assert.equal(drift.origin?.component, 'tax');
  assert.equal(drift.origin?.shouldFollow, 'discount');
  assert.equal(drift.origin?.line, 12);
});

test('history: no events yet is reported as no history, not as a failure', () => {
  const build = buildFromEvents(spec(), []);
  assert.equal(build.steps.length, 0);
  assert.equal(build.failure, null);
  assert.match(build.warnings.join(' '), /no build events yet/);
});
