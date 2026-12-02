/**
 * Architecture rules: which files make up which component, and which component may
 * depend on which.
 *
 * Two sources, one shape:
 *
 * - an `architecture.yaml` (or JSON) written by hand:
 *
 *       components:
 *         controller: ["src/controllers/**"]
 *         service:    ["src/services/**"]
 *       allow:
 *         controller: [service]
 *       cycles: forbidden        # default; or "allowed"
 *
 * - the student's own Lumina plan, where each component node lists the files it owns in
 *   `data.paths` and each edge A → B ("A feeds B") means B may import A. This is the
 *   point of the feature: the rule set is the design the student drew, not a policy
 *   someone else wrote.
 *
 * A component may always depend on itself. Anything not explicitly allowed is a
 * violation.
 */

import { parse as parseYaml } from 'yaml';
import type { Plan } from '../../shared/plan.js';

export interface Component {
  readonly name: string;
  readonly globs: readonly string[];
  readonly patterns: readonly RegExp[];
}

export interface Rules {
  readonly components: readonly Component[];
  /** component → components it may import. */
  readonly allow: ReadonlyMap<string, ReadonlySet<string>>;
  readonly forbidCycles: boolean;
  readonly source: 'rules' | 'plan';
  readonly warnings: readonly string[];
}

export class RulesError extends Error {}

/** A small, predictable glob: `**` spans directories, `*` and `?` do not. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const asList = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

function component(name: string, globs: string[]): Component {
  return { name, globs, patterns: globs.map(globToRegExp) };
}

/** Parse rules from YAML or JSON text, or an already-parsed object. */
export function parseRules(input: unknown): Rules {
  let raw = input;
  if (typeof raw === 'string') {
    try {
      raw = parseYaml(raw); // YAML is a superset of JSON
    } catch (err) {
      throw new RulesError(`rules are not valid YAML or JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new RulesError('rules must be an object');
  const obj = raw as Record<string, unknown>;
  const comps = obj.components;
  if (typeof comps !== 'object' || comps === null || Array.isArray(comps)) {
    throw new RulesError('rules need a "components" map of name → file globs');
  }
  const warnings: string[] = [];
  const components = Object.entries(comps as Record<string, unknown>).map(([name, globs]) => {
    const list = asList(globs);
    if (list.length === 0) warnings.push(`component ${name} lists no files, so nothing can be checked against it`);
    return component(name, list);
  });
  const names = new Set(components.map((c) => c.name));
  const allow = new Map<string, Set<string>>(components.map((c) => [c.name, new Set([c.name])]));
  const allowRaw = (obj.allow ?? {}) as Record<string, unknown>;
  for (const [from, tos] of Object.entries(allowRaw)) {
    if (!names.has(from)) {
      warnings.push(`allow names an unknown component "${from}"`);
      continue;
    }
    for (const to of asList(tos)) {
      if (!names.has(to)) warnings.push(`allow: ${from} → unknown component "${to}"`);
      else allow.get(from)!.add(to);
    }
  }
  const cycles = obj.cycles ?? 'forbidden';
  if (cycles !== 'forbidden' && cycles !== 'allowed') throw new RulesError('cycles must be "forbidden" or "allowed"');
  return { components, allow, forbidCycles: cycles === 'forbidden', source: 'rules', warnings };
}

/** Rules from a Lumina plan: component nodes with `data.paths`, edges as permissions. */
export function rulesFromPlan(plan: Plan): Rules {
  const warnings: string[] = [];
  const byId = new Map<string, string>();
  const components: Component[] = [];
  for (const node of plan.nodes) {
    const globs = asList(node.data.paths);
    if (globs.length === 0) {
      warnings.push(`plan component "${node.label}" lists no files (data.paths), so its code cannot be located`);
    }
    byId.set(node.id, node.label);
    components.push(component(node.label, globs));
  }
  const allow = new Map<string, Set<string>>(components.map((c) => [c.name, new Set([c.name])]));
  for (const edge of plan.edges) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    // "source feeds target": the target is built on the source, so it may import it.
    if (source && target) allow.get(target)!.add(source);
  }
  return { components, allow, forbidCycles: true, source: 'plan', warnings };
}

/** The component a file belongs to: the first whose globs match, in declared order. */
export function componentOf(rules: Rules, file: string): string | null {
  for (const c of rules.components) if (c.patterns.some((p) => p.test(file))) return c.name;
  return null;
}
