import { anchorSessions, type AnchorSessions } from './anchors'
import { aboutTarget, type AboutResult } from './memory'
import { CAIRN_OS_SOURCE, memorySourceOf } from './memory-access'
import { distinctiveTerms } from './search'
import type { Actor } from './auth'
import { ANCHOR_KNOWLEDGE_MAX, aliasPattern, commonTerms, rankBound, type BoundCandidate } from '@/lib/anchor-knowledge-rank'
import { anchorLabel, cairnOsRefUrl } from '@/lib/cairn-os-link'
import { pool } from '@/lib/db/client'

type DirectMemory = AboutResult['memories'][number]

/** An entry of a project bound to the record, ranked for it: why it was picked, and under which of its projects. */
export type ProjectMemory = Omit<DirectMemory, 'via'> & { via: 'project'; projects: string[]; score: number; why: string[] }

export type AnchorAbout = Omit<AboutResult, 'anchor' | 'memories'> & {
  anchor: (NonNullable<AboutResult['anchor']> & { label: string }) | null
  /** What is about the record itself first, then its bound projects' knowledge, ranked for it and capped. */
  memories: (DirectMemory | ProjectMemory)[]
  /** The projects bound to it, how many of their entries apply to it, and how many are shown. */
  knowledge: { projects: string[]; total: number; shown: number }
  /** « Ouvrir dans Cairn OS »: the console resolves the address through the reader's own gates. */
  openIn: string | null
  sessions: AnchorSessions
  mayResolveRecords: boolean
}

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null)

/**
 * The live, shared knowledge of the projects bound to an anchor: not a
 * person's or an agent's own, not scoped to or about another record, not
 * what Cairn OS wrote here. The rest of the ranking is the pure part
 * (anchor-knowledge-rank.ts).
 */
const BOUND_KNOWLEDGE = `
  with bound as (select project_id from project_entities where entity_id = $1),
  anchored_tasks as (
    select task_id from task_anchors where entity_id = $1
    union
    select t.id from tasks t where $2::text is not null and t.external_ref = $2
  ),
  named_sessions as (select session_id from session_anchors where entity_id = $1 and rule <> 'project')
  select k.id, k.slug, k.title, k.kind, k.state, k.source, k.verified_at, k.created_at, k.updated_at, rs.last_recalled_at,
         (select count(*) from knowledge_projects x where x.knowledge_id = k.id)::int as projects,
         array(select p.key from knowledge_projects x join projects p on p.id = x.project_id
                where x.knowledge_id = k.id and x.project_id in (select project_id from bound) order by p.key) as bound,
         (($2::text is not null and strpos(k.title || ' ' || k.body, $2) > 0)
           or ($4::text is not null and strpos(k.title || ' ' || k.body, $4) > 0)
           or ($3::text is not null and (k.title || ' ' || k.body) ~ $3)) as names,
         coalesce(k.source_task_id in (select task_id from anchored_tasks)
           or exists (select 1 from knowledge_links l where l.knowledge_id = k.id
                        and l.target_task_id in (select task_id from anchored_tasks)), false) as on_task,
         coalesce(k.source_session_id in (select session_id from named_sessions), false) as from_session,
         (count(*) over ())::int as total
    from knowledge k
    left join knowledge_recall_state rs on rs.knowledge_id = k.id
   where exists (select 1 from knowledge_projects kp where kp.knowledge_id = k.id and kp.project_id in (select project_id from bound))
     and k.state = 'active' and k.superseded_by is null
     and (k.expires_at is null or k.expires_at > now())
     and k.source is distinct from 'cairn-os'
     and not exists (select 1 from knowledge_people x where x.knowledge_id = k.id)
     and not exists (select 1 from knowledge_agents x where x.knowledge_id = k.id)
     and not exists (select 1 from knowledge_entities x where x.knowledge_id = k.id)
     and not exists (select 1 from knowledge_links x where x.knowledge_id = k.id and x.rel = 'about'
                      and (x.target_entity_id is not null or x.target_uri is not null))
   order by k.updated_at desc
   limit 1000`

/** The texts Croft ties to the record: its tasks' titles and the requests of the sessions that name it, newest first. */
const RECORD_TEXTS = `
  (select t.title as text from task_anchors ta join tasks t on t.id = ta.task_id
    where ta.entity_id = $1 order by t.updated_at desc limit 50)
  union all
  (select s.request from session_anchors sa join sessions s on s.id = sa.session_id
    where sa.entity_id = $1 and sa.rule <> 'project' and not s.stub and s.request is not null
    group by s.id order by max(coalesce(s.ended_at, s.updated_at)) desc limit 50)`

