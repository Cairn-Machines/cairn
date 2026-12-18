import { pool } from '@/lib/db/client'
import { anchorLabel, cairnOsRefUrl } from '@/lib/cairn-os-link'
import { cosKindOf } from '@/schemas/memory'
import { MENTION_HUB } from './linking-health'
import { resolveTarget } from './memory'

/**
 * The neighbourhood of one thing, as nodes and typed edges (0.27.0): memories
 * by kind, anchors by kind, tasks, subjects, projects, sessions and URIs,
 * joined by knowledge_links, scope rows, a memory's source task and session,
 * task dependencies and parents. Breadth-first to a depth of three at most,
 * and bounded, so a hub cannot return the whole store.
 */

export type GraphNodeType = 'memory' | 'anchor' | 'task' | 'subject' | 'project' | 'session' | 'uri'
export type MemoryGraphNode = { id: string; type: GraphNodeType; label: string; kind?: string; state?: string }
/** `weight`: how many times the one names the other, on a `mentions` edge. */
export type MemoryGraphEdge = { from: string; to: string; rel: string; weight?: number }

export const GRAPH_NODE_CAP = 300
/** Sessions drawn per task and per kind of join, most recent first. */
const SESSIONS_PER_TASK = 6
/** Tasks drawn per level through task_anchors, most recently touched first. */
const ANCHOR_TASKS = 200

/** The centre, when it is an anchor (COS-2417): a Cairn OS record is read there, and opened there. */
export type AroundAnchor = {
  key: string
  kind: string
  ref: string | null
  alias: string | null
  label: string
  /** Sessions that name it (session_anchors, a bound project's alone left out), and how many of those are stubs. */
  sessions: number
  stubs: number
  /** Where its label and state are read: Cairn OS for a cos:// record, null for Croft's own. */
  readIn: 'Cairn OS' | null
  /** « Ouvrir dans Cairn OS », or null when no console is configured. */
  openIn: string | null
}

type AnchorFields = { key: string; kind: string; ref: string | null; alias?: string | null; title?: string | null }

/** A Cairn OS record by kind and short ref, never a title; Croft's own anchors as before. */
export const anchorNodeLabel = (r: AnchorFields): string =>
  cosKindOf(r.ref) ? anchorLabel(r) : (r.ref ?? r.title ?? r.key)

type SessionFields = {
  started_at: string | Date | null
  request?: string | null
  stub?: boolean | null
  agent_id?: string | null
  platform_source?: string | null
}

/** A stub has no words to show (its request is null): it reads as who ran it and when. */
export const sessionLabel = (r: SessionFields): string => {
  const day = r.started_at ? new Date(r.started_at).toISOString().slice(0, 10) : null
  if (r.stub) return [r.agent_id ?? r.platform_source, day].filter(Boolean).join(' · ') || 'A session'
  const asked = typeof r.request === 'string' ? r.request.trim().split('\n')[0] : ''
  return asked || (day ? `Session of ${day}` : 'A session')
}

/** Strongest first: the rule a session's edge to an anchor is named by when several hold. */
const ANCHOR_RULES = ['explicit', 'cos-cli', 'task', 'project'] as const
const RULE_REL: Record<string, string> = { explicit: 'about', 'cos-cli': 'acted_on', task: 'via_task', project: 'via_project' }

type Frontier = { memory: Set<string>; task: Set<string>; anchor: Set<string>; subject: Set<string>; uri: Set<string> }

const empty = (): Frontier => ({ memory: new Set(), task: new Set(), anchor: new Set(), subject: new Set(), uri: new Set() })

