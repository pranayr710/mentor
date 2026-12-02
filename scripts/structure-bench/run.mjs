/**
 * Score MENTOR's structure check, dependency-cruiser and import-linter on the same
 * fixtures (fixtures/architecture/*), each with the expected answer written down first.
 *
 *   npm --prefix scripts/structure-bench install     # dependency-cruiser + typescript
 *   pip install import-linter                        # optional: the Python comparison
 *   node scripts/structure-bench/run.mjs [--python <path-to-python-with-import-linter>]
 *
 * Unit of scoring, the one all three tools can report: (importing file, forbidden
 * component). A tool scores a true positive when it reports an import from that file
 * into that component; a false positive when it reports one the fixture does not
 * expect. MENTOR's line numbers are scored separately, because the others either do not
 * report lines (dependency-cruiser) or report them differently.
 *
 * Each tool gets the configuration a competent user would write for it: the same
 * component rules, translated. dependency-cruiser runs with type-only imports counted
 * and .js→.ts resolution through a tsconfig; import-linter gets one forbidden contract per
 * disallowed component pair, with allow_indirect_imports so it judges direct imports only.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const FIXTURES = join(ROOT, 'fixtures', 'architecture');
const STRUCTURE = join(ROOT, 'sentinel', 'dist', 'modules', 'structure');

if (!existsSync(join(STRUCTURE, 'check.js'))) {
  console.error('Build sentinel first: npm --prefix sentinel run build');
  process.exit(1);
}
const { buildGraph } = await import(join(STRUCTURE, 'graph.js'));
const { checkArchitecture } = await import(join(STRUCTURE, 'check.js'));
const { loadRules, readTree } = await import(join(STRUCTURE, 'load.js'));
const { componentOf, globToRegExp } = await import(join(STRUCTURE, 'rules.js'));

const pyIdx = process.argv.indexOf('--python');
const PYTHON = pyIdx > 0 ? process.argv[pyIdx + 1] : 'python3';
const hasImportLinter = spawnSync(PYTHON, ['-c', 'import importlinter'], { encoding: 'utf8' }).status === 0;
// The lint-imports entry point installed next to that interpreter (python -m importlinter.cli prints nothing).
const LINT_IMPORTS = join(dirname(PYTHON), 'lint-imports');
const DEPCRUISE = join(HERE, 'node_modules', '.bin', 'depcruise');
const hasDepcruise = existsSync(DEPCRUISE);

const cases = readdirSync(FIXTURES).filter((d) => existsSync(join(FIXTURES, d, 'expected.json'))).sort();

/** Pairs of components the rules forbid (A may not import B). */
function forbiddenPairs(rules) {
  const names = rules.components.map((c) => c.name);
  return names.flatMap((a) => names.filter((b) => a !== b && !rules.allow.get(a)?.has(b)).map((b) => [a, b]));
}

function runMentor(dir, rules) {
  const started = performance.now();
  return buildGraph(readTree(dir)).then(({ graph }) => {
    const r = checkArchitecture(graph, rules);
    return {
      ms: performance.now() - started,
      found: r.violations.map((v) => ({ from: v.from.file, to: v.to.component, line: v.from.line })),
      cycles: r.cycles.map((c) => c.components.join(',')),
    };
  });
}

