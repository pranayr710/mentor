/**
 * Turning an import specifier into the project file it refers to.
 *
 * Deliberately limited to what can be decided from the files alone: relative JS/TS
 * imports (including the `.js`-for-`.ts` convention of ESM TypeScript and `index`
 * files) and Python's absolute and relative module imports. Package imports
 * (`react`, `os`) are external. tsconfig `paths` aliases are not read; an aliased
 * import is reported as external rather than guessed at.
 */

import { posix } from 'node:path';
import type { RawImport } from './parse.js';

const JS_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function jsCandidates(base: string): string[] {
  const out = [base, ...JS_EXTS.map((e) => base + e), ...JS_EXTS.map((e) => posix.join(base, 'index' + e))];
  // ESM TypeScript imports './x.js' for the source file './x.ts'.
  const m = /\.(m|c)?jsx?$/.exec(base);
  if (m) {
    const stem = base.slice(0, -m[0].length);
    out.push(...['.ts', '.tsx', '.mts', '.cts'].map((e) => stem + e));
  }
  return out;
}

function pyCandidates(modulePath: string): string[] {
  return modulePath === '' ? [] : [modulePath + '.py', posix.join(modulePath, '__init__.py')];
}

/**
 * The project files an import refers to. Usually one; a Python `from pkg import a, b`
 * can refer to several submodules. Empty means external (or unresolvable).
 */
export function resolveImport(from: string, imp: RawImport, files: ReadonlySet<string>): string[] {
  const first = (cands: string[]) => cands.find((c) => files.has(c));

  if (!from.endsWith('.py')) {
    if (!imp.specifier.startsWith('.')) return [];
    const hit = first(jsCandidates(posix.normalize(posix.join(posix.dirname(from), imp.specifier))));
    return hit ? [hit] : [];
  }

  // Python
  const spec = imp.specifier;
  const dots = /^\.*/.exec(spec)![0].length;
  const rest = spec.slice(dots).split('.').filter(Boolean).join('/');
  let roots: string[];
  if (dots > 0) {
    let pkg = posix.dirname(from);
    for (let i = 1; i < dots; i++) pkg = posix.dirname(pkg);
    roots = [pkg === '.' ? '' : pkg];
  } else {
    // An absolute module may be rooted at the project root or at a source folder
    // such as src/ — try every ancestor of the importing file, nearest last.
    const parts = posix.dirname(from).split('/').filter((p) => p && p !== '.');
    roots = [''];
    for (let i = 1; i <= parts.length; i++) roots.push(parts.slice(0, i).join('/'));
  }

  const targets = new Set<string>();
  for (const root of roots) {
    const modulePath = rest ? (root ? posix.join(root, rest) : rest) : root;
    const module = first(pyCandidates(modulePath));
    if (module) targets.add(module);
    // from pkg import submodule
    for (const name of imp.names ?? []) {
      const sub = first(pyCandidates(modulePath ? posix.join(modulePath, name) : name));
      if (sub) targets.add(sub);
    }
    if (targets.size) break;
  }
  return [...targets].sort();
}
