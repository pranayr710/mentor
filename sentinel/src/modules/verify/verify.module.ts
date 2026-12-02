import { ToolDecorator as Tool, Module, ExecutionContext, z } from '@nitrostack/core';

import { parsePlan } from '../../shared/plan.js';
import { parseCheckpointSpec, planDigest } from '../../shared/contracts.js';
import { resolveIdentity, peerToken } from '../../shared/identity.js';
import { bridgeReport, profilePeer } from '../../shared/peer.js';
import { getSession, ingest, openSession, type Session } from './session.js';
import { assess } from './verdict.js';

// ── MCP-2's half of the loop ──────────────────────────────────────────────────
//
// MCP-1 (roster) issues a checkpoint spec and hands it here with open_session; the
// student's client streams what they build with build_event; build_verdict grades the
// session into a mentor.verdict/v1 and, when PROFILE_URL is set, files it with MCP-3,
// which is the only service allowed to release a flashcard answer.
//
// These tools existed in the design (the roster's checkpoint_spec and the profile's
// record_verdict both call them by name) but were never registered after the split,
// which left stages 4-6 of the loop unreachable over MCP.

const doc = z
  .union([z.string(), z.record(z.unknown())])
  .describe('A JSON document, as a string or an object.');

const peerTokenArg = z
  .string()
  .optional()
  .describe('Set only by a sibling MENTOR service. Students and clients leave this empty.');

