import { describe, expect, it } from 'vitest'
import {
  ANCHOR_KNOWLEDGE_MAX,
  NAMES_BOOST,
  aliasPattern,
  boundScore,
  commonTerms,
  rankBound,
  type BoundCandidate,
} from './anchor-knowledge-rank'

const NOW = Date.parse('2026-12-15T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString()

const row = (over: Partial<BoundCandidate> = {}): BoundCandidate => ({
  slug: 's', title: 't', kind: 'fact', state: 'active', source: null,
  verified_at: null, created_at: daysAgo(0), updated_at: daysAgo(0), last_recalled_at: null,
  projects: 1, bound: ['ACME'], names: false, onTask: false, fromSession: false, rank: 0, matched: 0, ...over,
})

describe('the score of a bound project entry for its record', () => {
  it('says which project brought it, and nothing more when nothing ties it to the record', () => {
    expect(boundScore(row(), 0, NOW, 'P-12')).toEqual({ score: 1, why: ['project ACME'] })
  })

  it('doubles an entry that names the record, and says so', () => {
    const named = boundScore(row({ names: true }), 0, NOW, 'P-12')
    expect(named.score).toBeCloseTo(NAMES_BOOST, 6)
    expect(named.why).toEqual(['project ACME', 'names P-12'])
  })

  it('ranks an entry shared with other projects below one filed under the record alone', () => {
    const shared = boundScore(row({ projects: 4 }), 0, NOW, 'P-12').score
    expect(shared).toBeCloseTo(0.5 + 0.5 * 0.25, 6)
    expect(shared).toBeLessThan(boundScore(row(), 0, NOW, 'P-12').score)
  })

  it("adds the record's tasks, its sessions and its words", () => {
    const tied = boundScore(row({ onTask: true, fromSession: true, rank: 0.2, matched: 2 }), 4, NOW, 'P-12')
    expect(tied.score).toBeCloseTo(1.6 * 1.4 * (1 + 3 * 0.2), 6)
    expect(tied.why).toEqual(['project ACME', 'on a task about it', 'from a session on it', 'matched 2/4 of its words'])
  })

  it('halves the text boost on the wide arm, and ignores one word in common or no words', () => {
    expect(boundScore(row({ rank: 0.2, matched: 2 }), 5, NOW, 'P-12').score).toBeCloseTo(1 + 3 * 0.2 * 0.5, 6)
    expect(boundScore(row({ rank: 0.2, matched: 1 }), 4, NOW, 'P-12')).toEqual({ score: 1, why: ['project ACME'] })
    expect(boundScore(row({ rank: 0.2, matched: 1 }), 1, NOW, 'P-12').score).toBeCloseTo(1 + 3 * 0.2, 6)
    expect(boundScore(row({ rank: 0.2, matched: 1 }), 0, NOW, 'P-12').score).toBe(1)
  })

  it('weighs kind and age as recall does: an episode below a fact, an old lesson below a new one', () => {
    expect(boundScore(row({ kind: 'episode' }), 0, NOW, 'P-12').score).toBeCloseTo(0.6, 6)
    const old = row({ kind: 'lesson', updated_at: daysAgo(120), created_at: daysAgo(120) })
    expect(boundScore(old, 0, NOW, 'P-12').score).toBeCloseTo(Math.exp(-1), 6)
  })
})

describe('ranking and the cap', () => {
  it('puts what names the record first, keeps the newer edit first on a tie, and caps', () => {
    const rows = Array.from({ length: 20 }, (_, i) => row({ slug: `e${String(i).padStart(2, '0')}`, updated_at: daysAgo(i), created_at: daysAgo(i), kind: 'decision' }))
    rows.push(row({ slug: 'named', names: true, updated_at: daysAgo(300), created_at: daysAgo(300), kind: 'decision' }))
    const ranked = rankBound(rows, 0, NOW, 'P-12')
    expect(ranked).toHaveLength(ANCHOR_KNOWLEDGE_MAX)
    expect(ranked[0]?.slug).toBe('named')
    expect(ranked.slice(1, 4).map((r) => r.slug)).toEqual(['e00', 'e01', 'e02'])
    expect(rankBound(rows, 0, NOW, 'P-12', 3)).toHaveLength(3)
  })
})

describe("the record's words", () => {
  it('takes the terms most texts share first, then the earliest seen', () => {
    expect(commonTerms([['importer', 'semicolon'], ['export', 'importer'], ['importer', 'export', 'quote']], 3))
      .toEqual(['importer', 'export', 'semicolon'])
  })

  it('counts a term once per text, and is empty with no texts', () => {
    expect(commonTerms([['deploy', 'deploy', 'deploy'], ['tags']])).toEqual(['deploy', 'tags'])
    expect(commonTerms([])).toEqual([])
  })
})

describe('the short ref as a word', () => {
  it('builds a Postgres word pattern for a numbered ref only', () => {
    expect(aliasPattern('P-12')).toBe('(^|[^[:alnum:]-])P-12($|[^[:alnum:]])')
    expect(aliasPattern('ORG')).toBeNull()
    expect(aliasPattern(null)).toBeNull()
    expect(aliasPattern('P-1|.*')).toBeNull()
  })
})
