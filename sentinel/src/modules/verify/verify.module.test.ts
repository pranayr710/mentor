/**
 * Who may act on a verification session. The MCP walk runs anonymously, so the
 * ownership rules are tested here against the tool class directly.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { VerifyTools } from './verify.module.js';
import { requirePlan } from '../mentor/fixtures.demo.js';
import { CHECKPOINT_SPEC_SCHEMA, planDigest, type CheckpointSpec } from '../../shared/contracts.js';

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const as = (subject?: string) => ({ auth: subject ? { subject } : undefined, logger }) as never;

function spec(student = 'handle:alice'): CheckpointSpec {
  const plan = requirePlan('pricing');
  const subjects = ['validate', 'discount', 'tax', 'total'];
  return {
    schema: CHECKPOINT_SPEC_SCHEMA, issued_by: 'test', project: 'pricing', role: 'backend', student,
    checkpoints: subjects.map((subject, i) => ({
      id: `cp-${i + 1}`, seq: i + 1, kind: 'implement', subject, title: subject, proves: subject,
      blockedBy: subjects.slice(0, i).map((_, j) => `cp-${j + 1}`), evidence: { kind: 'file', hint: '' },
    })),
    definition_of_done: '', owns: subjects, given: [], files: { entry: 'build/pricing.js', tests: 'build/pricing.test.js' },
    concept: { key: 'k', question: 'q' }, plan_digest: planDigest(plan), warnings: [],
  } as CheckpointSpec;
}

const tools = new VerifyTools();
const built = (component: string) => ({ kind: 'component_built', component, at: '2026-01-01T00:00:00Z', file: 'build/pricing.js' });

test('a signed-in student cannot open a session in someone else\'s name', async () => {
  const r = await tools.openSession({ spec: spec(), plan: requirePlan('pricing'), student: 'bob' }, as('alice'));
  assert.equal(r.opened, true);
  assert.equal(r.student, 'alice');
});

test("a signed-in student cannot write to or grade another student's session", async () => {
  const r = await tools.openSession({ spec: spec(), plan: requirePlan('pricing') }, as('alice'));
  const write = await tools.buildEvent({ session: r.session!, events: [built('validate')] }, as('bob'));
  assert.equal(write.recorded, false);
  assert.match(String(write.reason), /another student/);
  const grade = await tools.buildVerdict({ session: r.session!, finalise: false }, as('bob'));
  assert.equal(grade.issued, false);

  const own = await tools.buildEvent({ session: r.session!, events: [built('validate')] }, as('alice'));
  assert.equal(own.recorded, true);
});

test('an unknown session is reported, with what to do after a restart', async () => {
  const r = await tools.buildEvent({ session: 's-nope', events: [] }, as());
  assert.equal(r.recorded, false);
  assert.match(String(r.reason), /open a new one with open_session/);
});

test('a plan that does not match the spec is refused', async () => {
  const other = { ...requirePlan('pricing'), order: [...requirePlan('pricing').order].reverse() };
  const r = await tools.openSession({ spec: spec(), plan: other }, as());
  assert.equal(r.opened, false);
  assert.match(String(r.reason), /digest/);
});

test('a snapshot verdict is in progress and files nothing', async () => {
  const r = await tools.openSession({ spec: spec(), plan: requirePlan('pricing') }, as());
  await tools.buildEvent({ session: r.session!, events: [built('validate')] }, as());
  const v = await tools.buildVerdict({ session: r.session!, finalise: false }, as());
  assert.equal(v.issued, true);
  assert.equal(v.verdict?.status, 'in_progress');
  assert.equal(v.fix, null);
});

test('with MENTOR_PEER_TOKEN set, only a sibling presenting it may name the student', async () => {
  const before = process.env.MENTOR_PEER_TOKEN;
  process.env.MENTOR_PEER_TOKEN = 'sibling-secret';
  try {
    const forged = await tools.openSession({ spec: spec('handle:alice'), plan: requirePlan('pricing'), student: 'bob' }, as());
    assert.equal(forged.student, 'handle:alice', 'an unattested caller cannot pick whose session it opens');
    const sibling = await tools.openSession(
      { spec: spec('handle:alice'), plan: requirePlan('pricing'), student: 'bob', peer_token: 'sibling-secret' }, as());
    assert.equal(sibling.student, 'bob');
  } finally {
    if (before === undefined) delete process.env.MENTOR_PEER_TOKEN;
    else process.env.MENTOR_PEER_TOKEN = before;
  }
});
