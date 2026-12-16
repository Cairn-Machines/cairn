/**
 * Where everything sits on the map (CAIRN-463): clustered by project, computed
 * once on the server and cached with the graph.
 *
 * Each project gets a hub on a wide, thin disc, sized by how much it holds and
 * pushed apart until no two hubs (and so no two names) crowd each other. An
 * entry is pulled towards the hub of its project, or towards the middle of
 * its projects when it has several; entries scoped to none share a region of
 * their own. Links then work INSIDE that structure: springs along them, weak
 * across clusters so a reference between two projects is an arc between two
 * constellations rather than a rope dragging both into the middle. That is
 * what took the tangle out of the centre.
 *
 * Deterministic, as every map here has been since CAIRN-208: no Math.random,
 * a fixed number of iterations, every seed from a hash of the key and the
 * nodes in key order, so `router.refresh()` never moves anything. Repulsion
 * is local, through a grid, so a step costs O(n) and thousands of nodes lay
 * out in well under a second.
 */

/** The region of the entries scoped to no project. */
export const GLOBAL = '·global'

export type ClusterNode = {
  key: string
  /** Project keys; empty puts it in the global region. */
  groups: readonly string[]
}

export type ClusterEdge = { a: number; b: number }

export type Hub = { key: string; x: number; y: number; z: number; count: number; room: number }

export type ClusterLayout = {
  /** x, y, z per node: y is up, the disc lies in x and z. */
  pos: Float64Array
  hubs: Hub[]
  /** Where the bulk of the map is (90th percentile), for a camera. */
  radius: number
  /** The shell the entries joined to nothing sit on, outside everything. */
  shell: number
}

const hash = (key: string): number => {
  let h = 2166136261
  for (let i = 0; i < key.length; i += 1) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0
  return h
}
const unit = (key: string, salt: number): number => ((hash(key) ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0) / 4294967296

/** Room a cluster of n needs: its points fill a flattened ball. */
export const roomFor = (count: number): number => 6 + 2.6 * Math.cbrt(Math.max(1, count))

/** Closest two hubs may sit, whatever their sizes: room for a name between them. */
const NAME_GAP = 34

const ITERATIONS = 70
/** How far apart two neighbours like to be, and the reach of the push between them. */
const SPACING = 2.4
const CELL = SPACING * 2

/**
 * Hubs on a Vogel spiral, largest nearest the middle, then pushed apart in a
 * fixed number of sorted passes until rooms and names no longer overlap.
 */
export const hubsFor = (counts: ReadonlyMap<string, number>): Map<string, { x: number; z: number; room: number }> => {
  const keys = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k]) => k)
  const out = new Map<string, { x: number; z: number; room: number }>()
  const n = keys.length
  if (n === 0) return out
  const area = keys.reduce((s, k) => s + roomFor(counts.get(k) ?? 1) ** 2, 0)
  const radius = Math.sqrt(area) * 1.7
  const golden = Math.PI * (3 - Math.sqrt(5))
  const placed = keys.map((key, slot) => {
    const r = n === 1 ? 0 : radius * Math.sqrt((slot + 0.5) / n)
    const a = slot * golden
    return { key, x: Math.cos(a) * r, z: Math.sin(a) * r, room: roomFor(counts.get(key) ?? 1) }
  })
  for (let pass = 0; pass < 200; pass += 1) {
    let moved = false
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) {
        const p = placed[i] as (typeof placed)[number]
        const q = placed[j] as (typeof placed)[number]
        const dx = q.x - p.x
        const dz = q.z - p.z
        const d = Math.hypot(dx, dz) || 0.01
        const want = Math.max(NAME_GAP, (p.room + q.room) * 1.15)
        if (d >= want) continue
        moved = true
        const push = (want - d) / 2
        const ux = d > 0.01 ? dx / d : Math.cos(i + j)
        const uz = d > 0.01 ? dz / d : Math.sin(i + j)
        p.x -= ux * push
        p.z -= uz * push
        q.x += ux * push
        q.z += uz * push
      }
    }
    if (!moved) break
  }
  for (const p of placed) out.set(p.key, { x: p.x, z: p.z, room: p.room })
  return out
}

/** Runs a stepped computation to its end in one go. */
export const drain = <T>(steps: Generator<void, T>): T => {
  let next = steps.next()
  while (!next.done) next = steps.next()
  return next.value
}

/**
 * Runs it to its end, handing the event loop back every few milliseconds
 * (CAIRN-463): a rebuild of the whole map is seconds of arithmetic, and a
 * server that cannot answer anything else meanwhile is down for that long.
 */
export const drainYielding = async <T>(steps: Generator<void, T>, sliceMs = 12): Promise<T> => {
  let since = Date.now()
  let next = steps.next()
  while (!next.done) {
    if (Date.now() - since >= sliceMs) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      since = Date.now()
    }
    next = steps.next()
  }
  return next.value
}

