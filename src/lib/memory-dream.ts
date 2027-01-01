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
  links: 80,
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

/**
 * A plan's stamp: the day it plans, when it was drawn, and a random token the
 * server keeps with what the plan allowed (memory_dream_plans, 098). A stamp
 * is only good if the server holds it.
 */
export const dreamStamp = (day: string, at: number, nonce: string): string => `${day}.${at}.${nonce}`

const NONCE = /^[0-9a-f]{32}$/

export const stampProblem = (stamp: string, day: string, now: number): string | null => {
  const [stampDay, at, nonce] = stamp.split('.')
  if (stampDay !== day) return `This plan was drawn for ${stampDay ?? '?'}, not ${day}.`
  const drawn = Number(at)
  if (!Number.isFinite(drawn) || drawn > now + 60_000 || !NONCE.test(nonce ?? '')) return 'This stamp was not drawn by the server.'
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

/** How many sessions and tasks one episode may cite. */
export const EPISODE_LINKS_CAP = 40

/**
 * The links a dream may write. Narrower than LINK_RELS on purpose:
 * `supersedes` and `contradicts` are proposals someone else settles.
 */
export const DREAM_LINK_RELS = ['relates', 'supports', 'about', 'derived_from', 'follows'] as const
export type DreamLinkRel = (typeof DREAM_LINK_RELS)[number]
const mayLink = (rel: string): rel is DreamLinkRel => (DREAM_LINK_RELS as readonly string[]).includes(rel)

/** What a plan handed out, and so all its apply may touch. */
export type DreamAllowed = { sessions: string[]; tasks: string[]; slugs: string[] }

type PlannedEpisode = { sessions: string[]; tasks: string[] }
type PlannedLink = { slug: string; to: string; rel: string }
type PlannedProposal = { op: string; slug?: string; other?: string; session?: string }

/** Reasons said per dropped item; an item can name two hundred strangers. */
const REASONS_SHOWN = 5

/**
 * A night cut down to what its plan offered. The model works from the plan, so
 * anything outside it came from somewhere else: an id it got wrong, or a
 * prompt in a session's text steering the dream at entries it was never shown.
 * The whole item goes, not only the reference: its words may come from the
 * same place. So does a link of a type the dream may not write. The rest of
 * the night stands (COS-2411).
 */
export const withinPlan = <E extends PlannedEpisode, L extends PlannedLink, P extends PlannedProposal>(
  ops: { episodes: E[]; links: L[]; proposals: P[] },
  allowed: DreamAllowed,
): { kept: { episodes: E[]; links: (L & { rel: DreamLinkRel })[]; proposals: P[] }; dropped: string[] } => {
  const sessions = new Set(allowed.sessions)
  const tasks = new Set(allowed.tasks.map((t) => t.toUpperCase()))
  const slugs = new Set(allowed.slugs)
  const dropped: string[] = []
  const keep = <T>(items: T[], label: (item: T, i: number) => string, outside: (item: T) => string[]): T[] =>
    items.filter((item, i) => {
      const reasons = [...new Set(outside(item))]
      if (reasons.length === 0) return true
      const more = reasons.length - REASONS_SHOWN
      dropped.push(`${label(item, i)}: ${reasons.slice(0, REASONS_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`)
      return false
    })

  const episodes = keep(ops.episodes, (_, i) => `episode ${i + 1}`, (e) => [
    ...(e.sessions.length + e.tasks.length > EPISODE_LINKS_CAP ? [`cites over ${EPISODE_LINKS_CAP} sessions and tasks`] : []),
    ...e.sessions.filter((s) => !sessions.has(s)).map((s) => `session ${s}`),
    ...e.tasks.filter((t) => !tasks.has(t.toUpperCase())).map((t) => `task ${t}`),
  ])
  const links = keep(ops.links, (_, i) => `link ${i + 1}`, (l) => [
    ...(mayLink(l.rel) ? [] : [`link type ${JSON.stringify(l.rel)} is not one the dream may write`]),
    ...(slugs.has(l.slug) ? [] : [`entry ${l.slug}`]),
    ...(slugs.has(l.to) || tasks.has(l.to.toUpperCase()) ? [] : [`link target ${l.to}`]),
  ])
  const proposals = keep(ops.proposals, (p, i) => `proposal ${i + 1} (${p.op})`, (p) => {
    if (p.op === 'promote') {
      return p.session && sessions.has(p.session) ? [] : [`a promotion without a planned session (${p.session ?? 'none'})`]
    }
    return [p.slug, p.other].filter((s): s is string => Boolean(s) && !slugs.has(s!)).map((s) => `entry ${s}`)
  })
  return { kept: { episodes, links: links.filter((l): l is L & { rel: DreamLinkRel } => mayLink(l.rel)), proposals }, dropped }
}
