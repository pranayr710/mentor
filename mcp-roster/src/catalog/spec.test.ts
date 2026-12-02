/**
 * Checkpoint derivation: turning a brief and the student's own plan into the
 * `mentor.checkpoints/v1` spec that the verify stage grades against.
 *
 * Restored from the pre-split checkpoint tests (deleted in 91de750 along with the old
 * `deriveCheckpoints`); the rules carried over to `deriveCheckpointSpec` unchanged.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePlan, type Plan } from '../shared/plan.js';
import { CHECKPOINT_SPEC_SCHEMA } from '../shared/contracts.js';
import type { Brief } from './brief.js';
import { deriveCheckpointSpec } from './spec.js';
import { bundledBrief } from './fixtures.roster.js';
import { bundledPlan } from './fixtures.plans.js';

const pricingBrief = () => bundledBrief('pricing', 'backend') as Brief;

function plan(labels: string[], edges: [number, number][], cyclic = false): Plan {
  return parsePlan({
    schema: 'lumina.plan/v1',
    name: 'test',
    nodes: labels.map((label, i) => ({ id: `n${i}`, type: 'component', label, position: { x: i * 200, y: 0 }, data: {} })),
    edges: edges.map(([s, t], i) => ({ id: `e${i}`, source: `n${s}`, target: `n${t}` })),
    order: labels.map((_, i) => `n${i}`),
    entry: ['n0'],
    terminal: [`n${labels.length - 1}`],
    cyclic,
    warnings: [],
  });
}
const chain = (labels: string[]) => plan(labels, labels.slice(1).map((_, i) => [i, i + 1] as [number, number]));

test('spec: checkpoints follow the order the student drew, not the order of the brief', () => {
  // The brief lists validate, discount, tax, total. Draw them differently.
  const spec = deriveCheckpointSpec(pricingBrief(), chain(['validate', 'tax', 'discount', 'total']), 'alice');
  const implement = spec.checkpoints.filter((c) => c.kind === 'implement');
  assert.deepEqual(
    implement.map((c) => c.subject),
    ['validate', 'tax', 'discount', 'total'],
    'following the plan is what makes it fair to hold the student to it',
  );
  assert.equal(spec.schema, CHECKPOINT_SPEC_SCHEMA);
  assert.equal(spec.student, 'alice');
});

test('spec: dependencies come from drawn edges, so unconnected boxes are unblocked', () => {
  const spec = deriveCheckpointSpec(pricingBrief(), plan(['validate', 'discount', 'tax', 'total'], []), 'alice');
  for (const cp of spec.checkpoints.filter((c) => c.kind === 'implement')) {
    assert.deepEqual([...cp.blockedBy], [], `${cp.subject} is blocked by a dependency the student never drew`);
  }
});

test('spec: in the bundled chain, tax depends on validate and discount', () => {
  const spec = deriveCheckpointSpec(pricingBrief(), bundledPlan('pricing')!, 'alice');
  const idOf = (subject: string) => spec.checkpoints.find((c) => c.subject === subject)?.id;
  const tax = spec.checkpoints.find((c) => c.subject === 'tax');
  assert.deepEqual([...(tax?.blockedBy ?? [])].sort(), [idOf('validate'), idOf('discount')].sort());
});

test('spec: an owned component missing from the canvas still counts toward done', () => {
  const spec = deriveCheckpointSpec(pricingBrief(), chain(['validate', 'discount', 'total']), 'alice');
  const subjects = spec.checkpoints.filter((c) => c.kind === 'implement').map((c) => c.subject);
  assert.ok(subjects.includes('tax'), 'an incomplete design must not shrink the definition of done');
  assert.match(spec.warnings.join(' '), /tax is in your brief but not on your canvas/);
});

test("spec: another role's component on the canvas is not turned into a checkpoint", () => {
  const spec = deriveCheckpointSpec(pricingBrief(), chain(['validate', 'discount', 'tax', 'total', 'receipt']), 'alice');
  assert.ok(!spec.checkpoints.some((c) => c.subject === 'receipt'));
});

test('spec: acceptance criteria come last and depend on the whole slice', () => {
  const brief = pricingBrief();
  const spec = deriveCheckpointSpec(brief, bundledPlan('pricing')!, 'alice');
  const verify = spec.checkpoints.filter((c) => c.kind === 'verify');
  const implement = spec.checkpoints.filter((c) => c.kind === 'implement');
  assert.equal(verify.length, brief.acceptance.length);
  assert.ok(verify.length > 0);
  assert.ok(verify.every((v) => v.seq > implement.length));
  for (const v of verify) assert.equal(v.blockedBy.length, implement.length);
});

test('spec: a cyclic plan is warned about, because it states no sequence', () => {
  const spec = deriveCheckpointSpec(
    pricingBrief(),
    plan(['validate', 'discount', 'tax', 'total'], [[0, 1], [1, 2], [2, 3], [3, 0]], true),
    'alice',
  );
  assert.match(spec.warnings.join(' '), /cycle/);
});

test('spec: the same brief and plan always produce the same spec', () => {
  const a = deriveCheckpointSpec(pricingBrief(), bundledPlan('pricing')!, 'alice');
  const b = deriveCheckpointSpec(pricingBrief(), bundledPlan('pricing')!, 'alice');
  assert.deepEqual(a, b);
});
