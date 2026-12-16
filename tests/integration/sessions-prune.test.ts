import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * scripts/sessions-prune.mjs (COS-2417) against the installed SQL: a dry run
 * writes nothing, and the real run deletes the machinery, keeps what knowledge
 * derives from, and collapses each schedule's runs into one row per day.
 */
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const SCRIPT = resolve('scripts/sessions-prune.mjs')
const owner = randomUUID()
const tag = owner.slice(0, 8)
const client = new pg.Client({ connectionString: databaseUrl })
const ids: Record<string, string> = {}
const OLD = '2026-11-01T00:00:00.000Z'

type Seed = {
  platform?: string
  scheduled?: boolean
  request?: string | null
  learned?: string | null
  completed?: string | null
  taskRefs?: string[]
  files?: string[]
  startedAt?: string
}
const session = async (name: string, s: Seed) => {
  const { rows } = await client.query(
    `insert into sessions (owner_user_id, external_id, platform_source, scheduled, request, learned, completed,
                           task_refs, files, started_at, ended_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $10::timestamptz + interval '5 minutes', $11)
     returning id`,
    [owner, `prune-${tag}-${name}`, s.platform ?? 'openclaw', s.scheduled ?? false, s.request ?? null, s.learned ?? null,
      s.completed ?? null, s.taskRefs ?? [], JSON.stringify(s.files ?? []), s.startedAt ?? '2026-12-08T07:00:00.000Z', OLD],
  )
  ids[name] = rows[0].id as string
}

const prune = (...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn('node', [SCRIPT, '--owner', owner, ...args], {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => done({ code, out }))
  })
type Count = { matched: number; deleted: number; updated: number; keptLinked: number; groups: number }
const counts = (out: string): Record<string, Count> =>
  Object.fromEntries(
    out.trim().split('\n').slice(1, 5).map((line) => {
      const [name, matched, deleted, updated, keptLinked, groups] = line.split('\t')
      return [name, { matched: Number(matched), deleted: Number(deleted), updated: Number(updated), keptLinked: Number(keptLinked), groups: Number(groups) }]
    }),
  )
const rowsByName = async () => {
  const { rows } = await client.query(
    'select id, scheduled, schedule_key, schedule_runs, task_refs, files, updated_at from sessions where owner_user_id = $1',
    [owner],
  )
  const byId = new Map(rows.map((row) => [row.id as string, row]))
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, byId.get(id)]))
}

beforeAll(async () => {
  await client.connect()
  await client.query('insert into app_users (id, email, encrypted_password) values ($1, $2, $3)', [owner, `prune-${owner}@example.test`, 'not-used'])

  await session('extraction', { scheduled: true, request: 'Run the memory extraction routine over recent conversations.', files: ['memory/2026-12-08.md'] })
  await session('extraction-fr', { scheduled: true, completed: 'Résumé la transcription de la session en une entrée.' })
  await session('extraction-linked', { scheduled: true, request: 'Summarise this session transcript into one memory entry.' })
  await session('noop', { scheduled: true, request: 'Check the inbox.', completed: 'Checked the inbox; only answered NO_REPLY.' })
  await session('noop-empty', { scheduled: true })
  await session('heartbeat-fr', { request: 'Battement horaire : vérifie la boîte et les tâches.' })
  await session('heartbeat-refs', { request: 'Hourly heartbeat check: review the queue.', taskRefs: ['ACME-1'] })
  await session('heartbeat-linked', { request: 'Battement horaire : vérifie la boîte.' })
  await session('sweep-1', { scheduled: true, request: 'Company-session prep: sweep Discord.', taskRefs: ['ACME-2'], files: ['state.json'], startedAt: '2026-12-08T07:00:00.000Z' })
  await session('sweep-2', { scheduled: true, request: 'Company session prep, sweep GitHub.', taskRefs: ['ACME-3'], files: ['state.json', 'cursor.json'], startedAt: '2026-12-08T09:00:00.000Z' })
  await session('sweep-3', { scheduled: true, request: 'Company-session prep: sweep the tracker.', taskRefs: ['ACME-2'], startedAt: '2026-12-08T11:00:00.000Z' })
  await session('sweep-linked', { scheduled: true, request: 'Company-session prep: sweep mail.', startedAt: '2026-12-08T08:00:00.000Z' })
  await session('sweep-next-day', { scheduled: true, request: 'Company-session prep: sweep Discord.', startedAt: '2026-12-09T07:00:00.000Z' })
  await session('radar-1', { scheduled: true, request: 'Run the Tech Radar review.', files: ['radar/a.md'], startedAt: '2026-12-08T06:00:00.000Z' })
  await session('radar-2', { scheduled: true, request: 'Run the Tech Radar review.', files: ['radar/b.md'], startedAt: '2026-12-08T18:00:00.000Z' })
  await session('real', { request: 'Rotate the staging certificate', files: ['deploy/certs.sh'] })
  await session('claude', { platform: 'claude', request: 'Fix the login redirect', files: ['src/auth.ts'] })

  const knowledge = async (slug: string, sourceSession: string | null) => {
    const { rows } = await client.query(
      `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id, source_session_id)
       values ($1, $2, 'Synthetic fact', 'A synthetic fact for the prune test.', 'agent', 'prune-test', $3) returning id`,
      [owner, `prune-${slug}-${tag}`, sourceSession],
    )
    return rows[0].id as string
  }
  await knowledge('source', ids['extraction-linked']!)
  const derived = await knowledge('derived', null)
  for (const name of ['heartbeat-linked', 'sweep-linked']) {
    await client.query(
      "insert into knowledge_links (knowledge_id, rel, target_session_id, origin) values ($1, 'derived_from', $2, 'dream')",
      [derived, ids[name]],
    )
  }
})

