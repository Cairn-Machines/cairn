import { describe, expect, it } from 'vitest'
import { anchorJunction, EXCERPT_CAP, excerptOf, referencesIn, type AnchorRow } from './knowledge-graph'
import { assembleMap, type MapInputs } from '@/lib/knowledge-map'
import type { Junction } from '@/lib/knowledge-union'

/**
 * The edges of this graph live in prose, not in a table, so reading them out
 * has to agree exactly with what the renderer linkifies. Anywhere the two
 * disagree the map shows a connection the page does not, or hides one it does
 * — and a map that disagrees with the thing it maps is worse than none.
 */
describe('reading references out of a body', () => {
  it('finds a reference', () => {
    expect(referencesIn('See [[proxy-buffer-defaults]] for the layout.')).toEqual([
      'proxy-buffer-defaults',
    ])
  })

  it('normalises the underscore spelling, like the renderer does', () => {
    // Most references in the store are written this way. Reading them
    // literally would leave the map almost edgeless while the pages show
    // links everywhere.
    expect(referencesIn('Related: [[cache_warmup_race]]')).toEqual(['cache-warmup-race'])
  })

  it('counts a reference once however often it is repeated', () => {
    // An entry that mentions another three times is joined to it once. Left
    // uncounted, the busiest entries would look busier still.
    expect(referencesIn('[[a-slug]] and again [[a-slug]] and [[a_slug]]')).toEqual(['a-slug'])
  })

  it('ignores a reference inside a fenced code block', () => {
    // The renderer never linkifies inside a fence, because the parser hands it
    // a code node rather than text. Reading raw bodies has no such help, so an
    // EXAMPLE in a fence would otherwise become a real edge.
    const body = ['Prose [[real-one]].', '```', 'cairn know [[an-example]]', '```'].join('\n')

    expect(referencesIn(body)).toEqual(['real-one'])
  })

  it('ignores single brackets, which are ordinary markdown', () => {
    expect(referencesIn('A [link](https://example.com) and [brackets].')).toEqual([])
  })

  it('returns nothing for a body with no references', () => {
    expect(referencesIn('Just prose, no references at all.')).toEqual([])
  })

  it('handles an empty body', () => {
    expect(referencesIn('')).toEqual([])
  })
})

/**
 * What the map's hover card says about an entry (CAIRN-349). It is read out
 * of the raw body on the server, so everything the renderer would hide —
 * markdown syntax, headings, code — has to be hidden here too, or the card
 * shows asterisks and brackets the page never does.
 */
describe('the excerpt the map shows on hover', () => {
  it('takes the first line of prose, past the headings', () => {
    expect(excerptOf('# Proxy buffers\n\n## Context\n\nNginx buffers responses by default.')).toBe(
      'Nginx buffers responses by default.',
    )
  })

  it('reads markdown the way the rendered page reads', () => {
    expect(
      excerptOf('See **the** [[proxy-buffer-defaults]] and `proxy_buffering` in [the docs](https://x.y) _now_.'),
    ).toBe('See the proxy-buffer-defaults and proxy_buffering in the docs now.')
  })

  it('keeps underscores that are part of a word', () => {
    expect(excerptOf('Set cache_warmup_race off.')).toBe('Set cache_warmup_race off.')
  })

  it('skips code, tables, rules and front matter', () => {
    const body = [
      '---',
      'tags: [a]',
      '---',
      '```sh',
      'echo not prose',
      '```',
      '| a | b |',
      '|---|---|',
      '***',
      'Actually said.',
    ].join('\n')
    expect(excerptOf(body)).toBe('Actually said.')
  })

  it('skips a setext heading as well as an ATX one', () => {
    expect(excerptOf('Title here\n==========\n\nThe point.')).toBe('The point.')
  })

  it('joins a hard-wrapped paragraph, but not the next bullet', () => {
    expect(excerptOf('The first half\nand the rest.\n\nAnother paragraph.')).toBe(
      'The first half and the rest.',
    )
    expect(excerptOf('- one thing\n- another thing')).toBe('one thing')
  })

  it('does not repeat the title back', () => {
    expect(excerptOf('Proxy buffers\n\nThey are on by default.', 'Proxy buffers')).toBe(
      'They are on by default.',
    )
  })

  it('caps a long paragraph at a word, and says it was cut', () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
    const out = excerptOf(long)
    expect(out.length).toBeLessThanOrEqual(EXCERPT_CAP)
    expect(out.endsWith('…')).toBe(true)
    expect(out).not.toMatch(/\s…$/)
    expect(long.startsWith(out.slice(0, -1))).toBe(true)
  })

  it('says nothing for a body with nothing to say', () => {
    expect(excerptOf('')).toBe('')
    expect(excerptOf('# Only a heading\n\n```\ncode\n```')).toBe('')
  })
})

