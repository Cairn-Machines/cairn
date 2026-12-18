/**
 * How the knowledge of a record's bound projects is ordered for it, pure
 * (COS-2417 follow-up). A Croft anchor holds no words of the record, so its
 * relevance is read from what Croft itself ties to the record:
 *
 *   score = kind × recency × specificity × names × task × session × text
 *
 * - kind and recency as recall ranks them (memory-rank.ts);
 * - specificity: filed under the record's projects alone counts in full, an
 *   entry shared with other projects from half up;
 * - names × 2: its title or body names the record (its address, or its short
 *   ref P-12);
 * - task × 1.6: learned on, or linked to, a task anchored to the record;
 * - session × 1.4: learned in a session that names the record;
 * - text: 1 + 3 × ts_rank against the words most of the record's tasks and
 *   sessions share, halved on the wide arm; one word in common is chance,
 *   so it takes two (or the only one there is).
 */

import { byScore, isPrecise, KIND_WEIGHT, recencyFactor, WIDE_ARM_FACTOR } from './memory-rank'

export const ANCHOR_KNOWLEDGE_MAX = 12
export const NAMES_BOOST = 2
export const TASK_BOOST = 1.6
export const SESSION_BOOST = 1.4
export const TEXT_WEIGHT = 3
export const RECORD_TERMS = 8

export type BoundCandidate = {
  slug: string
  title: string
  kind: string
  state: string
  source: string | null
  verified_at: string | null
  created_at: string
  updated_at: string
  last_recalled_at: string | null
  /** Every project it is filed under, and of those the record's own. */
  projects: number
  bound: string[]
  names: boolean
  onTask: boolean
  fromSession: boolean
  /** ts_rank against the record's words, and how many it matched; 0 without them. */
  rank: number
  matched: number
}

export type RankedKnowledge = BoundCandidate & { score: number; why: string[] }

export const boundScore = (row: BoundCandidate, terms: number, now: number, label: string): { score: number; why: string[] } => {
  const why = [`project ${row.bound.join(',')}`]
  const specificity = row.projects > 0 ? Math.min(1, row.bound.length / row.projects) : 1
  let score = (KIND_WEIGHT[row.kind] ?? 1) * recencyFactor(row, now) * (0.5 + 0.5 * specificity)
  if (row.names) { score *= NAMES_BOOST; why.push(`names ${label}`) }
  if (row.onTask) { score *= TASK_BOOST; why.push('on a task about it') }
  if (row.fromSession) { score *= SESSION_BOOST; why.push('from a session on it') }
  if (terms > 0 && row.matched >= Math.min(2, terms)) {
    score *= 1 + TEXT_WEIGHT * row.rank * (isPrecise(row.matched, terms) ? 1 : WIDE_ARM_FACTOR)
    why.push(`matched ${row.matched}/${terms} of its words`)
  }
  return { score, why }
}

/** Highest first, the newer edit then the slug on a tie, at most `max`. */
export const rankBound = (rows: readonly BoundCandidate[], terms: number, now: number, label: string, max = ANCHOR_KNOWLEDGE_MAX): RankedKnowledge[] =>
  rows.map((row) => ({ ...row, ...boundScore(row, terms, now, label) })).sort(byScore).slice(0, Math.max(0, max))

/**
 * The words that say what a record is about, from the texts Croft ties to it
 * (its tasks' titles, the requests of the sessions that name it): the terms
 * most texts share first, then the earliest seen.
 */
export const commonTerms = (perText: readonly (readonly string[])[], max = RECORD_TERMS): string[] => {
  const seen = new Map<string, { n: number; at: number }>()
  let at = 0
  for (const terms of perText) {
    for (const term of new Set(terms)) {
      const hit = seen.get(term)
      if (hit) hit.n++
      else seen.set(term, { n: 1, at: at++ })
    }
  }
  return [...seen].sort((a, b) => b[1].n - a[1].n || a[1].at - b[1].at).slice(0, max).map(([term]) => term)
}

/**
 * The short ref as a Postgres regex word (P-5, not P-50 or AP-5), to tell an
 * entry that names the record; null for one with no number (ORG), too common
 * a word to count.
 */
export const aliasPattern = (alias: string | null): string | null =>
  alias && /^[A-Z]{1,6}-\d{1,9}$/.test(alias) ? `(^|[^[:alnum:]-])${alias}($|[^[:alnum:]])` : null
