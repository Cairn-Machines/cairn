import type { Junction, TaskEdge, UnionLink } from '@/lib/knowledge-union'
import type { MapEntry, MapInputs } from '@/lib/knowledge-map'

/**
 * A synthetic corpus shaped like a real one, for the map's tests and its
 * screenshots (CAIRN-463). Nothing in it was ever written by anyone: words
 * are drawn from a fixed list by a seeded generator, so the same call gives
 * the same corpus on every machine.
 *
 * The shape follows what Croft held in December 2026, by count only: a few
 * large projects and a long tail of small ones, most entries learned on a
 * task of their own, a tenth citing another entry, tasks naming each other.
 */

const WORDS = [
  'cache', 'deploy', 'queue', 'schema', 'review', 'token', 'render', 'import', 'billing', 'search',
  'session', 'worker', 'index', 'retry', 'layout', 'theme', 'backup', 'export', 'policy', 'webhook',
  'ledger', 'parser', 'budget', 'mirror', 'refresh', 'locale', 'upload', 'signal', 'cluster', 'gateway',
]

const generator = (seed: number) => {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type SyntheticCorpus = MapInputs & { projects: string[] }

export const syntheticCorpus = (entries: number, seed = 7): SyntheticCorpus => {
  const rand = generator(seed)
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T
  const phrase = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(' ')

  const projects = Array.from({ length: 32 }, (_, i) => `P${String.fromCharCode(65 + (i % 26))}${i >= 26 ? 'X' : ''}`)
  // A few large projects and a long tail, as in a real instance.
  const weights = projects.map((_, i) => 1 / (i + 1) ** 1.25)
  const total = weights.reduce((a, b) => a + b, 0)
  const project = () => {
    let r = rand() * total
    for (let i = 0; i < weights.length; i += 1) {
      r -= weights[i] as number
      if (r <= 0) return projects[i] as string
    }
    return projects[0] as string
  }

  const junctions = new Map<string, Junction>()
  const tasksOf = new Map<string, string[]>()
  const counter = new Map<string, number>()
  const newTask = (key: string) => {
    const n = (counter.get(key) ?? 0) + 1
    counter.set(key, n)
    const id = `task-${key}-${n}`
    const ref = `${key}-${n}`
    junctions.set(`task:${id}`, { key: `t:${ref}`, type: 'task', label: `${ref} · ${phrase(6)}`, project: key, around: ref })
    tasksOf.set(key, [...(tasksOf.get(key) ?? []), id])
    return id
  }

  const list: MapEntry[] = []
  const links: UnionLink[] = []
  for (let i = 0; i < entries; i += 1) {
    const roll = rand()
    const own = roll < 0.03 ? [] : roll < 0.05 ? [project(), project()] : [project()]
    const home = own[0] ?? projects[0] as string
    const learned = rand() < 0.9 ? (rand() < 0.1 && tasksOf.get(home)?.length ? pick(tasksOf.get(home) as string[]) : newTask(home)) : null
    const words = phrase(4 + Math.floor(rand() * 5))
    list.push({
      id: `entry-${i}`,
      slug: `${words.replace(/ /g, '-')}-${i}`,
      title: words[0]?.toUpperCase() + words.slice(1),
      projects: [...new Set(own)],
      entity: null,
      updatedAt: 1_765_000_000_000 + i * 60_000,
      recalls: Math.floor(rand() * 4),
      excerpt: phrase(22).slice(0, 140),
      sourceTaskId: learned,
    })
  }
  const byProject = new Map<string, MapEntry[]>()
  for (const e of list) {
    const home = e.projects[0] ?? (projects[0] as string)
    byProject.set(home, [...(byProject.get(home) ?? []), e])
  }
  for (const e of list) {
    const home = e.projects[0] ?? (projects[0] as string)
    if (rand() < 0.12) {
      const refs = 1 + Math.floor(rand() * 2)
      for (let r = 0; r < refs; r += 1) {
        const target = rand() < 0.8 ? pick(byProject.get(home) as MapEntry[]) : pick(list)
        links.push({ from: e.id, to: { type: 'entry', id: target.id }, origin: 'body', rule: 'wiki' })
      }
    }
    if (rand() < 0.4 && tasksOf.get(home)?.length) {
      links.push({ from: e.id, to: { type: 'task', id: pick(tasksOf.get(home) as string[]) }, origin: 'body', rule: 'task-ref' })
    }
    if (rand() < 0.015) {
      links.push({ from: e.id, to: { type: 'entry', id: pick(list).id }, origin: 'dream' })
    }
  }
  const allTasks = [...tasksOf.values()].flat()
  const taskEdges: TaskEdge[] = []
  for (const [key, ids] of tasksOf) {
    for (const id of ids) {
      const n = rand() < 0.6 ? 1 + Math.floor(rand() * 3) : 0
      for (let k = 0; k < n; k += 1) {
        taskEdges.push({ a: id, b: rand() < 0.85 ? pick(tasksOf.get(key) as string[]) : pick(allTasks) })
      }
    }
  }
  const missing = new Map<string, string[]>()
  for (let m = 0; m < Math.max(1, Math.round(entries / 95)); m += 1) {
    missing.set(`never-written-${phrase(3).replace(/ /g, '-')}-${m}`, [pick(list).slug])
  }
  return {
    projects,
    entries: list,
    links,
    junctions,
    taskEdges,
    missing,
    entities: [],
    refs: { references: links.filter((l) => l.to.type === 'entry').length, resolved: 0, withReferences: 0 },
  }
}
