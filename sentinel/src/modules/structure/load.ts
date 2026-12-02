/** Shared by the MCP tool and the CLI: rules from YAML/JSON or a plan, files from a directory or git. */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative, sep } from 'node:path';
import { parsePlan } from '../../shared/plan.js';
import { languageOf } from './parse.js';
import { parseRules, rulesFromPlan, RulesError, type Rules } from './rules.js';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'coverage', '__pycache__', '.venv', 'venv', '.tox']);

/** Rules from a rules document, or from a Lumina plan when the document is one. */
export function loadRules(input: unknown): Rules {
  let doc = input;
  if (typeof doc === 'string') {
    const trimmed = doc.trim();
    if (trimmed.startsWith('{')) {
      try {
        doc = JSON.parse(trimmed);
      } catch {
        /* fall through to YAML */
      }
    }
  }
  if (typeof doc === 'object' && doc !== null && (doc as { schema?: unknown }).schema === 'lumina.plan/v1') {
    return rulesFromPlan(parsePlan(doc));
  }
  return parseRules(doc);
}

/** Source files under a directory, keyed by forward-slash path relative to it. */
export function readTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else if (languageOf(name)) out.set(relative(root, full).split(sep).join('/'), readFileSync(full, 'utf8'));
    }
  };
  visit(root);
  return out;
}

/** Source files under `dir` as they were at a git revision, keyed relative to `dir`. */
export function readTreeAt(repo: string, rev: string, dir = '.'): Map<string, string> {
  const prefix = execFileSync('git', ['-C', repo, 'rev-parse', '--show-prefix'], { encoding: 'utf8' }).trim();
  const base = (prefix + (dir === '.' ? '' : dir.replace(/\/?$/, '/'))).replace(/^\.\//, '');
  const listed = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', rev, '--', base || '.'], {
    encoding: 'utf8',
    cwd: repo,
  });
  const out = new Map<string, string>();
  for (const path of listed.split('\n').filter(Boolean).sort()) {
    const rel = path.slice(base.length);
    if (rel.split('/').some((p) => SKIP_DIRS.has(p)) || !languageOf(rel)) continue;
    out.set(rel, execFileSync('git', ['-C', repo, 'show', `${rev}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  }
  return out;
}

export { RulesError };
