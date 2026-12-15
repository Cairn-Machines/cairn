import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pool } from '@/lib/db/client'
import { createKnowledge, getKnowledge, listKnowledge, updateKnowledge } from '@/lib/api/knowledge'
import {
  aboutTarget,
  addLink,
  anchorsOf,
  forgetAbout,
  forgetKnowledge,
  linksOf,
  MemoryRefusal,
  openProposals,
  prepareMemory,
  settleProposal,
} from '@/lib/api/memory'
import { recallMemory } from '@/lib/api/memory-recall'
import { dreamApply, dreamPlan } from '@/lib/api/memory-dream'
import { memoryGraph } from '@/lib/api/memory-graph'
import { buildContext } from '@/lib/api/context'
import { dreamStamp } from '@/lib/memory-dream'
import type { Actor } from '@/lib/api/auth'

/**
 * The memory layer against real SQL (0.27.0): the link mirror, recall's
 * ordering, erasure leaving nothing behind, about, the dream's caps, and what
 * context hands a session. The unit suite mocks all of it away.
 */

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

const ownerId = randomUUID()
const otherId = randomUUID()
const projectId = randomUUID()
const suffix = String(Date.now()).slice(-6)
const KEY = `ML${suffix}`
const s = (name: string) => `${name}-${suffix}`

const actorFor = (over: Partial<Actor>): Actor => ({
  userId: ownerId,
  actorType: 'agent',
  actorId: 'claude-code · mem@example.test',
  userDisplayName: 'Mem',
  role: 'member',
  rateKey: `mem-${ownerId}`,
  sessionId: null,
  agentName: 'claude-code',
  ...over,
})
const claude = actorFor({})
const codex = actorFor({ actorId: 'codex · mem@example.test', agentName: 'codex' })
const cairn = actorFor({ actorId: 'cairn · mem@example.test', agentName: 'cairn' })
const maintenance = actorFor({ actorId: 'maintenance · mem@example.test', agentName: 'maintenance' })
const eraser = actorFor({ actorId: 'erasure · mem@example.test', agentName: 'erasure' })
const otherPerson = actorFor({ userId: otherId, actorId: 'claude-code · other@example.test' })

const remember = async (actor: Actor, slug: string, title: string, body: string, extra: Parameters<typeof prepareMemory>[1] = {}, projects: string[] = []) => {
  const prepared = await prepareMemory(actor, { title, body, ...extra })
  return createKnowledge(actor, { slug, title, body, labels: [], projects, entities: [] }, prepared.extras)
}

beforeAll(async () => {
  for (const [id, email] of [[ownerId, `mem-${ownerId}@example.test`], [otherId, `mem-${otherId}@example.test`]]) {
    await pool().query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)', [id, email, 'not-used'])
  }
  await pool().query(
    `insert into projects (id, owner_user_id, key, title, task_counter) values ($1,$2,$3,'Memory',1)`,
    [projectId, ownerId, KEY])
  await pool().query(
    `insert into tasks (project_id, number, title, actor_type, actor_id, external_ref)
     values ($1, 1, 'Wire the lead export', 'agent', 'x', 'cos://cairn/lead/L1')`, [projectId])
})

afterAll(async () => {
  await pool().query('delete from knowledge where slug like $1', [`%-${suffix}`])
  await pool().query(`delete from knowledge where slug like 'day-2026-01-0%' or slug like 'dream-2026-01-0%'`)
  await pool().query(`delete from memory_dreams where day between '2026-01-01' and '2026-01-09'`)
  await pool().query('delete from entities where key like $1', [`%${suffix}%`])
  await pool().query('delete from projects where id = $1', [projectId])
  await pool().query('delete from app_users where id = any($1)', [[ownerId, otherId]])
  await pool().end()
})

