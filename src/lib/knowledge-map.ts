import type { GraphJunction, GraphNode, KnowledgeGraph, MissingNode } from '@/lib/api/knowledge-graph'
import { GLOBAL, drain, drainYielding, layoutClusterSteps } from '@/lib/graph-cluster'
import { LINK_KINDS, islandsOver, unionGraph, type Junction, type JunctionEdge, type LinkKind, type TaskEdge, type UnionLink } from '@/lib/knowledge-union'

/**
 * The whole map from what the store holds (CAIRN-463): the union of links,
 * the clustered layout, and the payload the page draws. Pure, so its cost is
 * measured in a unit test at today's size and at ten times it.
 */

/** Most nodes the map draws. Past it, single-entry task satellites go first, then the oldest entries. */
export const MAP_CAP = 12_000

export type MapEntry = Omit<GraphNode, 'degree' | 'island' | 'x' | 'y' | 'h' | 'project' | 'projects' | 'inbound'> & {
  id: string
  projects: string[]
  sourceTaskId?: string | null
  sourceSessionId?: string | null
}

export type MapInputs = {
  entries: MapEntry[]
  links: UnionLink[]
  junctions: ReadonlyMap<string, Junction>
  taskEdges: TaskEdge[]
  junctionEdges?: JunctionEdge[]
  /** A reference to nothing, by the slug it names: who points at it. */
  missing: ReadonlyMap<string, string[]>
  entities: { key: string; title: string }[]
  refs: { references: number; resolved: number; withReferences: number }
}

// `|| 0`: no -0, which JSON writes as 0 and a deep comparison does not.
const round = (v: number) => Math.round(v * 10) / 10 || 0

/**
 * A junction as the page needs it: what the key already says is not said
 * again. A task's ref and project are in its key (`t:COS-12`), so its label is
 * the title alone; only an anchor or a URI carries what Around takes.
 */
const slim = (j: Junction, degree: number, at: { x: number; y: number; h: number }): GraphJunction => {
  const keyed = j.type === 'task' || j.type === 'subject'
  return {
    key: j.key,
    type: j.type,
    label: keyed && j.around && j.label.startsWith(`${j.around} · `) ? j.label.slice(j.around.length + 3) : j.label,
    ...(j.type === 'task' ? {} : { project: j.project }),
    ...(!keyed && j.around ? { around: j.around } : {}),
    ...(j.sessions ? { sessions: j.sessions } : {}),
    degree,
    ...at,
  }
}

/** A junction's ref when its key carries one: `t:COS-12` is COS-12, `s:LAB-3` is LAB-3. */
export const junctionRef = (key: string): string | null =>
  key.startsWith('t:') || key.startsWith('s:') ? key.slice(2) : null

/** The project a junction sits with: a task's is in its key. */
export const junctionProject = (j: Pick<GraphJunction, 'key' | 'type' | 'project'>): string | null =>
  j.type === 'task' ? (j.key.slice(2).replace(/-\d+$/, '') || null) : (j.project ?? null)

/** Where clicking a junction goes: a task opens; anything Around can centre on opens there; a session does not open. */
export const junctionHref = (j: Pick<GraphJunction, 'key' | 'type' | 'around'>): string | null => {
  const ref = junctionRef(j.key)
  if (j.type === 'task' && ref) {
    const cut = ref.lastIndexOf('-')
    return `/projects/${encodeURIComponent(ref.slice(0, cut))}/tasks/${ref.slice(cut + 1)}`
  }
  const around = ref ?? j.around
  return around ? `/knowledge/graph?around=${encodeURIComponent(around)}` : null
}

/** What the hover card calls a junction. */
export const junctionTitle = (j: Pick<GraphJunction, 'key' | 'label'>): string => {
  const ref = junctionRef(j.key)
  return ref ? `${ref} · ${j.label}` : j.label
}

/**
 * The graph as it travels to the browser: edges as index triples into
 * [...nodes, ...junctions] instead of two slugs and a word each. At today's
 * corpus that is a million characters fewer.
 */
export type PackedGraph = Omit<KnowledgeGraph, 'edges'> & { links: number[] }

export const packGraph = (graph: KnowledgeGraph): PackedGraph => {
  const { edges, ...rest } = graph
  const index = new Map<string, number>()
  graph.nodes.forEach((n, i) => index.set(n.slug, i))
  ;(graph.junctions ?? []).forEach((j, i) => index.set(j.key, graph.nodes.length + i))
  const links: number[] = []
  for (const e of edges) {
    const a = index.get(e.source)
    const b = index.get(e.target)
    if (a === undefined || b === undefined) continue
    links.push(a, b, LINK_KINDS.indexOf(e.kind ?? 'reference'))
  }
  return { ...rest, links }
}

