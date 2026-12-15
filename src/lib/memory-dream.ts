/**
 * The nightly dream's limits, pure (0.27.0, C5).
 *
 * The dream runs alone at night under the maintenance key. Alone it may only
 * add what can be taken back without loss: day episodes, links, proposals.
 * Merges, supersessions and archives are proposals an agent accepts within a
 * cap, never the dreamer; contradictions wait for a person. These numbers
 * bound one night, so 315 sessions a week cannot flood the store.
 */

export const EPISODE_MAX_CHARS = 1500
export const NIGHT_CAPS = {
  episodes: 40,
  links: 50,
  promote: 40,
  supersede: 20,
  contradiction: 20,
} as const
/** At most this share of the active store may be proposed for archiving in one night. */
export const ARCHIVE_SHARE = 0.05
export const PROPOSAL_DAYS = 30
export const EPISODE_DAYS = 180
export const SEARCH_TEXT_DAYS = 180
export const READS_DAYS = 365
export const STALE_UNVERIFIED_DAYS = 60
export const STALE_UNRECALLED_DAYS = 90
/** A plan is applied the night it was drawn, or drawn again. */
export const PLAN_TTL_HOURS = 12

export const archiveCap = (activeCount: number): number => Math.floor(activeCount * ARCHIVE_SHARE)

export type DreamOps = {
  episodes: unknown[]
  links: unknown[]
  proposals: { op: string }[]
}

/** What a set of operations exceeds, or an empty list. */
export const capProblems = (ops: DreamOps, activeCount: number): string[] => {
  const problems: string[] = []
  if (ops.episodes.length > NIGHT_CAPS.episodes) problems.push(`${ops.episodes.length} episodes, at most ${NIGHT_CAPS.episodes}`)
  if (ops.links.length > NIGHT_CAPS.links) problems.push(`${ops.links.length} links, at most ${NIGHT_CAPS.links} a night`)
  const count = (op: string) => ops.proposals.filter((p) => p.op === op).length
  for (const op of ['promote', 'supersede', 'contradiction'] as const) {
    if (count(op) > NIGHT_CAPS[op]) problems.push(`${count(op)} ${op} proposals, at most ${NIGHT_CAPS[op]}`)
  }
  const cap = archiveCap(activeCount)
  if (count('archive') > cap) problems.push(`${count('archive')} archive proposals, at most ${cap} (5% of ${activeCount} active entries)`)
  return problems
}

/** A plan's stamp: the day it plans and when it was drawn. */
export const dreamStamp = (day: string, at: number): string => `${day}.${at}`

export const stampProblem = (stamp: string, day: string, now: number): string | null => {
  const [stampDay, at] = stamp.split('.')
  if (stampDay !== day) return `This plan was drawn for ${stampDay ?? '?'}, not ${day}.`
  const drawn = Number(at)
  if (!Number.isFinite(drawn) || drawn > now + 60_000) return 'This stamp was not drawn by the server.'
  if (now - drawn > PLAN_TTL_HOURS * 3_600_000) return `This plan is older than ${PLAN_TTL_HOURS} hours: draw it again.`
  return null
}

/** One episode body: at most 1,500 characters, cut at a line where it can be. */
export const clipEpisode = (text: string): string => {
  const clean = text.trim()
  if (clean.length <= EPISODE_MAX_CHARS) return clean
  const head = clean.slice(0, EPISODE_MAX_CHARS - 2)
  const cut = head.lastIndexOf('\n')
  return `${(cut > EPISODE_MAX_CHARS / 2 ? head.slice(0, cut) : head).trimEnd()}\n…`
}

/** The slug an episode is kept under: one per day for the instance, one per project. */
export const episodeSlug = (day: string, project?: string | null): string =>
  project ? `day-${day}-${project.toLowerCase()}` : `day-${day}`

/** Lines of a session's `learned`, one claim each, without bullets or blanks. */
export const learnedLines = (learned: string | null | undefined): string[] =>
  (learned ?? '')
    .split(/\n+/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((line) => line.length >= 12 && line.length <= 280)

/** Episodes older than the retention are folded into a month and dropped: which month. */
export const monthOf = (episodeSlugValue: string): { month: string; suffix: string } | null => {
  const m = /^day-(\d{4}-\d{2})-\d{2}(?:-(.+))?$/.exec(episodeSlugValue)
  return m ? { month: m[1]!, suffix: m[2] ?? '' } : null
}