export const layoutClusters = (
  nodes: readonly ClusterNode[],
  edges: readonly ClusterEdge[],
  loose: ReadonlySet<number> = new Set(),
): ClusterLayout => drain(layoutClusterSteps(nodes, edges, loose))

/** The layout, one force iteration per step, so a caller can yield between them. */
export function* layoutClusterSteps(
  nodes: readonly ClusterNode[],
  edges: readonly ClusterEdge[],
  loose: ReadonlySet<number> = new Set(),
): Generator<void, ClusterLayout> {
  const count = nodes.length
  const pos = new Float64Array(count * 3)
  const groupOf = (n: ClusterNode) => (n.groups.length > 0 ? n.groups : [GLOBAL])

  const counts = new Map<string, number>()
  for (let i = 0; i < count; i += 1) {
    if (loose.has(i)) continue
    for (const g of groupOf(nodes[i] as ClusterNode)) counts.set(g, (counts.get(g) ?? 0) + 1)
  }
  const hubAt = hubsFor(counts)

  // Each node's home: its hub, or the middle of its hubs.
  const hx = new Float64Array(count)
  const hz = new Float64Array(count)
  const room = new Float64Array(count)
  const homeKey: string[] = []
  for (let i = 0; i < count; i += 1) {
    const groups = groupOf(nodes[i] as ClusterNode).filter((g) => hubAt.has(g))
    let x = 0
    let z = 0
    let r = 0
    for (const g of groups) {
      const h = hubAt.get(g) as { x: number; z: number; room: number }
      x += h.x
      z += h.z
      r = Math.max(r, h.room)
    }
    const k = Math.max(1, groups.length)
    hx[i] = x / k
    hz[i] = z / k
    room[i] = groups.length > 1 ? r * 0.5 : r || roomFor(1)
    homeKey.push(groups.join(','))
  }

  // Born inside its own cluster, spread through a flattened ball.
  for (let i = 0; i < count; i += 1) {
    const key = (nodes[i] as ClusterNode).key
    const u = unit(key, 1) * 2 - 1
    const t = unit(key, 2) * Math.PI * 2
    const r = (room[i] as number) * Math.cbrt(unit(key, 3))
    const ring = Math.sqrt(1 - u * u)
    pos[i * 3] = (hx[i] as number) + Math.cos(t) * ring * r
    pos[i * 3 + 1] = u * r * 0.45
    pos[i * 3 + 2] = (hz[i] as number) + Math.sin(t) * ring * r
  }

  const ea = new Int32Array(edges.length)
  const eb = new Int32Array(edges.length)
  const ek = new Float64Array(edges.length)
  edges.forEach((e, i) => {
    ea[i] = e.a
    eb[i] = e.b
    // Across clusters a spring is a hint, not a rope.
    ek[i] = homeKey[e.a] === homeKey[e.b] ? 0.09 : 0.012
  })

  const fx = new Float64Array(count)
  const fy = new Float64Array(count)
  const fz = new Float64Array(count)
  const grid = new Map<number, number[]>()
  const cellOf = (v: number) => Math.floor(v / CELL)
  const cellKey = (x: number, y: number, z: number) => ((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) | 0

  for (let step = 0; step < ITERATIONS; step += 1) {
    fx.fill(0)
    fy.fill(0)
    fz.fill(0)

    grid.clear()
    for (let i = 0; i < count; i += 1) {
      if (loose.has(i)) continue
      const k = cellKey(cellOf(pos[i * 3] as number), cellOf(pos[i * 3 + 1] as number), cellOf(pos[i * 3 + 2] as number))
      const list = grid.get(k)
      if (list) list.push(i)
      else grid.set(k, [i])
    }
    // Local repulsion: only neighbours within a cell or two push.
    for (let i = 0; i < count; i += 1) {
      if (loose.has(i)) continue
      const x = pos[i * 3] as number
      const y = pos[i * 3 + 1] as number
      const z = pos[i * 3 + 2] as number
      const cx = cellOf(x)
      const cy = cellOf(y)
      const cz = cellOf(z)
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dz = -1; dz <= 1; dz += 1) {
            const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz))
            if (!list) continue
            for (const j of list) {
              if (j <= i) continue
              let vx = x - (pos[j * 3] as number)
              let vy = y - (pos[j * 3 + 1] as number)
              let vz = z - (pos[j * 3 + 2] as number)
              let d2 = vx * vx + vy * vy + vz * vz
              if (d2 >= CELL * CELL) continue
              if (d2 < 1e-6) {
                const pair = `${(nodes[i] as ClusterNode).key}|${(nodes[j] as ClusterNode).key}`
                vx = unit(pair, 4) - 0.5
                vy = unit(pair, 5) - 0.5
                vz = unit(pair, 6) - 0.5
                d2 = vx * vx + vy * vy + vz * vz || 1e-3
              }
              const d = Math.sqrt(d2)
              const f = (0.6 * (CELL - d)) / CELL / d
              fx[i] = (fx[i] as number) + vx * f
              fy[i] = (fy[i] as number) + vy * f
              fz[i] = (fz[i] as number) + vz * f
              fx[j] = (fx[j] as number) - vx * f
              fy[j] = (fy[j] as number) - vy * f
              fz[j] = (fz[j] as number) - vz * f
            }
          }
        }
      }
    }
    for (let e = 0; e < ea.length; e += 1) {
      const i = ea[e] as number
      const j = eb[e] as number
      if (loose.has(i) || loose.has(j)) continue
      const vx = (pos[j * 3] as number) - (pos[i * 3] as number)
      const vy = (pos[j * 3 + 1] as number) - (pos[i * 3 + 1] as number)
      const vz = (pos[j * 3 + 2] as number) - (pos[i * 3 + 2] as number)
      const d = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1
      const pull = ((d - SPACING) * (ek[e] as number)) / d
      fx[i] = (fx[i] as number) + vx * pull
      fy[i] = (fy[i] as number) + vy * pull
      fz[i] = (fz[i] as number) + vz * pull
      fx[j] = (fx[j] as number) - vx * pull
      fy[j] = (fy[j] as number) - vy * pull
      fz[j] = (fz[j] as number) - vz * pull
    }
    const heat = 1 - step / ITERATIONS
    for (let i = 0; i < count; i += 1) {
      if (loose.has(i)) continue
      // Held in its cluster: a gentle pull home, firm past the cluster's room,
      // and flattened so a cluster reads as a disc of light from above.
      const dx = (hx[i] as number) - (pos[i * 3] as number)
      const dz = (hz[i] as number) - (pos[i * 3 + 2] as number)
      const y = pos[i * 3 + 1] as number
      const out = Math.hypot(dx, dz)
      const over = Math.max(0, out - (room[i] as number)) / (out || 1)
      const gx = dx * (0.01 + over * 0.25)
      const gz = dz * (0.01 + over * 0.25)
      const gy = -y * 0.05
      let vx = ((fx[i] as number) + gx) * (0.35 + heat * 0.65)
      let vy = ((fy[i] as number) + gy) * (0.35 + heat * 0.65)
      let vz = ((fz[i] as number) + gz) * (0.35 + heat * 0.65)
      const speed = Math.sqrt(vx * vx + vy * vy + vz * vz)
      const limit = SPACING * (0.4 + heat)
      if (speed > limit) {
        vx *= limit / speed
        vy *= limit / speed
        vz *= limit / speed
      }
      pos[i * 3] = (pos[i * 3] as number) + vx
      pos[i * 3 + 1] = y + vy
      pos[i * 3 + 2] = (pos[i * 3 + 2] as number) + vz
    }
    yield
  }

  // Where each cluster actually settled: the median of its members.
  const members = new Map<string, number[]>()
  for (let i = 0; i < count; i += 1) {
    if (loose.has(i)) continue
    const groups = groupOf(nodes[i] as ClusterNode)
    if (groups.length !== 1) continue
    const g = groups[0] as string
    const list = members.get(g)
    if (list) list.push(i)
    else members.set(g, [i])
  }
  const median = (values: number[]) => {
    const s = [...values].sort((a, b) => a - b)
    return s[Math.floor(s.length / 2)] ?? 0
  }
  const hubs: Hub[] = [...hubAt.entries()]
    .map(([key, h]) => {
      const list = members.get(key) ?? []
      return {
        key,
        x: list.length ? median(list.map((i) => pos[i * 3] as number)) : h.x,
        y: list.length ? median(list.map((i) => pos[i * 3 + 1] as number)) : 0,
        z: list.length ? median(list.map((i) => pos[i * 3 + 2] as number)) : h.z,
        count: counts.get(key) ?? 0,
        room: h.room,
      }
    })
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1))

  const reach: number[] = []
  for (let i = 0; i < count; i += 1) {
    if (loose.has(i)) continue
    reach.push(Math.hypot(pos[i * 3] as number, pos[i * 3 + 2] as number))
  }
  reach.sort((a, b) => a - b)
  const radius = Math.max(20, reach[Math.floor(reach.length * 0.9)] ?? 20, ...hubs.map((h) => Math.hypot(h.x, h.z) + h.room * 0.5))
  const shell = radius * 1.18

  // Joined to nothing: an even scatter on a flattened shell around it all,
  // countable from every angle and structured by nothing, because nothing
  // joins them.
  const adrift = [...loose].sort((a, b) => a - b)
  const golden = Math.PI * (3 - Math.sqrt(5))
  adrift.forEach((i, rank) => {
    const up = 1 - (2 * (rank + 0.5)) / adrift.length
    const ring = Math.sqrt(Math.max(0, 1 - up * up))
    const a = rank * golden
    const r = shell * (0.94 + unit((nodes[i] as ClusterNode).key, 9) * 0.12)
    pos[i * 3] = Math.cos(a) * ring * r
    pos[i * 3 + 1] = up * r * 0.42
    pos[i * 3 + 2] = Math.sin(a) * ring * r
  })

  return { pos, hubs, radius, shell }
}
