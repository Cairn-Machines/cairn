import { describe, expect, it } from 'vitest'
import { edgeWidth, filterKinds, layoutAround, ringsFrom, RING_STEP } from './memory-graph-layout'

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
