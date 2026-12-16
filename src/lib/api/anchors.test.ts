import { describe, expect, it } from 'vitest'
import { anchorKindFor, anchorWriteProblem, isCompanySession, scheduleRowId } from './anchors'
import { anchorUpsert, cosKindOf, parseMemoryUri } from '@/schemas/memory'

describe("Cairn OS records as anchors (COS-2417)", () => {
  it("lets only Cairn OS's sync key write them, not another Cairn OS key", () => {
    expect(anchorWriteProblem({ actorType: 'agent', agentName: 'cairn-sync', memorySource: 'cairn-os' })).toBeNull()
    expect(anchorWriteProblem({ actorType: 'agent', agentName: 'cairn-sync' })).toBeNull()
    expect(anchorWriteProblem({ actorType: 'agent', agentName: 'cairn', memorySource: 'cairn-os' })).toMatch(/sync key/)
    expect(anchorWriteProblem({ actorType: 'agent', agentName: 'cairn-hands', memorySource: 'cairn-os' })).toMatch(/sync key/)
    expect(anchorWriteProblem({ actorType: 'agent', agentName: 'claude-code' })).toMatch(/sync key/)
    expect(anchorWriteProblem({ actorType: 'human', agentName: undefined })).toMatch(/sync key/)
  })

  it('gives each company record its anchor kind, and anchors nothing else', () => {
    expect(anchorKindFor('cos://acme/org/acme')).toBe('organisation')
    expect(anchorKindFor('cos://acme/member/m1')).toBe('person')
    expect(anchorKindFor('cos://acme/client/c1')).toBe('organisation')
    expect(anchorKindFor('cos://acme/lead/l1')).toBe('lead')
    expect(anchorKindFor('cos://acme/project/p1')).toBe('project')
    expect(anchorKindFor('cos://acme/subject/s1')).toBe('subject')
    expect(anchorKindFor('cos://acme/entry/e1')).toMatchObject({ error: expect.stringMatching(/company records only/) })
    expect(anchorKindFor('https://example.test/x')).toMatchObject({ error: expect.any(String) })
    expect(anchorKindFor('cos://acme/lead/l1', 'project')).toMatchObject({ error: expect.stringMatching(/its anchor kind is lead/) })
  })

  it('takes no title, and a short ref only in its shape', () => {
    expect(anchorUpsert.safeParse({ ref: 'cos://acme/project/p1', alias: 'P-12' }).success).toBe(true)
    expect(anchorUpsert.safeParse({ anchors: [{ ref: 'cos://acme/org/acme', shortRef: 'ORG' }] }).success).toBe(true)
    expect(anchorUpsert.safeParse({ ref: 'cos://acme/project/p1', title: 'Website' }).success).toBe(false)
    expect(anchorUpsert.safeParse({ ref: 'cos://acme/project/p1', alias: 'p 12' }).success).toBe(false)
  })

  it('reads the organisation as a cos kind', () => {
    expect(parseMemoryUri('cos://acme/org/acme')).toMatchObject({ kind: 'org', ledger: 'acme' })
    expect(cosKindOf('cos://acme/subject/s1')).toBe('subject')
    expect(cosKindOf('gh://o/r/issue/1')).toBeNull()
  })

  it('makes a company session of a client, a lead, a member or a subject, never of a chantier or the organisation alone', () => {
    expect(isCompanySession([{ ref: 'cos://acme/client/c1' }])).toBe(true)
    expect(isCompanySession([{ ref: 'cos://acme/lead/l1' }])).toBe(true)
    expect(isCompanySession([{ ref: 'cos://acme/member/m1' }])).toBe(true)
    expect(isCompanySession([{ ref: 'cos://acme/subject/s1' }])).toBe(true)
    expect(isCompanySession([{ ref: 'cos://acme/project/p1' }, { ref: 'cos://acme/org/acme' }])).toBe(false)
    expect(isCompanySession([{ ref: null }])).toBe(false)
  })

  it('shares one row per schedule per UTC day', () => {
    expect(scheduleRowId('abc', '2026-12-16T23:59:00.000Z')).toBe('schedule:abc:2026-12-16')
    expect(scheduleRowId('abc', '2026-12-17T00:01:00.000Z')).toBe('schedule:abc:2026-12-17')
  })
})
