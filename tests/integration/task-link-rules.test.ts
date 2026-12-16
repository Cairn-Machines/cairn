import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { memoryGraph } from '@/lib/api/memory-graph'
import { readLinkingHealth } from '@/lib/api/linking-health'

/**
 * The task rules of 102 against the installed SQL (CAIRN-463, round 2): a
 * parent, a follow-up, a dependency, a checkpoint mention and a session joined
 * from what the text says, each under its rule; what is not a rule stays
 * apart; the backfill (scripts/links-backfill.mjs) is idempotent, never makes
 * a loop and never redoes what a person undid; and Around draws all of it.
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
const describe_ = async (id: string, description: string) =>
  pool().query('update tasks set description = $1 where id = $2', [description, id])
const parentOf = async (id: string) =>
  (await pool().query('select parent_id, parent_rule from tasks where id = $1', [id])).rows[0] as {
    parent_id: string | null
    parent_rule: string | null
  }
const backfill = async () => {
  const { rows } = await pool().query<{ source: string; rule: string; after: string }>('select * from task_links_backfill()')
  return (rule: string) => Number(rows.find((r) => r.source === 'skipped' && r.rule === rule)?.after ?? 0)
}
const refusal = async (sql: string, params: unknown[]) => {
  try {
    await pool().query(sql, params)
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown'
  }
}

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
  await pool().query('delete from subjects where owner_user_id = $1', [ownerId])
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
    // "skipped" counts this run's skips, and a loop is skipped on every run.
    expect(
      second.rows.filter((r: { source: string; before: string; after: string }) => r.source !== 'skipped' && r.before !== r.after),
    ).toEqual([])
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

describe('no loops, and what a person undid stays undone', () => {
  it('two tasks naming each other as parent get one parent, not a loop', async () => {
    const a = await file('Tidy the relay')
    const b = await file('Retry the relay')
    // Written after creation, so only the backfill reads them, in one run.
    await describe_(a.id, `Follow-up to ${ref(b)}.`)
    await describe_(b.id, `Part of ${ref(a)}.`)
    const skipped = await backfill()
    const [pa, pb] = [await parentOf(a.id), await parentOf(b.id)]
    expect([pa.parent_id, pb.parent_id].filter(Boolean)).toHaveLength(1)
    expect(pa.parent_id === b.id || pb.parent_id === a.id).toBe(true)
    expect(skipped('would make a loop')).toBeGreaterThanOrEqual(1)
  })

  it('a three-task cycle gets two parents and one skip', async () => {
    const a = await file('Cycle one')
    const b = await file('Cycle two')
    const c = await file('Cycle three')
    await describe_(a.id, `Child of ${ref(b)}.`)
    await describe_(b.id, `Child of ${ref(c)}.`)
    await describe_(c.id, `Child of ${ref(a)}.`)
    await backfill()
    const parents = [await parentOf(a.id), await parentOf(b.id), await parentOf(c.id)]
    expect(parents.filter((p) => p.parent_id)).toHaveLength(2)
    const { rows } = await pool().query('select task_is_descendant($1, $2) as down', [a.id, a.id])
    expect(rows[0].down).toBe(true)
  })

  it('two tasks that depend on each other get one dependency', async () => {
    const a = await file('Depends one')
    const b = await file('Depends two')
    await describe_(a.id, `Depends on ${ref(b)}.`)
    await describe_(b.id, `Depends on ${ref(a)}.`)
    await backfill()
    const { rows } = await pool().query(
      'select blocked_id from task_deps where blocked_id = any($1::uuid[]) or blocking_id = any($1::uuid[])',
      [[a.id, b.id]],
    )
    expect(rows).toHaveLength(1)
  })

  it('the database refuses a parent or a dependency that closes a loop, whoever writes it', async () => {
    const top = await file('Guard top')
    const mid = await file('Guard middle', null, top.id)
    const low = await file('Guard low', null, mid.id)
    expect(await refusal('update tasks set parent_id = $1 where id = $2', [low.id, top.id])).toBe('23514')
    expect(await refusal('update tasks set parent_id = $1 where id = $1', [top.id])).toBe('23514')
    const x = await file('Guard x')
    const y = await file('Guard y')
    const z = await file('Guard z')
    await pool().query('insert into task_deps (blocked_id, blocking_id) values ($1, $2), ($2, $3)', [x.id, y.id, z.id])
    expect(await refusal('insert into task_deps (blocked_id, blocking_id) values ($1, $2)', [z.id, x.id])).toBe('23514')
    // In one statement too: each row sees the one before it.
    const p = await file('Guard p')
    const q = await file('Guard q')
    expect(
      await refusal('insert into task_deps (blocked_id, blocking_id) values ($1, $2), ($2, $1)', [p.id, q.id]),
    ).toBe('23514')
  })

  it('never puts back a parent, a dependency or a follow-up a person removed', async () => {
    const epic = await file('Undo epic')
    const piece = await file('Undo piece', `Child of ${ref(epic)}.`)
    expect((await parentOf(piece.id)).parent_rule).toBe('parent-phrase')
    await pool().query('update tasks set parent_id = null where id = $1', [piece.id])

    const first = await file('Undo blocker')
    const waits = await file('Undo waits')
    await describe_(waits.id, `Blocked by ${ref(first)}.`)
    await backfill()
    await pool().query('delete from task_deps where blocked_id = $1 and blocking_id = $2', [waits.id, first.id])

    const other = await file('Undo other parent')
    const before = await file('Undo followed')
    const follows = await file(`Follow-up to ${ref(before)}`, null, other.id)
    await pool().query('delete from task_links where task_id = $1', [follows.id])

    const skipped = await backfill()
    expect((await parentOf(piece.id)).parent_id).toBeNull()
    expect((await pool().query('select 1 from task_deps where blocked_id = $1', [waits.id])).rows).toEqual([])
    expect((await pool().query('select 1 from task_links where task_id = $1', [follows.id])).rows).toEqual([])
    expect(skipped('undone by a person')).toBeGreaterThanOrEqual(3)
  })

  it('reads no parent from a revert, a duplicate, a breakage, or "under" used loosely', async () => {
    const x = await file('Original work')
    const reverts = await file('Revert it', `Reverts the part of ${ref(x)} that broke the build.`)
    const dupe = await file('Same again', `Duplicate of ${ref(x)}; follow-up to ${ref(x)} closed.`)
    const loose = await file('Approved', `Approved under ${ref(x)}'s rule.`)
    const on = await file('Picked up', `Follow-up on ${ref(x)}.`)
    const vague = await file('Vague', `A follow-up on the discussion in ${ref(x)}.`)
    expect((await parentOf(reverts.id)).parent_id).toBeNull()
    expect((await parentOf(dupe.id)).parent_id).toBeNull()
    expect((await parentOf(loose.id)).parent_id).toBeNull()
    expect((await parentOf(on.id)).parent_id).toBe(x.id)
    expect((await parentOf(vague.id)).parent_id).toBeNull()
  })

  it('a parent read from the text brings its subject, as --parent does', async () => {
    const { rows } = await pool().query(
      `insert into subjects (owner_user_id, title, stage_id, actor_type, actor_id)
       values ($1, 'Linking', (select id from lab_stages order by position limit 1), 'agent', $2) returning id`,
      [ownerId, AGENT],
    )
    const subject = rows[0].id as string
    const epic = await file('Subject epic')
    await pool().query('update tasks set subject_id = $1 where id = $2', [subject, epic.id])
    const piece = await file('Subject piece', `Part of ${ref(epic)}.`)
    const { rows: got } = await pool().query('select subject_id from tasks where id = $1', [piece.id])
    expect(got[0].subject_id).toBe(subject)
  })
})

describe("a body link and a note's mention share one key", () => {
  const learn = async (slug: string, body: string) => {
    const { rows } = await pool().query(
      `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id) values ($1,$2,$3,$4,'agent',$5) returning id`,
      [ownerId, slug, `Entry ${slug}`, body, AGENT],
    )
    return rows[0].id as string
  }
  const links = async (k: string, task: string) =>
    (
      await pool().query('select origin from knowledge_links where knowledge_id = $1 and target_task_id = $2', [k, task])
    ).rows.map((r: { origin: string }) => r.origin)

  it('hands the link to the note when the body stops naming the task', async () => {
    const t = await file('Shared key one')
    const slug = `shared-one-${suffix}`
    const k = await learn(slug, `Seen in ${ref(t)}.`)
    await pool().query(`insert into task_notes (task_id, note, actor_type, actor_id) values ($1, $2, 'agent', $3)`, [
      t.id,
      `See [[${slug}]].`,
      AGENT,
    ])
    expect(await links(k, t.id)).toEqual(['body'])
    await pool().query('update knowledge set body = $1 where id = $2', ['Nothing named any more.', k])
    expect(await links(k, t.id)).toEqual(['mention'])
  })

  it('hands it back to the body when the note goes', async () => {
    const t = await file('Shared key two')
    const slug = `shared-two-${suffix}`
    const k = await learn(slug, 'Nothing named yet.')
    const { rows } = await pool().query(
      `insert into task_notes (task_id, note, actor_type, actor_id) values ($1, $2, 'agent', $3) returning id`,
      [t.id, `See [[${slug}]].`, AGENT],
    )
    expect(await links(k, t.id)).toEqual(['mention'])
    await pool().query('update knowledge set body = $1 where id = $2', [`Seen in ${ref(t)}.`, k])
    await pool().query('delete from task_notes where id = $1', [rows[0].id])
    expect(await links(k, t.id)).toEqual(['body'])
  })
})
