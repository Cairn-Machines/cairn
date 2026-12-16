import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error a plain ESM script, run by node without a TS loader
import { classOf, collapseKey } from '../../scripts/sessions-prune.mjs'

/**
 * scripts/sessions-prune.mjs (COS-2417) against the installed SQL: it looks
 * only at rows known to be automated, deletes none that did work or that
 * anything points at, collapses one owner's runs of a schedule per day with
 * their summaries joined, and a dry run only reads.
 */
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const SCRIPT = resolve('scripts/sessions-prune.mjs')
const EXTRACT_CRON = '0e1a2b3c-0000-4000-8000-00000000e171'
const owner = randomUUID()
const tag = owner.slice(0, 8)
const client = new pg.Client({ connectionString: databaseUrl })
const ids: Record<string, string> = {}
const OLD = '2026-11-01T00:00:00.000Z'

type Seed = {
  scheduled?: boolean
  request?: string | null
  learned?: string | null
  completed?: string | null
  taskRefs?: string[]
  files?: string[]
  startedAt?: string
  stub?: boolean
}
const session = async (name: string, s: Seed) => {
  const { rows } = await client.query(
    `insert into sessions (owner_user_id, external_id, platform_source, scheduled, request, learned, completed,
                           task_refs, files, started_at, ended_at, updated_at, stub)
     values ($1, $2, 'openclaw', $3, $4, $5, $6, $7, $8::jsonb, $9, $9::timestamptz + interval '5 minutes', $10, $11)
     returning id`,
    [owner, `prune-${tag}-${name}`, s.scheduled ?? false, s.request ?? null, s.learned ?? null, s.completed ?? null,
      s.taskRefs ?? [], JSON.stringify(s.files ?? []), s.startedAt ?? '2026-12-08T07:00:00.000Z', OLD, s.stub ?? false],
  )
  ids[name] = rows[0].id as string
}

const prune = (...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn('node', [SCRIPT, '--owner', owner, '--skip-schedule', EXTRACT_CRON, ...args], {
      env: { ...process.env, DATABASE_URL: databaseUrl, CAIRN_CONFIG: '/nonexistent/config.json' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('close', (code) => done({ code, out }))
  })
type Count = { matched: number; deleted: number; updated: number; kept: number; groups: number }
const counts = (out: string): Record<string, Count> =>
  Object.fromEntries(
    out.trim().split('\n').slice(1, 5).map((line) => {
      const [name, matched, deleted, updated, kept, groups] = line.split('\t')
      return [name, { matched: Number(matched), deleted: Number(deleted), updated: Number(updated), kept: Number(kept), groups: Number(groups) }]
    }),
  )
const rowsByName = async () => {
  const { rows } = await client.query(
    'select id, scheduled, completed, schedule_key, schedule_runs, updated_at from sessions where owner_user_id = $1',
    [owner],
  )
  const byId = new Map(rows.map((row) => [row.id as string, row]))
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, byId.get(id)]))
}

