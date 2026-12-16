/**
 * Project names that never land on each other (CAIRN-463).
 *
 * The map wrote every project name at its cluster's centre and hid a name that
 * collided, so the smaller projects were simply missing, and before the
 * clusters had places of their own every name piled up in the middle. Here a
 * name that would collide is moved, not dropped: it tries positions around its
 * anchor on widening rings, nearest first, and takes the first that is clear
 * of every name already placed and inside the frame. Bigger projects are
 * placed first, so they keep the spot over their cluster.
 *
 * Pure screen geometry, so "no two names overlap at the default camera" is a
 * unit test, not a screenshot.
 */

export type LabelItem = { key: string; x: number; y: number; w: number; h: number; priority: number }
export type PlacedLabel = { key: string; left: number; top: number; w: number; h: number; moved: boolean }

/** How large a project's name is, by how much it holds: 11px for one, about 17 for thousands. */
export const labelPx = (count: number): number =>
  Math.round(Math.min(17, Math.max(11, 9.5 + 1.05 * Math.log2(count + 1))) * 10) / 10

/** Its box, from the font size and the text: uppercase with wide tracking, then the count. */
export const labelBox = (name: string, count: number): { w: number; h: number } => {
  const px = labelPx(count)
  return { w: Math.ceil(name.length * px * 0.86 + String(count).length * 7 + 10), h: Math.ceil(px + 6) }
}

const GAP = 4

/** How far down the map names start: clear of the controls floating over its top, two rows of them on a phone. */
export const labelCeiling = (width: number): number => (width < 640 ? 112 : 52)

const overlaps = (a: { left: number; top: number; w: number; h: number }, b: { left: number; top: number; w: number; h: number }) =>
  a.left < b.left + b.w + GAP && a.left + a.w + GAP > b.left && a.top < b.top + b.h + GAP && a.top + a.h + GAP > b.top

/** Offsets to try, as multiples of the label's height: centred first, then rings. */
const TRIES: [number, number][] = [[0, 0]]
for (const ring of [1, 1.8, 2.8, 4, 5.5, 7.5]) {
  for (let i = 0; i < 12; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 6
    TRIES.push([Math.cos(a) * ring * 2.2, Math.sin(a) * ring])
  }
}

export const placeLabels = (
  items: readonly LabelItem[],
  bounds: { width: number; height: number; margin?: number; top?: number },
): { placed: PlacedLabel[]; hidden: string[] } => {
  const margin = bounds.margin ?? 6
  // Clear of whatever floats over the top of the map (its controls).
  const ceiling = Math.max(margin, bounds.top ?? 0)
  const order = [...items].sort((a, b) => b.priority - a.priority || (a.key < b.key ? -1 : 1))
  const placed: PlacedLabel[] = []
  const hidden: string[] = []
  for (const item of order) {
    let spot: PlacedLabel | null = null
    for (const [dx, dy] of TRIES) {
      const left = Math.round(Math.min(Math.max(item.x - item.w / 2 + dx * item.h, margin), bounds.width - margin - item.w))
      const top = Math.round(Math.min(Math.max(item.y - item.h / 2 + dy * item.h, ceiling), bounds.height - margin - item.h))
      const box = { key: item.key, left, top, w: item.w, h: item.h, moved: dx !== 0 || dy !== 0 }
      if (placed.some((p) => overlaps(p, box))) continue
      spot = box
      break
    }
    if (spot) placed.push(spot)
    else hidden.push(item.key)
  }
  return { placed, hidden }
}

export type Vec3 = { x: number; y: number; z: number }

/** Field of view of the scene's camera, in degrees, vertical. */
export const FOV = 46

/** Where the scene's camera looks from, off-axis and above: straight on hides the depth. */
export const HOME_DIRECTION: Vec3 = { x: 0.25, y: 0.9, z: 0.55 }

/** How far back the camera sits to frame a scene of half-width `half`, solved for both fields, larger winning. */
export const fitDistance = (half: number, aspect: number): number => {
  const t = Math.tan((FOV * Math.PI) / 360)
  const vertical = half / t
  const horizontal = half / Math.tan(Math.atan(t * aspect))
  // A tenth of headroom, so the outermost node is not flush to the glass.
  return Math.max(vertical, horizontal) * 1.1
}

/** The scene's camera before anyone touches it: the bulk of the map framed, the loose shell allowed past the glass. */
export const defaultCamera = (radius: number, aspect: number): { eye: Vec3; target: Vec3 } => {
  const reach = fitDistance(radius * 1.08, aspect)
  const d = HOME_DIRECTION
  const n = Math.hypot(d.x, d.y, d.z)
  return { eye: { x: (d.x / n) * reach, y: (d.y / n) * reach, z: (d.z / n) * reach }, target: { x: 0, y: 0, z: 0 } }
}

/** A point on screen through a perspective camera looking at target with y up; null behind it. */
export const project = (
  p: Vec3,
  camera: { eye: Vec3; target: Vec3 },
  width: number,
  height: number,
): { x: number; y: number } | null => {
  const f = { x: camera.target.x - camera.eye.x, y: camera.target.y - camera.eye.y, z: camera.target.z - camera.eye.z }
  const fl = Math.hypot(f.x, f.y, f.z) || 1
  f.x /= fl; f.y /= fl; f.z /= fl
  // right = forward x up(0,1,0)
  const r = { x: -f.z, y: 0, z: f.x }
  const rl = Math.hypot(r.x, r.z) || 1
  r.x /= rl; r.z /= rl
  const u = { x: r.y * f.z - r.z * f.y, y: r.z * f.x - r.x * f.z, z: r.x * f.y - r.y * f.x }
  const v = { x: p.x - camera.eye.x, y: p.y - camera.eye.y, z: p.z - camera.eye.z }
  const depth = v.x * f.x + v.y * f.y + v.z * f.z
  if (depth <= 0) return null
  const t = Math.tan((FOV * Math.PI) / 360)
  const nx = (v.x * r.x + v.y * r.y + v.z * r.z) / (depth * t * (width / height))
  const ny = (v.x * u.x + v.y * u.y + v.z * u.z) / (depth * t)
  return { x: ((nx + 1) / 2) * width, y: ((1 - ny) / 2) * height }
}