function parseDoc(raw: unknown): unknown {
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

/**
 * Who may act on a session. A signed-in caller must be the session's student. A sibling
 * service presenting the peer token may act for anyone. An anonymous caller is allowed
 * because anonymous use is a supported mode; the unguessable session id is what keeps
 * one anonymous user out of another's session.
 */
function mayUse(session: Session, ctx: ExecutionContext, args: unknown): { ok: true } | { ok: false; reason: string } {
  if (peerToken(args).attested) return { ok: true };
  const identity = resolveIdentity(ctx);
  if (identity.authenticated && identity.id !== session.student) {
    return { ok: false, reason: 'this session belongs to another student' };
  }
  return { ok: true };
}

function load(id: string, ctx: ExecutionContext, args: unknown) {
  const session = getSession(id);
  if (!session) {
    return {
      error:
        `no session ${JSON.stringify(id)} on this server. Sessions are held in memory, so a restart ` +
        'loses them: open a new one with open_session and replay your build events.',
    } as const;
  }
  const allowed = mayUse(session, ctx, args);
  if (!allowed.ok) return { error: allowed.reason } as const;
  return { session } as const;
}

export class VerifyTools {
  @Tool({
    name: 'open_session',
    description:
      'Start verifying a student against the checkpoint spec MCP-1 issued for their design. ' +
      'Takes the mentor.checkpoints/v1 spec and the lumina.plan/v1 it was derived from; the plan ' +
      "must match the spec's plan_digest. Returns a session id to stream build events to.",
    inputSchema: z.object({
      spec: doc.describe('The mentor.checkpoints/v1 spec from MCP-1 checkpoint_spec.'),
      plan: doc.describe('The lumina.plan/v1 design the spec was derived from.'),
      student: z.string().optional().describe('Set by MCP-1 when it opens the session on a student\'s behalf.'),
      peer_token: peerTokenArg,
    }),
  })
  async openSession(
    input: { spec: unknown; plan: unknown; student?: string; peer_token?: string },
    ctx: ExecutionContext,
  ) {
    let spec;
    let plan;
    try {
      spec = parseCheckpointSpec(parseDoc(input.spec));
      plan = parsePlan(parseDoc(input.plan));
    } catch (err) {
      return { opened: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const digest = planDigest(plan);
    if (spec.plan_digest && spec.plan_digest !== digest) {
      return {
        opened: false,
        reason:
          `the plan (digest ${digest}) is not the one the spec was derived from ` +
          `(${spec.plan_digest}). Ask MCP-1 for a spec for the design you are actually building.`,
      };
    }

    // A signed-in caller is always themselves; only a sibling service may name a student.
    const identity = resolveIdentity(ctx);
    const student = identity.authenticated
      ? identity.id
      : peerToken(input).attested || !peerToken(input).enforced
        ? (input.student ?? spec.student)
        : spec.student;

    const session = openSession({ spec, plan, student });
    ctx.logger.info('open_session', { session: session.id, project: spec.project, role: spec.role });
    return {
      opened: true,
      session: session.id,
      student: session.student,
      project: session.project,
      role: session.role,
      gates: spec.checkpoints.length,
      next:
        'Stream what you build to build_event as you go (component_built, test_run, ...). Out-of-order ' +
        'work is recorded, never blocked. When you think you are done, call build_verdict.',
      note: 'Sessions live in this server\'s memory; the durable record is the verdict filed with MCP-3.',
    };
  }

  @Tool({
    name: 'build_event',
    description:
      'Record what the student just did, as one lumina.build_event/v1 or a batch of them: ' +
      'component_built, test_run (with its outcome), checkpoint_claimed or stage_entered. ' +
      'Returns where every gate stands now. Never blocks out-of-order work; it records it.',
    inputSchema: z.object({
      session: z.string().describe('The id open_session returned.'),
      events: z
        .union([z.string(), z.record(z.unknown()), z.array(z.unknown())])
        .describe('One event or an array of events, as JSON or objects.'),
      peer_token: peerTokenArg,
    }),
  })
  async buildEvent(input: { session: string; events: unknown; peer_token?: string }, ctx: ExecutionContext) {
    const found = load(input.session, ctx, input);
    if ('error' in found) return { recorded: false, reason: found.error };
    const { session } = found;

    let raw: unknown;
    try {
      raw = parseDoc(input.events);
    } catch (err) {
      return { recorded: false, reason: `events are not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
    const result = ingest(session, Array.isArray(raw) ? raw : [raw]);
    const { verdict } = assess({ spec: session.spec, plan: session.plan, events: session.events, student: session.student, finalise: false });
    return {
      recorded: true,
      ...result,
      events_total: session.events.length,
      implemented: verdict.implemented,
      verified: verdict.verified,
      out_of_order: verdict.checkpoints.filter((c) => c.out_of_order).map((c) => c.subject),
      stuck: verdict.stuck,
    };
  }

  @Tool({
    name: 'build_verdict',
    description:
      "Grade the session: which gates passed, where the build left the student's own plan, and " +
      'whether they are stuck. Returns a mentor.verdict/v1. With finalise (the default) the verdict ' +
      'is complete or escalated and, when PROFILE_URL is configured, is filed with MCP-3, which ' +
      'turns it into a flashcard the student earns by fixing the bug themselves.',
    inputSchema: z.object({
      session: z.string().describe('The id open_session returned.'),
      finalise: z.boolean().optional().describe('False for a progress snapshot that files nothing. Default true.'),
      peer_token: peerTokenArg,
    }),
  })
  async buildVerdict(input: { session: string; finalise?: boolean; peer_token?: string }, ctx: ExecutionContext) {
    const found = load(input.session, ctx, input);
    if ('error' in found) return { issued: false, reason: found.error };
    const { session } = found;

    const finalise = input.finalise !== false;
    const { verdict, drift } = assess({ spec: session.spec, plan: session.plan, events: session.events, student: session.student, finalise });

    const profile = profilePeer();
    const filed = finalise && profile.configured
      ? await profile.call('record_verdict', {
          verdict,
          student: session.student,
          peer_token: process.env.MENTOR_PEER_TOKEN?.trim() || undefined,
        })
      : null;

    ctx.logger.info('build_verdict', { session: session.id, status: verdict.status, filed: filed?.ok ?? false });
    return {
      issued: true,
      verdict,
      explanation: drift?.explanation ?? null,
      filed_with_profile: filed ? bridgeReport(filed) : { peer: 'profile', reached: false, mode: finalise ? 'absent' : 'skipped',
        note: finalise ? 'PROFILE_URL is unset: pass this verdict to MCP-3 record_verdict yourself.' : 'snapshot only; nothing filed' },
      fix: null,
      note: 'The verdict says where the build left the plan. It does not say how to fix it; see withhold_fix.',
    };
  }
}

@Module({
  name: 'verify',
  description: "MCP-2's verification stage: grade a student's build against the checkpoints derived from their own design.",
  controllers: [VerifyTools],
})
export class VerifyModule {}
