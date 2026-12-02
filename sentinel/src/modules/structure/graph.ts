/**
 * The file-level dependency graph of a project, built incrementally.
 *
 * Parsing is the only expensive step, so its result is cached per file by content
 * hash. A re-scan re-parses only files whose content changed; resolution (cheap, and
 * dependent on which other files exist) is always redone against the current set.
 */

import { createHash } from 'node:crypto';
import { extractImports, languageOf, type ImportKind, type RawImport } from './parse.js';
import { resolveImport } from './resolve.js';

export interface Edge {
  readonly from: string;
  readonly to: string;
  readonly line: number;
  readonly specifier: string;
  readonly kind: ImportKind;
}

export interface ExternalImport {
  readonly from: string;
  readonly specifier: string;
  readonly line: number;
}

export interface FileGraph {
  /** Source files considered, sorted. */
  readonly files: readonly string[];
  /** Project-internal imports, sorted by file then line. */
  readonly edges: readonly Edge[];
  /** Imports that resolve to nothing in the project: packages, aliases, missing files. */
  readonly external: readonly ExternalImport[];
  readonly stats: { readonly parsed: number; readonly reused: number; readonly ms: number };
}

/** path → content hash and the imports parsed from that content. */
export type ImportCache = Record<string, { readonly hash: string; readonly imports: readonly RawImport[] }>;

const hashOf = (s: string) => createHash('sha1').update(s).digest('hex');

export async function buildGraph(
  sources: ReadonlyMap<string, string>,
  cache: ImportCache = {},
): Promise<{ graph: FileGraph; cache: ImportCache }> {
  const started = performance.now();
  const files = [...sources.keys()].filter((p) => languageOf(p) !== null).sort();
  const fileSet = new Set(files);
  const nextCache: ImportCache = {};
  const edges: Edge[] = [];
  const external: ExternalImport[] = [];
  let parsed = 0;
  let reused = 0;

  for (const from of files) {
    const content = sources.get(from)!;
    const hash = hashOf(content);
    let imports = cache[from]?.hash === hash ? cache[from].imports : null;
    if (imports) {
      reused++;
    } else {
      imports = await extractImports(from, content);
      parsed++;
    }
    nextCache[from] = { hash, imports };

    for (const imp of imports) {
      const targets = resolveImport(from, imp, fileSet).filter((t) => t !== from);
      if (targets.length === 0) {
        external.push({ from, specifier: imp.specifier, line: imp.line });
        continue;
      }
      for (const to of targets) edges.push({ from, to, line: imp.line, specifier: imp.specifier, kind: imp.kind });
    }
  }

  return {
    graph: {
      files,
      edges,
      external,
      stats: { parsed, reused, ms: Math.round((performance.now() - started) * 10) / 10 },
    },
    cache: nextCache,
  };
}
