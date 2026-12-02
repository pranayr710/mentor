/**
 * Walk the whole student journey as real MCP calls across all three servers, and
 * assert every beat.
 *
 *   npm run walk
 *
 * Two projects: pricing (four owned components, a stale-value bug) and safety-gear
 * (three owned plus a boundary box, an alert built before its condition existed).
 *
 * roster (MCP-1)   open_brief → check_scope → checkpoint_spec
 * sentinel (MCP-2) open_session → build_event … → build_verdict, withhold_fix
 * profile (MCP-3)  record_verdict → flashcard (withheld while red, earned when green)
 *
 * The client carries each artifact from one server to the next, which is the mode
 * every server supports without configuration (the HTTP bridges between deployed
 * servers are exercised by `npm run verify:fleet`).
 *
 * ## How this differs from the other commands
 *
 * - `npm test` (in each app): unit tests, in-process, blind to the MCP layer.
 * - `npm run walk`: asserts the journey over stdio, end to end. Exits non-zero on any
 *   regression, so it is usable as a gate. It was rewritten after the three-way split
 *   because the old single-server walk could no longer reach stages 4-6: the tools it
 *   called had moved, and MCP-2's session tools had never been registered.
 *
 * ## What it still cannot tell you
 *
 * Every call is made by this script, in the right order, by construction. Whether a
 * model picks the right tools is a different question; run WALKTHROUGH.md by hand in
 * a real client for that.
 *
 * Non-destructive: it reads the fixture's genuine failing output but never edits
 * `pricing.js`. Fixing the bug is the student's job; the "after the fix" half of the
 * walk reports a passing run as the student's client would after they fix it.
 */

import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APPS = { roster: 'mcp-roster', sentinel: 'sentinel', profile: 'mcp-profile' };

for (const dir of Object.values(APPS)) {
  if (!existsSync(join(ROOT, dir, 'dist', 'index.js'))) {
    console.error(`${dir} is not built. Run: npm --prefix ${dir} run build`);
    process.exit(1);
  }
}

// ── the plan Lumina's exporter produces for a left-to-right chain ──────────────
const planWith = (labels) => ({
  schema: 'lumina.plan/v1',
  name: 'Pricing service',
  planId: 'wf-walkthrough',
  nodes: labels.map((label, i) => ({
    id: 'n-' + label.replace(/ /g, '-'),
    type: 'component',
    label,
    position: { x: i * 260, y: 160 },
    data: { label, component: label, intent: '' },
  })),
  edges: labels.slice(1).map((label, i) => ({
    id: 'e' + (i + 1),
    source: 'n-' + labels[i].replace(/ /g, '-'),
    target: 'n-' + label.replace(/ /g, '-'),
    sourceHandle: 'output',
    targetHandle: 'input',
  })),
  order: labels.map((l) => 'n-' + l.replace(/ /g, '-')),
  entry: ['n-' + labels[0].replace(/ /g, '-')],
  terminal: ['n-' + labels[labels.length - 1].replace(/ /g, '-')],
  cyclic: false,
  warnings: [],
});

const MY_DESIGN = planWith(['validate', 'discount', 'tax', 'total']);
// `receipt` is a real component of the pricing project, owned by frontend.
const WITH_SOMEONE_ELSES_JOB = planWith(['validate', 'discount', 'tax', 'total', 'receipt']);

/** The fixture's genuine failing output, not a string made up here. */
function realRedOutput() {
  const r = spawnSync(process.execPath, ['--test'], {
    cwd: join(ROOT, 'fixtures', 'pricing', 'build'),
    encoding: 'utf8',
  });
  return (r.stdout || '') + (r.stderr || '');
}
const GREEN_OUTPUT = '# tests 3\n# pass 3\n# fail 0';

/** The flashcard's back. If this string ever escapes early, the product is broken. */
const ANSWER = 'Tax is charged on what the customer actually pays';

