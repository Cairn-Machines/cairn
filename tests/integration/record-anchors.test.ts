import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { createKnowledge } from '@/lib/api/knowledge'
import { MemoryRefusal, forgetAbout, prepareMemory, resolveTarget } from '@/lib/api/memory'
import { companyKnowledge, listAnchors, mergeAnchors, upsertAnchor } from '@/lib/api/anchors'
import { anchorAbout } from '@/lib/api/anchor-about'
import { ANCHOR_KNOWLEDGE_MAX } from '@/lib/anchor-knowledge-rank'
import { listSessions, upsertSession } from '@/lib/api/sessions'
import { dreamPlan } from '@/lib/api/memory-dream'
import { sessionUpsert } from '@/schemas/session'
import type { Actor } from '@/lib/api/auth'

/**
 * COS-2417 against real SQL: Cairn OS's records as anchors (address, kind,
 * short ref), sessions and tasks joined to them, company sessions kept as
 * stubs, a schedule's runs on one row a day, merge and erasure.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const projectId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const KEY = `RA${suffix.slice(-4)}`
const LEDGER = `acme${suffix}`
const uri = (kind: string, id: string) => `cos://${LEDGER}/${kind}/${id}`

const actorFor = (over: Partial<Actor>): Actor => ({
  userId: ownerId,
  actorType: 'agent',
  actorId: 'claude-code · ra@example.test',
  userDisplayName: 'Ra',
  role: 'member',
  rateKey: `ra-${ownerId}`,
  sessionId: null,
  agentName: 'claude-code',
  keyId: randomUUID(),
  ...over,
})
const claude = actorFor({})
const sync = actorFor({ actorId: 'cairn-sync · ra@example.test', agentName: 'cairn-sync', memorySource: 'cairn-os' })
const eraser = actorFor({ actorId: 'erasure · ra@example.test', agentName: 'erasure' })

const record = (actor: Actor, raw: Record<string, unknown>) => upsertSession(actor, sessionUpsert.parse(raw))

beforeAll(async () => {
  await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [ownerId, `ra-${ownerId}@example.test`, 'not-used'])
  await pool().query(`insert into projects (id, owner_user_id, key, title, task_counter) values ($1,$2,$3,'Anchors',2)`, [projectId, ownerId, KEY])
  await pool().query(
    `insert into tasks (project_id, number, title, actor_type, actor_id) values ($1, 1, 'Client importer', 'agent', 'x'), ($1, 2, 'Other', 'agent', 'x')`,
    [projectId])
})

afterAll(async () => {
  await pool().query('delete from knowledge where slug like $1', [`%-${suffix}`])
  await pool().query('delete from sessions where owner_user_id = $1', [ownerId])
  await pool().query('delete from entities where ref like $1', [`cos://${LEDGER}/%`])
  await pool().query('delete from projects where id = $1', [projectId])
  await pool().query("delete from task_activity_events where data->>'ref' like $1 or data->>'from' like $1", [`cos://${LEDGER}/%`])
  await pool().query('delete from app_users where id = $1', [ownerId])
  await pool().end()
})

describe('anchors of Cairn OS records', () => {
  it('upserts by address with kind and short ref, idempotently, and only from a Cairn OS key', async () => {
    const first = await upsertAnchor(sync, { ref: uri('project', 'p12'), alias: 'P-12', projects: [KEY] })
    expect(first).toMatchObject({ kind: 'project', alias: 'P-12', created: true, projects: { added: 1, removed: 0 } })
    const again = await upsertAnchor(sync, { ref: uri('project', 'p12'), shortRef: 'P-12', projects: [KEY] })
    expect(again).toMatchObject({ created: false, projects: { added: 0, removed: 0 } })
    await upsertAnchor(sync, { ref: uri('org', LEDGER), alias: 'ORG' })
    await upsertAnchor(sync, { ref: uri('client', 'c4'), alias: 'C-4' })
    await upsertAnchor(sync, { ref: uri('lead', 'l3'), alias: 'L-3' })
    await upsertAnchor(sync, { ref: uri('subject', 'r7'), alias: 'R-7' })
    await expect(upsertAnchor(claude, { ref: uri('client', 'c5') })).rejects.toThrow(/sync key/)
    const hands = actorFor({ actorId: 'cairn · ra@example.test', agentName: 'cairn', memorySource: 'cairn-os' })
    await expect(upsertAnchor(hands, { ref: uri('client', 'c5') })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(mergeAnchors(hands, uri('client', 'c5'), uri('client', 'c6'))).rejects.toMatchObject({ code: 'forbidden' })
    await expect(upsertAnchor(sync, { ref: uri('entry', 'e1') })).rejects.toThrow(/company records only/)
    await expect(upsertAnchor(sync, { ref: uri('lead', 'l9'), alias: 'L-3' })).rejects.toThrow(/already names/)
    const { rows } = await pool().query('select kind, title, description from entities where ref = $1', [uri('client', 'c4')])
    expect(rows[0]).toMatchObject({ kind: 'organisation', description: '' })
    const listed = await listAnchors(`cos://${LEDGER}/`)
    expect(listed.map((a) => a.alias).sort()).toEqual(['C-4', 'L-3', 'ORG', 'P-12', 'R-7'])
    expect(listed.find((a) => a.alias === 'P-12')?.projects).toEqual([KEY])
  })

  it('resolves a short ref the way agents type it', async () => {
    const target = await resolveTarget('P-12')
    expect(target.uri).toBe(uri('project', 'p12'))
  })

  it('refuses a fact about a company record alone from a coding key, and keeps one with a project', async () => {
    await expect(prepareMemory(claude, { title: 'Prefers calls', body: 'x', about: [uri('client', 'c4')] }))
      .rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/^company_fact: /) })
    // A chantier is also code, and the dream (maintenance key) only re-files what is here: neither is refused for it.
    const refusal = (actor: Actor, about: string) =>
      prepareMemory(actor, { title: 'Deploys from the release branch', body: 'x', about: [about] }).then(() => '', (e: Error) => e.message)
    expect(await refusal(claude, uri('project', 'p1'))).not.toMatch(/company_fact/)
    expect(await refusal(actorFor({ agentName: 'maintenance', actorId: 'maintenance · ra@example.test' }), uri('client', 'c4'))).not.toMatch(/company_fact/)
    const prepared = await prepareMemory(claude, { title: 'Importer reads semicolons', body: 'The CSV dialect.', about: [uri('client', 'c4')], projects: [KEY] })
    const row = await createKnowledge(claude, { slug: `csv-dialect-${suffix}`, title: 'Importer reads semicolons', body: 'The CSV dialect.', labels: [], projects: [KEY], entities: [] }, prepared.extras)
    expect(row?.slug).toBe(`csv-dialect-${suffix}`)
    const company = await companyKnowledge({ limit: 50 })
    expect(company.find((k) => k.slug === `csv-dialect-${suffix}`)).toMatchObject({ via: 'about', records: [uri('client', 'c4')] })
    expect(company.some((k) => k.body === undefined)).toBe(false)
  })
})

describe('sessions joined to records', () => {
  it('joins through the project binding, keeps the words of a chantier session', async () => {
    const { session, stub } = await record(claude, { externalId: `proj-${suffix}`, platformSource: 'claude', project: KEY, request: 'Fix the importer', learned: 'The CSV is semicolon separated.' })
    expect(stub).toBe(false)
    const { rows } = await pool().query('select rule from session_anchors where session_id = $1', [session.id])
    expect(rows.map((r) => r.rule)).toEqual(['project'])
  })

  it('keeps company work as a stub: an explicit about, or an OpenClaw scheduled run on a record', async () => {
    const explicit = await record(claude, { externalId: `exp-${suffix}`, platformSource: 'openclaw', about: [uri('lead', 'l3')], request: 'Call notes about the lead', learned: 'They want it in March.' })
    expect(explicit.stub).toBe(true)
    const sweep = await record(claude, { externalId: `sweep-cli-${suffix}`, platformSource: 'openclaw', scheduled: true, cosRefs: ['C-4'], request: 'Quote follow-up', files: ['notes.md'] })
    expect(sweep.stub).toBe(true)
    const { rows } = await pool().query(
      'select external_id, request, learned, completed, stub, memory_source, files from sessions where external_id = any($1) order by external_id',
      [[`exp-${suffix}`, `sweep-cli-${suffix}`]])
    for (const row of rows) expect(row).toMatchObject({ request: null, learned: null, completed: null, stub: true, memory_source: 'cairn-os' })
    expect(rows.find((r) => r.external_id === `sweep-cli-${suffix}`)?.files).toEqual(['notes.md'])
    // A re-post with words does not bring them back.
    await record(claude, { externalId: `exp-${suffix}`, platformSource: 'openclaw', request: 'Again', learned: 'More words' })
    const again = await pool().query('select request, learned from sessions where external_id = $1', [`exp-${suffix}`])
    expect(again.rows[0]).toEqual({ request: null, learned: null })
  })

  it('keeps the words of a coding session that read a record through cairn-os or worked a task about a client: it only joins', async () => {
    const cli = await record(claude, { externalId: `cli-${suffix}`, platformSource: 'claude', cosRefs: ['C-4'], request: 'Quote export bug', files: ['notes.md'] })
    expect(cli.stub).toBe(false)
    const clientId = (await pool().query('select id from entities where ref = $1', [uri('client', 'c4')])).rows[0].id
    const taskId = (await pool().query('select id from tasks where project_id = $1 and number = 1', [projectId])).rows[0].id
    await pool().query("insert into task_anchors (task_id, entity_id) values ($1, $2)", [taskId, clientId])
    const viaTask = await record(claude, { externalId: `task-${suffix}`, platformSource: 'claude', taskRefs: [`${KEY}-1`], request: 'Client importer work', completed: 'Shipped.' })
    expect(viaTask.stub).toBe(false)
    const { rows } = await pool().query(
      `select s.external_id, s.request, s.stub, array_agg(sa.rule order by sa.rule) as rules from sessions s
         join session_anchors sa on sa.session_id = s.id and sa.entity_id = $2
        where s.external_id = any($1) group by 1, 2, 3 order by 1`,
      [[`cli-${suffix}`, `task-${suffix}`], clientId])
    expect(rows).toEqual([
      { external_id: `cli-${suffix}`, request: 'Quote export bug', stub: false, rules: ['cos-cli'] },
      { external_id: `task-${suffix}`, request: 'Client importer work', stub: false, rules: ['task'] },
    ])
  })

  it('reaches sessions recorded before a task got its anchor', async () => {
    const before = await record(claude, { externalId: `late-${suffix}`, platformSource: 'claude', taskRefs: [`${KEY}-2`], request: 'Other work' })
    const leadId = (await pool().query('select id from entities where ref = $1', [uri('lead', 'l3')])).rows[0].id
    const taskId = (await pool().query('select id from tasks where project_id = $1 and number = 2', [projectId])).rows[0].id
    await pool().query('insert into task_anchors (task_id, entity_id) values ($1, $2)', [taskId, leadId])
    const { rows } = await pool().query('select rule from session_anchors where session_id = $1 and entity_id = $2', [before.session.id, leadId])
    expect(rows.map((r) => r.rule)).toEqual(['task'])
    await pool().query('delete from task_anchors where task_id = $1', [taskId])
    const gone = await pool().query('select 1 from session_anchors where session_id = $1 and entity_id = $2', [before.session.id, leadId])
    expect(gone.rowCount).toBe(0)
  })

  it('answers about a record with its sessions, stubs without words, and the console link', async () => {
    process.env.CAIRN_OS_ORIGIN = 'https://os.example.test'
    try {
      const about = await anchorAbout(claude, uri('client', 'c4'))
      expect(about.anchor).toMatchObject({ alias: 'C-4', label: 'client C-4' })
      expect(about.openIn).toBe(`https://os.example.test/app/ref?uri=${encodeURIComponent(uri('client', 'c4'))}`)
      expect(about.sessions.count).toBe(3)
      expect(about.sessions.stubs).toBe(1)
      expect(about.sessions.results.filter((s) => s.stub).every((s) => s.request === null)).toBe(true)
    } finally {
      delete process.env.CAIRN_OS_ORIGIN
    }
  })

  it('collapses the runs of one schedule on one day into one row, idempotently', async () => {
    const run = (id: string, at: string, refs: string[], files: string[]) => record(claude, {
      externalId: id, platformSource: 'openclaw', scheduled: true, scheduleKey: `sweep${suffix}`, startedAt: at, endedAt: at,
      taskRefs: refs, files, toolCalls: 3, request: 'company-session sweep',
    })
    const a = await run(`r1-${suffix}`, '2026-03-02T08:00:00.000Z', [`${KEY}-2`], ['a.md'])
    const b = await run(`r2-${suffix}`, '2026-03-02T10:00:00.000Z', [], ['b.md'])
    await run(`r2-${suffix}`, '2026-03-02T10:00:00.000Z', [], ['b.md'])
    const c = await run(`r3-${suffix}`, '2026-03-03T08:00:00.000Z', [], [])
    expect(b.session.id).toBe(a.session.id)
    expect(c.session.id).not.toBe(a.session.id)
    const { rows } = await pool().query('select schedule_runs, files, task_refs, tool_calls, ended_at from sessions where id = $1', [a.session.id])
    expect(rows[0].schedule_runs).toEqual([`r1-${suffix}`, `r2-${suffix}`])
    expect(rows[0].files.sort()).toEqual(['a.md', 'b.md'])
    expect(rows[0].task_refs).toEqual([`${KEY}-2`])
    expect(rows[0].tool_calls).toBe(6)
    expect(new Date(rows[0].ended_at).toISOString()).toBe('2026-03-02T10:00:00.000Z')
  })

  it("never merges another owner's run of the same schedule into a row", async () => {
    const otherId = randomUUID()
    await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [otherId, `ra-other-${otherId}@example.test`, 'not-used'])
    try {
      const other = actorFor({ userId: otherId, actorId: 'claude-code · other@example.test', rateKey: `ra-${otherId}` })
      const run = (actor: Actor, id: string) => record(actor, {
        externalId: id, platformSource: 'openclaw', scheduled: true, scheduleKey: `shared${suffix}`,
        startedAt: '2026-03-05T08:00:00.000Z', endedAt: '2026-03-05T08:00:00.000Z', taskRefs: [], files: ['mine.md'], request: 'sweep',
      })
      const mine = await run(claude, `own-1-${suffix}`)
      const theirs = await run(other, `own-2-${suffix}`)
      expect(theirs.session.id).not.toBe(mine.session.id)
      const { rows } = await pool().query('select owner_user_id, schedule_runs from sessions where id = $1', [mine.session.id])
      expect(rows[0]).toEqual({ owner_user_id: ownerId, schedule_runs: [`own-1-${suffix}`] })
      expect(() => sessionUpsert.parse({ externalId: mine.session.external_id })).toThrow(/schedule rows/)
    } finally {
      await pool().query('delete from sessions where owner_user_id = $1', [otherId])
      await pool().query('delete from app_users where id = $1', [otherId])
    }
  })

  it('leaves scheduled runs and stubs out of the dream and of the real-work list', async () => {
    const plan = await dreamPlan('2026-03-02')
    expect(JSON.stringify(plan)).not.toContain('company-session sweep')
    const real = await listSessions(ownerId, { real: true, limit: 100 })
    const ids = real.map((r) => r.external_id)
    expect(ids).toContain(`proj-${suffix}`)
    expect(ids.some((id) => id.startsWith('schedule:') || id === `exp-${suffix}`)).toBe(false)
  })
})

describe('the backfill of past joins', () => {
  it('adds the project rows of sessions recorded before the binding, and only counts in a dry run', async () => {
    const { rows: [s] } = await pool().query<{ id: string }>(
      `insert into sessions (owner_user_id, external_id, platform_source, project_id) values ($1, $2, 'claude', $3) returning id`,
      [ownerId, `old-${suffix}`, projectId])
    // As if recorded before 104: its trigger-made rows are not there.
    await pool().query('delete from session_anchors where session_id = $1', [s!.id])
    const { rows } = await pool().query('select * from session_anchors_backfill()')
    expect(rows.find((r) => r.rule === 'project')).toBeDefined()
    const joined = await pool().query("select 1 from session_anchors where session_id = $1 and rule = 'project'", [s!.id])
    expect(joined.rowCount).toBe(1)
  })
})

describe('merge and erasure', () => {
  it('moves joins and links to the survivor and drops the old anchor', async () => {
    await upsertAnchor(sync, { ref: uri('client', 'c9'), alias: 'C-9' })
    const s = await record(claude, { externalId: `merge-${suffix}`, platformSource: 'openclaw', about: [uri('client', 'c9')] })
    const merged = await mergeAnchors(sync, uri('client', 'c9'), uri('client', 'c4'))
    expect(merged).toMatchObject({ merged: true, moved: { sessions: 1 } })
    const { rows } = await pool().query(
      'select e.ref from session_anchors sa join entities e on e.id = sa.entity_id where sa.session_id = $1', [s.session.id])
    expect(rows.map((r) => r.ref)).toEqual([uri('client', 'c4')])
    expect((await mergeAnchors(sync, uri('client', 'c9'), uri('client', 'c4'))).merged).toBe(false)
    await expect(mergeAnchors(claude, uri('client', 'c4'), uri('lead', 'l3'))).rejects.toBeInstanceOf(MemoryRefusal)
  })

  it('erases the anchor, its joins and the stubs about it alone', async () => {
    const result = await forgetAbout(eraser, uri('lead', 'l3'))
    expect(result.anchor).not.toBeNull()
    expect(result.stubSessions).toBe(1)
    const left = await pool().query('select 1 from sessions where external_id = $1', [`exp-${suffix}`])
    expect(left.rowCount).toBe(0)
    const kept = await pool().query('select 1 from sessions where external_id = $1', [`late-${suffix}`])
    expect(kept.rowCount).toBe(1)
  })
})

describe("a chantier's side: its bound projects' knowledge, and only the sessions that name it", () => {
  const make = (slug: string, title: string, body: string) =>
    createKnowledge(claude, { slug: `${slug}-${suffix}`, title, body, labels: [], projects: [KEY], entities: [] })

  it("ranks the bound project's shared knowledge for the record and leaves out what is not shared", async () => {
    await make('names', 'Chantier deploy order', 'For P-12, migrate before the web image.')
    await make('near', 'Stale chantier numbers', 'Unrelated: P-120 is another one.')
    await make('words', 'Release tags drive the deploy pipeline', 'The pipeline deploys from tags only.')
    const mine = await make('mine', 'Short commits suit me', 'One change per commit.')
    await pool().query('insert into knowledge_people (knowledge_id, user_id) values ($1, $2)', [mine!.id, ownerId])
    await record(claude, { externalId: `named-${suffix}`, platformSource: 'claude', project: KEY, cosRefs: ['P-12'], request: 'Deploy pipeline from tags for the chantier' })

    const about = await anchorAbout(claude, 'P-12')
    const bound = about.memories.filter((m) => m.via === 'project')
    const of = (slug: string) => bound.find((m) => m.slug === `${slug}-${suffix}`)
    expect(bound[0]?.slug).toBe(`names-${suffix}`)
    expect(of('names')).toMatchObject({ projects: [KEY], why: expect.arrayContaining(['names P-12']) })
    expect(of('near')?.why).not.toContain('names P-12')
    expect(of('words')?.why.some((w) => w.startsWith('matched '))).toBe(true)
    // A person's own entry and one about another record are not the chantier's.
    expect(of('mine')).toBeUndefined()
    expect(of('csv-dialect')).toBeUndefined()
    expect(about.knowledge).toEqual({ projects: [KEY], total: bound.length, shown: bound.length })
    expect(bound.length).toBeLessThanOrEqual(ANCHOR_KNOWLEDGE_MAX)
  })

  it('lists only the sessions that name the record, and counts the rest of its project as left out', async () => {
    const about = await anchorAbout(claude, 'P-12')
    const ids = about.sessions.results.map((s) => s.externalId)
    expect(ids).toContain(`named-${suffix}`)
    expect(ids).not.toContain(`proj-${suffix}`)
    expect(about.sessions.count).toBe(ids.length)
    expect(about.sessions.leftOut).toBeGreaterThanOrEqual(1)
    expect((await listAnchors(`cos://${LEDGER}/`)).find((a) => a.alias === 'P-12')?.sessions).toBe(about.sessions.count)
  })

  it("hands out about a record only what is live and shared: a person's own entry reaches that person alone, never a Cairn OS key", async () => {
    const otherId = randomUUID()
    await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [otherId, `ra-own-${otherId}@example.test`, 'not-used'])
    try {
      const aboutClient = async (slug: string, title: string) => {
        const prepared = await prepareMemory(claude, { title, body: 'x', about: [uri('client', 'c4')], projects: [KEY] })
        return (await createKnowledge(claude, { slug: `${slug}-${suffix}`, title, body: 'x', labels: [], projects: [KEY], entities: [] }, prepared.extras))!
      }
      const mine = await aboutClient('own-way', 'Importer runs get a dry run first')
      const theirs = await aboutClient('their-way', 'Importer runs get a second review')
      const old = await aboutClient('old-way', 'Importer once read commas')
      await pool().query('insert into knowledge_people (knowledge_id, user_id) values ($1, $2), ($3, $4)', [mine.id, ownerId, theirs.id, otherId])
      await pool().query("update knowledge set state = 'archived' where id = $1", [old.id])
      const slugs = async (actor: Actor) => (await anchorAbout(actor, uri('client', 'c4'))).memories.map((m) => m.slug)
      const own = await slugs(claude)
      expect(own).toEqual(expect.arrayContaining([`csv-dialect-${suffix}`, `own-way-${suffix}`]))
      expect(own).not.toContain(`their-way-${suffix}`)
      expect(own).not.toContain(`old-way-${suffix}`)
      const company = await slugs(sync)
      expect(company).toContain(`csv-dialect-${suffix}`)
      expect(company.filter((s) => /^(own|their|old)-way-/.test(s))).toEqual([])
    } finally {
      await pool().query('delete from knowledge_people where user_id = $1', [otherId])
      await pool().query('delete from app_users where id = $1', [otherId])
    }
  })

  it('says no project is bound when none is', async () => {
    const about = await anchorAbout(claude, uri('client', 'c4'))
    expect(about.knowledge).toEqual({ projects: [], total: 0, shown: 0 })
    expect(about.memories.every((m) => m.via !== 'project')).toBe(true)
  })
})
