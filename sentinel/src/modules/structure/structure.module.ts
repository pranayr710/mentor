import { ToolDecorator as Tool, Module, ExecutionContext, z } from '@nitrostack/core';
import { buildGraph } from './graph.js';
import { checkArchitecture } from './check.js';
import { loadRules } from './load.js';
import { languageOf } from './parse.js';

const MAX_FILES = 2000;
const MAX_BYTES = 8 * 1024 * 1024;

export class StructureTools {
  @Tool({
    name: 'check_architecture',
    description:
      "Check a student's code against the architecture they designed: which component may import " +
      'which. Pass the source files and either their Lumina plan (component nodes list their files ' +
      'in data.paths; an edge A -> B lets B import A) or an architecture rules document (YAML or ' +
      'JSON: components as file globs, allow lists, cycles). Reports every import that crosses a ' +
      'boundary the design does not allow, at its file and line, and any dependency cycle between ' +
      'components. Deterministic: no model decides what is a violation. It names the problem; it ' +
      'does not write the fix.',
    inputSchema: z.object({
      files: z
        .union([z.array(z.object({ path: z.string(), content: z.string() })), z.record(z.string())])
        .describe('The source files: an array of {path, content}, or an object of path → content.'),
      plan: z.union([z.string(), z.record(z.unknown())]).optional().describe('The lumina.plan/v1 design.'),
      rules: z.union([z.string(), z.record(z.unknown())]).optional().describe('An architecture rules document, YAML or JSON.'),
    }),
  })
  async checkArchitecture(
    input: { files: { path: string; content: string }[] | Record<string, string>; plan?: unknown; rules?: unknown },
    ctx: ExecutionContext,
  ) {
    if (input.plan === undefined && input.rules === undefined) {
      return { checked: false, reason: 'pass either the plan the student drew or an architecture rules document' };
    }
    const entries = Array.isArray(input.files) ? input.files.map((f) => [f.path, f.content] as const) : Object.entries(input.files);
    const bytes = entries.reduce((n, [, c]) => n + c.length, 0);
    if (entries.length > MAX_FILES || bytes > MAX_BYTES) {
      return { checked: false, reason: `at most ${MAX_FILES} files and ${MAX_BYTES / 1024 / 1024} MB per call` };
    }
    let rules;
    try {
      rules = loadRules(input.plan ?? input.rules);
    } catch (err) {
      return { checked: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const sources = new Map(entries.map(([p, c]) => [p.replace(/\\/g, '/').replace(/^\.\//, ''), c]));
    const { graph } = await buildGraph(sources);
    const report = checkArchitecture(graph, rules);
    ctx.logger.info('check_architecture', { files: graph.files.length, violations: report.violations.length, cycles: report.cycles.length });
    return {
      checked: true,
      ...report,
      ignored: entries.filter(([p]) => !languageOf(p)).length,
      fix: null,
      note: 'This says which import breaks the design and where. Deciding how to restructure it is the student\'s job.',
    };
  }
}

@Module({
  name: 'structure',
  description: "Compare the import graph of a student's code with the architecture they designed.",
  controllers: [StructureTools],
})
export class StructureModule {}