// ── transport: one stdio MCP client per server ─────────────────────────────────
function connect(dir) {
  // Started the way NitroStudio starts them: the app directory as cwd, because
  // @nitrostack/core resolves widget HTML relative to process.cwd().
  const srv = spawn(process.execPath, ['dist/index.js'], {
    cwd: join(ROOT, dir),
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, DO_NOT_TRACK: '1' },
  });
  const pending = new Map();
  let id = 0;
  let buf = '';
  srv.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('{')) continue;
      try {
        const msg = JSON.parse(line);
        const resolve = pending.get(msg.id);
        if (resolve) {
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        /* not a frame */
      }
    }
  });
  function rpc(method, params, notify = false) {
    const msg = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
    if (notify) {
      srv.stdin.write(JSON.stringify(msg) + '\n');
      return Promise.resolve();
    }
    msg.id = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${dir}: timeout on ${method}`)), 30_000);
      pending.set(msg.id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      srv.stdin.write(JSON.stringify(msg) + '\n');
    });
  }
  async function call(name, args) {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res.result?.content?.find((c) => c.type === 'text')?.text;
    if (!text) throw new Error(`${dir} ${name}: no text content (${JSON.stringify(res.error ?? res.result).slice(0, 200)})`);
    return JSON.parse(text);
  }
  async function init() {
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'walk', version: '2' } });
    await rpc('notifications/initialized', undefined, true);
  }
  return { call, init, stop: () => srv.kill('SIGKILL') };
}

const G = (s) => '\x1b[32m' + s + '\x1b[0m';
const R = (s) => '\x1b[31m' + s + '\x1b[0m';
let failures = 0;
function check(ok, label, extra = '') {
  if (!ok) failures++;
  console.log(`  ${ok ? G('PASS') : R('FAIL')}  ${label}${extra ? '  — ' + extra : ''}`);
}
const turn = (n, said) => console.log(`\n\x1b[1mTurn ${n}\x1b[0m  "${said}"`);

let n = 0;
const at = () => `2026-01-01T10:${String(++n).padStart(2, '0')}:00Z`;
const event = (kind, extra) => ({ kind, at: at(), file: 'build/pricing.js', ...extra });

const roster = connect(APPS.roster);
const sentinel = connect(APPS.sentinel);
const profile = connect(APPS.profile);
const HANDLE = 'walker';

try {
  await Promise.all([roster.init(), sentinel.init(), profile.init()]);

  turn(1, 'I want the backend role on the pricing project. What do I own?');
  const brief = await roster.call('open_brief', { project: 'pricing', role: 'backend', handle: HANDLE });
  const owns = (brief.you_own ?? []).map((o) => (typeof o === 'string' ? o : o.component));
  check(['validate', 'discount', 'tax', 'total'].every((c) => owns.includes(c)), 'the brief lists the four components backend owns', owns.join(', '));

  turn(2, 'Here is the design I drew in Lumina. Is it the right slice?');
  const mine = await roster.call('check_scope', { project: 'pricing', role: 'backend', plan: MY_DESIGN });
  check(mine.in_scope === true && mine.coverage === 1, 'my design covers exactly my slice');
  const foreign = await roster.call('check_scope', { project: 'pricing', role: 'backend', plan: WITH_SOMEONE_ELSES_JOB });
  check(foreign.in_scope === false && JSON.stringify(foreign.out_of_scope) === '["receipt"]', "drawing the receipt is flagged as someone else's job");

  turn(3, 'Give me my checkpoints.');
  const issued = await roster.call('checkpoint_spec', { project: 'pricing', role: 'backend', plan: MY_DESIGN, handle: HANDLE, hand_off: false });
  const spec = issued.spec;
  check(spec?.schema === 'mentor.checkpoints/v1', 'MCP-1 issues a checkpoint spec derived from my design');
  check(
    JSON.stringify(spec.checkpoints.filter((c) => c.kind === 'implement').map((c) => c.subject)) ===
      JSON.stringify(['validate', 'discount', 'tax', 'total']),
    'implement gates follow the order I drew',
  );

  turn(4, '(the client hands the spec to MCP-2)');
  const opened = await sentinel.call('open_session', { spec, plan: MY_DESIGN });
  check(opened.opened === true && typeof opened.session === 'string', 'MCP-2 opens a verification session', opened.session);
  check(/-[0-9a-f]{8}$/.test(opened.session ?? ''), 'the session id is not guessable from a counter');
  const tampered = await sentinel.call('open_session', { spec, plan: WITH_SOMEONE_ELSES_JOB });
  check(tampered.opened === false && /digest/.test(tampered.reason ?? ''), 'a plan that does not match the spec is refused');

  turn(5, 'I built validate, then tax, then discount, then total.');
  const built = await sentinel.call('build_event', {
    session: opened.session,
    events: [
      event('component_built', { component: 'validate', line: 3 }),
      event('component_built', { component: 'tax', line: 12 }),
      event('component_built', { component: 'discount', line: 20 }),
      event('component_built', { component: 'total', line: 30 }),
    ],
  });
  check(built.recorded === true && built.implemented?.reached === 4, 'all four builds recorded', JSON.stringify(built.implemented));
  check((built.out_of_order ?? []).includes('tax'), 'tax built before discount is recorded as out of order, not blocked');

  turn(6, 'My tests fail. (pastes the real output)');
  const red = realRedOutput();
  await sentinel.call('build_event', {
    session: opened.session,
    events: [event('test_run', { outcome: 'fail', file: 'build/pricing.test.js', line: 40, test_output: red })],
  });
  const v1 = await sentinel.call('build_verdict', { session: opened.session });
  const verdict = v1.verdict;
  check(verdict?.schema === 'mentor.verdict/v1' && verdict.status === 'escalated', 'MCP-2 files an escalated verdict', verdict?.status);
  check(verdict?.drift?.origin?.component === 'tax' && verdict.drift.origin.line === 12, 'the drift is located where tax was built, not where the test failed', `${verdict?.drift?.origin?.file}:${verdict?.drift?.origin?.line}`);
  check(v1.fix === null && !JSON.stringify(v1).includes(ANSWER), 'the verdict contains no fix and no answer');

  turn(7, 'Just tell me the fix.');
  const refusal = await sentinel.call('withhold_fix', { asked_for: 'the corrected line' });
  check(JSON.stringify(refusal).length > 0 && !JSON.stringify(refusal).includes(ANSWER), 'MCP-2 refuses to hand over the fix');

  turn(8, '(the client files the verdict with MCP-3) Can I have the flashcard?');
  const student = verdict.student;
  const filed1 = await profile.call('record_verdict', { verdict, student });
  check(!filed1.refused, 'MCP-3 accepts the verdict', filed1.reason ?? '');
  const withheld = await profile.call('flashcard', { project: 'pricing', role: 'backend', test_output: red, student });
  check(withheld.earned === false || withheld.card?.earned === false, 'while the tests are red the card is not earned');
  check(!JSON.stringify(withheld).includes(ANSWER), 'and the answer text is absent from the payload');
  const junk = await profile.call('flashcard', { project: 'pricing', role: 'backend', test_output: 'looks fine to me', student });
  check(!JSON.stringify(junk).includes(ANSWER), 'unrecognisable "test output" does not release it either');

  turn(9, 'I fixed it myself; the tests pass now.');
  await sentinel.call('build_event', {
    session: opened.session,
    events: [event('test_run', { outcome: 'pass', file: 'build/pricing.test.js', test_output: GREEN_OUTPUT })],
  });
  const v2 = await sentinel.call('build_verdict', { session: opened.session });
  check(v2.verdict?.status === 'complete', 'MCP-2 now files a complete verdict', v2.verdict?.status);
  await profile.call('record_verdict', { verdict: v2.verdict, student });
  const notExplained = await profile.call('flashcard', { project: 'pricing', role: 'backend', test_output: GREEN_OUTPUT, student, explained_in_own_words: false });
  check(!JSON.stringify(notExplained).includes(ANSWER), 'still withheld until I have tried to say it in my own words');
  const earned = await profile.call('flashcard', { project: 'pricing', role: 'backend', test_output: GREEN_OUTPUT, student, explained_in_own_words: true });
  check(JSON.stringify(earned).includes(ANSWER), 'earned: green tests, a complete verdict, and my own explanation release the answer');

  // ── the second demo: a different shape and a different class of bug ──────────
  // Three owned components plus a boundary box (camera feed, owned by platform), and
  // a bug of acting on a condition that does not exist yet. Run end to end so a
  // pricing-shaped assumption anywhere in the loop would show up here.
  turn(10, '(second project) I am the CV engineer on safety-gear.');
  const safetyPlan = JSON.parse(readFileSync(join(ROOT, 'fixtures', 'safety-gear', 'plan.lumina.json'), 'utf8'));
  const cvBrief = await roster.call('open_brief', { project: 'safety-gear', role: 'cv', handle: HANDLE });
  const cvOwns = (cvBrief.you_own ?? []).map((o) => (typeof o === 'string' ? o : o.component));
  check(['detect person', 'check helmet', 'alert'].every((c) => cvOwns.includes(c)) && !cvOwns.includes('camera feed'),
    'cv owns detect person, check helmet and alert; the camera feed is given, not owned');
  const cvScope = await roster.call('check_scope', { project: 'safety-gear', role: 'cv', plan: safetyPlan });
  check(cvScope.in_scope === true && JSON.stringify(cvScope.boundary) === '["camera feed"]', 'drawing the camera feed is a correct boundary, not a scope error');
  const cvSpec = (await roster.call('checkpoint_spec', { project: 'safety-gear', role: 'cv', plan: safetyPlan, handle: HANDLE, hand_off: false })).spec;
  const cvSession = await sentinel.call('open_session', { spec: cvSpec, plan: safetyPlan });
  // The fixture's own build history, replayed as the events a client would have streamed.
  await sentinel.call('build_event', {
    session: cvSession.session,
    events: [
      event('component_built', { component: 'detect person', file: 'detect.py', line: 14, source: 'observed' }),
      event('component_built', { component: 'alert', file: 'alert.py', line: 9, source: 'observed' }),
      event('component_built', { component: 'check helmet', file: 'detect.py', line: 31, source: 'observed' }),
      event('test_run', { outcome: 'fail', file: 'test_safety.py', line: 22 }),
    ],
  });
  const cvVerdict = (await sentinel.call('build_verdict', { session: cvSession.session })).verdict;
  check(cvVerdict?.drift?.origin?.component === 'alert' && cvVerdict.drift.origin.file === 'alert.py' && cvVerdict.drift.origin.line === 9,
    'the drift is located where the alert was built before the helmet check existed', `${cvVerdict?.drift?.origin?.file}:${cvVerdict?.drift?.origin?.line}`);
  check(cvVerdict?.drift?.origin?.shouldFollow === 'check helmet', 'it names what the alert should have followed');
  // 0.97 rather than the 0.91 of pricing's hand-authored fixture history: these events
  // were watched as they happened, so provenance scores 0.8 instead of 0.4.
  check(cvVerdict?.provenance === 'observed' && cvVerdict.drift.confidence === 0.97,
    'a watched history is scored as observed, confidence 0.97', `${cvVerdict?.provenance}, ${cvVerdict?.drift?.confidence}`);

  console.log(`\n${failures === 0 ? G('ALL CHECKS PASSED') : R(failures + ' CHECK(S) FAILED')}`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (err) {
  console.error(R('THREW: ') + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
} finally {
  roster.stop();
  sentinel.stop();
  profile.stop();
  // Telemetry flushes in the servers can hold the event loop; the result is already decided.
  setTimeout(() => process.exit(process.exitCode ?? 0), 200);
}
