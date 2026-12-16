import { describe, expect, it } from 'vitest'
import { GLOBAL, hubsFor, layoutClusters, roomFor, type ClusterNode } from './graph-cluster'

const node = (key: string, groups: string[] = []): ClusterNode => ({ key, groups })

/** Twenty in AA, ten in BB, five in CC, four global, two in both AA and BB, one loose. */
const corpus = () => {
  const nodes: ClusterNode[] = [
    ...Array.from({ length: 20 }, (_, i) => node(`aa-${i}`, ['AA'])),
    ...Array.from({ length: 10 }, (_, i) => node(`bb-${i}`, ['BB'])),
    ...Array.from({ length: 5 }, (_, i) => node(`cc-${i}`, ['CC'])),
    ...Array.from({ length: 4 }, (_, i) => node(`gl-${i}`)),
    node('both-0', ['AA', 'BB']),
    node('both-1', ['AA', 'BB']),
    node('loose'),
  ]
  const index = new Map(nodes.map((n, i) => [n.key, i]))
  const at = (k: string) => index.get(k) as number
  const edges = [
    ...Array.from({ length: 19 }, (_, i) => ({ a: at(`aa-${i}`), b: at(`aa-${i + 1}`) })),
    ...Array.from({ length: 9 }, (_, i) => ({ a: at(`bb-${i}`), b: at(`bb-${i + 1}`) })),
    // One reference across projects, which must not drag either into the middle.
    { a: at('aa-3'), b: at('cc-2') },
    { a: at('both-0'), b: at('aa-0') },
    { a: at('both-1'), b: at('bb-0') },
  ]
  return { nodes, edges, at, loose: new Set([at('loose')]) }
}

const pos = (p: Float64Array, i: number) => ({ x: p[i * 3] as number, y: p[i * 3 + 1] as number, z: p[i * 3 + 2] as number })
const flat = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z)

describe('the clustered layout (CAIRN-463)', () => {
  it('is a pure function of the corpus: the same input lays out the same, to the bit', () => {
    const { nodes, edges, loose } = corpus()
    const a = layoutClusters(nodes, edges, loose)
    const b = layoutClusters(nodes, edges, loose)
    expect(Array.from(a.pos)).toEqual(Array.from(b.pos))
    expect(a.hubs).toEqual(b.hubs)
  })

  it('pulls every entry nearer its own project than any other', () => {
    const { nodes, edges, loose } = corpus()
    const { pos: p, hubs } = layoutClusters(nodes, edges, loose)
    const hub = new Map(hubs.map((h) => [h.key, h]))
    nodes.forEach((n, i) => {
      if (n.groups.length !== 1) return
      const own = flat(pos(p, i), hub.get(n.groups[0] as string) as { x: number; z: number })
      for (const h of hubs) if (h.key !== n.groups[0]) expect(own, n.key).toBeLessThan(flat(pos(p, i), h))
    })
  })

  it('puts an entry of two projects between them, and the global ones in a region of their own', () => {
    const { nodes, edges, at, loose } = corpus()
    const { pos: p, hubs } = layoutClusters(nodes, edges, loose)
    const hub = new Map(hubs.map((h) => [h.key, h]))
    const aa = hub.get('AA') as { x: number; z: number }
    const bb = hub.get('BB') as { x: number; z: number }
    const span = flat(aa, bb)
    for (const k of ['both-0', 'both-1']) {
      const q = pos(p, at(k))
      expect(flat(q, aa)).toBeLessThan(span)
      expect(flat(q, bb)).toBeLessThan(span)
    }
    expect(hub.has(GLOBAL)).toBe(true)
    const g = hub.get(GLOBAL) as { x: number; z: number }
    for (let i = 0; i < 4; i += 1) {
      const q = pos(p, at(`gl-${i}`))
      expect(flat(q, g)).toBeLessThan(flat(q, aa))
    }
  })

  it('sets what is joined to nothing on a shell outside everything else', () => {
    const { nodes, edges, at, loose } = corpus()
    const { pos: p, radius, shell } = layoutClusters(nodes, edges, loose)
    expect(shell).toBeGreaterThan(radius)
    const q = pos(p, at('loose'))
    expect(Math.hypot(q.x, q.y / 0.42, q.z)).toBeGreaterThan(radius)
  })

  it('keeps hubs far enough apart for their names, bigger projects nearer the middle', () => {
    const hubs = hubsFor(new Map([['AA', 900], ['BB', 400], ['CC', 40], ['DD', 3], ['EE', 1], ['FF', 1]]))
    const list = [...hubs.entries()]
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const [, a] = list[i] as [string, { x: number; z: number; room: number }]
        const [, b] = list[j] as [string, { x: number; z: number; room: number }]
        expect(flat(a, b)).toBeGreaterThanOrEqual(Math.max(34, (a.room + b.room) * 1.15) - 1e-6)
      }
    }
    const reach = (k: string) => Math.hypot(hubs.get(k)?.x ?? 0, hubs.get(k)?.z ?? 0)
    expect(reach('AA')).toBeLessThan(reach('FF'))
    expect(roomFor(900)).toBeGreaterThan(roomFor(3))
  })
})
