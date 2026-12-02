/** The CLI end to end, and the MCP tool, against real files and a real git history. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StructureTools } from './structure.module.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.js');
const RULES = 'components:\n  controller: ["src/controllers/**"]\n  service: ["src/services/**"]\n  repository: ["src/repo/**"]\nallow:\n  controller: [service]\n  service: [repository]\n';

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'mentor-cli-'));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write('architecture.yaml', RULES);
  write('src/controllers/orders.ts', "import { place } from '../services/orders';\n");
  write('src/services/orders.ts', "import { save } from '../repo/orders';\n");
  write('src/repo/orders.ts', 'export const save = 1;\n');
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'clean');
  return { dir, write, git, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const cli = (dir: string, ...a: string[]) => spawnSync(process.execPath, [CLI, ...a], { cwd: dir, encoding: 'utf8' });

test('cli validate: exits 0 on a clean project and 1 once a controller imports the repository', () => {
  const p = project();
  try {
    assert.equal(cli(p.dir, 'validate', '.', '--rules', 'architecture.yaml').status, 0);
    p.write('src/controllers/orders.ts', "import { place } from '../services/orders';\nimport { save } from '../repo/orders';\n");
    const r = cli(p.dir, 'validate', '.', '--rules', 'architecture.yaml');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /src\/controllers\/orders\.ts:2/);
  } finally {
    p.done();
  }
});

test('cli diff: fails only on violations the change introduces, not on ones already there', () => {
  const p = project();
  try {
    // An existing violation on main…
    p.write('src/services/orders.ts', "import { save } from '../repo/orders';\nimport { place } from '../controllers/orders';\n");
    p.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'legacy violation');
    // …is not blamed on a branch that leaves it alone.
    assert.equal(cli(p.dir, 'diff', '.', '--rules', 'architecture.yaml', '--base', 'HEAD').status, 0);

    p.write('src/controllers/orders.ts', "import { place } from '../services/orders';\nimport { save } from '../repo/orders';\n");
    const r = cli(p.dir, 'diff', '.', '--rules', 'architecture.yaml', '--base', 'HEAD', '--json');
    assert.equal(r.status, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.introduced.length, 1);
    assert.equal(out.introduced[0].from.file, 'src/controllers/orders.ts');
  } finally {
    p.done();
  }
});

test('tool: check_architecture reports a violation from inline files and a plan, with no fix', async () => {
  const plan = {
    schema: 'lumina.plan/v1', name: 'p',
    nodes: [
      { id: 'r', type: 'component', label: 'repository', position: { x: 0, y: 0 }, data: { paths: ['repo/**'] } },
      { id: 's', type: 'component', label: 'service', position: { x: 1, y: 0 }, data: { paths: ['svc/**'] } },
    ],
    edges: [{ id: 'e', source: 'r', target: 's' }],
    order: ['r', 's'], entry: ['r'], terminal: ['s'], cyclic: false, warnings: [],
  };
  const ctx = { logger: { info: () => {}, warn: () => {}, error: () => {} } } as never;
  const r = await new StructureTools().checkArchitecture(
    { files: { 'repo/db.py': 'from svc import api\n', 'svc/api.py': 'from repo import db\n', 'README.md': '# x' }, plan },
    ctx,
  );
  assert.ok('ok' in r, 'checked');
  assert.equal(r.ok, false);
  assert.equal(r.violations?.[0].from.file, 'repo/db.py');
  assert.equal(r.fix, null);
  assert.equal(r.ignored, 1, 'non-source files are counted, not parsed');

  const missing = await new StructureTools().checkArchitecture({ files: {} }, ctx);
  assert.equal(missing.checked, false);
});
