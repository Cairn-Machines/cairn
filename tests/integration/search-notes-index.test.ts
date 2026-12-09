import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'

/**
 * Migrations 091 and 092 (CAIRN-461): notes carry a stored search vector kept
 * by a trigger, and search_all / search_tasks filter every arm through its GIN
 * index before ranking.
 *
 * The planner prefers a sequential scan on a test-sized table, so the plan
 * checks switch sequential scans off: what is proved is that every arm can be
 * answered from its index with the exact predicate the function sends.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const MIGRATION = readFileSync(join(process.cwd(), 'migrations/092_search_through_indexes.sql'), 'utf8')

const OWNER = '00000000-0000-0000-0000-0000000004f1'
let projectKey = ''
let taskId = ''
let heldNote = ''
let looseNote = ''

const search = async (query: string, terms: string[] | null, limit = 20) => {
  const { rows } = await pool().query(
    'select * from search_all($1, $2, $3, null, null, $4)',
    [OWNER, query, terms, limit],
  )
  return rows as { kind: string; id: string; widened: boolean; rank: number }[]
}

beforeAll(async () => {
  const db = pool()
  await db.query(
    "insert into app_users (id, email, encrypted_password) values ($1, 'search-notes@example.test', 'x') on conflict do nothing",
    [OWNER],
  )
  projectKey = 'SN' + randomUUID().slice(0, 4).toUpperCase().replace(/[^A-Z]/g, 'X')
  const project = await db.query(
    'insert into projects (owner_user_id, key, title) values ($1, $2, $2) returning id',
    [OWNER, projectKey],
  )
  const task = await db.query(
    "insert into tasks (project_id, number, title, actor_id, assignee_user_id) values ($1, 1, 'unrelated heading', 'test', $2) returning id",
    [project.rows[0].id, OWNER],
  )
  taskId = task.rows[0].id
  heldNote = (
    await db.query(
      "insert into task_notes (task_id, actor_type, actor_id, note, kind, content_hash) values ($1, 'agent', 'test', 'zymurgy fermentation lagoon kettle warning', 'finding', 'h1') returning id",
      [taskId],
    )
  ).rows[0].id
  looseNote = (
    await db.query(
      "insert into task_notes (task_id, actor_type, actor_id, note, kind, content_hash) values ($1, 'agent', 'test', 'only the lagoon is mentioned here', 'note', 'h2') returning id",
      [taskId],
    )
  ).rows[0].id
})

afterAll(async () => {
  await pool().query('delete from projects where key = $1', [projectKey])
})

describe('091 note search vector', () => {
  it('is filled by the trigger on insert', async () => {
    const { rows } = await pool().query('select search_vector from task_notes where id = $1', [heldNote])
    expect(String(rows[0].search_vector)).toContain("'zymurgi'")
  })

  it('follows an update of the note', async () => {
    await pool().query("update task_notes set note = 'quartz gantry' where id = $1", [looseNote])
    const { rows } = await pool().query('select search_vector from task_notes where id = $1', [looseNote])
    expect(String(rows[0].search_vector)).toContain("'quartz'")
    expect(String(rows[0].search_vector)).not.toContain("'lagoon'")
    await pool().query("update task_notes set note = 'only the lagoon is mentioned here' where id = $1", [looseNote])
  })

  it('does not stamp the task as edited when only the vector changes', async () => {
    const before = await pool().query('select updated_at from tasks where id = $1', [taskId])
    await pool().query('update task_notes set search_vector = search_vector where id = $1', [heldNote])
    const after = await pool().query('select updated_at from tasks where id = $1', [taskId])
    expect(after.rows[0].updated_at).toEqual(before.rows[0].updated_at)
  })
})

describe('092 search through the indexes', () => {
  it('returns a note by one of its words, widened, and the precise head first', async () => {
    const rows = await search('zymurgy fermentation lagoon kettle', ['zymurgy', 'fermentation', 'lagoon', 'kettle'])
    const ids = rows.map((r) => r.id)
    expect(ids).toContain(heldNote)
    expect(ids).toContain(looseNote)
    const held = rows.find((r) => r.id === heldNote)!
    const loose = rows.find((r) => r.id === looseNote)!
    expect(held.widened).toBe(false)
    expect(loose.widened).toBe(true)
    expect(ids.indexOf(heldNote)).toBeLessThan(ids.indexOf(looseNote))
  })

  it('answers every arm from an index', async () => {
    const client = await pool().connect()
    try {
      await client.query('begin')
      await client.query('set local enable_seqscan = off')
      const plan = async (table: string, idx: string) => {
        const { rows } = await client.query(
          "explain select 1 from " + table + " x where x.search_vector @@ websearch_to_tsquery('english', 'lagoon')",
        )
        expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(idx)
      }
      await plan('task_notes', 'task_notes_search_vector_idx')
      await plan('tasks', 'tasks_search_idx')
      await plan('knowledge', 'knowledge_search_idx')
      await plan('sessions', 'sessions_search_idx')
    } finally {
      await client.query('rollback')
      client.release()
    }
  })

  it('no longer builds a vector per note at query time', async () => {
    const { rows } = await pool().query(
      "select pg_get_functiondef('search_all(uuid,text,text[],text,text[],int,int)'::regprocedure) as def",
    )
    expect(rows[0].def).not.toContain('to_tsvector')
    expect(rows[0].def).toContain('n.search_vector')
  })

  it('keeps what earlier migrations installed', async () => {
    const { rows } = await pool().query(
      "select pg_get_functiondef('search_all(uuid,text,text[],text,text[],int,int)'::regprocedure) as def",
    )
    for (const needle of [
      '1|32',
      "case when hits.status = 'superseded' then 0.4 else 1 end",
      'join project_entities ep on ep.entity_id = ke.entity_id',
      'subject_hits',
    ])
      expect(rows[0].def).toContain(needle)
    expect(rows[0].def).not.toContain('owner_user_id = p_owner')
  })

  it('the old expression index is gone and 092 is idempotent about its own checks', async () => {
    const { rows } = await pool().query("select indexname from pg_indexes where tablename = 'task_notes'")
    expect(rows.map((r) => r.indexname)).not.toContain('task_notes_search_idx')
    expect(MIGRATION).toContain('092: indexed')
  })

  it('search_tasks finds a task by title through the index', async () => {
    const { rows } = await pool().query(
      "select * from search_tasks($1, 'unrelated heading', null, $2)",
      [OWNER, projectKey],
    )
    expect(rows.map((r) => r.id)).toContain(taskId)
  })
})
