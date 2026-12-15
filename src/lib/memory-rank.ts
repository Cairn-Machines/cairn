/**
 * How recall_memory orders what it found, pure (0.27.0).
 *
 * The full-text rank comes from the database (memory_candidates, 097); this is
 * the rest of the score, kept apart so its arithmetic is tested rather than
 * trusted:
 *
 *   score = text × scope × kind × recency × superseded
 *
 * - text: ts_rank (1|32), halved when only the wide OR arm matched it;
 * - scope: about-match 1.3 > project 1.0 > anchor 0.85 > person or agent 0.8 >
 *   instance 0.6. Narrower wins, as it always has in `listKnowledge`;
 * - kind: decisions and preferences 1.1, facts and lessons 1.0, episodes 0.6;
 * - recency: exp(-age / half-life), 120 days for lessons, 365 for facts and
 *   episodes; decisions, preferences and verified facts do not decay. Age runs
 *   from the later of verified_at, last recall and the last edit;
 * - superseded × 0.4, as search_all has ranked them since 033.
 *
 * One hop of links from the top five follows at half the parent's score, each
 * saying which entry it was linked from.
 */

export const SCOPE_BOOST = { about: 1.3, project: 1.0, anchor: 0.85, person: 0.8, agent: 0.8, instance: 0.6 } as const
export type ScopeTier = keyof typeof SCOPE_BOOST

export const KIND_WEIGHT: Record<string, number> = {
  decision: 1.1,
  preference: 1.1,
  fact: 1.0,
  lesson: 1.0,
  episode: 0.6,
}

export const HALF_LIFE_DAYS: Record<string, number | null> = {
  lesson: 120,
  fact: 365,
  episode: 365,
  decision: null,
  preference: null,
}

export const SUPERSEDED_PENALTY = 0.4
export const WIDE_ARM_FACTOR = 0.5
export const LINK_HOP_FACTOR = 0.5
export const LINK_HOP_PARENTS = 5

const DAY_MS = 86_400_000

export type Candidate = {
  id: string
  slug: string
  title: string
  body: string
  kind: string
  state: string
  source: string | null
  rank: number
  /** How many distinct query terms it matched; 0 when there was no query. */
  matched: number
  superseded: boolean
  verified_at: string | null
  created_at: string
  updated_at: string
  last_recalled_at: string | null
}

/** Whether the row came through the precise arm: at least half the terms, and at least two when there are two. */
export const isPrecise = (matched: number, terms: number): boolean =>
  terms === 0 || (matched >= Math.min(terms, 2) && matched * 2 >= terms)

/** exp(-age/half-life), or 1 for what does not decay. */
export const recencyFactor = (
  row: Pick<Candidate, 'kind' | 'verified_at' | 'last_recalled_at' | 'updated_at' | 'created_at'>,
  now: number,
): number => {
  const halfLife = row.kind in HALF_LIFE_DAYS ? HALF_LIFE_DAYS[row.kind] : 365
  if (halfLife === null || halfLife === undefined) return 1
  if (row.kind === 'fact' && row.verified_at) return 1
  const stamps = [row.verified_at, row.last_recalled_at, row.updated_at, row.created_at]
    .filter((s): s is string => Boolean(s))
    .map((s) => Date.parse(s))
    .filter((t) => Number.isFinite(t))
  const latest = stamps.length > 0 ? Math.max(...stamps) : now
  const ageDays = Math.max(0, (now - latest) / DAY_MS)
  return Math.exp(-ageDays / halfLife)
}

export const memoryScore = (
  row: Candidate,
  scope: ScopeTier,
  terms: number,
  now: number,
): number => {
  const text = row.rank * (isPrecise(row.matched, terms) ? 1 : WIDE_ARM_FACTOR)
  return text *
    SCOPE_BOOST[scope] *
    (KIND_WEIGHT[row.kind] ?? 1) *
    recencyFactor(row, now) *
    (row.superseded ? SUPERSEDED_PENALTY : 1)
}

export type Scored<T> = T & { score: number; why: string[] }

/** Highest first; a tie keeps the newer edit first, then the slug, so two runs agree. */
export const byScore = <T extends { score: number; updated_at?: string; slug: string }>(a: T, b: T): number =>
  b.score - a.score ||
  Date.parse(b.updated_at ?? '0') - Date.parse(a.updated_at ?? '0') ||
  a.slug.localeCompare(b.slug)

/**
 * The linked entries of the top parents, at half each parent's score, unless
 * they already ranked on their own. An entry linked from two parents keeps
 * the better of the two.
 */
export const expandLinks = <T extends { slug: string; score: number }>(
  ranked: readonly T[],
  links: ReadonlyMap<string, readonly { slug: string; rel: string }[]>,
): { slug: string; score: number; from: string; rel: string }[] => {
  const present = new Set(ranked.map((r) => r.slug))
  const best = new Map<string, { slug: string; score: number; from: string; rel: string }>()
  for (const parent of ranked.slice(0, LINK_HOP_PARENTS)) {
    for (const link of links.get(parent.slug) ?? []) {
      if (present.has(link.slug)) continue
      const score = parent.score * LINK_HOP_FACTOR
      const seen = best.get(link.slug)
      if (!seen || seen.score < score) best.set(link.slug, { slug: link.slug, score, from: parent.slug, rel: link.rel })
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
}

/** Rough tokens: a quarter of the characters, as the knowledge list has always counted them. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4)

/**
 * Pack titles first, then bodies, until the budget is spent, and say what was
 * left out. Titles are the index; a body is only worth its tokens once every
 * title that ranks above it is in.
 */
export const packBudget = <T extends { title: string; body: string }>(
  rows: readonly T[],
  budget: number,
): { rows: (T & { bodyIncluded: boolean })[]; omitted: number; spent: number } => {
  let spent = 0
  const kept: (T & { bodyIncluded: boolean })[] = []
  for (const row of rows) {
    const cost = tokensOf(row.title) + 4
    if (spent + cost > budget) break
    spent += cost
    kept.push({ ...row, bodyIncluded: false })
  }
  for (const row of kept) {
    const cost = tokensOf(row.body)
    if (spent + cost > budget) continue
    spent += cost
    row.bodyIncluded = true
  }
  return { rows: kept, omitted: rows.length - kept.length, spent }
}