afterAll(async () => {
  await client.query('delete from knowledge where owner_user_id = $1', [owner])
  await client.query('delete from sessions where owner_user_id = $1', [owner])
  await client.query('delete from app_users where id = $1', [owner])
  await client.end()
})

describe('sessions-prune', () => {
  it('counts every class on a dry run and writes nothing', async () => {
    const before = await rowsByName()
    const { code, out } = await prune('--dry-run')
    expect(code).toBe(0)
    expect(out).toContain('dry run: rolled back, nothing written')
    expect(out).not.toMatch(/Battement|Company-session prep|Rotate/)
    expect(counts(out)).toEqual({
      extraction: { matched: 3, deleted: 2, updated: 0, keptLinked: 1, groups: 0 },
      noop: { matched: 2, deleted: 2, updated: 0, keptLinked: 0, groups: 0 },
      heartbeat: { matched: 3, deleted: 2, updated: 1, keptLinked: 1, groups: 0 },
      collapse: { matched: 7, deleted: 3, updated: 3, keptLinked: 1, groups: 2 },
    })
    expect(await rowsByName()).toEqual(before)
  })

  it('runs one class alone', async () => {
    const { out } = await prune('--dry-run', '--class', 'noop')
    expect(counts(out).noop?.deleted).toBe(2)
    expect(counts(out).extraction?.matched).toBe(0)
    expect((await prune('--class', 'nonsense')).code).toBe(2)
  })

  it('deletes the machinery, keeps what knowledge derives from, and collapses each schedule per day', async () => {
    const { code } = await prune()
    expect(code).toBe(0)
    const after = await rowsByName()
    for (const name of ['extraction', 'extraction-fr', 'noop', 'noop-empty', 'heartbeat-fr', 'heartbeat-refs', 'sweep-1', 'sweep-2', 'radar-1']) {
      expect(after[name], name).toBeUndefined()
    }
    for (const name of ['extraction-linked', 'heartbeat-linked', 'sweep-linked', 'sweep-3', 'sweep-next-day', 'radar-2', 'real', 'claude']) {
      expect(after[name], name).toBeDefined()
    }

    const sweep = after['sweep-3']!
    expect(sweep.schedule_key).toMatch(/^p-[0-9a-f]{16}$/)
    expect([...sweep.schedule_runs].sort()).toEqual([`prune-${tag}-sweep-1`, `prune-${tag}-sweep-2`, `prune-${tag}-sweep-3`])
    expect([...sweep.task_refs].sort()).toEqual(['ACME-2', 'ACME-3'])
    expect([...sweep.files].sort()).toEqual(['cursor.json', 'state.json'])
    expect(after['sweep-next-day']!.schedule_key).toBe(sweep.schedule_key)
    expect(after['radar-2']!.schedule_runs).toHaveLength(2)
    expect(after['radar-2']!.files.sort()).toEqual(['radar/a.md', 'radar/b.md'])

    expect(after['heartbeat-linked']!.scheduled).toBe(true)
    // Bookkeeping is not activity.
    for (const name of ['heartbeat-linked', 'sweep-3', 'radar-2', 'real']) {
      expect(new Date(after[name]!.updated_at).toISOString(), name).toBe(OLD)
    }
    expect(after.real!.schedule_key).toBeNull()

    // Idempotent: nothing left to do.
    const again = counts((await prune('--dry-run')).out)
    expect(Object.values(again).reduce((n, c) => n + c.deleted, 0)).toBe(0)
  })
})
