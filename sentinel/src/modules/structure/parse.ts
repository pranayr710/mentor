/**
 * Reading imports out of source files with tree-sitter.
 *
 * A parser rather than regular expressions, because the cases a regex gets wrong are
 * exactly the ones that matter here: an import inside a comment or a string is not a
 * dependency, a multi-line `from x import (a, b)` is one, and `import type` in
 * TypeScript has to be told apart from a runtime import.
 *
 * The grammars are WebAssembly builds vendored in `sentinel/grammars/`, so nothing is
 * compiled natively and the same code runs locally, in CI and on NitroCloud.
 */

import { Parser, Language, type Node } from 'web-tree-sitter';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export type Lang = 'javascript' | 'typescript' | 'tsx' | 'python';

export type ImportKind = 'import' | 'type' | 'export' | 'require' | 'dynamic' | 'from';

export interface RawImport {
  /** What the source wrote: './service', '../repo.js', '.models', 'app.db'. */
  readonly specifier: string;
  /** 1-based. */
  readonly line: number;
  readonly kind: ImportKind;
  /** Python `from x import a, b`: the imported names, which may themselves be modules. */
  readonly names?: readonly string[];
}

const EXT_LANG: Record<string, Lang> = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
};

export function languageOf(path: string): Lang | null {
  if (path.endsWith('.d.ts')) return null; // declarations carry no runtime dependency
  const dot = path.lastIndexOf('.');
  return dot < 0 ? null : (EXT_LANG[path.slice(dot).toLowerCase()] ?? null);
}

// dist/modules/structure and src/modules/structure are both three levels below sentinel/.
const GRAMMARS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'grammars');

let parsers: Promise<Map<Lang, Parser>> | null = null;

function loadParsers(): Promise<Map<Lang, Parser>> {
  parsers ??= (async () => {
    await Parser.init();
    const map = new Map<Lang, Parser>();
    for (const lang of ['javascript', 'typescript', 'tsx', 'python'] as const) {
      const parser = new Parser();
      parser.setLanguage(await Language.load(join(GRAMMARS, `tree-sitter-${lang}.wasm`)));
      map.set(lang, parser);
    }
    return map;
  })();
  return parsers;
}

const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, '');

/** Every node in the tree, without recursion (deep files would overflow the stack). */
function* walk(root: Node): Generator<Node> {
  const stack: Node[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    const kids = node.namedChildren.filter((c): c is Node => c !== null);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

function jsImports(root: Node): RawImport[] {
  const out: RawImport[] = [];
  for (const node of walk(root)) {
    const line = node.startPosition.row + 1;
    if (node.type === 'import_statement') {
      const source = node.childForFieldName('source');
      if (source) {
        out.push({ specifier: unquote(source.text), line, kind: /^import\s+type\b/.test(node.text) ? 'type' : 'import' });
      }
    } else if (node.type === 'export_statement') {
      const source = node.childForFieldName('source');
      if (source) out.push({ specifier: unquote(source.text), line, kind: 'export' });
    } else if (node.type === 'call_expression') {
      const fn = node.childForFieldName('function');
      const args = node.childForFieldName('arguments');
      const first = args?.namedChildren.find((c) => c !== null) ?? null;
      if (!fn || !first || first.type !== 'string') continue;
      if (fn.type === 'identifier' && fn.text === 'require') {
        out.push({ specifier: unquote(first.text), line, kind: 'require' });
      } else if (fn.type === 'import') {
        out.push({ specifier: unquote(first.text), line, kind: 'dynamic' });
      }
    }
  }
  return out;
}

function pyImports(root: Node): RawImport[] {
  const out: RawImport[] = [];
  for (const node of walk(root)) {
    const line = node.startPosition.row + 1;
    if (node.type === 'import_statement') {
      // import a.b, c as d
      for (const child of node.namedChildren) {
        if (!child) continue;
        const name = child.type === 'aliased_import' ? child.childForFieldName('name') : child;
        if (name && name.type === 'dotted_name') out.push({ specifier: name.text, line, kind: 'import' });
      }
    } else if (node.type === 'import_from_statement') {
      // from .a.b import c, d   /   from . import e
      const module = node.childForFieldName('module_name');
      if (!module) continue;
      const names = node.childrenForFieldName('name')
        .filter((c): c is Node => c !== null)
        .map((c) => (c.type === 'aliased_import' ? (c.childForFieldName('name')?.text ?? '') : c.text))
        .filter(Boolean);
      out.push({ specifier: module.text, line, kind: 'from', names });
    }
  }
  return out;
}

/** The imports a file makes, in source order. Unparseable files yield what was readable. */
export async function extractImports(path: string, source: string): Promise<RawImport[]> {
  const lang = languageOf(path);
  if (!lang) return [];
  const parser = (await loadParsers()).get(lang)!;
  const tree = parser.parse(source);
  if (!tree) return [];
  try {
    const found = lang === 'python' ? pyImports(tree.rootNode) : jsImports(tree.rootNode);
    return found.sort((a, b) => a.line - b.line);
  } finally {
    tree.delete();
  }
}
