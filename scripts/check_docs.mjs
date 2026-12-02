/**
 * Catch documentation that contradicts the code, or itself.
 *
 * ## Why this exists
 *
 * A reviewer found `DEPLOY.md` asserting two incompatible things in one table: a test count
 * from *after* the loop was built, next to `tools/list → exactly 3 tools` from *before* it.
 * Two pages later its own demo script called five of the tools that world does not contain.
 *
 * The cause was mechanical and will recur: those numbers are **facts the code owns and the
 * prose copies.** I updated the test counts with a bulk replace and never swept the tool
 * counts. A judge running `tools/list` against the deployed server after reading our
 * pre-flight table would have found the discrepancy for us, live.
 *
 * So the numbers are now checked rather than trusted. Anything a doc asserts about the tool
 * surface is verified against the built server; anything it claims about the study is
 * verified against whether the study has actually been run.
 *
 *   npm run check:docs
 */

import { spawn } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

// ── the ground truth: ask each running server ────────────────────────────────
//
// MENTOR is three servers since the split (roster = MCP-1, sentinel = MCP-2,
// profile = MCP-3), so a tool count in a doc is only right or wrong relative to the
// server it describes. Each app is started the way NitroStudio starts it: with its
// own directory as the working directory.
const APPS = {
  roster: { dir: 'mcp-roster', names: /\broster\b|MCP-1\b|mentor-roster/i },
  sentinel: { dir: 'sentinel', names: /\bsentinel\b|MCP-2\b|`mentor 1\.0\.0`|\bmentor 1\.0\.0\b/i },
  profile: { dir: 'mcp-profile', names: /\bprofile\b|MCP-3\b|mentor-profile/i },
};

async function liveToolNames(dir) {
  const entry = join(ROOT, dir, 'dist', 'index.js');
  if (!existsSync(entry)) {
    notes.push(`${dir}/dist not built — skipped its tool-surface checks. Run npm --prefix ${dir} run build.`);
    return null;
  }
  const srv = spawn(process.execPath, ['dist/index.js'], {
    cwd: join(ROOT, dir),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  try {
    return await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`${dir}: server timeout`)), 60_000);
      srv.stdout.on('data', (c) => {
        buf += c.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('{')) continue;
          try {
            const m = JSON.parse(line);
            if (m.id === 2) {
              clearTimeout(timer);
              resolve(m.result.tools.map((t) => t.name));
            }
          } catch {}
        }
      });
      const send = (o) => srv.stdin.write(JSON.stringify(o) + '\n');
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'docs', version: '1' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    });
  } finally {
    srv.kill('SIGKILL');
  }
}

const docs = () => {
  const out = [];
  for (const f of readdirSync(ROOT)) if (f.endsWith('.md')) out.push(f);
  for (const d of ['pricing', 'safety-gear']) {
    const p = join('fixtures', d, 'README.md');
    if (existsSync(join(ROOT, p))) out.push(p);
  }
  return out;
};

const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const lineOf = (text, index) => text.slice(0, index).split('\n').length;

const surfaces = {};
for (const [key, app] of Object.entries(APPS)) surfaces[key] = await liveToolNames(app.dir);
const tools = Object.values(surfaces).every(Boolean) ? Object.values(surfaces).flat() : null;

