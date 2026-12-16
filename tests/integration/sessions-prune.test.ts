import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error a plain ESM script, run by node without a TS loader
import { boilerplateOf, classOf, collapseKey } from '../../scripts/sessions-prune.mjs'

/**
 * scripts/sessions-prune.mjs (COS-2417) against the installed SQL: it looks
 * only at rows known to be automated, deletes the noise, keeps every run that
 * wrote something or that something points at, gives an extraction run's
 * knowledge a durable provenance, merges one owner's sweeps of a day into one
 * row with nothing lost, and a dry run only reads.
 */
const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const SCRIPT = resolve('scripts/sessions-prune.mjs')
const EXTRACT_CRON = '0e1a2b3c-0000-4000-8000-00000000e171'
const AGENT = 'openclaw · Prune'
const owner = randomUUID()
const projectId = randomUUID()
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
    `insert into sessions (owner_user_id, external_id, platform_source, agent_id, scheduled, request, learned, completed,
                           task_refs, files, started_at, ended_at, updated_at, stub)
     values ($1, $2, 'openclaw', $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $10::timestamptz + interval '5 minutes', $11, $12)
     returning id`,
    [owner, `prune-${tag}-${name}`, AGENT, s.scheduled ?? false, s.request ?? null, s.learned ?? null, s.completed ?? null,
      s.taskRefs ?? [], JSON.stringify(s.files ?? []), s.startedAt ?? '2026-12-08T07:00:00.000Z', OLD, s.stub ?? false],
  )
  ids[name] = rows[0].id as string
}

