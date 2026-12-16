import { describe, expect, it } from 'vitest'
import { islandsOver, kindOf, unionGraph, type Junction, type UnionInput } from './knowledge-union'

const task = (id: string, ref: string, project = 'AA'): [string, Junction] => [
  `task:${id}`,
  { key: `t:${ref}`, type: 'task', label: `${ref} · a task`, project, around: ref },
]

const base = (over: Partial<UnionInput> = {}): UnionInput => ({
  entries: [
    { id: 'e1', slug: 'alpha', projects: ['AA'], sourceTaskId: 't1' },
    { id: 'e2', slug: 'beta', projects: ['AA'] },
    { id: 'e3', slug: 'gamma', projects: ['BB'] },
    { id: 'e4', slug: 'lonely', projects: [] },
  ],
  links: [],
  junctions: new Map([task('t1', 'AA-1'), task('t2', 'AA-2'), task('t3', 'BB-3', 'BB'), task('t9', 'AA-9')]),
  ...over,
})

describe('the union of links (CAIRN-463)', () => {
  it('names each stored link by kind, from who made it and by which rule', () => {
    expect(kindOf({ origin: 'body', rule: 'wiki', to: { type: 'entry' } })).toBe('reference')
    expect(kindOf({ origin: 'body', rule: 'wiki-guess', to: { type: 'entry' } })).toBe('guess')
    expect(kindOf({ origin: 'body', rule: 'task-ref', to: { type: 'task' } })).toBe('mention')
    expect(kindOf({ origin: 'mention', rule: 'note-mention', to: { type: 'task' } })).toBe('mention')
    expect(kindOf({ origin: 'body', rule: 'anchor-uri', to: { type: 'anchor' } })).toBe('anchor')
    expect(kindOf({ origin: 'explicit', rule: null, to: { type: 'entry' } })).toBe('link')
    expect(kindOf({ origin: 'explicit', rule: null, to: { type: 'uri' } })).toBe('anchor')
    expect(kindOf({ origin: 'dream', rule: null, to: { type: 'entry' } })).toBe('dream')
    // A row from before rules: the body mirror of 096.
    expect(kindOf({ origin: 'body', rule: null, to: { type: 'entry' } })).toBe('reference')
    expect(kindOf({ origin: 'body', rule: null, to: { type: 'task' } })).toBe('mention')
  })

  it('draws one edge per pair, the most deliberate kind winning, and never a self-loop', () => {
    const u = unionGraph(base({
      links: [
        { from: 'e1', to: { type: 'entry', id: 'e2' }, origin: 'body', rule: 'wiki' },
        { from: 'e2', to: { type: 'entry', id: 'e1' }, origin: 'dream' },
        { from: 'e1', to: { type: 'entry', id: 'e2' }, origin: 'explicit' },
        { from: 'e1', to: { type: 'entry', id: 'e1' }, origin: 'explicit' },
        { from: 'e1', to: { type: 'task', id: 't1' }, origin: 'body', rule: 'task-ref' },
      ],
    }))
    expect(u.edges).toEqual([
      { source: 'alpha', target: 'beta', kind: 'link' },
      { source: 'alpha', target: 't:AA-1', kind: 'mention' },
    ])
    expect(u.degree.get('alpha')).toBe(2)
  })

  it('joins an entry to the task and session it was learned on', () => {
    const junctions = new Map([...base().junctions, ['session:s1', { key: 'se:s1', type: 'session', label: 'A session', project: null }] as [string, Junction]])
    const u = unionGraph(base({
      junctions,
      entries: [{ id: 'e1', slug: 'alpha', projects: [], sourceTaskId: 't1', sourceSessionId: 's1' }],
    }))
    expect(u.edges.map((e) => [e.target, e.kind])).toEqual([['se:s1', 'learned'], ['t:AA-1', 'learned']])
  })

  it('never draws what the caller may not read: an edge to an entry or a junction not on the map is dropped', () => {
    const u = unionGraph(base({
      links: [
        // e5 is proposed, archived or superseded: not in the entries handed in.
        { from: 'e1', to: { type: 'entry', id: 'e5' }, origin: 'explicit' },
        { from: 'e5', to: { type: 'entry', id: 'e2' }, origin: 'explicit' },
        // A task that does not exist any more.
        { from: 'e2', to: { type: 'task', id: 'gone' }, origin: 'body', rule: 'task-ref' },
      ],
    }))
    expect(u.edges.map((e) => e.target)).toEqual(['t:AA-1'])
    expect(u.junctions.map((j) => j.key)).toEqual(['t:AA-1'])
  })

  it('follows the work graph one step: only between tasks an entry already reaches', () => {
    const u = unionGraph(base({
      links: [{ from: 'e3', to: { type: 'task', id: 't3' }, origin: 'body', rule: 'task-ref' }],
      taskEdges: [
        { a: 't1', b: 't3' },
        // t2 and t9 are joined to no entry, so they are not drawn and neither is this.
        { a: 't2', b: 't9' },
        { a: 't1', b: 't2' },
      ],
    }))
    expect(u.edges).toContainEqual({ source: 't:AA-1', target: 't:BB-3', kind: 'work' })
    expect(u.edges.some((e) => e.source === 't:AA-2' || e.target === 't:AA-2')).toBe(false)
    // alpha and gamma now meet through their tasks.
    const { of } = islandsOver(['alpha', 'beta', 'gamma', 'lonely'], u.edges, (id) => !id.includes(':'))
    expect(of.get('alpha')).toBe(of.get('gamma'))
  })

  it('counts as loose only what is joined to nothing at all', () => {
    const u = unionGraph(base({ links: [{ from: 'e2', to: { type: 'entry', id: 'e3' }, origin: 'body', rule: 'wiki' }] }))
    expect(u.loose).toEqual(['lonely'])
  })

  it('sizes islands in entries, largest first, with an entry joined to nothing in none', () => {
    const { sizes, of } = islandsOver(
      ['a', 'b', 'c', 'd', 'e'],
      [
        { source: 'a', target: 't:X-1' },
        { source: 'b', target: 't:X-1' },
        { source: 'c', target: 't:X-2' },
        { source: 'd', target: 'e' },
      ],
      (id) => !id.includes(':'),
    )
    expect(sizes).toEqual([2, 2, 1])
    expect(of.has('a')).toBe(true)
    expect(of.get('a')).toBe(of.get('b'))
    expect(of.has('t:X-1')).toBe(false)
  })
})