beforeAll(async () => {
  await client.connect()
  await client.query('insert into app_users (id, email, encrypted_password) values ($1, $2, $3)', [owner, `prune-${owner}@example.test`, 'not-used'])

  await session('extraction', { scheduled: true, request: 'Run the memory extraction routine over recent conversations.' })
  await session('extraction-files', { scheduled: true, request: 'Run the memory extraction routine.', files: ['memory/2026-12-08.md'] })
  await session('extraction-linked', { scheduled: true, request: 'Summarise this session transcript into one memory entry.' })
  await session('extraction-ref', { scheduled: true, request: 'Extract durable facts from recent conversations.' })
  await session('extraction-summary', { scheduled: true, request: 'Summarize the session in one engineering memory entry.', completed: 'Agenda prepared; state updated.' })
  await session('extraction-cron', { request: `[cron:${EXTRACT_CRON} memory-auto-extract] Run it.` })
  await session('noop', { scheduled: true, request: 'Check the inbox.', completed: 'Only answered NO_REPLY.' })
  await session('noop-empty', { scheduled: true, request: 'Check the inbox.' })
  await session('noop-words', { scheduled: true, request: 'Rotate keys.', completed: 'Nothing to do with the deploy; rotated the key.' })
  await session('noop-stub', { scheduled: true, stub: true })
  await session('heartbeat-fr', { request: 'Battement horaire : vérifie la boîte et les tâches.' })
  await session('heartbeat-refs', { request: 'Hourly heartbeat check: review the queue.', taskRefs: ['ACME-1'] })
  await session('heartbeat-linked', { request: 'Battement horaire : vérifie la boîte.' })
  await session('heartbeat-work', { request: 'Heartbeat - add jitter to the worker' })
  await session('person-company', { request: 'Company session: prepare the relance for this lead' })
  await session('sweep-1', { scheduled: true, request: 'Company-session prep: sweep Discord.', completed: 'Two new threads noted.', startedAt: '2026-12-08T07:00:00.000Z' })
  await session('sweep-2', { scheduled: true, request: 'Company session prep, sweep GitHub.', completed: 'One review answered.', startedAt: '2026-12-08T09:00:00.000Z' })
  await session('sweep-3', { scheduled: true, request: 'Company-session prep: sweep the tracker.', completed: 'Tracker clean.', startedAt: '2026-12-08T11:00:00.000Z' })
  await session('sweep-files', { scheduled: true, request: 'Company-session prep: sweep mail.', completed: 'Mail cursor moved.', files: ['state.json'], startedAt: '2026-12-08T08:00:00.000Z' })
  await session('sweep-next-day', { scheduled: true, request: 'Company-session prep: sweep Discord.', completed: 'Quiet.', startedAt: '2026-12-09T07:00:00.000Z' })
  await session('radar-1', { scheduled: true, request: 'Run the Tech Radar review.', completed: 'Added one tool.', startedAt: '2026-12-08T06:00:00.000Z' })
  await session('radar-2', { scheduled: true, request: 'Run the Tech Radar review.', completed: 'No change.', startedAt: '2026-12-08T18:00:00.000Z' })
  await session('real', { request: 'Rotate the staging certificate', files: ['deploy/certs.sh'] })

  const knowledge = async (slug: string, sourceSession: string | null, sourceRef: string | null = null) => {
    const { rows } = await client.query(
      `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id, source_session_id, source_session_ref)
       values ($1, $2, 'Synthetic fact', 'A synthetic fact for the prune test.', 'agent', 'prune-test', $3, $4) returning id`,
      [owner, `prune-${slug}-${tag}`, sourceSession, sourceRef],
    )
    return rows[0].id as string
  }
  await knowledge('source', ids['extraction-linked']!)
  // Written before its session row existed: only the external id says where it came from.
  await knowledge('by-ref', null, `prune-${tag}-extraction-ref`)
  const derived = await knowledge('derived', null)
  await client.query(
    "insert into knowledge_links (knowledge_id, rel, target_session_id, origin) values ($1, 'derived_from', $2, 'dream')",
    [derived, ids['heartbeat-linked']],
  )
  const { rows: [entity] } = await client.query(
    "insert into entities (owner_user_id, key, title) values ($1, $2, 'Synthetic record') returning id",
    [owner, `prune-${tag}`],
  )
  await client.query("insert into session_anchors (session_id, entity_id, rule) values ($1, $2, 'explicit')", [ids['noop-stub'], entity.id])
})

afterAll(async () => {
  await client.query('delete from knowledge where owner_user_id = $1', [owner])
  await client.query('delete from sessions where owner_user_id = $1', [owner])
  await client.query('delete from entities where owner_user_id = $1', [owner])
  await client.query('delete from app_users where id = $1', [owner])
  await client.end()
})

