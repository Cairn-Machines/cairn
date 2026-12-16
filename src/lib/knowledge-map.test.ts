import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  MAP_CAP,
  assembleMap,
  junctionHref,
  junctionNodes,
  junctionProject,
  junctionTitle,
  packGraph,
  unpackGraph,
} from './knowledge-map'
import { syntheticCorpus } from './map-fixtures'

describe('the knowledge map (CAIRN-463)', () => {
  const corpus = syntheticCorpus(600)
  const graph = assembleMap(corpus)

  it('draws every current entry, the junctions that join them, and says how many are loose', () => {
    expect(graph.nodes).toHaveLength(600)
    expect(graph.stats.entries).toBe(600)
    expect(graph.stats.truncated).toBe(false)
    const loose = graph.nodes.filter((n) => n.degree === 0)
    expect(graph.stats.isolated).toBe(loose.length)
    expect(loose.length).toBeLessThan(60)
    // Joined first, loose after: the flat map's band starts at isolatedFrom.
    expect(graph.nodes.slice(graph.isolatedFrom).every((n) => n.degree === 0)).toBe(true)
    expect(graph.junctions?.length).toBeGreaterThan(300)
    expect(Object.values(graph.stats.kinds ?? {}).reduce((a, b) => a + b, 0)).toBe(graph.edges.length)
  })

  it('names each project at its cluster, counted in entries', () => {
    const hubs = graph.hubs ?? []
    const counted = new Map<string, number>()
    for (const e of corpus.entries) for (const p of e.projects.length ? e.projects : ['·global']) counted.set(p, (counted.get(p) ?? 0) + 1)
    for (const h of hubs) expect(h.count, h.key).toBe(counted.get(h.key))
    expect(hubs.find((h) => h.key === '·global')?.label).toBe('Global')
  })

  it('is the same map twice', () => {
    expect(JSON.stringify(assembleMap(syntheticCorpus(600)))).toBe(JSON.stringify(graph))
  })

  it('travels packed and arrives whole', () => {
    const packed = packGraph(graph)
    expect(packed.links).toHaveLength(graph.edges.length * 3)
    expect(unpackGraph(JSON.parse(JSON.stringify(packed)))).toEqual(graph)
  })

  it('opens a task, centres Around on what it can, and says what a junction is', () => {
    const task = { key: 't:COS-12', type: 'task' as const, label: 'Fix the map', around: undefined }
    expect(junctionHref(task)).toBe('/projects/COS/tasks/12')
    expect(junctionTitle(task)).toBe('COS-12 · Fix the map')
    expect(junctionProject({ ...task, project: undefined })).toBe('COS')
    expect(junctionHref({ key: 's:LAB-3', type: 'subject' })).toBe('/knowledge/graph?around=LAB-3')
    expect(junctionHref({ key: 'a:client', type: 'anchor', around: 'cos://client/1' })).toBe(
      '/knowledge/graph?around=cos%3A%2F%2Fclient%2F1',
    )
    expect(junctionHref({ key: 'se:abc', type: 'session' })).toBeNull()
    const [first] = junctionNodes(graph)
    expect(first?.junction).toBe('task')
    expect(first?.title).toMatch(/^P[A-Z]+-\d+ · /)
  })
})

/**
 * What the map costs (CAIRN-463), at a corpus the size of today's and at ten
 * times it. Budgets with room for a loaded machine; the measured numbers on
 * an M-series Mac are about a third of them. A failure here means the map
 * grew a cost, not that the machine was busy.
 */
describe('the map stays within budget', () => {
  const measure = (entries: number) => {
    const corpus = syntheticCorpus(entries)
    const started = performance.now()
    const graph = assembleMap(corpus)
    const ms = performance.now() - started
    const json = JSON.stringify(packGraph(graph))
    return { graph, ms, bytes: json.length, gzip: gzipSync(json).length }
  }

  it('builds today\'s corpus in under three seconds, in under 2.5 MB', () => {
    const { graph, ms, bytes, gzip } = measure(3800)
    expect(graph.stats.truncated).toBe(false)
    expect(ms).toBeLessThan(3000)
    expect(bytes).toBeLessThan(2_500_000)
    expect(gzip).toBeLessThan(600_000)
  })

  it('holds ten times that to the cap, in under six seconds and 5 MB', () => {
    const { graph, ms, bytes, gzip } = measure(38_000)
    expect(graph.stats.truncated).toBe(true)
    expect(graph.nodes.length + (graph.junctions?.length ?? 0)).toBeLessThanOrEqual(MAP_CAP)
    expect(ms).toBeLessThan(6000)
    expect(bytes).toBeLessThan(5_000_000)
    expect(gzip).toBeLessThan(1_000_000)
  })
})