export const memoryGraph = async (around: string, depth = 1, kinds?: string[]) => {
  const start = await resolveTarget(around)
  const nodes = new Map<string, MemoryGraphNode>()
  const edges = new Map<string, MemoryGraphEdge>()
  // The first node seeded is the one asked about: the centre of the drawing.
  let centre: string | null = null
  const addNode = (node: MemoryGraphNode) => {
    if (!nodes.has(node.id) && nodes.size < GRAPH_NODE_CAP) nodes.set(node.id, node)
    centre ??= node.id
  }
  const addEdge = (from: string, to: string, rel: string, weight?: number) => {
    if (!nodes.has(from) || !nodes.has(to) || from === to) return
    edges.set(`${from}|${rel}|${to}`, { from, to, rel, ...(weight && weight > 1 ? { weight } : {}) })
  }

  let frontier = empty()
  const t = start.target
  if ('knowledgeId' in t) frontier.memory.add(t.knowledgeId)
  else if ('taskId' in t) frontier.task.add(t.taskId)
  else if ('entityId' in t) frontier.anchor.add(t.entityId)
  else if ('subjectId' in t) frontier.subject.add(t.subjectId)
  else frontier.uri.add(t.uri)

  const memoryNode = (r: Record<string, unknown>): MemoryGraphNode =>
    ({ id: `k:${r.slug}`, type: 'memory', label: r.title as string, kind: r.kind as string, state: r.state as string })
  // What the map draws (CAIRN-463): an active entry, never a proposed or an
  // archived one, unless it is the one asked about.
  const asked = new Set<string>()
  const keep = (r: Record<string, unknown>) =>
    (asked.has(r.slug as string) || (r.state ?? 'active') === 'active') && (!kinds || kinds.includes(r.kind as string))

  // Seed the start node itself.
  if (frontier.memory.size) {
    const { rows } = await pool().query('select slug, title, kind, state from knowledge where id = any($1::uuid[])', [[...frontier.memory]])
    rows.forEach((r) => {
      asked.add(r.slug)
      addNode(memoryNode(r))
    })
  }
  if (frontier.task.size) {
    const { rows } = await pool().query(`select p.key || '-' || t.number as ref, t.title from tasks t join projects p on p.id = t.project_id where t.id = any($1::uuid[])`, [[...frontier.task]])
    rows.forEach((r) => addNode({ id: `t:${r.ref}`, type: 'task', label: r.title }))
  }
  let anchor: AroundAnchor | null = null
  if (frontier.anchor.size) {
    const { rows } = await pool().query(
      `select e.id, e.key, e.kind, e.title, e.ref, e.alias, c.sessions, c.stubs
         from entities e
         cross join lateral (
           select count(*)::int as sessions, (count(*) filter (where s.stub))::int as stubs from sessions s
            where s.id in (select sa.session_id from session_anchors sa where sa.entity_id = e.id and sa.rule <> 'project')
         ) c
        where e.id = any($1::uuid[])`,
      [[...frontier.anchor]])
    rows.forEach((r) => addNode({ id: `a:${r.key}`, type: 'anchor', label: anchorNodeLabel(r), kind: r.kind }))
    const r = rows[0]
    if (r) {
      const cos = Boolean(cosKindOf(r.ref))
      anchor = {
        key: r.key, kind: r.kind, ref: r.ref ?? null, alias: r.alias ?? null, label: anchorNodeLabel(r),
        sessions: Number(r.sessions ?? 0), stubs: Number(r.stubs ?? 0),
        readIn: cos ? 'Cairn OS' : null, openIn: cos ? cairnOsRefUrl(r.ref) : null,
      }
    }
  }
  if (frontier.subject.size) {
    const { rows } = await pool().query(`select 'LAB-' || number as ref, title from subjects where id = any($1::uuid[])`, [[...frontier.subject]])
    rows.forEach((r) => addNode({ id: `s:${r.ref}`, type: 'subject', label: r.title }))
  }
  frontier.uri.forEach((u) => addNode({ id: `u:${u}`, type: 'uri', label: u }))

  const seen = { memory: new Set<string>(), task: new Set<string>(), anchor: new Set<string>(), subject: new Set<string>(), uri: new Set<string>() }
  for (let level = 0; level < Math.min(Math.max(depth, 1), 3); level += 1) {
    const next = empty()
    const memIds = [...frontier.memory].filter((id) => !seen.memory.has(id))
    const taskIds = [...frontier.task].filter((id) => !seen.task.has(id))
    const anchorIds = [...frontier.anchor].filter((id) => !seen.anchor.has(id))
    const subjectIds = [...frontier.subject].filter((id) => !seen.subject.has(id))
    const uris = [...frontier.uri].filter((u) => !seen.uri.has(u))
    memIds.forEach((id) => seen.memory.add(id)); taskIds.forEach((id) => seen.task.add(id))
    anchorIds.forEach((id) => seen.anchor.add(id)); subjectIds.forEach((id) => seen.subject.add(id)); uris.forEach((u) => seen.uri.add(u))

    // Links out of and into memories, and links into tasks, anchors, subjects and URIs.
    const { rows: links } = await pool().query(
      `select l.rel, k.id as src_id, k.slug as src_slug, k.title as src_title, k.kind as src_kind, k.state as src_state,
              tk.id as tk_id, tk.slug as tk_slug, tk.title as tk_title, tk.kind as tk_kind, tk.state as tk_state,
              t.id as t_id, p.key || '-' || t.number as t_ref, t.title as t_title,
              e.id as e_id, e.key as e_key, e.kind as e_kind, e.ref as e_ref, e.title as e_title, e.alias as e_alias,
              s.id as s_id, 'LAB-' || s.number as s_ref, s.title as s_title,
              se.id as se_id, se.external_id as se_ext, l.target_uri
         from knowledge_links l
         join knowledge k on k.id = l.knowledge_id
         left join knowledge tk on tk.id = l.target_knowledge_id
         left join tasks t on t.id = l.target_task_id
         left join projects p on p.id = t.project_id
         left join entities e on e.id = l.target_entity_id
         left join subjects s on s.id = l.target_subject_id
         left join sessions se on se.id = l.target_session_id
        where l.knowledge_id = any($1::uuid[]) or l.target_knowledge_id = any($1::uuid[])
           or l.target_task_id = any($2::uuid[]) or l.target_entity_id = any($3::uuid[])
           or l.target_subject_id = any($4::uuid[]) or l.target_uri = any($5::text[])
        limit 2000`,
      [memIds, taskIds, anchorIds, subjectIds, uris])
    for (const r of links) {
      const src = { slug: r.src_slug, title: r.src_title, kind: r.src_kind, state: r.src_state }
      if (!keep(src)) continue
      addNode(memoryNode(src)); next.memory.add(r.src_id)
      let to: string | null = null
      if (r.tk_id) { if (!keep({ slug: r.tk_slug, kind: r.tk_kind, state: r.tk_state })) continue; addNode(memoryNode({ slug: r.tk_slug, title: r.tk_title, kind: r.tk_kind, state: r.tk_state })); to = `k:${r.tk_slug}`; next.memory.add(r.tk_id) }
      else if (r.t_id) { addNode({ id: `t:${r.t_ref}`, type: 'task', label: r.t_title }); to = `t:${r.t_ref}`; next.task.add(r.t_id) }
      else if (r.e_id) { addNode({ id: `a:${r.e_key}`, type: 'anchor', label: anchorNodeLabel({ key: r.e_key, kind: r.e_kind, ref: r.e_ref, alias: r.e_alias, title: r.e_title }), kind: r.e_kind }); to = `a:${r.e_key}`; next.anchor.add(r.e_id) }
      else if (r.s_id) { addNode({ id: `s:${r.s_ref}`, type: 'subject', label: r.s_title }); to = `s:${r.s_ref}`; next.subject.add(r.s_id) }
      else if (r.se_id) { addNode({ id: `se:${r.se_ext ?? r.se_id}`, type: 'session', label: r.se_ext ?? r.se_id }); to = `se:${r.se_ext ?? r.se_id}` }
      else if (r.target_uri) { addNode({ id: `u:${r.target_uri}`, type: 'uri', label: r.target_uri }); to = `u:${r.target_uri}`; next.uri.add(r.target_uri) }
      if (to) addEdge(`k:${r.src_slug}`, to, r.rel)
    }

    // Scope rows and the work a memory was learned on.
    if (memIds.length || anchorIds.length) {
      const { rows: anchored } = await pool().query(
        `select k.id as k_id, k.slug, k.title, k.kind, k.state, e.id as e_id, e.key, e.kind as e_kind, e.ref as e_ref, e.title as e_title, e.alias as e_alias
           from knowledge_entities ke join knowledge k on k.id = ke.knowledge_id join entities e on e.id = ke.entity_id
          where ke.knowledge_id = any($1::uuid[]) or ke.entity_id = any($2::uuid[]) limit 1000`, [memIds, anchorIds])
      for (const r of anchored) {
        if (!keep(r)) continue
        addNode(memoryNode(r)); addNode({ id: `a:${r.key}`, type: 'anchor', label: anchorNodeLabel({ key: r.key, kind: r.e_kind, ref: r.e_ref, alias: r.e_alias, title: r.e_title }), kind: r.e_kind })
        addEdge(`k:${r.slug}`, `a:${r.key}`, 'scoped_to'); next.memory.add(r.k_id); next.anchor.add(r.e_id)
      }
      const { rows: projects } = await pool().query(
        `select k.slug, p.key from knowledge_projects kp join knowledge k on k.id = kp.knowledge_id join projects p on p.id = kp.project_id
          where kp.knowledge_id = any($1::uuid[])
         union
         select k.slug, p.key from project_entities pe join entities e on e.id = pe.entity_id join projects p on p.id = pe.project_id
           cross join lateral (select 'a:' || e.key as slug) k
          where pe.entity_id = any($2::uuid[])`, [memIds, anchorIds])
      for (const r of projects) {
        addNode({ id: `p:${r.key}`, type: 'project', label: r.key })
        addEdge(r.slug.startsWith('a:') ? r.slug : `k:${r.slug}`, `p:${r.key}`, r.slug.startsWith('a:') ? 'groups' : 'scoped_to')
      }
      const { rows: sources } = await pool().query(
        `select k.slug, t.id as t_id, p.key || '-' || t.number as ref, t.title
           from knowledge k join tasks t on t.id = k.source_task_id join projects p on p.id = t.project_id
          where k.id = any($1::uuid[])`, [memIds])
      for (const r of sources) {
        addNode({ id: `t:${r.ref}`, type: 'task', label: r.title }); addEdge(`k:${r.slug}`, `t:${r.ref}`, 'learned_on'); next.task.add(r.t_id)
      }
    }
    if (anchorIds.length) {
      // The tasks about it (task_anchors), walked on like any task.
      const { rows: about } = await pool().query(
        `select e.key, t.id as t_id, p.key || '-' || t.number as ref, t.title
           from task_anchors ta join entities e on e.id = ta.entity_id
           join tasks t on t.id = ta.task_id join projects p on p.id = t.project_id
          where ta.entity_id = any($1::uuid[])
          order by t.updated_at desc nulls last, t.id
          limit $2`, [anchorIds, ANCHOR_TASKS])
      for (const r of about) {
        addNode({ id: `t:${r.ref}`, type: 'task', label: r.title }); addEdge(`t:${r.ref}`, `a:${r.key}`, 'about'); next.task.add(r.t_id)
      }

      // The sessions that name it (session_anchors, NAMING_JOIN in anchors.ts:
      // a bound project's sessions alone do not), most recent first per rule,
      // named by their strongest rule. Leaves, as under a task.
      const { rows: sessions } = await pool().query(
        `with joined as (
           select sa.entity_id, sa.session_id,
                  (array_agg(sa.rule order by array_position($3::text[], sa.rule)))[1] as rule
             from session_anchors sa where sa.entity_id = any($1::uuid[]) group by 1, 2
           having bool_or(sa.rule <> 'project')
         ),
         ranked as (
           select j.*, row_number() over (partition by j.entity_id, j.rule order by s.started_at desc nulls last, s.id) as n
             from joined j join sessions s on s.id = j.session_id
         )
         select e.key, r.rule, s.id, s.external_id, s.started_at, s.request, s.stub, s.agent_id, s.platform_source
           from ranked r join sessions s on s.id = r.session_id join entities e on e.id = r.entity_id
          where r.n <= $2`, [anchorIds, SESSIONS_PER_TASK, [...ANCHOR_RULES]])
      for (const r of sessions) {
        const id = `se:${r.external_id ?? r.id}`
        addNode({ id, type: 'session', label: sessionLabel(r) })
        addEdge(id, `a:${r.key}`, RULE_REL[r.rule] ?? r.rule)
      }
    }
    if (taskIds.length) {
      const { rows: deps } = await pool().query(
        `select a.id as a_id, pa.key || '-' || a.number as a_ref, a.title as a_title,
                b.id as b_id, pb.key || '-' || b.number as b_ref, b.title as b_title, 'blocks' as rel
           from task_deps d join tasks a on a.id = d.blocking_id join projects pa on pa.id = a.project_id
           join tasks b on b.id = d.blocked_id join projects pb on pb.id = b.project_id
          where d.blocking_id = any($1::uuid[]) or d.blocked_id = any($1::uuid[])
         union all
         select c.id, pc.key || '-' || c.number, c.title, par.id, pp.key || '-' || par.number, par.title, 'child_of'
           from tasks c join projects pc on pc.id = c.project_id
           join tasks par on par.id = c.parent_id join projects pp on pp.id = par.project_id
          where c.id = any($1::uuid[]) or c.parent_id = any($1::uuid[])
         union all
         select a.id, pa.key || '-' || a.number, a.title, b.id, pb.key || '-' || b.number, b.title, l.rel
           from task_links l join tasks a on a.id = l.task_id join projects pa on pa.id = a.project_id
           join tasks b on b.id = l.target_task_id join projects pb on pb.id = b.project_id
          where l.task_id = any($1::uuid[]) or l.target_task_id = any($1::uuid[])
          limit 1000`, [taskIds])
      for (const r of deps) {
        addNode({ id: `t:${r.a_ref}`, type: 'task', label: r.a_title }); addNode({ id: `t:${r.b_ref}`, type: 'task', label: r.b_title })
        addEdge(`t:${r.a_ref}`, `t:${r.b_ref}`, r.rel); next.task.add(r.a_id); next.task.add(r.b_id)
      }

      // Where else a task is named (CAIRN-463): the join most tasks have and
      // the drawing never showed. A task naming more than MENTION_HUB others
      // (a supervisor log, a sweep) joins nothing by naming them. Weighted by
      // how many times the one names the other.
      // The hubs are counted once, over the candidate sources only, as the map does.
      const { rows: mentions } = await pool().query(
        `with cand as materialized (
           select source_task_id, target_task_id from task_mentions
            where source_task_id = any($1::uuid[]) or target_task_id = any($1::uuid[])
         ),
         hubs as materialized (
           select x.source_task_id as id from task_mentions x
            where x.source_task_id in (select source_task_id from cand)
            group by 1 having count(distinct x.target_task_id) > $2
         )
         select a.id as a_id, pa.key || '-' || a.number as a_ref, a.title as a_title,
                b.id as b_id, pb.key || '-' || b.number as b_ref, b.title as b_title, count(*)::int as weight
           from cand m
           join tasks a on a.id = m.source_task_id join projects pa on pa.id = a.project_id
           join tasks b on b.id = m.target_task_id join projects pb on pb.id = b.project_id
          where m.source_task_id not in (select id from hubs)
          group by 1, 2, 3, 4, 5, 6
          order by weight desc, a_ref, b_ref
          limit 400`, [taskIds, MENTION_HUB])
      for (const r of mentions) {
        addNode({ id: `t:${r.a_ref}`, type: 'task', label: r.a_title }); addNode({ id: `t:${r.b_ref}`, type: 'task', label: r.b_title })
        addEdge(`t:${r.a_ref}`, `t:${r.b_ref}`, 'mentions', r.weight); next.task.add(r.a_id); next.task.add(r.b_id)
      }

      // The sessions that worked on it, and those whose request or summary
      // named it (session_mentions, 102). Leaves: a session is not expanded.
      const { rows: sessions } = await pool().query(
        `with refs as (
           select t.id, p.key || '-' || t.number as ref from tasks t join projects p on p.id = t.project_id
            where t.id = any($1::uuid[])
         ),
         joined as (
           select r.ref, s.id, s.external_id, s.started_at, s.request, s.stub, s.agent_id, s.platform_source, 'worked_on' as rel from refs r
             join sessions s on s.task_refs @> array[r.ref]
           union
           select r.ref, s.id, s.external_id, s.started_at, s.request, s.stub, s.agent_id, s.platform_source, 'mentions' from refs r
             join session_mentions sm on sm.task_id = r.id join sessions s on s.id = sm.session_id
         )
         select * from (
           select j.*, row_number() over (partition by j.ref, j.rel order by j.started_at desc nulls last, j.id) as n from joined j
         ) x where x.n <= $2`, [taskIds, SESSIONS_PER_TASK])
      for (const r of sessions) {
        const id = `se:${r.external_id ?? r.id}`
        addNode({ id, type: 'session', label: sessionLabel(r) })
        addEdge(id, `t:${r.ref}`, r.rel)
      }
    }
    frontier = next
  }

  const list = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id))
  return {
    around: start.label,
    centre,
    anchor,
    depth: Math.min(Math.max(depth, 1), 3),
    truncated: nodes.size >= GRAPH_NODE_CAP,
    nodes: list,
    edges: [...edges.values()].sort((a, b) => `${a.from}${a.rel}${a.to}`.localeCompare(`${b.from}${b.rel}${b.to}`)),
  }
}
