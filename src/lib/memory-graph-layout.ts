/**
 * The neighbourhood drawing of /knowledge/graph?around= (0.27.0), as pure
 * maths: the same nodes and edges always land in the same places, so the
 * picture can be asserted in a unit test rather than in a browser.
 *
 * Rings by breadth-first distance from the centre; on each ring, nodes sorted
 * by type then id and spread evenly, the first at twelve o'clock.
 */

export type AroundNode = { id: string; type: string; label: string; kind?: string | null }
export type AroundEdge = { from: string; to: string; rel: string; weight?: number }

/**
 * How heavy a join is drawn: a parent, a dependency or a follow-up is
 * structure; a mention is lighter, and heavier the more often it is made
 * (CAIRN-463). Capped, so one chatty pair cannot dominate the picture.
 */
export const edgeWidth = (e: Pick<AroundEdge, 'rel' | 'weight'>) =>
  e.rel === 'mentions' || e.rel === 'worked_on'
    ? Math.round((0.8 + 0.5 * Math.log2(1 + Math.min(e.weight ?? 1, 15))) * 100) / 100
    : 1.6
export type Placed = AroundNode & { x: number; y: number; ring: number }

export const RING_STEP = 150
export const ORDER = ['memory', 'anchor', 'task', 'subject', 'project', 'session', 'uri', 'person'] as const

const typeRank = (type: string) => {
  const at = (ORDER as readonly string[]).indexOf(type)
  return at === -1 ? ORDER.length : at
}

export const ringsFrom = (centre: string, nodes: readonly AroundNode[], edges: readonly AroundEdge[]) => {
  const ids = new Set(nodes.map((n) => n.id))
  const next = new Map<string, string[]>()
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) continue
    next.set(e.from, [...(next.get(e.from) ?? []), e.to])
    next.set(e.to, [...(next.get(e.to) ?? []), e.from])
  }
  const ring = new Map<string, number>([[centre, 0]])
  let frontier = [centre]
  while (frontier.length > 0) {
    const after: string[] = []
    for (const id of frontier) {
      for (const n of [...(next.get(id) ?? [])].sort()) {
        if (ring.has(n)) continue
        ring.set(n, ring.get(id)! + 1)
        after.push(n)
      }
    }
    frontier = after
  }
  // A node the edges do not reach still shows, on the outermost ring.
  const outer = Math.max(0, ...ring.values()) + 1
  for (const n of nodes) if (!ring.has(n.id)) ring.set(n.id, outer)
  return ring
}

export const layoutAround = (centre: string, nodes: readonly AroundNode[], edges: readonly AroundEdge[]) => {
  const ring = ringsFrom(centre, nodes, edges)
  const byRing = new Map<number, AroundNode[]>()
  for (const n of nodes) {
    const r = ring.get(n.id)!
    byRing.set(r, [...(byRing.get(r) ?? []), n])
  }
  const placed: Placed[] = []
  for (const [r, members] of [...byRing.entries()].sort((a, b) => a[0] - b[0])) {
    const sorted = [...members].sort((a, b) => typeRank(a.type) - typeRank(b.type) || a.id.localeCompare(b.id))
    sorted.forEach((n, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / sorted.length
      const radius = r * RING_STEP
      // + 0 turns -0 into 0, so the centre is the same point however it was reached.
      placed.push({ ...n, ring: r, x: Math.round(radius * Math.cos(angle) * 100) / 100 + 0, y: Math.round(radius * Math.sin(angle) * 100) / 100 + 0 })
    })
  }
  const extent = Math.max(RING_STEP, ...placed.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y)))) + 90
  return { placed, extent }
}

export const filterKinds = (nodes: readonly AroundNode[], edges: readonly AroundEdge[], kinds: readonly string[], centre: string) => {
  if (kinds.length === 0) return { nodes: [...nodes], edges: [...edges] }
  const keep = new Set(nodes.filter((n) => n.id === centre || n.type !== 'memory' || (n.kind && kinds.includes(n.kind))).map((n) => n.id))
  return {
    nodes: nodes.filter((n) => keep.has(n.id)),
    edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  }
}
