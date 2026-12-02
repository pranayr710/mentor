#!/usr/bin/env node
/**
 * mentor — check a codebase against its designed architecture, locally or in CI.
 *
 *   mentor scan     [dir] [--json]
 *   mentor validate [dir] --rules architecture.yaml [--json] [--cache .mentor-cache.json]
 *   mentor diff     [dir] --rules architecture.yaml --base <rev> [--head <rev>] [--json]
 *
 * --rules accepts an architecture rules file (YAML or JSON) or a lumina.plan/v1 export.
 * validate exits 1 when the code breaks the design; diff exits 1 only when the head
 * revision adds a violation the base did not have, so it can gate pull requests on a
 * codebase that is not clean yet. With --cache, validate re-parses only changed files.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildGraph, type ImportCache } from './graph.js';
import { checkArchitecture, type ArchitectureReport, type Violation } from './check.js';
import { loadRules, readTree, readTreeAt, RulesError } from './load.js';

function args(argv: string[]) {
  const [command = 'help', ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--') && key !== 'json') {
        flags[key] = next;
        i++;
      } else flags[key] = true;
    } else positional.push(a);
  }
  return { command, flags, dir: resolve(positional[0] ?? '.') };
}

const red = (s: string) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s: string) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);

function printReport(r: ArchitectureReport) {
  console.log(r.components.map((c) => `${c.name} (${c.files} file${c.files === 1 ? '' : 's'})`).join(' · '));
  for (const v of r.violations) console.log(`  ${red('✗')} ${v.from.file}:${v.from.line}  ${v.message}`);
  for (const c of r.cycles) console.log(`  ${red('✗')} cycle: ${c.components.join(' → ')} → ${c.components[0]}`);
  if (r.unmapped.length) console.log(`  · ${r.unmapped.length} file(s) belong to no component: ${r.unmapped.slice(0, 5).join(', ')}${r.unmapped.length > 5 ? ', …' : ''}`);
  for (const w of r.warnings) console.log(`  · ${w}`);
  console.log(r.ok ? green(r.summary) : red(r.summary));
}

const key = (v: Violation) => `${v.from.file}|${v.to.file}|${v.specifier}`;

async function main() {
  const { command, flags, dir } = args(process.argv.slice(2));
  const json = flags.json === true;

  if (command === 'scan') {
    const { graph } = await buildGraph(readTree(dir));
    if (json) return void console.log(JSON.stringify(graph, null, 2));
    console.log(`${graph.files.length} source files · ${graph.edges.length} internal imports · ${graph.external.length} external · parsed in ${graph.stats.ms} ms`);
    return;
  }

  if (command !== 'validate' && command !== 'diff') {
    console.log('usage: mentor scan|validate|diff [dir] [--rules file] [--base rev] [--head rev] [--json] [--cache file]');
    process.exitCode = command === 'help' ? 0 : 2;
    return;
  }
  if (typeof flags.rules !== 'string') {
    console.error('--rules <architecture.yaml | plan.json> is required');
    process.exitCode = 2;
    return;
  }
  const rules = loadRules(readFileSync(resolve(flags.rules), 'utf8'));

  if (command === 'validate') {
    const cachePath = typeof flags.cache === 'string' ? resolve(flags.cache) : null;
    const cache: ImportCache = cachePath && existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
    const { graph, cache: next } = await buildGraph(readTree(dir), cache);
    if (cachePath) writeFileSync(cachePath, JSON.stringify(next));
    const report = checkArchitecture(graph, rules);
    if (json) console.log(JSON.stringify({ ...report, stats: graph.stats }, null, 2));
    else {
      printReport(report);
      console.log(`  ${graph.files.length} files · parsed ${graph.stats.parsed}, reused ${graph.stats.reused} from cache · ${graph.stats.ms} ms`);
    }
    process.exitCode = report.ok ? 0 : 1;
    return;
  }

  // diff
  if (typeof flags.base !== 'string') {
    console.error('diff needs --base <rev>');
    process.exitCode = 2;
    return;
  }
  const run = async (files: Map<string, string>) => checkArchitecture((await buildGraph(files)).graph, rules);
  const before = await run(readTreeAt(dir, flags.base));
  const after = await run(typeof flags.head === 'string' ? readTreeAt(dir, flags.head) : readTree(dir));
  const had = new Set(before.violations.map(key));
  const has = new Set(after.violations.map(key));
  const introduced = after.violations.filter((v) => !had.has(key(v)));
  const resolved = before.violations.filter((v) => !has.has(key(v)));
  const cyclesBefore = new Set(before.cycles.map((c) => c.components.join()));
  const newCycles = after.cycles.filter((c) => !cyclesBefore.has(c.components.join()));
  if (json) {
    console.log(JSON.stringify({ introduced, resolved, newCycles, before: before.violations.length, after: after.violations.length }, null, 2));
  } else {
    for (const v of introduced) console.log(`  ${red('+')} ${v.from.file}:${v.from.line}  ${v.message}`);
    for (const c of newCycles) console.log(`  ${red('+')} new cycle: ${c.components.join(' → ')}`);
    for (const v of resolved) console.log(`  ${green('-')} ${v.from.file}  no longer imports ${v.to.component}`);
    console.log(`${introduced.length} introduced, ${resolved.length} resolved, ${newCycles.length} new cycle(s) (${before.violations.length} → ${after.violations.length} violations)`);
  }
  process.exitCode = introduced.length || newCycles.length ? 1 : 0;
}

main().catch((err) => {
  console.error(err instanceof RulesError ? `rules: ${err.message}` : err instanceof Error ? err.message : String(err));
  process.exitCode = 2;
});