function runDepcruise(dir, rules) {
  const regex = (name) => {
    const c = rules.components.find((x) => x.name === name);
    return c.globs.map((g) => globToRegExp(g).source).join('|');
  };
  const config = {
    forbidden: [
      ...forbiddenPairs(rules).map(([a, b]) => ({
        name: `${a}-not-to-${b}`, severity: 'error', from: { path: regex(a) }, to: { path: regex(b) },
      })),
      { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    ],
    options: {
      doNotFollow: { path: 'node_modules' },
      tsPreCompilationDeps: true,
      // dependency-cruiser maps './x.js' to './x.ts' through TypeScript's own resolver,
      // so it is given the tsconfig such a project would have.
      tsConfig: { fileName: 'tsconfig.json' },
      enhancedResolveOptions: { extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] },
    },
  };
  const tsconfig = join(dir, 'tsconfig.json');
  writeFileSync(tsconfig, JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', allowJs: true, jsx: 'react-jsx', strict: true }, include: ['src'] }));
  const cfg = join(mkdtempSync(join(tmpdir(), 'depcruise-')), 'config.cjs');
  writeFileSync(cfg, 'module.exports = ' + JSON.stringify(config));
  const started = performance.now();
  const r = spawnSync(DEPCRUISE, ['src', '--config', cfg, '--output-type', 'json'], { cwd: dir, encoding: 'utf8', maxBuffer: 64e6 });
  const ms = performance.now() - started;
  rmSync(dirname(cfg), { recursive: true, force: true });
  rmSync(tsconfig, { force: true });
  if (!r.stdout.trim()) throw new Error(`dependency-cruiser failed on ${dir}: ${r.stderr.slice(0, 300)}`);
  const out = JSON.parse(r.stdout);
  const violations = out.summary.violations ?? [];
  return {
    ms,
    found: violations.filter((v) => v.rule.name !== 'no-circular')
      .map((v) => ({ from: v.from, to: componentOf(rules, v.to), line: null })),
    cycles: violations.some((v) => v.rule.name === 'no-circular') ? ['detected'] : [],
  };
}

function runImportLinter(dir, rules) {
  const srcRoot = existsSync(join(dir, 'src', 'app')) ? 'src' : '.';
  const moduleOf = (name) => {
    const c = rules.components.find((x) => x.name === name);
    const g = c.globs[0].replace(/^src\//, '').replace(/\/\*\*$/, '');
    return g.endsWith('.py') ? null : g.split('/').join('.');
  };
  const pairs = forbiddenPairs(rules).filter(([a, b]) => moduleOf(a) && moduleOf(b));
  const ini = ['[importlinter]', 'root_package = app', ''];
  pairs.forEach(([a, b], i) => {
    ini.push(`[importlinter:contract:${i + 1}]`, `name = ${a} must not import ${b}`, 'type = forbidden',
      `source_modules = ${moduleOf(a)}`, `forbidden_modules = ${moduleOf(b)}`,
      // Direct imports only, the same rule the other tools apply. By default import-linter
      // also forbids indirect chains (controller -> service -> repository), which is stricter.
      'allow_indirect_imports = True', '');
  });
  const cfg = join(dir, '.importlinter');
  writeFileSync(cfg, ini.join('\n'));
  const started = performance.now();
  const r = spawnSync(LINT_IMPORTS, ['--config', '.importlinter', '--no-cache'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: join(dir, srcRoot) },
  });
  const ms = performance.now() - started;
  rmSync(cfg, { force: true });
  // Lines like "app.controllers.orders -> app.repo.db (l.2)"
  const found = [];
  for (const m of (r.stdout + r.stderr).matchAll(/^\s*-?\s*([\w.]+) -> ([\w.]+) \(l\.(\d+)/gm)) {
    const toFile = (mod) => {
      const base = (srcRoot === 'src' ? 'src/' : '') + mod.split('.').join('/');
      return existsSync(join(dir, base + '.py')) ? base + '.py' : base + '/__init__.py';
    };
    found.push({ from: toFile(m[1]), to: componentOf(rules, toFile(m[2])), line: Number(m[3]) });
  }
  return { ms, found, cycles: null, raw: r.stdout };
}

const tally = () => ({ tp: 0, fp: 0, fn: 0, lineOk: 0, lineN: 0, cyclesFound: 0, cyclesExpected: 0, falseCycles: 0, ms: 0, cases: 0, misses: [] });
const tools = { mentor: tally(), 'dependency-cruiser': tally(), 'import-linter': tally() };
const perCase = [];

for (const name of cases) {
  const dir = join(FIXTURES, name);
  const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8'));
  const rules = loadRules(readFileSync(join(dir, 'architecture.yaml'), 'utf8'));
  const want = new Map(expected.violations.map((v) => [`${v.from}→${componentOf(rules, v.to)}`, v.line]));

  const runs = { mentor: await runMentor(dir, rules) };
  if (expected.language === 'typescript' && hasDepcruise) runs['dependency-cruiser'] = runDepcruise(dir, rules);
  if (expected.language === 'python' && hasImportLinter) runs['import-linter'] = runImportLinter(dir, rules);

  const row = { case: name, expected: want.size, cycleExpected: expected.cycles.length > 0 };
  for (const [tool, r] of Object.entries(runs)) {
    const t = tools[tool];
    t.cases++;
    t.ms += r.ms;
    const got = new Map();
    for (const f of r.found) got.set(`${f.from}→${f.to}`, f.line);
    const tp = [...got.keys()].filter((k) => want.has(k)).length;
    t.tp += tp;
    t.fp += got.size - tp;
    t.fn += want.size - tp;
    for (const k of want.keys()) if (!got.has(k)) t.misses.push(`${name}: missed ${k}`);
    for (const k of got.keys()) if (!want.has(k)) t.misses.push(`${name}: false alarm ${k}`);
    if (tool === 'mentor') {
      for (const [k, line] of want) if (got.has(k)) { t.lineN++; if (got.get(k) === line) t.lineOk++; }
    }
    if (r.cycles !== null) {
      t.cyclesExpected += expected.cycles.length ? 1 : 0;
      if (expected.cycles.length && r.cycles.length) t.cyclesFound++;
      if (!expected.cycles.length && r.cycles.length) t.falseCycles++;
    }
    row[tool] = `${tp}/${want.size}${got.size - tp ? ` +${got.size - tp} FP` : ''}${r.cycles?.length ? ' ⟳' : ''}`;
  }
  perCase.push(row);
}

const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}%` : '—');
const summary = Object.entries(tools).filter(([, t]) => t.cases).map(([tool, t]) => ({
  tool, cases: t.cases, tp: t.tp, fp: t.fp, fn: t.fn,
  precision: pct(t.tp, t.tp + t.fp), recall: pct(t.tp, t.tp + t.fn),
  lines: tool === 'mentor' ? `${t.lineOk}/${t.lineN}` : '—',
  cycles: t.cyclesExpected || t.falseCycles ? `${t.cyclesFound}/${t.cyclesExpected}${t.falseCycles ? ` (+${t.falseCycles} false)` : ''}` : 'not checked',
  ms: Math.round(t.ms), misses: t.misses,
}));

const versions = {
  'dependency-cruiser': hasDepcruise ? execFileSync(DEPCRUISE, ['--version'], { encoding: 'utf8' }).trim() : null,
  'import-linter': hasImportLinter ? spawnSync(PYTHON, ['-c', 'import importlib.metadata as m; print(m.version("import-linter"))'], { encoding: 'utf8' }).stdout.trim() : null,
};
writeFileSync(join(HERE, 'results.json'), JSON.stringify({ versions, summary, perCase }, null, 2) + '\n');

console.log('| Tool | Fixtures | Precision | Recall | Correct line | Cycles found | Time |');
console.log('|---|---|---|---|---|---|---|');
for (const s of summary) console.log(`| ${s.tool} | ${s.cases} | ${s.precision} (${s.tp}/${s.tp + s.fp}) | ${s.recall} (${s.tp}/${s.tp + s.fn}) | ${s.lines} | ${s.cycles} | ${s.ms} ms |`);
for (const s of summary) for (const m of s.misses) console.log(`  ${s.tool}: ${m}`);
console.log(`\nversions: ${JSON.stringify(versions)}`);