export const unpackGraph = (packed: PackedGraph): KnowledgeGraph => {
  const { links, ...rest } = packed
  const keys = [...packed.nodes.map((n) => n.slug), ...(packed.junctions ?? []).map((j) => j.key)]
  const edges: KnowledgeGraph['edges'] = []
  for (let i = 0; i + 2 < links.length; i += 3) {
    const source = keys[links[i] as number]
    const target = keys[links[i + 1] as number]
    if (source === undefined || target === undefined) continue
    edges.push({ source, target, kind: LINK_KINDS[links[i + 2] as number] ?? 'reference' })
  }
  return { ...rest, edges }
}

export const assembleMap = (inputs: MapInputs, cap = MAP_CAP): KnowledgeGraph => drain(assembleMapSteps(inputs, cap))

/** The same, handing the event loop back between layout iterations: what the server builds with. */
export const assembleMapYielding = (inputs: MapInputs, cap = MAP_CAP): Promise<KnowledgeGraph> =>
  drainYielding(assembleMapSteps(inputs, cap))

export function* assembleMapSteps(inputs: MapInputs, cap: number): Generator<void, KnowledgeGraph> {
  const all = [...inputs.entries].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
  let entries = all
  let union = unionGraph({ entries, links: inputs.links, junctions: inputs.junctions, taskEdges: inputs.taskEdges, junctionEdges: inputs.junctionEdges })
  let truncated = false

  if (entries.length + union.junctions.length > cap) {
    truncated = true
    if (entries.length > cap * 0.75) {
      // Bounded whatever the corpus grows to: the most recently written.
      entries = [...all]
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.slug < b.slug ? -1 : 1))
        .slice(0, Math.floor(cap * 0.75))
        .sort((a, b) => (a.slug < b.slug ? -1 : 1))
      union = unionGraph({ entries, links: inputs.links, junctions: inputs.junctions, taskEdges: inputs.taskEdges, junctionEdges: inputs.junctionEdges })
    }
  }

  // Junctions: a task with one entry on it is a satellite; when the map is
  // over its cap those go first, and the entry still counts as joined.
  let junctions = union.junctions
  let edges = union.edges
  if (entries.length + junctions.length > cap) {
    const room = cap - entries.length
    const keep = new Set(
      [...junctions]
        .sort((a, b) => (union.degree.get(b.key) ?? 0) - (union.degree.get(a.key) ?? 0) || (a.key < b.key ? -1 : 1))
        .slice(0, Math.max(0, room))
        .map((j) => j.key),
    )
    junctions = junctions.filter((j) => keep.has(j.key))
    edges = edges.filter((e) => (!e.source.includes(':') || keep.has(e.source)) && (!e.target.includes(':') || keep.has(e.target)))
  }

  const degree = new Map<string, number>()
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1)
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1)
  }
  const joined = new Set(entries.filter((e) => union.degree.has(e.slug)).map((e) => e.slug))
  const inbound = new Map<string, number>()
  const slugById = new Map(entries.map((e) => [e.id, e.slug]))
  for (const l of inputs.links) {
    if (l.to.type !== 'entry' || !slugById.has(l.from)) continue
    const to = slugById.get(l.to.id)
    if (to) inbound.set(to, (inbound.get(to) ?? 0) + 1)
  }

  // Where a junction sits: its own project, or between the projects of what it joins.
  const projectsOf = new Map<string, string[]>(entries.map((e) => [e.slug, [...e.projects].sort()]))
  const neighbourProjects = new Map<string, Map<string, number>>()
  for (const e of edges) {
    for (const [j, other] of [[e.source, e.target], [e.target, e.source]] as const) {
      if (!j.includes(':')) continue
      const tally = neighbourProjects.get(j) ?? new Map<string, number>()
      for (const p of projectsOf.get(other) ?? []) tally.set(p, (tally.get(p) ?? 0) + 1)
      neighbourProjects.set(j, tally)
    }
  }
  for (const j of junctions) {
    if (j.project) {
      projectsOf.set(j.key, [j.project])
      continue
    }
    const top = [...(neighbourProjects.get(j.key) ?? new Map()).entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 2)
      .map(([p]) => p)
      .sort()
    projectsOf.set(j.key, top)
  }

  const keys = [...entries.map((e) => e.slug), ...junctions.map((j) => j.key)].sort()
  const index = new Map(keys.map((k, i) => [k, i]))
  const loose = new Set(entries.filter((e) => !joined.has(e.slug)).map((e) => index.get(e.slug) as number))
  // An entry kept joined only through a satellite the cap dropped is still drawn in its cluster.
  const layout = yield* layoutClusterSteps(
    keys.map((key) => ({ key, groups: projectsOf.get(key) ?? [] })),
    edges.map((e) => ({ a: index.get(e.source) as number, b: index.get(e.target) as number })),
    loose,
  )
  const at = (key: string) => {
    const i = index.get(key) as number
    return { x: round(layout.pos[i * 3] as number), h: round(layout.pos[i * 3 + 1] as number), y: round(layout.pos[i * 3 + 2] as number) }
  }

  const { sizes: islands, of: islandOf } = islandsOver(keys, edges, (id) => !id.includes(':'))

  const toNode = (e: MapEntry): GraphNode => {
    const { id: _id, projects, sourceTaskId: _t, sourceSessionId: _s, ...rest } = e
    const sorted = [...projects].sort()
    return {
      ...rest,
      project: sorted[0] ?? null,
      ...(sorted.length > 1 ? { projects: sorted } : {}),
      degree: degree.get(e.slug) ?? 0,
      inbound: inbound.get(e.slug) ?? 0,
      island: islandOf.get(e.slug) ?? -1,
      ...at(e.slug),
    }
  }
  const nodes = [
    ...entries.filter((e) => joined.has(e.slug)).map(toNode),
    ...entries.filter((e) => !joined.has(e.slug)).map(toNode),
  ]
  const isolatedFrom = joined.size

  const missing: MissingNode[] = [...inputs.missing.entries()]
    .map(([slug, from]) => ({ slug, from: [...new Set(from)].filter((f) => index.has(f)).sort() }))
    .filter((m) => m.from.length > 0)
    .sort((a, b) => b.from.length - a.from.length || (a.slug < b.slug ? -1 : 1))
    .map((m, i) => {
      const p = at(m.from[0] as string)
      const out = Math.hypot(p.x, p.y) || 1
      const turn = (i * 2.399) % (Math.PI * 2)
      return {
        ...m,
        x: round(p.x + (p.x / out) * 7 + Math.cos(turn) * 2.5),
        y: round(p.y + (p.y / out) * 7 + Math.sin(turn) * 2.5),
        h: round(p.h + 2),
      }
    })

  const entryCount = new Map<string, number>()
  for (const e of entries) {
    for (const p of e.projects.length > 0 ? e.projects : [GLOBAL]) entryCount.set(p, (entryCount.get(p) ?? 0) + 1)
  }

  const kinds = Object.fromEntries(LINK_KINDS.map((k) => [k, 0])) as Record<LinkKind, number>
  for (const e of edges) kinds[e.kind] += 1

  const xs = [...nodes.map((n) => n.x), ...missing.map((m) => m.x)]
  const ys = [...nodes.map((n) => n.y), ...missing.map((m) => m.y)]
  const width = xs.length ? round(Math.max(...xs) - Math.min(...xs)) : 0
  const height = ys.length ? round(Math.max(...ys) - Math.min(...ys)) : 0

  return {
    nodes,
    junctions: junctions.map((j) => slim(j, degree.get(j.key) ?? 0, at(j.key))),
    entities: inputs.entities,
    edges,
    missing,
    islands,
    hubs: layout.hubs.filter((h) => (entryCount.get(h.key) ?? 0) > 0).map((h) => ({
      key: h.key,
      label: h.key === GLOBAL ? 'Global' : h.key,
      // Entries, which is what a reader counts; tasks only move the hub.
      count: entryCount.get(h.key) ?? 0,
      x: round(h.x),
      y: round(h.z),
      h: round(h.y),
    })),
    radius: round(layout.radius),
    shell: round(layout.shell),
    width,
    height,
    isolatedFrom,
    stats: {
      entries: inputs.entries.length,
      shown: entries.length,
      truncated,
      withReferences: inputs.refs.withReferences,
      references: inputs.refs.references,
      resolved: inputs.refs.resolved,
      dangling: [...inputs.missing.values()].reduce((t, f) => t + f.length, 0),
      isolated: entries.length - joined.size,
      islands: islands.length,
      kinds,
    },
  }
}

/**
 * The junctions as nodes, for a renderer that draws both the same way: titled
 * with their ref, in their project's colour, and marked so they are sized,
 * coloured and opened as what they are.
 */
export const junctionNodes = (graph: Pick<KnowledgeGraph, 'junctions'>): GraphNode[] =>
  (graph.junctions ?? []).map((j) => ({
    slug: j.key,
    title: junctionTitle(j),
    project: junctionProject(j),
    entity: null,
    degree: j.degree,
    island: -2,
    x: j.x,
    y: j.y,
    h: j.h,
    junction: j.type,
  }))
