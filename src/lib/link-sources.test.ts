import { describe, expect, it } from 'vitest'
import { LINK_KINDS, LINK_SOURCES, linkSource } from './link-sources'

describe('link sources (CAIRN-463)', () => {
  it('names every rule migration 100 writes, once, with a kind the map draws', () => {
    const ids = LINK_SOURCES.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const rule of ['wiki', 'wiki-guess', 'task-ref', 'subject-ref', 'anchor-uri', 'note-mention', 'explicit', 'dream', 'task:title']) {
      expect(ids).toContain(rule)
    }
    for (const s of LINK_SOURCES) expect(LINK_KINDS).toContain(s.kind)
  })

  it('still labels a source it has not met, rather than dropping its count', () => {
    expect(linkSource('task:review')).toMatchObject({ id: 'task:review', kind: 'work', label: 'task:review' })
    expect(linkSource('wiki').kind).toBe('reference')
  })
})
