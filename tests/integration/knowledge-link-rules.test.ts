import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { dreamPlan } from '@/lib/api/memory-dream'
import { readLinkingHealth } from '@/lib/api/linking-health'
import { removeLink } from '@/lib/api/memory'
import type { Actor } from '@/lib/api/auth'

/**
 * Every link source of 100 against the installed SQL (CAIRN-463): what text
 * becomes a link, under which rule and origin, what an edit takes back, and
 * that the backfill of 101 is idempotent. The unit suite cannot see a trigger.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const projectId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const OLD = `LO${suffix}`
const KEY = `LK${suffix}`
const AGENT = 'claude-code · links@example.test'
const s = (name: string) => `${name}-${suffix}`
const tasks = { one: randomUUID(), two: randomUUID(), three: randomUUID() }

const learn = async (slug: string, title: string, body: string) => {
  const { rows } = await pool().query(
    `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id)
     values ($1,$2,$3,$4,'agent',$5) returning id`,
    [ownerId, slug, title, body, AGENT],
  )
  return rows[0].id as string
}

type Row = { rule: string | null; origin: string; target: string }
const linksOf = async (id: string): Promise<Row[]> =>
  (
    await pool().query(
      `select l.rule, l.origin,
              coalesce(k.slug, p.key || '-' || t.number, e.key, l.target_uri) as target
         from knowledge_links l
         left join knowledge k on k.id = l.target_knowledge_id
         left join tasks t on t.id = l.target_task_id
         left join projects p on p.id = t.project_id
         left join entities e on e.id = l.target_entity_id
        where l.knowledge_id = $1`,
      [id],
    )
  ).rows.sort((a: Row, b: Row) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))

beforeAll(async () => {
  await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [
    ownerId,
    `links-${ownerId}@example.test`,
    'not-used',
  ])
  await pool().query(
    `insert into projects (id, owner_user_id, key, title, task_counter) values ($1,$2,$3,'Links',3)`,
    [projectId, ownerId, OLD],
  )
  for (const [i, id] of Object.values(tasks).entries()) {
    await pool().query(
      `insert into tasks (id, project_id, number, title, actor_type, actor_id, status)
       values ($1,$2,$3,$4,'agent',$5,'todo')`,
      [id, projectId, i + 1, `Task ${i + 1}`, AGENT],
    )
  }
  await pool().query('select project_rename_key($1, $2, $3)', [projectId, KEY, AGENT])
  await pool().query(
    `insert into entities (owner_user_id, key, title, kind, ref) values ($1,$2,'Client','organisation',$3)`,
    [ownerId, s('client'), `cos://client/${suffix}`],
  )
})

afterAll(async () => {
  await pool().query('delete from knowledge where owner_user_id = $1', [ownerId])
  await pool().query('delete from entities where owner_user_id = $1', [ownerId])
  await pool().query('delete from projects where id = $1', [projectId])
  await pool().query('delete from app_users where id = $1', [ownerId])
  await pool().end()
})

describe('links from what is written', () => {
  it('reads [[slug]], the sure guess, task refs through a retired key, and an anchor URI', async () => {
    await learn(s('deploy-order'), 'Deploy order', 'Run migrations first.')
    const id = await learn(
      s('rollout'),
      `Rollout for ${KEY}-1`,
      `See [[${s('deploy-order')}]] and [[project-${s('deploy-order')}]]; filed as ${OLD}-2. Client cos://client/${suffix}.`,
    )
    expect(await linksOf(id)).toEqual([
      { rule: 'task-ref', origin: 'body', target: `${KEY}-1` },
      { rule: 'task-ref', origin: 'body', target: `${KEY}-2` },
      { rule: 'wiki', origin: 'body', target: s('deploy-order') },
      { rule: 'anchor-uri', origin: 'body', target: s('client') },
    ].sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0)))
  })

  it('reads a dangling reference only when exactly one entry is a sure match', async () => {
    await learn(s('cache-warmup'), 'Cache warmup', '')
    const sure = await learn(s('sure'), 'Sure', `Read [[feedback-${s('cache-warmup')}]].`)
    expect(await linksOf(sure)).toEqual([{ rule: 'wiki-guess', origin: 'body', target: s('cache-warmup') }])

    await learn(s('queue-drain-order'), 'Queue drain order', '')
    await learn(s('queue-drain-timing'), 'Queue drain timing', '')
    const vague = await learn(s('vague'), 'Vague', `Read [[${s('queue-drain')}]].`)
    expect(await linksOf(vague)).toEqual([])
  })

  it('takes a link back when the edit drops the reference, and keeps one an agent added', async () => {
    const id = await learn(s('edited'), 'Edited', `About ${KEY}-3.`)
    await pool().query(
      `insert into knowledge_links (knowledge_id, rel, target_task_id, origin) values ($1,'relates',$2,'explicit')`,
      [id, tasks.one],
    )
    await pool().query('update knowledge set body = $2 where id = $1', [id, 'Nothing named.'])
    expect(await linksOf(id)).toEqual([{ rule: null, origin: 'explicit', target: `${KEY}-1` }])
  })

  it('joins an entry to the task whose note names it, and withdraws it with the note', async () => {
    const id = await learn(s('noted'), 'Noted', '')
    const { rows } = await pool().query(
      `insert into task_notes (task_id, actor_type, actor_id, note) values ($1,'agent',$2,$3) returning id`,
      [tasks.two, AGENT, `Applied [[${s('noted')}]] here.`],
    )
    expect(await linksOf(id)).toEqual([{ rule: 'note-mention', origin: 'mention', target: `${KEY}-2` }])
    await pool().query('delete from task_notes where id = $1', [rows[0].id])
    expect(await linksOf(id)).toEqual([])
  })

  it('leaves a mention to its note: removing the link by hand removes nothing', async () => {
    const id = await learn(s('kept-mention'), 'Kept mention', '')
    await pool().query(`insert into task_notes (task_id, actor_type, actor_id, note) values ($1,'agent',$2,$3)`, [
      tasks.one,
      AGENT,
      `Applied [[${s('kept-mention')}]] here.`,
    ])
    const person = { userId: ownerId, actorType: 'human', actorId: 'links@example.test' } as unknown as Actor
    expect(await removeLink(person, s('kept-mention'), 'relates', `${KEY}-1`)).toBe(false)
    expect(await linksOf(id)).toEqual([{ rule: 'note-mention', origin: 'mention', target: `${KEY}-1` }])
  })

  it('reads a retired key only for tasks filed before it was retired, as the app does', async () => {
    const { rows } = await pool().query(
      `insert into tasks (project_id, title, actor_type, actor_id, status) values ($1, 'Filed after the rename', 'agent', $2, 'todo')
       returning number`,
      [projectId, AGENT],
    )
    const late = rows[0].number as number
    const id = await learn(s('late-key'), 'Late key', `Seen as ${OLD}-${late} and ${OLD}-1.`)
    expect(await linksOf(id)).toEqual([{ rule: 'task-ref', origin: 'body', target: `${KEY}-1` }])
  })

  it("reads a task's title as a mention of the task it names, never as its parent", async () => {
    await pool().query('update tasks set title = $2 where id = $1', [tasks.three, `PR1-A of ${KEY}-1`])
    const { rows } = await pool().query(
      `select source, target_task_id from task_mentions where source_task_id = $1`,
      [tasks.three],
    )
    expect(rows).toEqual([{ source: 'title', target_task_id: tasks.one }])
    const parent = await pool().query('select parent_id from tasks where id = $1', [tasks.three])
    expect(parent.rows[0].parent_id).toBeNull()
  })
})

describe('the dream', () => {
  it('offers an entry joined only to tasks as one to link to other entries', async () => {
    await learn(s('only-tasks'), 'Only tasks', `Done under ${KEY}-1.`)
    await learn(s('has-entry'), 'Has entry', `See [[${s('only-tasks')}]].`)
    const plan = await dreamPlan(new Date().toISOString().slice(0, 10))
    const offered = plan.orphans.map((o) => o.slug)
    expect(offered).not.toContain(s('only-tasks'))
    expect(offered).not.toContain(s('has-entry'))
    await learn(s('lonely'), 'Lonely', `Done under ${KEY}-2.`)
    const again = await dreamPlan(new Date().toISOString().slice(0, 10))
    expect(again.orphans.map((o) => o.slug)).toContain(s('lonely'))
  })
})

describe('linking health', () => {
  it('counts what is joined to nothing, the dangling references, and what each source wrote', async () => {
    const before = await readLinkingHealth(24)
    await learn(s('alone'), 'Alone', `Points at [[${s('never-written')}]].`)
    const after = await readLinkingHealth(24)
    expect(after.entries).toBe(before.entries + 1)
    expect(after.loose).toBe(before.loose + 1)
    expect(after.dangling).toBe(before.dangling + 1)
    expect(after.written.find((w) => w.id === 'task-ref')).toMatchObject({ label: 'task named in an entry' })
    expect(after.written.find((w) => w.id === 'task:title')?.count).toBeGreaterThan(0)
  })
})

describe('links_backfill', () => {
  it('is idempotent: a second run changes nothing', async () => {
    const first = await pool().query('select * from links_backfill()')
    const second = await pool().query('select * from links_backfill()')
    for (const row of second.rows) expect(row.after, `${row.source} ${row.rule}`).toBe(row.before)
    const after = new Map(first.rows.map((r) => [`${r.source}:${r.rule}`, r.after]))
    for (const row of second.rows) expect(row.before).toBe(after.get(`${row.source}:${row.rule}`))
  })
})
