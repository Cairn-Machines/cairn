import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { knowledgeGraph } from '@/lib/api/knowledge-graph'
import { packGraph, unpackGraph } from '@/lib/knowledge-map'

/**
 * The map against the installed SQL (CAIRN-463): every kind of join is drawn
 * from what the triggers wrote, nothing the map does not draw is reached by
 * an edge, and the build is kept until the corpus changes.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const projectId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const KEY = `MP${suffix}`
const AGENT = 'claude-code · map@example.test'
const s = (name: string) => `map-${name}-${suffix}`
const tasks = { one: randomUUID(), two: randomUUID(), three: randomUUID() }

const learn = async (slug: string, body: string, extra: { task?: string; supersededBy?: string } = {}) => {
  const { rows } = await pool().query(
    `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id, source_task_id, superseded_by)
     values ($1,$2,$3,$4,'agent',$5,$6,$7) returning id`,
    [ownerId, slug, `Entry ${slug}`, body, AGENT, extra.task ?? null, extra.supersededBy ?? null],
  )
  const id = rows[0].id as string
  await pool().query('insert into knowledge_projects (knowledge_id, project_id) values ($1,$2)', [id, projectId])
  return id
}

beforeAll(async () => {
  await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [
    ownerId,
    `map-${ownerId}@example.test`,
    'not-used',
  ])
  await pool().query(
    `insert into projects (id, owner_user_id, key, title, task_counter) values ($1,$2,$3,'Map',3)`,
    [projectId, ownerId, KEY],
  )
  for (const [i, id] of Object.values(tasks).entries()) {
    await pool().query(
      `insert into tasks (id, project_id, number, title, actor_type, actor_id, status)
       values ($1,$2,$3,$4,'agent',$5,'todo')`,
      [id, projectId, i + 1, `Task ${i + 1}`, AGENT],
    )
  }
  // One blocks two: a task-to-task join, drawn because entries reach both.
  await pool().query('insert into task_deps (blocking_id, blocked_id) values ($1,$2)', [tasks.one, tasks.two])
  const a = await learn(s('a'), 'The first finding.', { task: tasks.one })
  await learn(s('b'), `Builds on [[${s('a')}]], seen again in ${KEY}-2.`)
  await learn(s('old'), `Replaced, but it named [[${s('a')}]] and ${KEY}-3.`, { supersededBy: a })
  await learn(s('alone'), 'Nothing names it and it names nothing.')
})

afterAll(async () => {
  await pool().query('delete from knowledge where owner_user_id = $1', [ownerId])
  await pool().query('delete from projects where id = $1', [projectId])
  await pool().query('delete from app_users where id = $1', [ownerId])
})

describe('the knowledge map (CAIRN-463)', () => {
  it('draws every kind of join it may, and nothing the map does not show', async () => {
    const graph = await knowledgeGraph()
    const edge = (x: string, y: string) =>
      graph.edges.find((e) => (e.source === x && e.target === y) || (e.source === y && e.target === x))
    const slugs = new Set(graph.nodes.map((n) => n.slug))
    expect(slugs.has(s('a'))).toBe(true)
    expect(slugs.has(s('b'))).toBe(true)
    // A superseded entry is history: not drawn, and no edge reaches it.
    expect(slugs.has(s('old'))).toBe(false)
    expect(graph.edges.some((e) => e.source === s('old') || e.target === s('old'))).toBe(false)
    expect(edge(s('b'), s('a'))?.kind).toBe('reference')
    expect(edge(s('a'), `t:${KEY}-1`)?.kind).toBe('learned')
    expect(edge(s('b'), `t:${KEY}-2`)?.kind).toBe('mention')
    expect(edge(`t:${KEY}-1`, `t:${KEY}-2`)?.kind).toBe('work')
    // Task 3 is named only by the superseded entry: it joins nothing drawn.
    expect(graph.junctions?.some((j) => j.key === `t:${KEY}-3`)).toBe(false)
    const drawn = new Set([...graph.nodes.map((n) => n.slug), ...(graph.junctions ?? []).map((j) => j.key), ...graph.missing.map((m) => m.slug)])
    for (const e of graph.edges) {
      expect(drawn.has(e.source)).toBe(true)
      expect(drawn.has(e.target)).toBe(true)
    }
    const alone = graph.nodes.find((n) => n.slug === s('alone'))
    expect(alone?.island).toBe(-1)
    expect(graph.nodes.find((n) => n.slug === s('b'))?.island).toBeGreaterThanOrEqual(0)
    expect(graph.hubs?.some((h) => h.key === KEY && h.count === 3)).toBe(true)
  })

  it('keeps the build until the corpus changes, serves it while the next is built, and packs it without loss', async () => {
    process.env.CAIRN_MAP_REBUILD_MS = '0'
    const first = await knowledgeGraph()
    const again = await knowledgeGraph()
    expect(again).toBe(first)
    expect(first.version).toBeTruthy()
    await learn(s('late'), `Late, and joined to [[${s('b')}]].`)
    // The version is read at most every 3 s; past that the old graph is served at once and the next one is built.
    await new Promise((resolve) => setTimeout(resolve, 3100))
    expect(await knowledgeGraph()).toBe(first)
    let after = first
    for (let i = 0; i < 100 && after.version === first.version; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      after = await knowledgeGraph()
    }
    expect(after.version).not.toBe(first.version)
    expect(after.nodes.some((n) => n.slug === s('late'))).toBe(true)
    expect(unpackGraph(packGraph(after)).edges.length).toBe(after.edges.length)
  })

  it("keeps one person's own memory and one agent's lessons off the map", async () => {
    const before = await knowledgeGraph()
    const mine = await learn(s('mine'), `Only mine, about [[${s('a')}]].`)
    await pool().query('insert into knowledge_people (knowledge_id, user_id) values ($1, $2)', [mine, ownerId])
    const lesson = await learn(s('lesson'), `An agent's lesson about [[${s('a')}]].`)
    await pool().query("insert into knowledge_agents (knowledge_id, agent_name) values ($1, 'codex')", [lesson])
    await new Promise((resolve) => setTimeout(resolve, 3100))
    let graph = await knowledgeGraph()
    for (let i = 0; i < 100 && graph.version === before.version; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      graph = await knowledgeGraph()
    }
    const slugs = new Set(graph.nodes.map((n) => n.slug))
    expect(slugs.has(s('b'))).toBe(true)
    expect(slugs.has(s('mine'))).toBe(false)
    expect(slugs.has(s('lesson'))).toBe(false)
    // Referenced by them, but they are not "never written" either.
    expect(graph.missing.some((m) => m.slug === s('mine') || m.slug === s('lesson'))).toBe(false)
  })
})