describe('the link mirror (096)', () => {
  it('keeps [[slug]] and task refs as body links, and picks up an entry written after the body pointing at it', async () => {
    await remember(claude, s('pool-cap'), 'Supavisor pools cap at fifteen', `The cap is per tenant, see [[${s('pool-tenant')}]] and ${KEY}-1.`, {}, [KEY])
    await remember(claude, s('pool-tenant'), 'Supavisor pools are per tenant', 'Each tenant gets its own pool.', {}, [KEY])
    const found = await linksOf(s('pool-cap'))
    expect(found?.links.filter((l) => l.direction === 'out').map((l) => [l.rel, l.target, l.origin]).sort()).toEqual([
      ['relates', `${KEY}-1`, 'body'],
      ['relates', s('pool-tenant'), 'body'],
    ])
  })

  it('drops a body link when the body stops saying it, and keeps a link someone added', async () => {
    await addLink(claude, s('pool-cap'), { rel: 'supports', to: s('pool-tenant') })
    await updateKnowledge(claude, s('pool-cap'), { body: 'No references any more.' })
    const found = await linksOf(s('pool-cap'))
    expect(found?.links.filter((l) => l.direction === 'out').map((l) => [l.rel, l.origin])).toEqual([['supports', 'explicit']])
  })
})

describe('writing a memory', () => {
  it('stores kind, scope and what it is about, and never lists it as global', async () => {
    const row = await remember(claude, s('lead-export'), 'The lead export needs the legacy CSV dialect', 'Their importer rejects RFC 4180 quoting.', {
      kind: 'lesson', about: ['cos://cairn/lead/L1'],
    })
    expect(row).toMatchObject({ kind: 'lesson', state: 'active', about: ['cos://cairn/lead/L1'] })
    const globals = await listKnowledge(ownerId, { project: KEY, limit: 200 })
    expect(globals.map((k) => k.slug)).not.toContain(s('lead-export'))
  })

  it('refuses personal data and record data about a record, writing nothing', async () => {
    await expect(remember(claude, s('bad-1'), 'Write to jane@example.test', 'x', { kind: 'fact', about: ['cos://cairn/lead/L1'] }))
      .rejects.toBeInstanceOf(MemoryRefusal)
    await expect(remember(claude, s('bad-2'), 'The quote is 4 000 € HT', 'x', { kind: 'fact', about: ['cos://cairn/lead/L1'] }))
      .rejects.toThrow(/Affaires/)
    expect(await getKnowledge('', s('bad-1'))).toBeNull()
  })

  it("writes a person's preference only with their own key", async () => {
    await remember(claude, s('pref-headless'), 'Browser checks always run headless', '', { kind: 'preference', people: ['me'] })
    await expect(prepareMemory(claude, { title: 'x', people: [otherId] })).rejects.toThrow(/own key/)
    await remember(cairn, s('pref-cairn'), 'Cal likes long reports', '', { kind: 'preference', people: ['me'] })
    expect((await getKnowledge('', s('pref-cairn')))?.source).toBe('cairn-os')
  })

  it("hands a session the caller's own preferences, never another person's and never Cairn OS's", async () => {
    const mine = await buildContext(claude, { project: KEY })
    expect(mine.preferences.map((p) => p.slug)).toEqual([s('pref-headless')])
    expect(mine.knowledge.map((k) => k.slug)).not.toContain(s('pref-cairn'))
    const theirs = await buildContext(otherPerson, { project: KEY })
    expect(theirs.preferences).toEqual([])
  })
})

describe('recall_memory', () => {
  it('ranks what is about the record above the same words elsewhere, and says why', async () => {
    await remember(claude, s('export-global'), 'Exports need the legacy CSV dialect everywhere', 'Older importers choke on quoting.', { kind: 'fact' })
    const result = await recallMemory(claude, { q: 'legacy CSV dialect export', about: 'cos://cairn/lead/L1', limit: 10 })
    const slugs = result.results.map((r) => r.slug)
    expect(slugs.indexOf(s('lead-export'))).toBeLessThan(slugs.indexOf(s('export-global')))
    expect(result.results[0]?.why[0]).toBe('about cos://cairn/lead/L1')
  })

  it('leaves proposals out unless asked, and follows one hop of links', async () => {
    const result = await recallMemory(claude, { q: 'supavisor pools tenant', limit: 1 })
    expect(result.results[0]?.slug).toBeDefined()
    expect(result.results.some((r) => r.linkedFrom)).toBe(true)
  })
})

