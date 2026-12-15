import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryFacts, linkHref } from './memory-facts'

const html = renderToStaticMarkup(
  <MemoryFacts
    slug="pool-cap"
    kind="lesson"
    state="active"
    source="cairn-os"
    expiresAt="2027-01-31T00:00:00.000Z"
    anchors={[
      { key: 'acme', kind: 'organisation', ref: 'cos://cairn/client/7', title: 'Acme' },
      { key: 'cos-cairn-member-4', kind: 'person', ref: 'cos://cairn/member/4', title: 'cos-cairn-member-4' },
    ]}
    links={[
      { direction: 'out', rel: 'about', target: 'cos://cairn/client/7', targetKind: 'uri', origin: 'explicit' },
      { direction: 'out', rel: 'supports', target: 'CAI-42', targetKind: 'task', origin: 'explicit' },
      { direction: 'out', rel: 'relates', target: 'pool-tenant', targetKind: 'knowledge', origin: 'body' },
      { direction: 'in', rel: 'derived_from', target: 'day-2026-12-14', targetKind: 'knowledge', origin: 'dream' },
    ]}
  />,
)

describe('the memory facts of an entry', () => {
  it('says its kind, state, expiry and source', () => {
    expect(html).toContain('lesson')
    expect(html).toContain('active · until 2027-01-31')
    expect(html).toContain('cairn-os')
  })

  it('lists its anchors, a person by reference only', () => {
    expect(html).toContain('Acme')
    expect(html).toContain('organisation · cos://cairn/client/7')
    expect(html).toContain('href="/knowledge/graph?around=cos%3A%2F%2Fcairn%2Fmember%2F4"')
  })

  it('lists links out and in, each to where it opens, and links its graph', () => {
    expect(html).toContain('href="/projects/CAI/tasks/42"')
    expect(html).toContain('href="/knowledge/pool-tenant"')
    expect(html).toContain('href="/knowledge/day-2026-12-14"')
    expect(html).toContain('knowledge · dream')
    expect(html).toContain('href="/knowledge/graph?around=pool-cap"')
    expect(html.indexOf('Links out')).toBeLessThan(html.indexOf('pool-tenant'))
    expect(html.indexOf('Links in')).toBeLessThan(html.indexOf('day-2026-12-14'))
  })

  it('says none rather than leaving a blank', () => {
    const empty = renderToStaticMarkup(
      <MemoryFacts slug="x" kind="fact" state="active" source={null} expiresAt={null} anchors={[]} links={[]} />,
    )
    expect(empty).toContain('written here')
    expect(empty.match(/>none</g)).toHaveLength(3)
  })

  it('opens Lab subjects and URIs, and leaves a session as text', () => {
    expect(linkHref('subject', 'LAB-12')).toBe('/lab/subjects/12')
    expect(linkHref('uri', 'gh://o/r/issue/1')).toBe('/knowledge/graph?around=gh%3A%2F%2Fo%2Fr%2Fissue%2F1')
    expect(linkHref('session', 'abc')).toBeNull()
  })
})
