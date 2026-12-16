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
/** The least arc between two nodes on one ring. */
export const MIN_ARC = 34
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
  let inner = 0
  for (const [r, members] of [...byRing.entries()].sort((a, b) => a[0] - b[0])) {
    const sorted = [...members].sort((a, b) => typeRank(a.type) - typeRank(b.type) || a.id.localeCompare(b.id))
    // A crowded ring widens, so its labels have room to sit beside their nodes (CAIRN-463).
    const radius = r === 0 ? 0 : Math.round(Math.max(r * RING_STEP, inner + RING_STEP, (sorted.length * MIN_ARC) / (2 * Math.PI)))
    inner = radius
    sorted.forEach((n, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / sorted.length
      // + 0 turns -0 into 0, so the centre is the same point however it was reached.
      placed.push({ ...n, ring: r, x: Math.round(radius * Math.cos(angle) * 100) / 100 + 0, y: Math.round(radius * Math.sin(angle) * 100) / 100 + 0 })
    })
  }
  const extent = Math.max(RING_STEP, ...placed.map((p) => Math.max(Math.abs(p.x), Math.abs(p.y)))) + 90
  return { placed, extent }
}

/**
 * The labels of the drawing, placed as pure maths (CAIRN-463): every label
 * whole, wrapped onto lines rather than cut with « … », set outward from its
 * node (beside it on the left and right of the ring, above or below it at the
 * top and bottom), and moved clear of the centre's label, of every node and of
 * every label placed before it. A label that finds no free place beside its
 * node is moved outward along its ray and drawn with a leader line.
 */
export const LABEL_WRAP = 26
export const LABEL_CHAR_W = 6.3
export const LABEL_LINE_H = 13
const LABEL_GAP = 4

export type Box = { x0: number; y0: number; x1: number; y1: number }
export type PlacedLabel = {
  id: string
  lines: string[]
  /** The anchor point of the first line's baseline. */
  x: number
  y: number
  anchor: 'start' | 'middle' | 'end'
  box: Box
  /** From the node to a label that had to move away from it. */
  leader?: { x1: number; y1: number; x2: number; y2: number }
}