describe('about and the graph', () => {
  it('gathers memories and tasks by external ref for one record', async () => {
    const about = await aboutTarget('cos://cairn/lead/L1')
    expect(about.memories.map((m) => m.slug)).toContain(s('lead-export'))
    expect(about.tasks.map((t) => t.ref)).toEqual([`${KEY}-1`])
  })

  it('lists the anchors an entry is about, for its page', async () => {
    await pool().query(`insert into entities (owner_user_id, key, title, kind, ref) values ($1, $2, 'Acme', 'organisation', 'cos://cairn/client/A1')`, [ownerId, `acme-${suffix}`])
    const row = await remember(claude, s('acme-lesson'), 'Acme reviews every deliverable with their CTO', '', { kind: 'lesson', about: [`acme-${suffix}`] })
    expect(await anchorsOf(row!.id)).toEqual([{ key: `acme-${suffix}`, kind: 'organisation', ref: 'cos://cairn/client/A1', title: 'Acme' }])
  })

  it('draws the neighbourhood of an entry', async () => {
    const graph = await memoryGraph(s('pool-cap'), 2)
    expect(graph.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([`k:${s('pool-cap')}`, `k:${s('pool-tenant')}`]))
    expect(graph.edges).toContainEqual({ from: `k:${s('pool-cap')}`, to: `k:${s('pool-tenant')}`, rel: 'supports' })
  })
})

describe('forgetting', () => {
  it('erases an entry and every trace keyed by it', async () => {
    const slug = s('to-forget')
    await remember(claude, slug, 'Temporary fact to forget', 'First body.', { kind: 'fact' })
    await updateKnowledge(claude, slug, { body: 'Second body.' })
    await pool().query(
      `insert into search_events (owner_user_id, actor_id, query, result_count, returned_slugs) values ($1, 'x', 'temporary', 1, $2)`,
      [ownerId, [slug, s('pool-cap')]])
    await pool().query(`insert into knowledge_reads (owner_user_id, actor_id, slug, hit) values ($1, 'x', $2, true)`, [ownerId, slug])
    await expect(forgetKnowledge(codex, slug)).rejects.toThrow(/own key wrote/)
    await forgetKnowledge(claude, slug)

    const left = await pool().query(
      `select (select count(*) from knowledge where slug = $1)
             + (select count(*) from knowledge_reads where slug = $1)
             + (select count(*) from search_events where $1 = any(returned_slugs))
             + (select count(*) from knowledge_revisions r where not exists (select 1 from knowledge k where k.id = r.knowledge_id))
             + (select count(*) from task_activity_events where data->>'slug' = $1) as n`, [slug])
    expect(Number(left.rows[0].n)).toBe(0)
    const kept = await pool().query(`select returned_slugs from search_events where query = 'temporary'`)
    expect(kept.rows[0].returned_slugs).toEqual([s('pool-cap')])
  })

  it('erases by record only under the erasure key, with the anchor, and lists what still mentions it', async () => {
    const uri = 'cos://cairn/lead/L1'
    await pool().query(`insert into entities (owner_user_id, key, title, kind, ref) values ($1, $2, $2, 'lead', $3)`, [ownerId, `lead-${suffix}`, uri])
    await remember(claude, s('mentions-it'), 'A note that names cos://cairn/lead/L1 in its words', 'See cos://cairn/lead/L1.', { kind: 'fact' })
    await expect(forgetAbout(claude, uri)).rejects.toThrow(/erasure key/)
    const result = await forgetAbout(eraser, uri, 'erased in Cairn OS')
    expect(result.erased).toContain(s('lead-export'))
    expect(result.anchor).toBe(`lead-${suffix}`)
    expect(result.mentions.map((m) => m.slug)).toContain(s('mentions-it'))
    expect(await getKnowledge('', s('lead-export'))).toBeNull()
    const logged = await pool().query(`select data from task_activity_events where event = 'memory_forgotten_about' and data->>'uri' = $1`, [uri])
    expect(logged.rows[0].data).toMatchObject({ uri, anchor: true })
  })
})

