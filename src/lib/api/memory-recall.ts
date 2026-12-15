import { pool } from '@/lib/db/client'
import type { Actor } from './auth'
import { distinctiveTerms } from './search'
import { resolveTarget, type ResolvedTarget } from './memory'
import { liveProjectKey } from './project-keys'
import {
  byScore,
  expandLinks,
  memoryScore,
  packBudget,
  type Candidate,
  type ScopeTier,
} from '@/lib/memory-rank'

/**
 * recall_memory (0.27.0): a ranked memory pack, each line saying why it was
 * picked. Full text from the database, the rest of the score from
 * memory-rank.ts, then one hop of links. Proposed and archived entries are
 * left out unless asked for, and a cairn-os entry is marked as such: it is
 * returned when asked for, never injected (context.ts).
 */

export type RecallInput = {
  q: string
  about?: string
  kinds?: string[]
  states?: string[]
  project?: string
  budget?: number
  limit: number
}

export type RecallLine = {
  slug: string
  title: string
  body?: string
  kind: string
  state: string
  scope: ScopeTier
  source: string | null
  superseded: boolean
  score: number
  why: string[]
  linkedFrom?: string
}

type ScopeRows = {
  projects: Map<string, string[]>
  entities: Map<string, string[]>
  people: Map<string, string[]>
  agents: Map<string, string[]>
  aboutTargets: Map<string, { uri: string | null; entity: string | null }[]>
}

const scopesOf = async (ids: string[]): Promise<ScopeRows> => {
  const empty: ScopeRows = { projects: new Map(), entities: new Map(), people: new Map(), agents: new Map(), aboutTargets: new Map() }
  if (ids.length === 0) return empty
  const push = <V>(map: Map<string, V[]>, id: string, v: V) => map.set(id, [...(map.get(id) ?? []), v])
  const [p, e, pe, ag, ab] = await Promise.all([
    pool().query('select kp.knowledge_id, pr.key from knowledge_projects kp join projects pr on pr.id = kp.project_id where kp.knowledge_id = any($1::uuid[])', [ids]),
    pool().query('select ke.knowledge_id, en.id from knowledge_entities ke join entities en on en.id = ke.entity_id where ke.knowledge_id = any($1::uuid[])', [ids]),
    pool().query('select knowledge_id, user_id from knowledge_people where knowledge_id = any($1::uuid[])', [ids]),
    pool().query('select knowledge_id, agent_name from knowledge_agents where knowledge_id = any($1::uuid[])', [ids]),
    pool().query(`select knowledge_id, target_uri, target_entity_id from knowledge_links
                    where rel = 'about' and knowledge_id = any($1::uuid[])`, [ids]),
  ])
  for (const r of p.rows) push(empty.projects, r.knowledge_id, r.key as string)
  for (const r of e.rows) push(empty.entities, r.knowledge_id, r.id as string)
  for (const r of pe.rows) push(empty.people, r.knowledge_id, r.user_id as string)
  for (const r of ag.rows) push(empty.agents, r.knowledge_id, r.agent_name as string)
  for (const r of ab.rows) push(empty.aboutTargets, r.knowledge_id, { uri: r.target_uri ?? null, entity: r.target_entity_id ?? null })
  return empty
}

/**
 * The narrowest reason this entry applies to the question, as the tier the
 * score boosts by, and the words that say so.
 */
