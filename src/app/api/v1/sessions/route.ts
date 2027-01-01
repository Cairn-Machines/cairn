import { z } from 'zod'
import { route } from '@/lib/api/handler'
import { ok, fail } from '@/lib/api/response'
import { listSessions, sessionCursor, upsertSession } from '@/lib/api/sessions'
import { backfillReadProblem } from '@/lib/api/anchors'
import { PLATFORM_SOURCES, sessionUpsert } from '@/schemas/session'

export const dynamic = 'force-dynamic'

const listQuery = z.object({
  project: z.string().max(10).optional(),
  cwd: z.string().max(500).optional(),
  platform: z.enum(PLATFORM_SOURCES).optional(),
  /** Real work only, for Cairn OS's memory backfill (COS-2417): Cairn OS keys only. */
  real: z.enum(['1', 'true']).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  /** The machine that recorded it, exactly as the list shows it. */
  host: z.string().max(100).optional(),
  /** One session, by the start of its id or its runtime's id; the answer names its files. */
  id: z.string().min(8).max(200).optional(),
  /** Keyset cursor from a previous page's `next`. */
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
})

export const GET = route({
  handler: async ({ actor, url }) => {
    const parsed = listQuery.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) return fail('validation_failed', 'Bad filters.', { issues: parsed.error.issues })
    const { real, ...filters } = parsed.data
    const refused = real ? backfillReadProblem(actor) : null
    if (refused) return fail('forbidden', `real=1: ${refused} List sessions without it.`)

    let rows
    try {
      rows = await listSessions(actor.userId, { ...filters, real: Boolean(real) })
    } catch (error) {
      if (error instanceof Error && error.message === 'Invalid session cursor') return fail('validation_failed', error.message)
      throw error
    }
    const last = rows.at(-1)
    return ok({
      count: rows.length,
      ...(rows.length === parsed.data.limit && last ? { next: sessionCursor(last) } : {}),
      results: rows.map((r) => ({
        id: r.id,
        externalId: r.external_id,
        platform: r.platform_source,
        agent: r.agent_id,
        cwd: r.cwd,
        host: r.host ?? null,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        // The last sign of life of a session with no end; the list is ordered by endedAt ?? updatedAt.
        updatedAt: r.updated_at,
        request: r.request,
        scheduled: r.scheduled,
        // A company session: its words are in Cairn OS.
        stub: Boolean(r.stub),
        ...(r.schedule_key ? { scheduleKey: r.schedule_key, runs: Math.max(1, (r.schedule_runs ?? []).length) } : {}),
        // The reason the row is worth keeping. The list returned the request
        // and the next steps and omitted both halves in between, so every
        // reader outside the web UI — the CLI, an agent, the MCP facade — got
        // a session that said what was asked and never what came of it.
        learned: r.learned,
        completed: r.completed,
        nextSteps: r.next_steps,
        files: (r.files ?? []).length,
        ...(parsed.data.id ? { filePaths: r.files ?? [] } : {}),
        taskRefs: r.task_refs ?? [],
      })),
    })
  },
})

/**
 * Idempotent on (platform, externalId). Codex writes a live checkpoint on Stop,
 * which fires every turn; OpenClaw's runs from a reconciler that may sweep a
 * session a hook already recorded. Both must be able to post repeatedly
 * without producing a second row. A scheduled run with a scheduleKey shares
 * one row per owner, schedule and day; a session whose `about` names a client,
 * a lead, a member, a subject or the organisation, or an OpenClaw scheduled
 * run joined to one, is kept as a stub (COS-2417).
 */
export const POST = route({
  schema: sessionUpsert,
  handler: async ({ actor, body }) => {
    try {
      const { session, checkpointed, redactions, stub, joined, unresolved } = await upsertSession(actor, body)
      return ok({ id: session.id, endedAt: session.ended_at, checkpointed, redactions, stub, joined, ...(unresolved ? { unresolved } : {}) })
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'PZ001') {
        return fail('session_closed', error.message)
      }
      if (error instanceof Error && 'code' in error && error.code === '23505') return fail('conflict', error.message)
      return fail('validation_failed', error instanceof Error ? error.message : 'Could not record.')
    }
  },
})
