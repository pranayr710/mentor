/**
 * Import extraction, resolution, rules and the architecture check.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractImports } from './parse.js';
import { resolveImport } from './resolve.js';
import { buildGraph } from './graph.js';
import { globToRegExp, parseRules, rulesFromPlan, RulesError } from './rules.js';
import { checkArchitecture } from './check.js';
import { parsePlan } from '../../shared/plan.js';

const specs = async (path: string, src: string) => (await extractImports(path, src)).map((i) => `${i.kind}:${i.specifier}@${i.line}`);

// ── extraction ───────────────────────────────────────────────────────────────

test('ts: every import form is found, with its line, and type-only imports are marked', async () => {
  const src = [
    "import { a } from './a';",
    "import type { T } from '../types.js';",
    "export * from './b';",
    "export { c } from './c';",
    "const d = require('./d');",
    "async function f() { return import('./e'); }",
    "// import { nope } from './comment';",
    "const s = \"import { nope } from './string'\";",
  ].join('\n');
  assert.deepEqual(await specs('src/x.ts', src), [
    'import:./a@1', 'type:../types.js@2', 'export:./b@3', 'export:./c@4', 'require:./d@5', 'dynamic:./e@6',
  ]);
});

test('python: import, from-import, relative and multi-line forms are found; comments are not', async () => {
  const src = [
    'import os',
    'import app.models.user as u',
    'from .service import Svc',
    'from ..repo import (',
    '    db,',
    '    cache,',
    ')',
    'from . import helpers',
    '# from .secret import key',
  ].join('\n');
  const imps = await extractImports('app/api/x.py', src);
  assert.deepEqual(imps.map((i) => `${i.specifier}@${i.line}`), ['os@1', 'app.models.user@2', '.service@3', '..repo@4', '.@8']);
  assert.deepEqual(imps[3].names, ['db', 'cache']);
  assert.deepEqual(imps[4].names, ['helpers']);
});

// ── resolution ───────────────────────────────────────────────────────────────

test('resolve js: extensions, index files, and the .js-for-.ts convention', () => {
  const files = new Set(['src/a.ts', 'src/lib/index.ts', 'src/b.tsx', 'src/c.js']);
  const r = (spec: string) => resolveImport('src/x.ts', { specifier: spec, line: 1, kind: 'import' }, files);
  assert.deepEqual(r('./a'), ['src/a.ts']);
  assert.deepEqual(r('./a.js'), ['src/a.ts']);
  assert.deepEqual(r('./lib'), ['src/lib/index.ts']);
  assert.deepEqual(r('./b'), ['src/b.tsx']);
  assert.deepEqual(r('./c.js'), ['src/c.js']);
  assert.deepEqual(r('react'), [], 'packages are external');
  assert.deepEqual(r('./missing'), []);
});

test('resolve python: relative, absolute from the root or a source folder, packages, and submodules', () => {
  const files = new Set([
    'src/app/api/views.py', 'src/app/api/service.py', 'src/app/repo/__init__.py', 'src/app/repo/db.py', 'src/app/models.py',
  ]);
  const r = (spec: string, names?: string[]) =>
    resolveImport('src/app/api/views.py', { specifier: spec, line: 1, kind: 'from', names }, files);
  assert.deepEqual(r('.service', ['Svc']), ['src/app/api/service.py']);
  assert.deepEqual(r('..repo', ['db']), ['src/app/repo/__init__.py', 'src/app/repo/db.py']);
  assert.deepEqual(r('..', ['models']), ['src/app/models.py']);
  assert.deepEqual(r('app.models'), ['src/app/models.py'], 'absolute, rooted at src/');
  assert.deepEqual(r('os'), []);
});

// ── rules ────────────────────────────────────────────────────────────────────

test('globs: ** spans directories, * does not', () => {
  assert.ok(globToRegExp('src/**/*.ts').test('src/a/b/c.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/c.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/c.ts'));
  assert.ok(globToRegExp('src/controllers/**').test('src/controllers/x/y.ts'));
});

test('rules: YAML and JSON both parse; unknown names warn; bad input throws', () => {
  const yaml = parseRules('components:\n  api: ["api/**"]\n  db: ["db/**"]\nallow:\n  api: [db, nope]\n');
  assert.ok(yaml.allow.get('api')!.has('db'));
  assert.match(yaml.warnings.join(' '), /unknown component "nope"/);
  assert.equal(parseRules('{"components":{"a":["a/**"]}}').components.length, 1);
  assert.throws(() => parseRules('components: 3'), RulesError);
  assert.throws(() => parseRules({ components: { a: [] }, cycles: 'sometimes' }), RulesError);
});