describe('the dream', () => {
  it('applies only under the maintenance key, once a night, within its caps', async () => {
    const plan = await dreamPlan('2026-01-05')
    await expect(dreamApply(claude, { day: '2026-01-05', stamp: plan.stamp, episodes: [], links: [], proposals: [] }))
      .rejects.toThrow(/maintenance key/)
    await expect(dreamApply(maintenance, {
      day: '2026-01-05', stamp: plan.stamp, episodes: [], proposals: [],
      links: Array.from({ length: 51 }, () => ({ slug: s('pool-cap'), to: s('pool-tenant'), rel: 'relates' as const })),
    })).rejects.toThrow(/caps/)

    const applied = await dreamApply(maintenance, {
      day: '2026-01-05',
      stamp: plan.stamp,
      episodes: [{ project: KEY, body: 'Wired the export; ask ops@example.test for access.', sessions: [], tasks: [`${KEY}-1`] }],
      links: [{ slug: s('export-global'), to: s('pool-cap'), rel: 'relates' }],
      proposals: [
        { op: 'promote', title: s('Cache the importer dialect per tenant'), kind: 'lesson', project: KEY },
        { op: 'contradiction', slug: s('pool-cap'), other: s('pool-tenant'), reason: 'cap versus per tenant' },
        { op: 'supersede', slug: s('export-global'), other: s('pool-tenant'), reason: 'test merge' },
      ],
    })
    expect(applied.applied).toMatchObject({ episodes: 1, links: 1, promote: 1, contradiction: 1, supersede: 1 })
    const episode = await getKnowledge('', `day-2026-01-05-${KEY.toLowerCase()}`)
    expect(episode?.kind).toBe('episode')
    expect(episode?.body).toContain('[contact removed]')
    await expect(dreamApply(maintenance, { day: '2026-01-05', stamp: dreamStamp('2026-01-05', Date.now()), episodes: [], links: [], proposals: [] }))
      .rejects.toThrow(/already dreamed/)
  })

  it('leaves the contradiction to a person, and never lets the dreamer accept', async () => {
    const open = await openProposals()
    const contradiction = open.find((p) => p.op === 'contradiction' && p.slug === s('pool-cap'))!
    const merge = open.find((p) => p.op === 'supersede' && p.slug === s('export-global'))!
    await expect(settleProposal(claude, contradiction.id, 'accepted', { keep: s('pool-tenant') })).rejects.toThrow(/person/)
    await expect(settleProposal(maintenance, merge.id, 'accepted')).rejects.toThrow(/dreamer/)

    await settleProposal(codex, merge.id, 'accepted')
    expect((await getKnowledge('', s('export-global')))?.superseded_by).not.toBeNull()

    const person = actorFor({ actorType: 'human', actorId: 'Mem', agentName: undefined })
    await settleProposal(person, contradiction.id, 'accepted', { keep: s('pool-tenant') })
    expect((await getKnowledge('', s('pool-cap')))?.superseded_by).not.toBeNull()
  })

  it('keeps a promoted lesson out of recall until someone accepts it', async () => {
    const slug = s('cache-the-importer-dialect-per-tenant')
    expect((await getKnowledge('', slug))?.state).toBe('proposed')
    const before = await recallMemory(claude, { q: 'cache importer dialect tenant', limit: 10 })
    expect(before.results.map((r) => r.slug)).not.toContain(slug)
    await settleProposal(codex, slug, 'accepted')
    expect((await getKnowledge('', slug))?.state).toBe('active')
  })
})