export const scopeTierOf = (
  id: string,
  scopes: ScopeRows,
  ctx: { about: ResolvedTarget | null; project: string | null; userId: string; agentName?: string },
): { tier: ScopeTier; why: string } => {
  const about = ctx.about
  if (about) {
    const anchorId = about.anchor?.id ?? null
    const hit = (scopes.aboutTargets.get(id) ?? []).some((t) =>
      (about.uri && t.uri === about.uri) || (anchorId && t.entity === anchorId)) ||
      (anchorId !== null && (scopes.entities.get(id) ?? []).includes(anchorId))
    if (hit) return { tier: 'about', why: `about ${about.label}` }
  }
  const projects = scopes.projects.get(id) ?? []
  if (ctx.project && projects.includes(ctx.project)) return { tier: 'project', why: `project ${ctx.project}` }
  if ((scopes.entities.get(id) ?? []).length > 0) return { tier: 'anchor', why: 'anchored' }
  if ((scopes.people.get(id) ?? []).includes(ctx.userId)) return { tier: 'person', why: 'your own' }
  if (ctx.agentName && (scopes.agents.get(id) ?? []).includes(ctx.agentName)) return { tier: 'agent', why: `${ctx.agentName}'s own` }
  if (projects.length > 0) return { tier: 'anchor', why: `project ${projects.join(',')}` }
  if ((scopes.people.get(id) ?? []).length > 0) return { tier: 'person', why: "another person's" }
  if ((scopes.agents.get(id) ?? []).length > 0) return { tier: 'agent', why: "another agent's" }
  if ((scopes.aboutTargets.get(id) ?? []).length > 0) return { tier: 'anchor', why: 'about a record' }
  return { tier: 'instance', why: 'true everywhere here' }
}

const toCandidate = (r: Record<string, unknown>): Candidate => ({
  id: r.id as string,
  slug: r.slug as string,
  title: r.title as string,
  body: (r.body as string) ?? '',
  kind: r.kind as string,
  state: r.state as string,
  source: (r.source as string | null) ?? null,
  rank: Number(r.rank),
  matched: Number(r.matched),
  superseded: Boolean(r.superseded),
  verified_at: r.verified_at ? new Date(r.verified_at as string).toISOString() : null,
  created_at: new Date(r.created_at as string).toISOString(),
  updated_at: new Date(r.updated_at as string).toISOString(),
  last_recalled_at: r.last_recalled_at ? new Date(r.last_recalled_at as string).toISOString() : null,
})

const idsAbout = async (about: ResolvedTarget): Promise<string[]> => {
  const anchorId = about.anchor?.id ?? null
  const { rows } = await pool().query<{ id: string }>(
    `select distinct k.id from knowledge k
      where exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.rel = 'about'
                     and (($1::text is not null and l.target_uri = $1) or ($2::uuid is not null and l.target_entity_id = $2::uuid)
                       or ($3::uuid is not null and l.target_knowledge_id = $3::uuid) or ($4::uuid is not null and l.target_task_id = $4::uuid)))
         or ($2::uuid is not null and exists (select 1 from knowledge_entities ke where ke.knowledge_id = k.id and ke.entity_id = $2::uuid))`,
    [about.uri ?? null, anchorId,
      'knowledgeId' in about.target ? about.target.knowledgeId : null,
      'taskId' in about.target ? about.target.taskId : null],
  )
  return rows.map((r) => r.id)
}

