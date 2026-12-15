import { describe, expect, it } from 'vitest'
import {
  archiveCap,
  capProblems,
  clipEpisode,
  dreamStamp,
  episodeSlug,
  EPISODE_MAX_CHARS,
  learnedLines,
  monthOf,
  NIGHT_CAPS,
  outsidePlan,
  EPISODE_LINKS_CAP,
  stampProblem,
} from './memory-dream'

const NOW = Date.parse('2026-12-16T03:30:00Z')

describe("the night's caps", () => {
  it('archives at most 5% of the active store', () => {
    expect(archiveCap(3773)).toBe(188)
    expect(archiveCap(19)).toBe(0)
  })

  it('passes a night inside every cap', () => {
    expect(capProblems({ episodes: [1, 2], links: Array(NIGHT_CAPS.links).fill(0), proposals: [{ op: 'archive' }] }, 100)).toEqual([])
  })

  it('names every cap a night goes over', () => {
    const problems = capProblems({
      episodes: [],
      links: Array(NIGHT_CAPS.links + 1).fill(0),
      proposals: [
        ...Array(NIGHT_CAPS.contradiction + 1).fill({ op: 'contradiction' }),
        { op: 'archive' }, { op: 'archive' },
      ],
    }, 20)
    expect(problems).toEqual([
      `${NIGHT_CAPS.links + 1} links, at most ${NIGHT_CAPS.links} a night`,
      `${NIGHT_CAPS.contradiction + 1} contradiction proposals, at most ${NIGHT_CAPS.contradiction}`,
      '2 archive proposals, at most 1 (5% of 20 active entries)',
    ])
  })
})

describe('the stamp', () => {
  const NONCE = 'a'.repeat(32)
  it('holds for the day it was drawn, for twelve hours', () => {
    const stamp = dreamStamp('2026-12-15', NOW - 3_600_000, NONCE)
    expect(stampProblem(stamp, '2026-12-15', NOW)).toBeNull()
    expect(stampProblem(stamp, '2026-12-14', NOW)).toContain('drawn for 2026-12-15')
    expect(stampProblem(dreamStamp('2026-12-15', NOW - 13 * 3_600_000, NONCE), '2026-12-15', NOW)).toContain('older than 12 hours')
    expect(stampProblem('2026-12-15.banana', '2026-12-15', NOW)).toContain('not drawn by the server')
  })

  it('needs the random token the server keeps, not just a day and a time', () => {
    expect(stampProblem(`2026-12-15.${NOW - 1000}`, '2026-12-15', NOW)).toContain('not drawn by the server')
    expect(stampProblem(dreamStamp('2026-12-15', NOW - 1000, 'guess'), '2026-12-15', NOW)).toContain('not drawn by the server')
  })
})

describe('an apply stays inside its plan', () => {
  const allowed = { sessions: ['s1'], tasks: ['COS-1'], slugs: ['a', 'b'] }
  const none = { episodes: [], links: [], proposals: [] }

  it('passes what the plan offered', () => {
    expect(outsidePlan({
      episodes: [{ sessions: ['s1'], tasks: ['cos-1'] }],
      links: [{ slug: 'a', to: 'b' }, { slug: 'a', to: 'COS-1' }],
      proposals: [{ op: 'promote', session: 's1' }, { op: 'supersede', slug: 'a', other: 'b' }],
    }, allowed)).toEqual([])
  })

  it('names every session, task and entry it was never shown', () => {
    expect(outsidePlan({
      ...none,
      episodes: [{ sessions: ['s9'], tasks: ['COS-9'] }],
      links: [{ slug: 'secret-note', to: 'a' }],
      proposals: [{ op: 'archive', slug: 'someone-elses' }, { op: 'promote' }],
    }, allowed)).toEqual([
      'session s9', 'task COS-9', 'entry secret-note', 'entry someone-elses', 'a promotion without a planned session (none)',
    ])
  })

  it('caps what one episode cites', () => {
    const many = Array.from({ length: EPISODE_LINKS_CAP + 1 }, () => 's1')
    expect(outsidePlan({ ...none, episodes: [{ sessions: many, tasks: [] }] }, allowed)[0]).toContain(`over ${EPISODE_LINKS_CAP}`)
  })
})

describe('episodes', () => {
  it('are at most 1,500 characters, cut at a line', () => {
    const long = Array.from({ length: 200 }, (_, i) => `line ${i} of the day`).join('\n')
    const clipped = clipEpisode(long)
    expect(clipped.length).toBeLessThanOrEqual(EPISODE_MAX_CHARS)
    expect(clipped.endsWith('\n…')).toBe(true)
    expect(clipEpisode('short')).toBe('short')
  })

  it('are kept one per day for the instance and one per project, and fold into their month', () => {
    expect(episodeSlug('2026-12-15')).toBe('day-2026-12-15')
    expect(episodeSlug('2026-12-15', 'COS')).toBe('day-2026-12-15-cos')
    expect(monthOf('day-2026-06-02-cos')).toEqual({ month: '2026-06', suffix: 'cos' })
    expect(monthOf('day-2026-06-02')).toEqual({ month: '2026-06', suffix: '' })
    expect(monthOf('dream-2026-06-02')).toBeNull()
  })
})

describe("a session's learned lines", () => {
  it('are one claim each, without bullets, blanks or fragments', () => {
    expect(learnedLines('- Supavisor caps pools at 15\n\n* ok\n2. The factory refuses labels it does not own\n')).toEqual([
      'Supavisor caps pools at 15',
      'The factory refuses labels it does not own',
    ])
    expect(learnedLines(null)).toEqual([])
  })
})
