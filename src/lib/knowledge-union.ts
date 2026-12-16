import { LINK_KINDS, linkSource, type LinkKind } from '@/lib/link-sources'

export { KIND_LABEL, LINK_KINDS, type LinkKind } from '@/lib/link-sources'

/**
 * Everything an entry is joined to, as one graph (CAIRN-463).
 *
 * The map used to draw only `[[slug]]` references parsed from prose, so 84%
 * of the corpus floated loose while most of it was joined all along: to the
 * task it was learned on, to the tasks its body names, through the tasks that
 * name each other. This is the union of every link the store holds, each with
 * its kind, deduplicated to one edge per pair, and nothing the caller cannot
 * read: an edge is drawn only between two things that are themselves on the
 * map.
 *
 * Pure, so the rules are asserted in a unit test rather than in a browser.
 */

/** When two things are joined twice, the edge drawn is the most deliberate one. */
const RANK = new Map<LinkKind, number>(LINK_KINDS.map((k, i) => [k, i]))

export type JunctionType = 'task' | 'subject' | 'anchor' | 'session' | 'uri'

/** A thing that is not an entry but joins entries: a task, a subject, an anchor, a session, a URI. */
export type Junction = {
  /** `t:COS-12`, `s:LAB-3`, `a:<key>`, `se:<id>`, `u:<uri>`: never a slug, which has no colon. */
  key: string
  type: JunctionType
  label: string
  /** The project it sits with on the map, when it has one. */
  project: string | null
  /** What the Around view takes to centre on it; absent when it cannot (a session). */
  around?: string
  /** Drawn even when no entry on the map links to it: an anchor a session, task or project joins (COS-2417). */
  pinned?: boolean
  /** An anchor's sessions, folded into one count rather than drawn one by one (COS-2417). */
  sessions?: number
}

export type UnionEntry = {
  id: string
  slug: string
  projects: string[]
  sourceTaskId?: string | null
  sourceSessionId?: string | null
}

/** One knowledge_links row, its target resolved to a database id and a type. */
export type UnionLink = {
  from: string
  to: { type: 'entry' | JunctionType; id: string }
  origin: string
  rule?: string | null
}

/** Task to task: parent, blocks, or one naming the other. */
export type TaskEdge = { a: string; b: string }

/** Junction to junction by `type:id` (an anchor's task), drawn only when both ends are. */
export type JunctionEdge = { a: string; b: string; kind: LinkKind }

export type UnionEdge = { source: string; target: string; kind: LinkKind }

export type UnionInput = {
  /** Only what the caller may read: active, current entries. */
  entries: UnionEntry[]
  links: UnionLink[]
  /** Junctions that exist, by `type:id` of their database row. */
  junctions: ReadonlyMap<string, Junction>
  taskEdges?: TaskEdge[]
  junctionEdges?: JunctionEdge[]
}

export type Union = {
  edges: UnionEdge[]
  /** Only the junctions something on the map is joined to, sorted by key. */
  junctions: Junction[]
  degree: Map<string, number>
  /** Entries joined to nothing at all. */
  loose: string[]
}

/** Which kind a stored link is, from who made it and by which rule. */
export const kindOf = (link: Pick<UnionLink, 'origin' | 'rule'> & { to: { type: string } }): LinkKind => {
  if (link.origin === 'dream') return 'dream'
  if (link.to.type === 'anchor' || link.to.type === 'uri') return 'anchor'
  if (link.origin === 'explicit') return 'link'
  if (link.rule) return linkSource(link.rule).kind
  return link.to.type === 'entry' ? 'reference' : 'mention'
}

export const unionGraph = ({ entries, links, junctions, taskEdges = [], junctionEdges = [] }: UnionInput): Union => {
  const slugOf = new Map(entries.map((e) => [e.id, e.slug]))
  const best = new Map<string, UnionEdge>()
  const used = new Map<string, Junction>()

  const add = (source: string, target: string, kind: LinkKind) => {
    if (source === target) return
    const [a, b] = source < target ? [source, target] : [target, source]
    const pair = `${a}|${b}`
    const held = best.get(pair)
    if (!held || (RANK.get(kind) as number) < (RANK.get(held.kind) as number)) best.set(pair, { source: a, target: b, kind })
  }
  const junctionKey = (type: JunctionType, id: string): string | null => {
    const j = junctions.get(`${type}:${id}`)
    if (!j) return null
    used.set(j.key, j)
    return j.key
  }

  for (const link of links) {
    const from = slugOf.get(link.from)
    if (!from) continue
    const target = link.to.type === 'entry' ? slugOf.get(link.to.id) : junctionKey(link.to.type, link.to.id)
    if (!target) continue
    add(from, target, kindOf(link))
  }
  for (const e of entries) {
    if (e.sourceTaskId) {
      const t = junctionKey('task', e.sourceTaskId)
      if (t) add(e.slug, t, 'learned')
    }
    if (e.sourceSessionId) {
      const s = junctionKey('session', e.sourceSessionId)
      if (s) add(e.slug, s, 'learned')
    }
  }
  // Only between tasks already on the map: a task joined to no entry is not
  // drawn, so the work graph is followed one step, never walked whole.
  const drawnTask = (id: string) => {
    const j = junctions.get(`task:${id}`)
    return j && used.has(j.key) ? j.key : null
  }
  for (const { a, b } of taskEdges) {
    const x = drawnTask(a)
    const y = drawnTask(b)
    if (x && y) add(x, y, 'work')
  }
  for (const j of junctions.values()) if (j.pinned) used.set(j.key, j)
  const drawn = (ref: string) => {
    const j = junctions.get(ref)
    return j && used.has(j.key) ? j.key : null
  }
  for (const { a, b, kind } of junctionEdges) {
    const x = drawn(a)
    const y = drawn(b)
    if (x && y) add(x, y, kind)
  }

  const edges = [...best.values()].sort((p, q) =>
    p.source < q.source ? -1 : p.source > q.source ? 1 : p.target < q.target ? -1 : p.target > q.target ? 1 : 0,
  )
  const degree = new Map<string, number>()
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1)
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1)
  }
  return {
    edges,
    junctions: [...used.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
    degree,
    loose: entries.filter((e) => !degree.has(e.slug)).map((e) => e.slug).sort(),
  }
}

/** Connected groups over any edges, largest first; each id's group index, -1 when alone. */
export const islandsOver = (
  ids: readonly string[],
  edges: readonly { source: string; target: string }[],
  counts: (id: string) => boolean = () => true,
): { sizes: number[]; of: Map<string, number> } => {
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r) as string
    let c = x
    while (parent.get(c) !== r) {
      const next = parent.get(c) as string
      parent.set(c, r)
      c = next
    }
    return r
  }
  for (const e of edges) {
    if (!parent.has(e.source)) parent.set(e.source, e.source)
    if (!parent.has(e.target)) parent.set(e.target, e.target)
    const a = find(e.source)
    const b = find(e.target)
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b)
  }
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    if (!parent.has(id)) continue
    const root = find(id)
    const list = groups.get(root)
    if (list) list.push(id)
    else groups.set(root, [id])
  }
  const ordered = [...groups.values()]
    .map((members) => members.filter(counts))
    .filter((members) => members.length > 0)
    .sort((a, b) => b.length - a.length || ((a[0] as string) < (b[0] as string) ? -1 : 1))
  const of = new Map<string, number>()
  ordered.forEach((members, i) => members.forEach((id) => of.set(id, i)))
  return { sizes: ordered.map((m) => m.length), of }
}
