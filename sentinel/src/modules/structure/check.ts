/**
 * Comparing the code's dependency graph with the architecture it is meant to have.
 *
 * Deterministic and explainable by construction: every finding is a specific import
 * at a specific file:line, checked against a rule the student or their team wrote
 * down. No model is involved in finding a violation. As everywhere in MENTOR, the
 * report names what is wrong and where, and does not say how to fix it.
 */

import { componentOf, type Rules } from './rules.js';
import type { Edge, FileGraph } from './graph.js';

export const ARCHITECTURE_SCHEMA = 'mentor.architecture/v1';

export interface Violation {
  readonly from: { readonly file: string; readonly line: number; readonly component: string };
  readonly to: { readonly file: string; readonly component: string };
  readonly specifier: string;
  readonly message: string;
}

export interface Cycle {
  /** Components on the cycle, in a stable order. */
  readonly components: readonly string[];
  /** One import per hop that closes the loop, so a reader can find it. */
  readonly evidence: readonly { readonly from: string; readonly to: string; readonly line: number }[];
}

export interface ArchitectureReport {
  readonly schema: typeof ARCHITECTURE_SCHEMA;
  readonly ok: boolean;
  readonly rulesFrom: 'rules' | 'plan';
  readonly components: readonly { readonly name: string; readonly files: number }[];
  readonly violations: readonly Violation[];
  readonly cycles: readonly Cycle[];
  /** Source files no component claims. Reported, not failed: they may be tooling or tests. */
  readonly unmapped: readonly string[];
  /** Components the rules name that have no files yet. */
  readonly empty: readonly string[];
  readonly externalImports: number;
  readonly warnings: readonly string[];
  readonly summary: string;
}

/** Strongly connected components (Tarjan), each sorted; only those of size > 1. */
function stronglyConnected(nodes: string[], next: Map<string, Set<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];

  const visit = (v: string) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of [...(next.get(v) ?? [])].sort()) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1) out.push(scc.sort());
    }
  };
  for (const v of [...nodes].sort()) if (!idx.has(v)) visit(v);
  return out.sort((a, b) => a.join().localeCompare(b.join()));
}

export function checkArchitecture(graph: FileGraph, rules: Rules): ArchitectureReport {
  const owner = new Map(graph.files.map((f) => [f, componentOf(rules, f)]));
  const violations: Violation[] = [];
  const componentEdges = new Map<string, Set<string>>();
  const firstEdge = new Map<string, Edge>();

  for (const e of graph.edges) {
    const from = owner.get(e.from);
    const to = owner.get(e.to);
    if (!from || !to || from === to) continue;
    if (!componentEdges.has(from)) componentEdges.set(from, new Set());
    componentEdges.get(from)!.add(to);
    if (!firstEdge.has(`${from}→${to}`)) firstEdge.set(`${from}→${to}`, e);

    if (!rules.allow.get(from)?.has(to)) {
      const allowed = [...(rules.allow.get(from) ?? [])].filter((c) => c !== from).sort();
      violations.push({
        from: { file: e.from, line: e.line, component: from },
        to: { file: e.to, component: to },
        specifier: e.specifier,
        message:
          `${from} imports ${to} (${e.from}:${e.line}), but the design ` +
          (allowed.length ? `allows ${from} to depend only on ${allowed.join(', ')}` : `gives ${from} no dependencies`),
      });
    }
  }

  const cycles: Cycle[] = rules.forbidCycles
    ? stronglyConnected(rules.components.map((c) => c.name), componentEdges).map((scc) => {
        const members = new Set(scc);
        const evidence = scc.flatMap((from) =>
          [...(componentEdges.get(from) ?? [])].filter((to) => members.has(to)).sort().map((to) => {
            const e = firstEdge.get(`${from}→${to}`)!;
            return { from: `${from} (${e.from})`, to: `${to} (${e.to})`, line: e.line };
          }),
        );
        return { components: scc, evidence };
      })
    : [];

  const counts = new Map(rules.components.map((c) => [c.name, 0]));
  const unmapped: string[] = [];
  for (const [file, comp] of owner) {
    if (comp) counts.set(comp, counts.get(comp)! + 1);
    else unmapped.push(file);
  }
  const empty = rules.components.filter((c) => counts.get(c.name) === 0).map((c) => c.name);

  violations.sort((a, b) => a.from.file.localeCompare(b.from.file) || a.from.line - b.from.line || a.to.file.localeCompare(b.to.file));
  const ok = violations.length === 0 && cycles.length === 0;
  const summary = ok
    ? `The code follows the design: ${graph.edges.length} internal import(s) checked, none crosses a boundary the design does not allow.`
    : [
        violations.length ? `${violations.length} import(s) cross a boundary the design does not allow` : '',
        cycles.length ? `${cycles.length} dependency cycle(s) between components` : '',
      ].filter(Boolean).join('; ') + '.';

  return {
    schema: ARCHITECTURE_SCHEMA,
    ok,
    rulesFrom: rules.source,
    components: rules.components.map((c) => ({ name: c.name, files: counts.get(c.name)! })),
    violations,
    cycles,
    unmapped: unmapped.sort(),
    empty,
    externalImports: graph.external.length,
    warnings: [...rules.warnings],
    summary,
  };
}
