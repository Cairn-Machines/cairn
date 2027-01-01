import { describe, expect, it } from 'vitest'
import {
  archiveCap,
  capProblems,
  DREAM_LINK_RELS,
  clipEpisode,
  dreamStamp,
  episodeSlug,
  EPISODE_MAX_CHARS,
  learnedLines,
  monthOf,
  NIGHT_CAPS,
  EPISODE_LINKS_CAP,
  stampProblem,
  withinPlan,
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
  const good = {
    episodes: [{ sessions: ['s1'], tasks: ['cos-1'] }],
    links: [{ slug: 'a', to: 'b', rel: 'relates' }, { slug: 'a', to: 'COS-1', rel: 'about' }],
    proposals: [{ op: 'promote', session: 's1' }, { op: 'supersede', slug: 'a', other: 'b' }],
  }

  it('keeps what the plan offered', () => {
    expect(withinPlan(good, allowed)).toEqual({ kept: good, dropped: [] })
  })

  it('drops each item naming something it was never shown, says which, and keeps the rest', () => {
    expect(withinPlan({
      episodes: [...good.episodes, { sessions: ['s1', 's9'], tasks: ['COS-9'] }],
      links: [{ slug: 'secret-note', to: 'a', rel: 'relates' }, { slug: 'a', to: 'COS-9', rel: 'relates' }, ...good.links],
      proposals: [{ op: 'archive', slug: 'someone-elses' }, { op: 'promote' }, { op: 'supersede', slug: 'a', other: 'z' }, ...good.proposals],
    }, allowed)).toEqual({
      kept: good,
      dropped: [
        'episode 2: session s9, task COS-9',
        'link 1: entry secret-note',
        'link 2: link target COS-9',
        'proposal 1 (archive): entry someone-elses',
        'proposal 2 (promote): a promotion without a planned session (none)',
        'proposal 3 (supersede): entry z',
      ],
    })
  })

  it('drops an episode that cites too much, and only that one', () => {
    const atCap = { sessions: Array.from({ length: EPISODE_LINKS_CAP }, () => 's1'), tasks: [] }
    const over = { sessions: atCap.sessions, tasks: ['COS-1'] }
    expect(withinPlan({ ...none, episodes: [over, atCap] }, allowed)).toEqual({
      kept: { ...none, episodes: [atCap] },
      dropped: [`episode 1: cites over ${EPISODE_LINKS_CAP} sessions and tasks`],
    })
  })

  it('drops a link of a type the dream may not write, the ones the store knows included', () => {
    const link = (rel: string) => ({ slug: 'a', to: 'b', rel })
    const { kept, dropped } = withinPlan({ ...none, links: [link('supersedes'), link('contradicts'), link('caused_by'), ...DREAM_LINK_RELS.map(link)] }, allowed)
    expect(kept.links.map((l) => l.rel)).toEqual(['relates', 'supports', 'about', 'derived_from', 'follows'])
    expect(dropped).toEqual(['supersedes', 'contradicts', 'caused_by'].map((rel, i) => `link ${i + 1}: link type "${rel}" is not one the dream may write`))
  })

  it('says a few of many strangers, and how many more', () => {
    const { dropped } = withinPlan({ ...none, episodes: [{ sessions: ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7'], tasks: [] }] }, allowed)
    expect(dropped).toEqual(['episode 1: session x1, session x2, session x3, session x4, session x5 and 2 more'])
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