const prune = (...args: string[]) =>
  new Promise<{ code: number | null; out: string }>((done) => {
    const child = spawn('node', [
      SCRIPT, '--owner', owner, '--skip-schedule', EXTRACT_CRON, '--extractor', 'scripts/extract_memories.py', '--boilerplate-runs', '3', ...args,
    ], {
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
const reasons = (out: string) =>
  Object.fromEntries(out.split('\n').filter((line) => line.startsWith('kept\t')).map((line) => {
    const [, name, why, n] = line.split('\t')
    return [`${name}:${why}`, Number(n)]
  }))
const rowsByName = async () => {
  const { rows } = await client.query(
    'select id, scheduled, completed, task_refs, files, schedule_key, schedule_runs, updated_at from sessions where owner_user_id = $1',
    [owner],
  )
  const byId = new Map(rows.map((row) => [row.id as string, row]))
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, byId.get(id)]))
}
const knowledgeIds: Record<string, string> = {}

beforeAll(async () => {
  await client.connect()
  await client.query('insert into app_users (id, email, encrypted_password) values ($1, $2, $3)', [owner, `prune-${owner}@example.test`, 'not-used'])
  await client.query(`insert into projects (id, owner_user_id, key, title, task_counter) values ($1, $2, $3, 'Prune', 1)`, [projectId, owner, `PR${tag.slice(0, 4).toUpperCase()}`])
  const { rows: [task] } = await client.query(
    "insert into tasks (project_id, number, title, actor_type, actor_id) values ($1, 1, 'Synthetic task', 'agent', 'x') returning id", [projectId])

  await session('extraction', { scheduled: true, request: 'Summarise this session transcript.', files: ['scripts/extract_memories.py'] })
  await session('extraction-noflag', { scheduled: true, request: 'Write one engineering memory entry about this run.' })
  await session('extraction-knowledge', { scheduled: true, request: 'Summarise this session transcript into one memory entry.' })
  await session('extraction-ref', { scheduled: true, request: 'Extract durable facts from recent conversations.' })
  await session('extraction-task', { scheduled: true, request: 'Summarise this session transcript for the memory.', startedAt: '2026-12-08T10:00:00.000Z' })
  await session('extraction-cron', { request: `[cron:${EXTRACT_CRON} memory-auto-extract] Run it.` })
  await session('extraction-summary', { scheduled: true, request: 'Summarize the session in one engineering memory entry.', completed: 'Agenda prepared; state updated.' })
  await session('noop', { scheduled: true, request: 'Check the inbox.', completed: 'Only answered NO_REPLY.' })
  await session('noop-refs', { scheduled: true, request: 'Check the inbox.', taskRefs: ['ACME-9'] })
  await session('noop-stub', { scheduled: true, stub: true })
  for (const n of [1, 2, 3]) {
    await session(`heartbeat-${n}`, { request: 'Battement horaire : vérifie la boîte.', files: ['revue/notes.md'], taskRefs: ['ACME-1'] })
  }
  await session('heartbeat-own-file', { request: 'Battement horaire : vérifie la boîte.', files: ['revue/notes.md', 'units/recus/2026-12-08.json'] })
  await session('heartbeat-linked', { request: 'Battement horaire : vérifie la boîte.', files: ['revue/notes.md'] })
  await session('heartbeat-sent', { request: 'Battement horaire : vérifie la boîte.', completed: 'Posted the weekly digest to the channel.' })
  await session('heartbeat-work', { request: 'Heartbeat - add jitter to the worker' })
  await session('person-company', { request: 'Company session: prepare the relance for this lead' })
  await session('sweep-1', { scheduled: true, request: 'Run the scheduled company-session sweep.', completed: 'Two new threads noted.', taskRefs: ['ACME-2'], files: ['state.json'], startedAt: '2026-12-08T07:00:00.000Z' })
  await session('sweep-2', { scheduled: true, request: 'Prepare the company-session agenda.', completed: 'One review answered.', startedAt: '2026-12-08T09:00:00.000Z' })
  await session('sweep-3', { scheduled: true, request: 'Refresh the private agenda.', completed: 'Tracker clean.', startedAt: '2026-12-08T11:00:00.000Z' })
  await session('sweep-next-day', { scheduled: true, request: 'Run the scheduled company-session sweep.', completed: 'Quiet.', startedAt: '2026-12-09T07:00:00.000Z' })
  await session('radar-1', { scheduled: true, request: 'Run the Tech Radar review.', completed: 'Added one tool.', startedAt: '2026-12-08T06:00:00.000Z' })
  await session('radar-2', { scheduled: true, request: 'Run the Tech Radar review.', completed: 'No change.', startedAt: '2026-12-08T18:00:00.000Z' })
  await session('real', { request: 'Rotate the staging certificate', files: ['deploy/certs.sh'] })

  const knowledge = async (slug: string, sourceSession: string | null, sourceRef: string | null = null) => {
    const { rows } = await client.query(
      `insert into knowledge (owner_user_id, slug, title, body, actor_type, actor_id, source_session_id, source_session_ref)
       values ($1, $2, 'Synthetic fact', 'A synthetic fact for the prune test.', 'agent', 'prune-test', $3, $4) returning id`,
      [owner, `prune-${slug}-${tag}`, sourceSession, sourceRef],
    )
    knowledgeIds[slug] = rows[0].id as string
  }
  await knowledge('extracted', ids['extraction-knowledge']!)
  // Written before its session row existed: only the external id says where it came from.
  await knowledge('by-ref', null, `prune-${tag}-extraction-ref`)
  await knowledge('derived', null)
  for (const name of ['heartbeat-linked', 'sweep-2']) {
    await client.query(
      "insert into knowledge_links (knowledge_id, rel, target_session_id, origin) values ($1, 'derived_from', $2, 'dream')",
      [knowledgeIds.derived, ids[name]],
    )
  }
  const { rows: [entity] } = await client.query(
    "insert into entities (owner_user_id, key, title) values ($1, $2, 'Synthetic record') returning id", [owner, `prune-${tag}`])
  await client.query("insert into session_anchors (session_id, entity_id, rule) values ($1, $2, 'explicit')", [ids['noop-stub'], entity.id])
  // The extraction-task run's own agent worked a task while it ran.
  await client.query(
    `insert into task_activity_events (task_id, project_id, owner_user_id, actor_type, actor_id, event, created_at)
     values ($1, $2, $3, 'agent', $4, 'created', '2026-12-08T10:02:00.000Z')`, [task.id, projectId, owner, AGENT])
})

afterAll(async () => {
  await client.query('delete from knowledge where owner_user_id = $1', [owner])
  await client.query('delete from sessions where owner_user_id = $1', [owner])
  await client.query('delete from entities where owner_user_id = $1', [owner])
  await client.query('delete from projects where id = $1', [projectId])
  await client.query('delete from app_users where id = $1', [owner])
  await client.end()
})

describe('sessions-prune', () => {
  it('looks only at rows known to be automated; groups a sweep by owner, platform and its family, not its wording', () => {
    expect(classOf({ scheduled: false, request: 'Company session: prepare the relance' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Heartbeat - add jitter to the worker' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Fix it; read HEARTBEAT.md first' })).toBeNull()
    expect(classOf({ scheduled: false, request: 'Battement horaire : boîte' })).toBe('heartbeat')
    expect(classOf({ scheduled: true, request: 'Rotate keys.', completed: 'Nothing to do with the deploy; rotated the key.' })).toBe('collapse')
    expect(classOf({ scheduled: true, request: 'Prepared the agenda.', completed: 'Agenda.', files: ['a/scripts/extract_memories.py'] }, { extractors: ['scripts/extract_memories.py'] })).toBe('extraction')
    const row = { owner_user_id: 'u1', platform_source: 'openclaw', schedule_key: null, request: 'Run the scheduled company-session sweep.', started_at: '2026-12-08T06:00:00.000Z' }
    expect(collapseKey(row).group).toBe(collapseKey({ ...row, request: 'Prepare the company-session agenda and cursors.' }).group)
    expect(collapseKey(row).group).not.toBe(collapseKey({ ...row, owner_user_id: 'u2' }).group)
    expect(collapseKey(row).group).not.toBe(collapseKey({ ...row, platform_source: 'codex' }).group)
    expect(collapseKey(row).group).not.toBe(collapseKey({ ...row, request: 'Run the Tech Radar review.' }).group)
  })

  it('counts a file or ref as boilerplate only when its schedule touches it on enough runs', () => {
    const beat = (files: string[], refs: string[] = []) =>
      ({ owner_user_id: 'u1', request: 'Battement horaire : boîte', files, task_refs: refs })
    const rows = [beat(['x/revue/notes.md'], ['ACME-1']), beat(['revue/notes.md'], ['ACME-1']), beat(['revue/notes.md', 'units/a.json'])]
    const boiler = boilerplateOf(rows, 3)
    expect(boiler(rows[0])).toEqual({ files: true, refs: false })
    expect(boiler(rows[2])).toEqual({ files: false, refs: true })
  })

  it('counts every class on a dry run, with why each kept row stays, reads only and writes nothing', async () => {
    const before = await rowsByName()
    const { code, out } = await prune('--dry-run')
    expect(code).toBe(0)
    expect(out).toContain('dry run: read only, nothing written')
    expect(out).not.toMatch(/Battement|company-session|Rotate|Tracker/)
    expect(counts(out)).toEqual({
      extraction: { matched: 6, deleted: 5, updated: 0, kept: 1, groups: 0 },
      noop: { matched: 3, deleted: 1, updated: 0, kept: 2, groups: 0 },
      heartbeat: { matched: 6, deleted: 3, updated: 0, kept: 3, groups: 0 },
      collapse: { matched: 7, deleted: 3, updated: 2, kept: 0, groups: 2 },
    })
    expect(reasons(out)).toEqual({
      'extraction:croft-write': 1, 'noop:own-task-refs': 1, 'noop:record-join': 1,
      'heartbeat:own-files': 1, 'heartbeat:knowledge': 1, 'heartbeat:message-sent': 1,
    })
    expect(await rowsByName()).toEqual(before)
  })

  it('runs one class alone', async () => {
    const { out } = await prune('--dry-run', '--class', 'noop')
    expect(counts(out).noop?.deleted).toBe(1)
    expect(counts(out).extraction?.matched).toBe(0)
    expect((await prune('--class', 'nonsense')).code).toBe(2)
  })
})

describe('sessions-prune, written', () => {
  it('deletes the noise, keeps what wrote or is pointed at, and merges a day of sweeps losing nothing', async () => {
    const knowledgeBefore = (await client.query('select count(*)::int as n from knowledge where owner_user_id = $1', [owner])).rows[0].n
    const { code } = await prune()
    expect(code).toBe(0)
    const after = await rowsByName()
    for (const name of [
      'extraction', 'extraction-noflag', 'extraction-knowledge', 'extraction-ref', 'extraction-cron', 'noop',
      'heartbeat-1', 'heartbeat-2', 'heartbeat-3', 'sweep-1', 'sweep-2', 'radar-1',
    ]) {
      expect(after[name], name).toBeUndefined()
    }
    for (const name of [
      'extraction-task', 'extraction-summary', 'noop-refs', 'noop-stub', 'heartbeat-own-file', 'heartbeat-linked', 'heartbeat-sent',
      'heartbeat-work', 'person-company', 'sweep-3', 'sweep-next-day', 'radar-2', 'real',
    ]) {
      expect(after[name], name).toBeDefined()
    }

    const sweep = after['sweep-3']!
    expect(sweep.schedule_key).toBe('company-session')
    expect([...sweep.schedule_runs].sort()).toEqual([`prune-${tag}-sweep-1`, `prune-${tag}-sweep-2`, `prune-${tag}-sweep-3`])
    expect(sweep.completed).toBe('07:00 UTC: Two new threads noted.\n\n09:00 UTC: One review answered.\n\n11:00 UTC: Tracker clean.')
    expect(sweep.task_refs).toEqual(['ACME-2'])
    expect(sweep.files).toEqual(['state.json'])
    expect(after['radar-2']!.completed).toBe('06:00 UTC: Added one tool.\n\n18:00 UTC: No change.')
    expect(after['sweep-next-day']!.completed).toBe('Quiet.')
    for (const name of ['sweep-3', 'radar-2', 'real', 'noop-stub']) {
      expect(new Date(after[name]!.updated_at).toISOString(), name).toBe(OLD)
    }

    // The knowledge stays, every entry with a provenance; what derived from a merged run points at the day's row.
    const knowledge = await client.query(
      'select slug, source_session_id, source_session_ref from knowledge where owner_user_id = $1 order by slug', [owner])
    expect(knowledge.rows).toHaveLength(knowledgeBefore)
    expect(knowledge.rows.find((k) => k.slug === `prune-extracted-${tag}`)).toMatchObject({ source_session_id: null, source_session_ref: 'extraction:2026-12-08' })
    expect(knowledge.rows.find((k) => k.slug === `prune-by-ref-${tag}`)).toMatchObject({ source_session_ref: 'extraction:2026-12-08' })
    const links = await client.query('select target_session_id from knowledge_links where knowledge_id = $1 order by 1', [knowledgeIds.derived])
    expect(links.rows.map((l) => l.target_session_id).sort()).toEqual([ids['heartbeat-linked'], ids['sweep-3']].sort())

    // Idempotent: nothing left to do.
    const again = counts((await prune('--dry-run')).out)
    expect(Object.values(again).reduce((n, c) => n + c.deleted, 0)).toBe(0)
  })
})