// ── 1. any asserted tool count must be the real one ───────────────────────────
//
// Scoped deliberately narrowly. The first version of this check also flagged every
// mention of an unregistered tool name, and produced 25 findings that were all
// correct behaviour: `ARCHITECTURE.md` *documents* the platform, so naturally it
// names `self_heal`; `DEPLOY.md` §7b is a backup demo script explicitly headed "not
// runnable as shipped"; `GAPS.md` explains why those tools were cut. A guard that
// fires on a doc doing its job gets switched off within a week, and then it protects
// nothing. So this checks the one thing that actually went wrong — an asserted
// *count* that the code owns and the prose copied — and leaves prose about the
// platform alone.
if (tools) {
  const counts = Object.fromEntries(Object.entries(surfaces).map(([k, v]) => [k, v.length]));
  const total = tools.length;
  // Which server a sentence is about: the same line if it names one, otherwise the
  // surrounding lines. A count is right if it matches that server, or the whole
  // fleet's total when no single server is named.
  const expectedFor = (line, context) => {
    for (const where of [line, context]) {
      const named = Object.entries(APPS).filter(([, a]) => a.names.test(where)).map(([k]) => k);
      if (named.length === 1) return { allowed: [counts[named[0]]], about: named[0] };
      if (named.length > 1) return { allowed: [...named.map((k) => counts[k]), total], about: named.join('/') };
    }
    return { allowed: [total, counts.sentinel], about: 'the fleet' };
  };
  const pattern = /(?:tools \((\d+)\)|(?:exactly |returns )?(\d+) tools)/gi;
  // A wrong count is legitimate when the sentence is history ("was exposing 23"),
  // a transition ("went 23 → 3"), or a diagnostic ("if you see 23, …").
  //
  // The arrow clause must require **digit → digit**. A bare `→` exemption looked
  // right and was useless: I reintroduced the original defect to test this guard and
  // it sailed through, because the defective line was literally
  // `tools/list → exactly 3 tools` and the arrow excused it. Testing the guard by
  // breaking the thing it exists to catch is the only way that surfaces.
  const HISTORICAL = /\bif you (?:see|get)\b|\bwas\b|\bwere\b|\bwent\b|\d+\s*(?:→|->)\s*\d+|pre-Gap|previously|used to\b|no longer\b/i;
  for (const rel of docs()) {
    const text = read(rel);
    const lines = text.split('\n');
    for (const m of text.matchAll(pattern)) {
      const n = Number(m[1] ?? m[2]);
      const line = lineOf(text, m.index);
      // Markdown wraps, so the qualifying word is frequently on the line above the
      // number. Judging one line at a time produced two false positives on prose
      // that was already correct, so look at the sentence's neighbourhood instead.
      const context = lines.slice(Math.max(0, line - 3), line + 1).join(' ');
      const { allowed, about } = expectedFor(lines[line - 1] ?? '', context);
      if (allowed.includes(n)) continue;
      if (HISTORICAL.test(context)) continue;
      problems.push(
        `${rel}:${line} asserts "${m[0]}" about ${about}, which serves ${allowed.join(' or ')}\n      ${(lines[line - 1] ?? '').trim().slice(0, 130)}`,
      );
    }
  }

  // ── 2. reader instructions must not tell you to call a tool that is gone ─────
  // Only the two documents that are pure step-by-step instruction. Reference and
  // design docs are allowed — required, even — to discuss unregistered code.
  const INSTRUCTIONAL = ['TESTING.md', 'WALKTHROUGH.md'];
  const known = new Set(tools);
  const retired = ['self_heal', 'propose_patch', 'optimize_spend', 'run_organization', 'apply_for_scheme', 'verify_output', 'redline_contract'];
  for (const rel of INSTRUCTIONAL) {
    if (!existsSync(join(ROOT, rel))) continue;
    const text = read(rel);
    const lines = text.split('\n');
    for (const name of retired) {
      if (known.has(name)) continue;
      for (const m of text.matchAll(new RegExp('`' + name + '`', 'g'))) {
        const line = lineOf(text, m.index);
        const context = lines.slice(Math.max(0, line - 4), line + 1).join(' ').trim();
        // "No `self_heal`" is an assertion that it is absent — the opposite of an
        // instruction to call it.
        if (/\bNo `|must not|should not|absent|unregistered|Gap 11|if you see/i.test(context)) continue;
        problems.push(`${rel}:${line} tells the reader to use \`${name}\`, which the server does not serve\n      ${context.slice(0, 130)}`);
      }
    }
  }
}

// ── 3. nothing may claim a measurement until the study has one ────────────────
const studyPath = join(ROOT, 'STUDY.md');
if (existsSync(studyPath)) {
  const study = read('STUDY.md');
  const hasResults = !/⬜ \*\*No data yet\.\*\*/.test(study);
  if (!hasResults) {
    for (const rel of docs()) {
      if (rel === 'STUDY.md') continue;
      const text = read(rel);
      const lines = text.split('\n');
      // A doc is allowed to QUOTE the overclaim in order to disown it — Gap 15 does
      // exactly that, and the first run of this check flagged my own correction.
      // Distinguish making the claim from criticising it.
      const DISOWNED = /previously said|overclaim|must never|never say|rather than|instead of|was removed|is gone|do not say|NOT evidence|which was a|used to say/i;
      for (const m of text.matchAll(/\bwe measured it\b|\bwe measured\b|\bthe study (?:found|showed)\b/gi)) {
        const line = lineOf(text, m.index);
        const context = lines.slice(Math.max(0, line - 4), line + 3).join(' ');
        if (DISOWNED.test(context)) continue;
        problems.push(
          `${rel}:${line} claims a measurement ("${m[0]}") but STUDY.md has no results yet — ` +
            'say "designed", not "done"',
        );
      }
    }
  } else {
    notes.push('STUDY.md has results — measurement claims are now permitted.');
  }
}

// ── report ────────────────────────────────────────────────────────────────────
const G = (s) => '\x1b[32m' + s + '\x1b[0m';
const R = (s) => '\x1b[31m' + s + '\x1b[0m';

for (const n of notes) console.log(`  note  ${n}`);

if (problems.length) {
  console.error(R(`\nFAIL — ${problems.length} doc(s) contradict the code:\n`));
  for (const p of problems) console.error(`  · ${p}`);
  console.error('\nThese are the discrepancies a reader finds by running tools/list after reading the docs.');
  process.exit(1);
}

console.log(G('ok') + `  docs agree with the code${tools ? ` (roster ${surfaces.roster.length}, sentinel ${surfaces.sentinel.length}, profile ${surfaces.profile.length} tools)` : ''}`);
