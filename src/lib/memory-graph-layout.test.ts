import { describe, expect, it } from 'vitest'
import { edgeWidth, filterKinds, layoutAround, overlaps, placeLabels, ringsFrom, RING_STEP, wrapLabel } from './memory-graph-layout'

const nodes = [
  { id: 'k:centre', type: 'memory', label: 'Centre', kind: 'fact' },
  { id: 'k:pref', type: 'memory', label: 'A preference', kind: 'preference' },
  { id: 't:CAI-1', type: 'task', label: 'A task' },
  { id: 'a:acme', type: 'anchor', label: 'acme' },
  { id: 'k:far', type: 'memory', label: 'Two hops', kind: 'lesson' },
  { id: 'u:gh://o/r/issue/1', type: 'uri', label: 'gh://o/r/issue/1' },
]
const edges = [
  { from: 'k:centre', to: 'k:pref', rel: 'relates' },
  { from: 'k:centre', to: 't:CAI-1', rel: 'learned_on' },
  { from: 'a:acme', to: 'k:centre', rel: 'scope' },
  { from: 't:CAI-1', to: 'k:far', rel: 'relates' },
]

describe('the neighbourhood layout', () => {
  it('rings nodes by distance, and puts the unreachable on the outermost ring', () => {
    expect(Object.fromEntries(ringsFrom('k:centre', nodes, edges))).toEqual({
      'k:centre': 0, 'k:pref': 1, 't:CAI-1': 1, 'a:acme': 1, 'k:far': 2, 'u:gh://o/r/issue/1': 3,
    })
  })

  it('places the centre at the origin and the first of each ring at twelve o\'clock, by type then id', () => {
    const { placed } = layoutAround('k:centre', nodes, edges)
    const at = Object.fromEntries(placed.map((p) => [p.id, [p.x, p.y]]))
    expect(at['k:centre']).toEqual([0, 0])
    expect(at['k:pref']).toEqual([0, -RING_STEP])
    expect(Math.hypot(...(at['t:CAI-1'] as [number, number]))).toBeCloseTo(RING_STEP, 1)
    expect(Math.hypot(...(at['k:far'] as [number, number]))).toBeCloseTo(2 * RING_STEP, 1)
  })

  it('draws the same picture whatever order the nodes arrive in', () => {
    const one = layoutAround('k:centre', nodes, edges)
    const two = layoutAround('k:centre', [...nodes].reverse(), [...edges].reverse())
    const sorted = (l: typeof one) => [...l.placed].sort((a, b) => a.id.localeCompare(b.id))
    expect(sorted(two)).toEqual(sorted(one))
    expect(two.extent).toBe(one.extent)
  })

  it('filters memories by kind, keeping the centre and everything that is not a memory', () => {
    const { nodes: kept, edges: links } = filterKinds(nodes, edges, ['preference'], 'k:centre')
    expect(kept.map((n) => n.id)).toEqual(['k:centre', 'k:pref', 't:CAI-1', 'a:acme', 'u:gh://o/r/issue/1'])
    expect(links.some((e) => e.to === 'k:far')).toBe(false)
  })
})

describe('how heavy a join is drawn (CAIRN-463)', () => {
  it('draws structure heavier than a mention, and a mention heavier the more it is made, up to a cap', () => {
    expect(edgeWidth({ rel: 'child_of' })).toBeGreaterThan(edgeWidth({ rel: 'mentions' }))
    expect(edgeWidth({ rel: 'mentions', weight: 4 })).toBeGreaterThan(edgeWidth({ rel: 'mentions', weight: 1 }))
    expect(edgeWidth({ rel: 'mentions', weight: 400 })).toBe(edgeWidth({ rel: 'mentions', weight: 15 }))
    expect(edgeWidth({ rel: 'mentions', weight: 400 })).toBeLessThanOrEqual(2.8)
  })
})

describe('the labels of Around (CAIRN-463)', () => {
  const long = 'Planner run: retry the relay when the gateway answers 502 during the nightly sweep'
  const crowd = (n: number) => {
    const ns = [{ id: 't:ACME-1', type: 'task', label: `ACME-1 · ${long}` }]
    const es = []
    for (let i = 2; i < n + 2; i += 1) {
      ns.push({ id: `t:ACME-${i}`, type: 'task', label: `ACME-${i} · ${long.slice(0, 20 + ((i * 7) % 60)).trim()}` })
      es.push({ from: 't:ACME-1', to: `t:ACME-${i}`, rel: i % 3 ? 'mentions' : 'child_of' })
    }
    for (let i = 2; i < n + 2; i += 4) {
      ns.push({ id: `k:far-${i}`, type: 'memory', label: `A lesson two hops out, number ${i}` })
      es.push({ from: `t:ACME-${i}`, to: `k:far-${i}`, rel: 'relates' })
    }
    return { ns, es }
  }

  it('wraps a label onto lines and never cuts it', () => {
    const lines = wrapLabel(long)
    expect(lines.every((l) => l.length <= 26)).toBe(true)
    expect(lines.join(' ')).toBe(long)
    expect(lines.join('')).not.toContain('…')
    expect(wrapLabel('a'.repeat(60)).join('')).toBe('a'.repeat(60))
  })

  for (const n of [3, 12, 40]) {
    it(`keeps every label whole and clear of the centre's label and of each other, ${n} neighbours`, () => {
      const { ns, es } = crowd(n)
      const { placed } = layoutAround('t:ACME-1', ns, es)
      const { labels, extent } = placeLabels('t:ACME-1', placed)
      expect(labels).toHaveLength(placed.length)
      for (const l of labels) {
        const node = ns.find((x) => x.id === l.id)!
        expect(l.lines.join(' ')).toBe(node.label)
        for (const v of [l.box.x0, l.box.x1, l.box.y0, l.box.y1]) expect(Math.abs(v)).toBeLessThanOrEqual(extent)
      }
      const centre = labels.find((l) => l.id === 't:ACME-1')!
      for (const other of labels) {
        if (other.id === centre.id) continue
        expect(overlaps(other.box, centre.box)).toBe(false)
      }
      for (let i = 0; i < labels.length; i += 1) {
        for (let j = i + 1; j < labels.length; j += 1) expect(overlaps(labels[i]!.box, labels[j]!.box)).toBe(false)
      }
      // No label sits on a node other than its own.
      for (const l of labels) {
        for (const p of placed) {
          if (p.id === l.id) continue
          const r = p.id === 't:ACME-1' ? 11 : 7
          expect(overlaps(l.box, { x0: p.x - r, y0: p.y - r, x1: p.x + r, y1: p.y + r })).toBe(false)
        }
      }
    })
  }

  it('sets a label outward: beside its node on the sides of the ring, above it at the top', () => {
    const { placed } = layoutAround('k:centre', nodes, edges)
    const { labels } = placeLabels('k:centre', placed)
    const of = (id: string) => labels.find((l) => l.id === id)!
    const top = placed.find((p) => p.id === 'k:pref')!
    expect(of('k:pref').box.y1).toBeLessThan(top.y)
    const right = placed.find((p) => p.ring === 1 && p.x > 50)!
    expect(of(right.id).anchor).toBe('start')
  })
})