test("rules from a plan: an edge A → B lets B import A, not the reverse", () => {
  const plan = parsePlan({
    schema: 'lumina.plan/v1', name: 'p',
    nodes: [
      { id: 'a', type: 'component', label: 'repository', position: { x: 0, y: 0 }, data: { paths: ['repo/**'] } },
      { id: 'b', type: 'component', label: 'service', position: { x: 1, y: 0 }, data: { paths: ['svc/**'] } },
      { id: 'c', type: 'component', label: 'ui', position: { x: 2, y: 0 }, data: {} },
    ],
    edges: [{ id: 'e', source: 'a', target: 'b' }],
    order: ['a', 'b', 'c'], entry: ['a'], terminal: ['b'], cyclic: false, warnings: [],
  });
  const rules = rulesFromPlan(plan);
  assert.ok(rules.allow.get('service')!.has('repository'));
  assert.ok(!rules.allow.get('repository')!.has('service'));
  assert.match(rules.warnings.join(' '), /"ui" lists no files/);
});

// ── the check ────────────────────────────────────────────────────────────────

const LAYERS = parseRules({
  components: { controller: ['src/controllers/**'], service: ['src/services/**'], repository: ['src/repo/**'] },
  allow: { controller: ['service'], service: ['repository'] },
});

async function report(files: Record<string, string>, rules = LAYERS) {
  const { graph } = await buildGraph(new Map(Object.entries(files)));
  return checkArchitecture(graph, rules);
}

test('check: a layered project that follows its design passes', async () => {
  const r = await report({
    'src/controllers/orders.ts': "import { place } from '../services/orders';",
    'src/services/orders.ts': "import { save } from '../repo/orders';",
    'src/repo/orders.ts': 'export const save = 1;',
  });
  assert.equal(r.ok, true, r.summary);
  assert.deepEqual(r.components.map((c) => c.files), [1, 1, 1]);
});

test('check: a controller reaching the repository directly is reported at its file and line, with no fix', async () => {
  const r = await report({
    'src/controllers/orders.ts': "import { place } from '../services/orders';\nimport { save } from '../repo/orders';",
    'src/services/orders.ts': "import { save } from '../repo/orders';",
    'src/repo/orders.ts': 'export const save = 1;',
  });
  assert.equal(r.ok, false);
  assert.equal(r.violations.length, 1);
  assert.deepEqual(r.violations[0].from, { file: 'src/controllers/orders.ts', line: 2, component: 'controller' });
  assert.equal(r.violations[0].to.component, 'repository');
  assert.match(r.violations[0].message, /allows controller to depend only on service/);
});

test('check: a cycle between components is found and evidenced, even when each hop is allowed', async () => {
  const rules = parseRules({
    components: { a: ['a/**'], b: ['b/**'] },
    allow: { a: ['b'], b: ['a'] },
  });
  const r = await report({ 'a/x.ts': "import '../b/y';", 'b/y.ts': "import '../a/x';" }, rules);
  assert.equal(r.violations.length, 0);
  assert.deepEqual(r.cycles.map((c) => c.components), [['a', 'b']]);
  assert.equal(r.cycles[0].evidence.length, 2);
});

test('check: files no component claims are listed, not failed', async () => {
  const r = await report({ 'src/controllers/a.ts': '', 'scripts/seed.ts': '' });
  assert.equal(r.ok, true);
  assert.deepEqual([...r.unmapped], ['scripts/seed.ts']);
  assert.deepEqual([...r.empty], ['service', 'repository']);
});

test('graph: a re-scan re-parses only the files that changed, and gives the same answer', async () => {
  const files = new Map(Object.entries({
    'src/controllers/a.ts': "import '../services/b';",
    'src/services/b.ts': "import '../repo/c';",
    'src/repo/c.ts': '',
  }));
  const first = await buildGraph(files);
  assert.equal(first.graph.stats.parsed, 3);
  files.set('src/repo/c.ts', 'export const changed = true;');
  const second = await buildGraph(files, first.cache);
  assert.equal(second.graph.stats.parsed, 1);
  assert.equal(second.graph.stats.reused, 2);
  assert.deepEqual(second.graph.edges, first.graph.edges);
});

test('check: the same input always produces the same report', async () => {
  const files = { 'src/controllers/a.ts': "import '../repo/c';", 'src/repo/c.ts': '' };
  const strip = (r: Awaited<ReturnType<typeof report>>) => JSON.stringify(r);
  assert.equal(strip(await report(files)), strip(await report(files)));
});
