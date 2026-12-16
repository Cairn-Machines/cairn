import { describe, expect, it } from 'vitest'
import { anchorKindFor, anchorListProblem, anchorWriteProblem, backfillReadProblem, isCompanySession, scheduleRowId } from './anchors'
import { anchorUpsert, cosKindOf, parseMemoryUri } from '@/schemas/memory'
import { sessionUpsert } from '@/schemas/session'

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

  it('makes a stub only of company work: an explicit about, or an OpenClaw scheduled run joined to one', () => {
    for (const kind of ['client', 'lead', 'member', 'subject', 'org']) {
      expect(isCompanySession([], { about: [`cos://acme/${kind}/x1`] }), kind).toBe(true)
      expect(isCompanySession([{ ref: `cos://acme/${kind}/x1`, rule: 'explicit' }]), kind).toBe(true)
    }
    expect(isCompanySession([], { about: ['cos://acme/project/p1'] })).toBe(false)
    // A coding session that worked a task anchored to a client, or read one through cairn-os, keeps its words.
    expect(isCompanySession([{ ref: 'cos://acme/client/c1', rule: 'task' }, { ref: 'cos://acme/lead/l1', rule: 'cos-cli' }])).toBe(false)
    expect(isCompanySession([{ ref: 'cos://acme/client/c1', rule: 'cos-cli' }], { platform: 'claude', scheduled: true })).toBe(false)
    expect(isCompanySession([{ ref: 'cos://acme/client/c1', rule: 'cos-cli' }], { platform: 'openclaw', scheduled: false })).toBe(false)
    expect(isCompanySession([{ ref: 'cos://acme/client/c1', rule: 'cos-cli' }], { platform: 'openclaw', scheduled: true })).toBe(true)
    expect(isCompanySession([{ ref: 'cos://acme/project/p1', rule: 'task' }], { platform: 'openclaw', scheduled: true })).toBe(false)
    expect(isCompanySession([{ ref: null, rule: 'explicit' }])).toBe(false)
  })

  it("shares one row per owner, schedule and UTC day: never another owner's", () => {
    expect(scheduleRowId('u1', 'abc', '2026-12-16T23:59:00.000Z')).toBe('schedule:u1:abc:2026-12-16')
    expect(scheduleRowId('u1', 'abc', '2026-12-17T00:01:00.000Z')).toBe('schedule:u1:abc:2026-12-17')
    expect(scheduleRowId('u2', 'abc', '2026-12-16T10:00:00.000Z')).not.toBe(scheduleRowId('u1', 'abc', '2026-12-16T10:00:00.000Z'))
    expect(sessionUpsert.safeParse({ externalId: 'schedule:u2:abc:2026-12-16' }).success).toBe(false)
    expect(sessionUpsert.safeParse({ externalId: 'a-run' }).success).toBe(true)
  })

  it("reads the backfill for Cairn OS's server keys only, and lists anchors for Cairn OS keys and people", () => {
    expect(backfillReadProblem({ actorType: 'agent', agentName: 'cairn', memorySource: 'cairn-os' })).toBeNull()
    expect(backfillReadProblem({ actorType: 'agent', agentName: 'cairn-sync' })).toBeNull()
    expect(backfillReadProblem({ actorType: 'agent', agentName: 'cairn-hands', memorySource: 'cairn-os' })).toMatch(/server keys/)
    expect(backfillReadProblem({ actorType: 'agent', agentName: 'claude-code' })).toMatch(/server keys/)
    expect(backfillReadProblem({ actorType: 'human' })).toMatch(/server keys/)
    expect(anchorListProblem({ actorType: 'human' })).toBeNull()
    expect(anchorListProblem({ actorType: 'agent', agentName: 'cairn-hands', memorySource: 'cairn-os' })).toBeNull()
    expect(anchorListProblem({ actorType: 'agent', agentName: 'claude-code' })).toMatch(/cairn about/)
  })
})
