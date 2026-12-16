import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { memoryGraph } from '@/lib/api/memory-graph'
import { readLinkingHealth } from '@/lib/api/linking-health'

/**
 * The task rules of 102 against the installed SQL (CAIRN-463, round 2): a
 * parent, a follow-up, a dependency, a checkpoint mention and a session joined
 * from what the text says, each under its rule; what is not a rule stays
 * apart; the backfill of 103 is idempotent; and Around draws all of it.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const projectId = randomUUID()
const otherId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const KEY = `TL${suffix}`
const OTHER = `TO${suffix}`
const AGENT = 'claude-code · task-links@example.test'

const file = async (title: string, description: string | null = null, parent: string | null = null, project = projectId) => {
  const { rows } = await pool().query(
    `insert into tasks (project_id, title, description, parent_id, actor_type, actor_id, status)
     values ($1,$2,$3,$4,'agent',$5,'todo') returning id, number, parent_id, parent_rule`,
    [project, title, description, parent, AGENT],
  )
  return rows[0] as { id: string; number: number; parent_id: string | null; parent_rule: string | null }
}
const ref = (t: { number: number }, key = KEY) => `${key}-${t.number}`

beforeAll(async () => {
  await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [
    ownerId,
    `task-links-${ownerId}@example.test`,
    'not-used',
  ])
  await pool().query(
    `insert into projects (id, owner_user_id, key, title) values ($1,$2,$3,'Task links'), ($4,$2,$5,'Other')`,
    [projectId, ownerId, KEY, otherId, OTHER],
  )
})

afterAll(async () => {
  await pool().query('delete from sessions where owner_user_id = $1', [ownerId])
  await pool().query('delete from projects where id = any($1::uuid[])', [[projectId, otherId]])
  await pool().query('delete from app_users where id = $1', [ownerId])
  await pool().end()
})

describe('tasks joined the way their text says', () => {
  it('reads "part of / follow-up to / under X" as the parent, across projects too', async () => {
    const epic = await file('Rework the relay')
    const foreign = await file('Planner run', null, null, otherId)
    const piece = await file(`Part 2 of ${ref(epic)}: retries`)
    const follow = await file('Retry budget', `Follow-up from ${ref(epic)} (review leftovers).`)
    const repair = await file('Direct repair', `Direct repair under ${ref(foreign, OTHER)}.`)
    expect([piece.parent_id, piece.parent_rule]).toEqual([epic.id, 'parent-phrase'])
    expect([follow.parent_id, follow.parent_rule]).toEqual([epic.id, 'parent-phrase'])
    expect([repair.parent_id, repair.parent_rule]).toEqual([foreign.id, 'parent-phrase'])
  })

  it('stores a "follows" instead when the task already has another parent, and never parents itself', async () => {
    const epic = await file('Ship the map')
    const before = await file('Draw the legend')
    const follow = await file(`Follow-up to ${ref(before)}: spacing`, null, epic.id)
    expect([follow.parent_id, follow.parent_rule]).toEqual([epic.id, null])
    const { rows } = await pool().query('select target_task_id, rel, rule from task_links where task_id = $1', [follow.id])
    expect(rows).toEqual([{ target_task_id: before.id, rel: 'follows', rule: 'follows-phrase' }])
    const self = await file('Child of nothing in particular')
    expect(self.parent_id).toBeNull()
  })

  it('leaves a parent somebody chose alone, and owns it from then on', async () => {
    const a = await file('Write the docs')
    const b = await file('Write the tests')
    const piece = await file(`Piece of ${ref(a)}`)
    await pool().query('update tasks set parent_id = $1 where id = $2', [b.id, piece.id])
    const { rows } = await pool().query('select parent_id, parent_rule from tasks where id = $1', [piece.id])
    expect(rows[0]).toEqual({ parent_id: b.id, parent_rule: null })
  })

  it('reads "blocked by / depends on X" as a dependency in the backfill, not its negation nor "after X"', async () => {
    const first = await file('Migrate the store')
    const second = await file('Index the store')
    const waits = await file('Ship the reader', `Blocked by ${ref(first)}; depends on ${ref(second)}.`)
    const free = await file('Ship the writer', `No longer blocked by ${ref(first)}. Do it after ${ref(second)}.`)
    // A loop would make both wait forever: the reverse is never written.
    const loop = await file('Migrate again', `Depends on ${ref(waits)}.`)
    await pool().query('insert into task_deps (blocked_id, blocking_id) values ($1, $2)', [waits.id, loop.id])
    await pool().query('select * from task_links_backfill()')
    const deps = async (id: string) =>
      (await pool().query('select blocking_id, rule from task_deps where blocked_id = $1 order by rule nulls first', [id])).rows
    expect(await deps(waits.id)).toEqual(
      expect.arrayContaining([
        { blocking_id: first.id, rule: 'blocked-phrase' },
        { blocking_id: second.id, rule: 'blocked-phrase' },
        { blocking_id: loop.id, rule: null },
      ]),
    )
    expect(await deps(free.id)).toEqual([])
    expect(await deps(loop.id)).toEqual([])
  })

  it('makes a checkpoint a mention source, except the automatic "still held" one', async () => {
    const a = await file('Tune the cache')
    const b = await file('Measure the cache')
    const c = await file('Clear the cache')
    await pool().query('update tasks set checkpoint_summary = $1 where id = $2', [`Waiting on ${ref(b)} numbers.`, a.id])
    await pool().query('update tasks set checkpoint_summary = $1 where id = $2', [`Still held, not progressed: worked ${ref(a)}.`, c.id])
    const { rows } = await pool().query(
      `select source_task_id, target_task_id from task_mentions where source = 'checkpoint' and source_task_id = any($1::uuid[])`,
      [[a.id, c.id]],
    )
    expect(rows).toEqual([{ source_task_id: a.id, target_task_id: b.id }])
  })

  it('joins a session to the tasks its request or summary names and its task_refs do not', async () => {
    const worked = await file('Fix the login redirect')
    const named = await file('Audit the cookies')
    const { rows } = await pool().query(
      `insert into sessions (owner_user_id, external_id, platform_source, request, completed, task_refs)
       values ($1, $2, 'claude', $3, $4, $5) returning id`,
      [ownerId, `sess-${suffix}`, `Fix ${ref(worked)} as ${ref(named)} said`, `Patched ${ref(worked)}`, [ref(worked)]],
    )
    const joined = await pool().query('select task_id, field, rule from session_mentions where session_id = $1', [rows[0].id])
    expect(joined.rows).toEqual([{ task_id: named.id, field: 'request', rule: 'session-text-ref' }])
    const refs = await pool().query('select task_refs from sessions where id = $1', [rows[0].id])
    expect(refs.rows[0].task_refs).toEqual([ref(worked)])
  })

  it('backfills once: a second run changes nothing and leaves "last updated" alone', async () => {
    const epic = await file('Older epic')
    // Written before 102: no trigger would have read it.
    const { rows } = await pool().query(
      `insert into tasks (project_id, title, actor_type, actor_id, status) values ($1, $2, 'agent', $3, 'todo')
       returning id, updated_at`,
      [projectId, 'Older piece', AGENT],
    )
    await pool().query(`update tasks set description = $1 where id = $2`, [`Child of ${ref(epic)}.`, rows[0].id])
    const stamp = (await pool().query('select updated_at from tasks where id = $1', [rows[0].id])).rows[0].updated_at
    const first = await pool().query('select * from task_links_backfill()')
    const placed = await pool().query('select parent_id, parent_rule, updated_at from tasks where id = $1', [rows[0].id])
    expect(placed.rows[0]).toEqual({ parent_id: epic.id, parent_rule: 'parent-phrase', updated_at: stamp })
    expect(first.rows.length).toBeGreaterThan(0)
    const second = await pool().query('select * from task_links_backfill()')
    expect(second.rows.filter((r: { before: string; after: string }) => r.before !== r.after)).toEqual([])
  })

  it('draws mentions (weighted, hubs left out), follows and sessions in Around, and counts loose tasks', async () => {
    const centre = await file('Centre of attention')
    const talker = await file('Talks about it', `See ${ref(centre)}. Again ${ref(centre)}.`)
    await pool().query(
      `insert into task_notes (task_id, note, actor_type, actor_id) values ($1, $2, 'agent', $3)`,
      [talker.id, `Still on ${ref(centre)}.`, AGENT],
    )
    const hubTargets = [centre]
    for (let i = 0; i < 31; i += 1) hubTargets.push(await file(`Swept ${i}`))
    const hub = await file('Nightly sweep', hubTargets.map((t) => ref(t)).join(', '))
    const graph = await memoryGraph(ref(centre), 1)
    const mentions = graph.edges.filter((e) => e.rel === 'mentions')
    expect(mentions).toEqual([{ from: `t:${ref(talker)}`, to: `t:${ref(centre)}`, rel: 'mentions', weight: 2 }])
    expect(graph.nodes.some((x) => x.id === `t:${ref(hub)}`)).toBe(false)

    const health = await readLinkingHealth(24)
    expect(health.tasks).toBeGreaterThan(0)
    expect(health.tasksLoose).toBeLessThan(health.tasks)
    expect(health.written.some((w) => w.id === 'follows-phrase')).toBe(true)
  })
})