/** Words onto lines of at most `width` characters; a word longer than a line is split, never dropped. */
export const wrapLabel = (label: string, width = LABEL_WRAP): string[] => {
  const lines: string[] = []
  let line = ''
  for (const raw of label.trim().split(/\s+/).filter(Boolean)) {
    let word = raw
    while (word.length > width) {
      if (line) {
        lines.push(line)
        line = ''
      }
      lines.push(word.slice(0, width))
      word = word.slice(width)
    }
    if (!word) continue
    if (!line) line = word
    else if (line.length + 1 + word.length <= width) line = `${line} ${word}`
    else {
      lines.push(line)
      line = word
    }
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

export const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

type Side = 'right' | 'left' | 'above' | 'below'

const labelAt = (id: string, lines: string[], nx: number, ny: number, r: number, side: Side, dx = 0, dy = 0): PlacedLabel => {
  const w = Math.max(...lines.map((l) => l.length)) * LABEL_CHAR_W
  const h = lines.length * LABEL_LINE_H
  const x = nx + dx
  const y = ny + dy
  let box: Box
  let anchor: PlacedLabel['anchor']
  let ax: number
  if (side === 'right') {
    anchor = 'start'
    ax = x + r + LABEL_GAP
    box = { x0: ax, x1: ax + w, y0: y - h / 2, y1: y + h / 2 }
  } else if (side === 'left') {
    anchor = 'end'
    ax = x - r - LABEL_GAP
    box = { x0: ax - w, x1: ax, y0: y - h / 2, y1: y + h / 2 }
  } else if (side === 'above') {
    anchor = 'middle'
    ax = x
    box = { x0: x - w / 2, x1: x + w / 2, y0: y - r - LABEL_GAP - h, y1: y - r - LABEL_GAP }
  } else {
    anchor = 'middle'
    ax = x
    box = { x0: x - w / 2, x1: x + w / 2, y0: y + r + LABEL_GAP, y1: y + r + LABEL_GAP + h }
  }
  const round = (n: number) => Math.round(n * 100) / 100 + 0
  return {
    id,
    lines,
    anchor,
    x: round(ax),
    // A line's baseline sits about three quarters down its line box.
    y: round(box.y0 + LABEL_LINE_H * 0.77),
    box: { x0: round(box.x0), y0: round(box.y0), x1: round(box.x1), y1: round(box.y1) },
    ...(dx || dy ? { leader: { x1: nx, y1: ny, x2: round(x), y2: round(y) } } : {}),
  }
}

const sidesFor = (x: number, y: number): Side[] => {
  const len = Math.hypot(x, y)
  if (len === 0) return ['below', 'above', 'right', 'left']
  const c = x / len
  const s = y / len
  const first: Side = c > 0.5 ? 'right' : c < -0.5 ? 'left' : s < 0 ? 'above' : 'below'
  const second: Side[] = first === 'right' || first === 'left' ? [s < 0 ? 'above' : 'below', s < 0 ? 'below' : 'above'] : [c >= 0 ? 'right' : 'left', c >= 0 ? 'left' : 'right']
  const opposite: Side = { right: 'left', left: 'right', above: 'below', below: 'above' }[first] as Side
  return [first, ...second, opposite]
}

export const nodeRadius = (id: string, centre: string) => (id === centre ? 11 : 7)

export const placeLabels = (centre: string, placed: readonly Placed[]) => {
  const nodeBoxes = placed.map((p) => {
    const r = nodeRadius(p.id, centre) + 2
    return { id: p.id, box: { x0: p.x - r, y0: p.y - r, x1: p.x + r, y1: p.y + r } }
  })
  const taken: Box[] = []
  const free = (id: string, box: Box) =>
    !taken.some((t) => overlaps(t, box)) && !nodeBoxes.some((n) => n.id !== id && overlaps(n.box, box))
  // The centre's first: everything else keeps clear of it.
  const order = [...placed].sort((a, b) => Number(b.id === centre) - Number(a.id === centre))
  const labels: PlacedLabel[] = []
  for (const p of order) {
    const lines = wrapLabel(p.label)
    const r = nodeRadius(p.id, centre)
    const sides = sidesFor(p.x, p.y)
    let label = sides.map((side) => labelAt(p.id, lines, p.x, p.y, r, side)).find((l) => free(p.id, l.box))
    if (!label) {
      const len = Math.hypot(p.x, p.y) || 1
      const [ux, uy] = p.id === centre ? [0, 1] : [p.x / len, p.y / len]
      for (let k = 1; k <= 60 && !label; k += 1) {
        const step = k * LABEL_LINE_H
        label = sides.map((side) => labelAt(p.id, lines, p.x, p.y, r, side, ux * step, uy * step)).find((l) => free(p.id, l.box))
      }
      label ??= labelAt(p.id, lines, p.x, p.y, r, sides[0] as Side)
    }
    taken.push(label.box)
    labels.push(label)
  }
  const extent = Math.max(0, ...labels.flatMap((l) => [Math.abs(l.box.x0), Math.abs(l.box.x1), Math.abs(l.box.y0), Math.abs(l.box.y1)])) + 12
  return { labels, extent }
}

export const filterKinds = (nodes: readonly AroundNode[], edges: readonly AroundEdge[], kinds: readonly string[], centre: string) => {
  if (kinds.length === 0) return { nodes: [...nodes], edges: [...edges] }
  const keep = new Set(nodes.filter((n) => n.id === centre || n.type !== 'memory' || (n.kind && kinds.includes(n.kind))).map((n) => n.id))
  return {
    nodes: nodes.filter((n) => keep.has(n.id)),
    edges: edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
  }
}