describe('sessions-prune', () => {
  it('looks only at rows known to be automated, and keys a collapse by owner and platform', () => {
    expect(classOf({ scheduled: false, request: 'Company session: prepare the relance' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Heartbeat - add jitter to the worker' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Fix it; read HEARTBEAT.md first' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Battement horaire : boîte' })).toBe('heartbeat')
    expect(classOf({ scheduled: true, request: 'Rotate keys.', completed: 'Nothing to do with the deploy; rotated the key.' })).toBe('collapse')
    const row = { owner_user_id: 'u1', platform_source: 'openclaw', schedule_key: null, request: 'Run the Tech Radar review.', started_at: '2026-12-08T06:00:00.000Z' }
    expect(collapseKey(row).group).not.toBe(collapseKey({ ...row, owner_user_id: 'u2' }).group)
    expect(collapseKey(row).group).not.toBe(collapseKey({ ...row, platform_source: 'codex' }).group)
    expect(collapseKey(row).group).toBe(collapseKey({ ...row, started_at: '2026-12-08T22:00:00.000Z' }).group)
  })

  it('counts every class on a dry run, reads only and writes nothing', async () => {
    const before = await rowsByName()
    const { code, out } = await prune('--dry-run')
    expect(code).toBe(0)
    expect(out).toContain('dry run: read only, nothing written')
    expect(out).not.toMatch(/Battement|Company-session|Rotate|Tracker/)
    expect(counts(out)).toEqual({
      extraction: { matched: 5, deleted: 2, updated: 0, kept: 3, groups: 0 },
      noop: { matched: 3, deleted: 2, updated: 0, kept: 1, groups: 0 },
      heartbeat: { matched: 3, deleted: 1, updated: 0, kept: 2, groups: 0 },
      collapse: { matched: 9, deleted: 3, updated: 2, kept: 1, groups: 2 },
    })
    expect(await rowsByName()).toEqual(before)
  })

  it('runs one class alone', async () => {
    const { out } = await prune('--dry-run', '--class', 'noop')
    expect(counts(out).noop?.deleted).toBe(2)
    expect(counts(out).extraction?.matched).toBe(0)
    expect((await prune('--class', 'nonsense')).code).toBe(2)
  })

  it('deletes only the machinery nothing points at, and collapses each schedule per day keeping every summary', async () => {
    const { code } = await prune()
    expect(code).toBe(0)
    const after = await rowsByName()
    for (const name of ['extraction', 'extraction-cron', 'noop', 'noop-empty', 'heartbeat-fr', 'sweep-1', 'sweep-2', 'radar-1']) {
      expect(after[name], name).toBeUndefined()
    }
    for (const name of [
      'extraction-files', 'extraction-linked', 'extraction-ref', 'extraction-summary', 'noop-words', 'noop-stub', 'heartbeat-refs', 'heartbeat-linked',
      'heartbeat-work', 'person-company', 'sweep-3', 'sweep-files', 'sweep-next-day', 'radar-2', 'real',
    ]) {
      expect(after[name], name).toBeDefined()
    }

    const sweep = after['sweep-3']!
    expect(sweep.schedule_key).toMatch(/^p-[0-9a-f]{16}$/)
    expect([...sweep.schedule_runs].sort()).toEqual([`prune-${tag}-sweep-1`, `prune-${tag}-sweep-2`, `prune-${tag}-sweep-3`])
    expect(sweep.completed).toBe('07:00 UTC: Two new threads noted.\n\n09:00 UTC: One review answered.\n\n11:00 UTC: Tracker clean.')
    expect(after['radar-2']!.completed).toBe('06:00 UTC: Added one tool.\n\n18:00 UTC: No change.')
    expect(after['sweep-next-day']!.completed).toBe('Quiet.')
    expect(after['person-company']!.scheduled).toBe(false)
    // Bookkeeping is not activity.
    for (const name of ['sweep-3', 'radar-2', 'real', 'noop-stub']) {
      expect(new Date(after[name]!.updated_at).toISOString(), name).toBe(OLD)
    }

    // Idempotent: nothing left to do.
    const again = counts((await prune('--dry-run')).out)
    expect(Object.values(again).reduce((n, c) => n + c.deleted, 0)).toBe(0)
  })
})