/**
 * A Cairn OS record on the map (COS-2417): drawn when anything joins it, read
 * by kind and short ref, its sessions one count on the hub.
 */
describe('an anchor as a hub', () => {
  const anchor = (over: Partial<AnchorRow> = {}): AnchorRow => ({
    id: 'e1',
    key: 'acme-p12',
    kind: 'project',
    title: 'Secret chantier title',
    ref: 'cos://acme/project/p12',
    alias: 'P-12',
    sessions: 0,
    projects: [],
    ...over,
  })
  const inputs = (junctions: [string, Junction][], extra: Partial<MapInputs> = {}): MapInputs => ({
    entries: [
      { id: 'k1', slug: 'alpha', title: 'Alpha', entity: null, projects: ['ACME'], sourceTaskId: 't1' },
      { id: 'k2', slug: 'beta', title: 'Beta', entity: null, projects: ['ACME'] },
    ],
    links: [],
    junctions: new Map(junctions),
    taskEdges: [],
    missing: new Map(),
    entities: [],
    refs: { references: 0, resolved: 0, withReferences: 0 },
    ...extra,
  })

  it('draws an anchor joined only by sessions, labelled by kind and alias, with one session count', () => {
    const j = { ...anchorJunction(anchor({ sessions: 3, projects: ['ACME'] })), type: 'anchor' as const }
    const graph = assembleMap(inputs([['anchor:e1', j]]))
    const hub = graph.junctions?.find((x) => x.key === 'a:acme-p12')
    expect(hub).toMatchObject({ type: 'anchor', label: 'chantier P-12', sessions: 3, project: 'ACME', around: 'cos://acme/project/p12' })
    // One hub, no session dots, and never the title.
    expect(graph.junctions?.filter((x) => x.type === 'session')).toHaveLength(0)
    expect(JSON.stringify(graph)).not.toContain('Secret chantier title')
  })

  it('labels each kind of record by its words', () => {
    expect(anchorJunction(anchor({ kind: 'organisation', ref: 'cos://acme/client/c4', alias: 'C-4' })).label).toBe('client C-4')
    expect(anchorJunction(anchor({ kind: 'lead', ref: 'cos://acme/lead/l3', alias: 'L-3' })).label).toBe('lead L-3')
    expect(anchorJunction(anchor({ kind: 'organisation', ref: 'cos://acme/org/acme', alias: 'ORG' })).label).toBe('organisation ORG')
    expect(anchorJunction(anchor({ alias: null })).label).toBe('chantier')
  })

  it('keeps a grouping without a ref off the map unless a link reaches it', () => {
    const world = { ...anchorJunction(anchor({ key: 'billing', kind: 'grouping', title: 'Billing', ref: null, alias: null })), type: 'anchor' as const }
    expect(world).toMatchObject({ label: 'Billing' })
    expect(assembleMap(inputs([['anchor:e1', world]])).junctions ?? []).toHaveLength(0)
  })

  it('joins an anchor to a drawn task, and to an entry scoped to it', () => {
    const j = { ...anchorJunction(anchor()), type: 'anchor' as const }
    const task: Junction = { key: 't:ACME-1', type: 'task', label: 'ACME-1 · Fix it', project: 'ACME', around: 'ACME-1' }
    const graph = assembleMap(
      inputs([['anchor:e1', j], ['task:t1', task]], {
        links: [{ from: 'k2', to: { type: 'anchor', id: 'e1' }, origin: 'scope', rule: null }],
        junctionEdges: [{ a: 'task:t1', b: 'anchor:e1', kind: 'anchor' }],
      }),
    )
    const has = (x: string, y: string) => graph.edges.some((e) => (e.source === x && e.target === y) || (e.source === y && e.target === x))
    expect(has('a:acme-p12', 't:ACME-1')).toBe(true)
    expect(has('a:acme-p12', 'beta')).toBe(true)
    expect(graph.junctions?.find((x) => x.key === 'a:acme-p12')?.sessions).toBeUndefined()
  })
})
