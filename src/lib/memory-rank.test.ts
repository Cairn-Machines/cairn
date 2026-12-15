import { describe, expect, it } from 'vitest'
import {
  byScore,
  expandLinks,
  isPrecise,
  memoryScore,
  packBudget,
  recencyFactor,
  SCOPE_BOOST,
  SUPERSEDED_PENALTY,
  type Candidate,
} from './memory-rank'

const NOW = Date.parse('2026-12-15T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString()

const row = (over: Partial<Candidate> = {}): Candidate => ({
  id: 'id', slug: 's', title: 't', body: '', kind: 'fact', state: 'active', source: null,
  rank: 0.5, matched: 2, superseded: false, verified_at: null,
  created_at: daysAgo(0), updated_at: daysAgo(0), last_recalled_at: null, ...over,
})

describe('the precise arm', () => {
  it('needs half the terms, and two when there are two', () => {
    expect(isPrecise(1, 1)).toBe(true)
    expect(isPrecise(1, 2)).toBe(false)
    expect(isPrecise(2, 4)).toBe(true)
    expect(isPrecise(2, 5)).toBe(false)
    expect(isPrecise(0, 0)).toBe(true)
  })
})

describe('recency', () => {
  it('halves a fact in a year, as exp(-age/365)', () => {
    expect(recencyFactor(row({ updated_at: daysAgo(365), created_at: daysAgo(365) }), NOW)).toBeCloseTo(Math.exp(-1), 6)
  })

  it('decays a lesson faster than a fact', () => {
    const age = { updated_at: daysAgo(120), created_at: daysAgo(120) }
    expect(recencyFactor(row({ kind: 'lesson', ...age }), NOW)).toBeCloseTo(Math.exp(-1), 6)
    expect(recencyFactor(row({ kind: 'lesson', ...age }), NOW)).toBeLessThan(recencyFactor(row(age), NOW))
  })

  it('does not decay a decision, a preference or a verified fact', () => {
    const old = { updated_at: daysAgo(900), created_at: daysAgo(900) }
    expect(recencyFactor(row({ kind: 'decision', ...old }), NOW)).toBe(1)
    expect(recencyFactor(row({ kind: 'preference', ...old }), NOW)).toBe(1)
    expect(recencyFactor(row({ verified_at: daysAgo(900), ...old }), NOW)).toBe(1)
  })

  it('counts age from the later of the last recall and the last edit', () => {
    const recalled = row({ kind: 'lesson', updated_at: daysAgo(400), created_at: daysAgo(400), last_recalled_at: daysAgo(0) })
    expect(recencyFactor(recalled, NOW)).toBe(1)
  })
})

describe('the score', () => {
  it('multiplies text, scope, kind, recency and the superseded penalty', () => {
    const base = row({ rank: 0.4, matched: 2 })
    expect(memoryScore(base, 'project', 2, NOW)).toBeCloseTo(0.4, 6)
    expect(memoryScore(base, 'about', 2, NOW)).toBeCloseTo(0.4 * SCOPE_BOOST.about, 6)
    expect(memoryScore(row({ rank: 0.4, kind: 'decision' }), 'instance', 2, NOW)).toBeCloseTo(0.4 * 0.6 * 1.1, 6)
    expect(memoryScore(row({ rank: 0.4, superseded: true }), 'project', 2, NOW)).toBeCloseTo(0.4 * SUPERSEDED_PENALTY, 6)
    expect(memoryScore(row({ rank: 0.4, matched: 1 }), 'project', 4, NOW)).toBeCloseTo(0.2, 6)
  })

  it('ranks narrower above wider at equal text, as the scope tiers say', () => {
    const tiers = (['about', 'project', 'anchor', 'person', 'instance'] as const)
      .map((tier) => ({ slug: tier, score: memoryScore(row(), tier, 2, NOW) }))
      .sort(byScore)
    expect(tiers.map((t) => t.slug)).toEqual(['about', 'project', 'anchor', 'person', 'instance'])
  })

  it('puts an episode below a fact that says the same', () => {
    expect(memoryScore(row({ kind: 'episode' }), 'project', 2, NOW)).toBeLessThan(memoryScore(row(), 'project', 2, NOW))
  })
})

describe('one hop of links', () => {
  it('follows the top five at half the parent score, keeping the best parent, never repeating a ranked entry', () => {
    const ranked = [{ slug: 'a', score: 1 }, { slug: 'b', score: 0.8 }]
    const links = new Map([
      ['a', [{ slug: 'x', rel: 'relates' }, { slug: 'b', rel: 'supports' }]],
      ['b', [{ slug: 'x', rel: 'supports' }, { slug: 'y', rel: 'derived_from' }]],
    ])
    expect(expandLinks(ranked, links)).toEqual([
      { slug: 'x', score: 0.5, from: 'a', rel: 'relates' },
      { slug: 'y', score: 0.4, from: 'b', rel: 'derived_from' },
    ])
  })
})

describe('the budget', () => {
  it('packs titles first, then bodies in rank order, and counts what it left out', () => {
    const rows = [
      { title: 'a'.repeat(40), body: 'b'.repeat(400) },
      { title: 'c'.repeat(40), body: 'd'.repeat(40) },
      { title: 'e'.repeat(4000), body: '' },
    ]
    const packed = packBudget(rows, 100)
    expect(packed.rows).toHaveLength(2)
    expect(packed.omitted).toBe(1)
    expect(packed.rows.map((r) => r.bodyIncluded)).toEqual([false, true])
    expect(packed.spent).toBeLessThanOrEqual(100)
  })
})