export const recallMemory = async (actor: Actor, input: RecallInput, now = Date.now()) => {
  const about = input.about ? await resolveTarget(input.about) : null
  const project = input.project ? (await liveProjectKey(input.project)).key ?? input.project.toUpperCase() : null
  const terms = distinctiveTerms(input.q)
  // A short query of short words still means something: fall back to its words.
  const words = terms.length > 0 ? terms : input.q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).slice(0, 8)
  const states = input.states && input.states.length > 0 ? input.states : ['active']

  // With only --about, the candidates are what is about it; with a query, the
  // query decides and --about boosts.
  const restrict = about && words.length === 0 ? await idsAbout(about) : null
  if (!about && words.length === 0) return { query: input.q, terms: words, results: [] as RecallLine[], omitted: 0, spent: 0 }

  const { rows } = await pool().query(
    'select * from memory_candidates($1, $2, $3, $4, $5)',
    [words, input.kinds && input.kinds.length > 0 ? input.kinds : null, states, restrict, 200],
  )
  const candidates = rows.map(toCandidate)
  const scopes = await scopesOf(candidates.map((c) => c.id))
  const ctx = { about, project, userId: actor.userId, agentName: actor.agentName }

  const scored = candidates.map((c) => {
    const { tier, why } = scopeTierOf(c.id, scopes, ctx)
    const reasons = [
      why,
      ...(words.length > 0 ? [`matched ${c.matched}/${words.length} terms`] : []),
      ...(c.superseded ? ['superseded'] : []),
      ...(c.source ? [`written by ${c.source}`] : []),
    ]
    return { ...c, scope: tier, score: memoryScore(c, tier, words.length, now), why: reasons }
  }).sort(byScore)

  const top = scored.slice(0, input.limit)

  // One hop from the top five, half the parent's score, saying where it came from.
  const topIds = top.slice(0, 5).map((r) => r.id)
  const linkRows = topIds.length > 0
    ? (await pool().query(
        `select p.slug as parent, k.slug, l.rel from knowledge_links l
           join knowledge p on p.id = l.knowledge_id
           join knowledge k on k.id = l.target_knowledge_id
          where l.knowledge_id = any($1::uuid[]) and k.state = any($2::text[]) and l.rel <> 'contradicts'
         union
         select p.slug, k.slug, l.rel from knowledge_links l
           join knowledge p on p.id = l.target_knowledge_id
           join knowledge k on k.id = l.knowledge_id
          where l.target_knowledge_id = any($1::uuid[]) and k.state = any($2::text[]) and l.rel <> 'contradicts'`,
        [topIds, states])).rows
    : []
  const links = new Map<string, { slug: string; rel: string }[]>()
  for (const r of linkRows) links.set(r.parent, [...(links.get(r.parent) ?? []), { slug: r.slug, rel: r.rel }])
  const hops = expandLinks(top, links).slice(0, Math.max(0, input.limit - top.length) || 3)
  let hopped: RecallLine[] = []
  if (hops.length > 0) {
    const { rows: hopRows } = await pool().query(
      'select slug, title, body, kind, state, source, superseded_by is not null as superseded from knowledge where slug = any($1::text[])',
      [hops.map((h) => h.slug)])
    const bySlug = new Map(hopRows.map((r) => [r.slug as string, r]))
    hopped = hops.flatMap((h) => {
      const r = bySlug.get(h.slug)
      if (!r) return []
      return [{
        slug: h.slug,
        title: r.title as string,
        body: r.body as string,
        kind: r.kind as string,
        state: r.state as string,
        scope: 'instance' as ScopeTier,
        source: (r.source as string | null) ?? null,
        superseded: Boolean(r.superseded),
        score: h.score,
        why: [`linked from ${h.from} (${h.rel})`],
        linkedFrom: h.from,
      }]
    })
  }

  const lines: RecallLine[] = [
    ...top.map((r) => ({
      slug: r.slug, title: r.title, body: r.body, kind: r.kind, state: r.state, scope: r.scope,
      source: r.source, superseded: r.superseded, score: Number(r.score.toFixed(6)), why: r.why,
    })),
    ...hopped.map((h) => ({ ...h, score: Number(h.score.toFixed(6)) })),
  ]

  if (input.budget) {
    const packed = packBudget(lines.map((l) => ({ ...l, body: l.body ?? '' })), input.budget)
    return {
      query: input.q,
      terms: words,
      about: about?.label ?? null,
      results: packed.rows.map(({ bodyIncluded, ...l }) => (bodyIncluded ? l : { ...l, body: undefined })),
      omitted: packed.omitted + Math.max(0, scored.length - top.length),
      spent: packed.spent,
      budget: input.budget,
    }
  }
  return {
    query: input.q,
    terms: words,
    about: about?.label ?? null,
    results: lines.map((l) => ({ ...l, body: undefined })),
    omitted: Math.max(0, scored.length - top.length),
    spent: 0,
  }
}
