import { describe, expect, it } from 'vitest'
import { defaultCamera, labelBox, labelCeiling, labelPx, placeLabels, project } from './graph-labels'
import { assembleMap } from './knowledge-map'
import { syntheticCorpus } from './map-fixtures'

const overlapping = (a: { left: number; top: number; w: number; h: number }, b: typeof a) =>
  a.left < b.left + b.w && a.left + a.w > b.left && a.top < b.top + b.h && a.top + a.h > b.top

describe('project names on the map (CAIRN-463)', () => {
  it('moves a name that would collide instead of dropping it, biggest keeping its place', () => {
    const items = ['AA', 'BB', 'CC', 'DD'].map((key, i) => ({ key, x: 200, y: 200, w: 80, h: 18, priority: 10 - i }))
    const { placed, hidden } = placeLabels(items, { width: 800, height: 600 })
    expect(hidden).toEqual([])
    expect(placed[0]).toMatchObject({ key: 'AA', left: 160, top: 191, moved: false })
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) expect(overlapping(placed[i]!, placed[j]!)).toBe(false)
    }
  })

  it('keeps every name inside the frame', () => {
    const { placed } = placeLabels([{ key: 'EDGE', x: 2, y: 899, w: 120, h: 20, priority: 1 }], { width: 1440, height: 900 })
    expect(placed[0]).toMatchObject({ left: 6, top: 874 })
  })

  it('sizes a name by how much its project holds, within a readable range', () => {
    expect(labelPx(1)).toBeGreaterThanOrEqual(11)
    expect(labelPx(3000)).toBeLessThanOrEqual(17)
    expect(labelPx(400)).toBeGreaterThan(labelPx(4))
    expect(labelBox('DROVE', 2753).w).toBeGreaterThan(labelBox('CC', 5).w)
  })

  // The default camera of the scene, over a synthetic corpus the size of today's.
  const graph = assembleMap(syntheticCorpus(3800))
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    it(`names every project, none on another, at the default camera at ${width}x${height}`, () => {
      const camera = defaultCamera(graph.radius ?? 100, width / height)
      const items = (graph.hubs ?? []).flatMap((h) => {
        const at = project({ x: h.x, y: h.h ?? 0, z: h.y }, camera, width, height)
        return at ? [{ key: h.key, x: at.x, y: at.y, ...labelBox(h.label, h.count), priority: h.count }] : []
      })
      expect(items).toHaveLength(graph.hubs?.length ?? 0)
      const { placed, hidden } = placeLabels(items, { width, height, top: labelCeiling(width) })
      expect(hidden).toEqual([])
      for (let i = 0; i < placed.length; i += 1) {
        const p = placed[i]!
        expect(p.left).toBeGreaterThanOrEqual(0)
        expect(p.top).toBeGreaterThanOrEqual(labelCeiling(width))
        expect(p.left + p.w).toBeLessThanOrEqual(width)
        for (let j = i + 1; j < placed.length; j += 1) expect(overlapping(p, placed[j]!), `${p.key} ${placed[j]!.key}`).toBe(false)
      }
      // On a wide screen nearly every name sits on its own cluster; on a phone
      // thirty-odd names share 390 pixels, so most step aside, but not far.
      const anchor = new Map(items.map((i) => [i.key, i]))
      const away = placed
        .map((p) => Math.hypot(p.left + p.w / 2 - anchor.get(p.key)!.x, p.top + p.h / 2 - anchor.get(p.key)!.y))
        .sort((a, b) => a - b)
      const median = away[Math.floor(away.length / 2)] as number
      const furthest = away[away.length - 1] as number
      if (width > 1000) {
        expect(placed.filter((p) => p.moved).length / placed.length).toBeLessThan(0.15)
        expect(median).toBeLessThan(2)
      } else {
        expect(median).toBeLessThan(60)
      }
      expect(furthest).toBeLessThan(width > 1000 ? 60 : 130)
    })
  }
})
