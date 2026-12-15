import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * Task recall, the route `cairn claim` and `cairn recall <ref>` read
 * (0.27.0): it hands only what context would, never a proposal, an episode,
 * an expired entry, Cairn OS's entry or another person's own memory.
 */

const hooks = vi.hoisted(() => ({ actor: null as null | Record<string, unknown> }))

vi.mock('@/lib/api/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/auth')>()
  return { ...actual, authenticate: async () => hooks.actor }
})

import { pool } from '@/lib/db/client'
import { GET as recallRoute } from '@/app/api/v1/tasks/[ref]/recall/route'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const otherId = randomUUID()
const projectId = randomUUID()
const taskId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const KEY = `RC${suffix}`
const path = `src/lib/widget-${suffix}.ts`
const s = (name: string) => `${name}-${suffix}`

const entry = async (slug: string, extra: { state?: string; kind?: string; source?: string | null; expires?: string; person?: string } = {}) => {
  const { rows } = await pool().query<{ id: string }>(
    `insert into knowledge (owner_user_id, slug, title, body, labels, actor_type, actor_id, kind, state, source, expires_at)
     values ($1, $2, $3, $4, '{}', 'agent', 'claude-code · Rc', $5, $6, $7, $8) returning id`,
    [ownerId, slug, `Widget note ${slug}`, `The widget lives in \`${path}\`.`, extra.kind ?? 'fact', extra.state ?? 'active',
      extra.source ?? null, extra.expires ?? null])
  const id = rows[0]!.id
  await pool().query('insert into knowledge_projects (knowledge_id, project_id) values ($1, $2)', [id, projectId])
  if (extra.person) await pool().query('insert into knowledge_people (knowledge_id, user_id) values ($1, $2)', [id, extra.person])
  return id
}

beforeAll(async () => {
  for (const id of [ownerId, otherId]) {
    await pool().query('insert into app_users (id, email, encrypted_password) values ($1, $2, $3)', [id, `rc-${id}@example.test`, 'not-used'])
  }
  await pool().query(`insert into projects (id, owner_user_id, key, title, task_counter) values ($1, $2, $3, 'Recall', 1)`, [projectId, ownerId, KEY])
  await pool().query(
    `insert into tasks (id, project_id, number, title, actor_type, actor_id, status) values ($1, $2, 1, 'Fix the widget', 'agent', 'x', 'todo')`,
    [taskId, projectId])
  await pool().query('insert into file_touches (owner_user_id, path, task_id) values ($1, $2, $3)', [ownerId, path, taskId])
  await entry(s('widget-live'))
  await entry(s('widget-proposal'), { state: 'proposed', kind: 'lesson' })
  await entry(s('widget-archived'), { state: 'archived' })
  await entry(s('widget-cairn'), { source: 'cairn-os' })
  await entry(s('widget-expired'), { expires: '2020-01-01T00:00:00Z' })
  await entry(s('widget-theirs'), { kind: 'preference', person: otherId })
})

afterAll(async () => {
  await pool().query('delete from knowledge where slug like $1', [`%-${suffix}`])
  await pool().query('delete from projects where id = $1', [projectId])
  await pool().query('delete from app_users where id = any($1)', [[ownerId, otherId]])
  await pool().end()
})

describe('task recall, as cairn claim reads it', () => {
  it('hands only the live entry written here', async () => {
    hooks.actor = {
      userId: ownerId, actorType: 'agent', actorId: 'claude-code · Rc', userDisplayName: 'Rc', role: 'member',
      rateKey: `rc-${randomUUID()}`, sessionId: null, agentName: 'claude-code', keyId: randomUUID(),
    }
    const ref = `${KEY}-1`
    const response = await recallRoute(
      new Request(`https://cairn.example.test/api/v1/tasks/${ref}/recall`, { headers: { authorization: 'Bearer test' } }),
      { params: Promise.resolve({ ref }) },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as { data: { knowledge: { slug: string }[] } }
    expect(body.data.knowledge.map((k) => k.slug)).toEqual([s('widget-live')])
  })
})