const boundKnowledge = async (
  anchor: { id: string; ref: string | null; alias: string | null },
  direct: ReadonlySet<string>,
  now = Date.now(),
): Promise<{ results: ProjectMemory[]; total: number }> => {
  const id = anchor.ref?.split('/').pop() ?? ''
  const { rows } = await pool().query(BOUND_KNOWLEDGE, [anchor.id, anchor.ref, aliasPattern(anchor.alias), id.length >= 8 ? id : null])
  const total = Number(rows[0]?.total ?? 0)
  const candidates = rows.filter((r) => !direct.has(r.slug as string))
  if (candidates.length === 0) return { results: [], total }
  const texts = await pool().query<{ text: string }>(RECORD_TEXTS, [anchor.id])
  const terms = commonTerms(texts.rows.map((r) => distinctiveTerms(r.text ?? '')))
  const text = new Map<string, { rank: number; matched: number }>()
  if (terms.length > 0) {
    const hits = await pool().query(
      'select id, rank, matched from memory_candidates($1, null::text[], $2, $3, $4)',
      [terms, ['active'], candidates.map((r) => r.id as string), candidates.length])
    for (const h of hits.rows) text.set(h.id as string, { rank: Number(h.rank), matched: Number(h.matched) })
  }
  const ranked = rankBound(candidates.map((r): BoundCandidate => ({
    slug: r.slug as string,
    title: r.title as string,
    kind: r.kind as string,
    state: r.state as string,
    source: (r.source as string | null) ?? null,
    verified_at: iso(r.verified_at),
    created_at: iso(r.created_at) ?? new Date(now).toISOString(),
    updated_at: iso(r.updated_at) ?? new Date(now).toISOString(),
    last_recalled_at: iso(r.last_recalled_at),
    projects: Number(r.projects ?? 0),
    bound: (r.bound as string[]) ?? [],
    names: Boolean(r.names),
    onTask: Boolean(r.on_task),
    fromSession: Boolean(r.from_session),
    rank: text.get(r.id as string)?.rank ?? 0,
    matched: text.get(r.id as string)?.matched ?? 0,
  })), terms.length, now, anchor.alias ?? 'its address', ANCHOR_KNOWLEDGE_MAX)
  return {
    total,
    results: ranked.map((r) => ({
      slug: r.slug, title: r.title, kind: r.kind, state: r.state, source: r.source,
      via: 'project' as const, projects: r.bound, score: Number(r.score.toFixed(6)), why: r.why,
    })),
  }
}

/**
 * What Croft holds on a record (COS-2417): its memories, tasks and subjects,
 * the knowledge of the projects bound to it, ranked for it, and the sessions
 * that name it (a stub's words are in Cairn OS). No label: the anchor reads
 * as its kind and short ref, and the record itself is one link away.
 */
export const anchorAbout = async (actor: Actor, raw: string): Promise<AnchorAbout> => {
  // A Cairn OS key reads for everyone who governs: only what is shared, never its owner's own.
  const about = await aboutTarget(raw, memorySourceOf(actor) === CAIRN_OS_SOURCE ? null : { userId: actor.userId, agentName: actor.agentName ?? null })
  const uri = about.anchor?.ref ?? (raw.includes('://') ? about.target : null)
  let sessions: AnchorSessions = { count: 0, stubs: 0, leftOut: 0, results: [] }
  let bound: { results: ProjectMemory[]; total: number } = { results: [], total: 0 }
  if (about.anchor) {
    const { rows } = about.anchor.ref
      ? await pool().query<{ id: string }>('select id from entities where ref = $1', [about.anchor.ref])
      : await pool().query<{ id: string }>('select id from entities where key = $1 order by created_at limit 1', [about.anchor.key])
    const entity = rows[0]
    if (entity) {
      const direct = new Set(about.memories.map((m) => m.slug))
      const [named, knowledge] = await Promise.all([
        anchorSessions(entity.id),
        about.anchor.projects.length > 0
          ? boundKnowledge({ id: entity.id, ref: about.anchor.ref, alias: about.anchor.alias }, direct)
          : Promise.resolve(bound),
      ])
      sessions = named
      bound = knowledge
    }
  }
  return {
    ...about,
    anchor: about.anchor ? { ...about.anchor, label: anchorLabel(about.anchor) } : null,
    memories: [...about.memories, ...bound.results],
    knowledge: { projects: about.anchor?.projects ?? [], total: bound.total, shown: bound.results.length },
    openIn: cairnOsRefUrl(uri),
    sessions,
    mayResolveRecords: memorySourceOf(actor) === CAIRN_OS_SOURCE,
  }
}
