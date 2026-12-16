import { describe, expect, it } from 'vitest'
import { AGENT_ACCEPT_CAP, AGENT_REJECT_CAP, anchorKeyFor, anchorProblem, erasedMark, mayForget, mayForgetAbout, memoryWordsProblem, settleProblem, type ResolvedTarget } from './memory'
import { memorySourceOf, personScopeProblem, reservedSlugProblem } from './memory-access'
import { mayRescope } from './knowledge'
import type { Actor } from './auth'

const agent = (over: Partial<Actor> = {}): Actor => ({
  userId: 'u1', actorType: 'agent', actorId: 'claude-code · Cal', userDisplayName: 'Cal', role: 'member',
  rateKey: 'k', sessionId: null, agentName: 'claude-code', keyId: 'key-claude', ...over,
})
const person = agent({ actorType: 'human', actorId: 'Cal', agentName: undefined })

const uri = (u: string): ResolvedTarget => ({ raw: u, target: { uri: u }, uri: u, label: u })
const anchor = (kind: string): ResolvedTarget => ({
  raw: 'acme', target: { entityId: 'e1' }, anchor: { id: 'e1', key: 'acme', kind, ref: null }, label: 'acme',
})

describe('what a memory may say', () => {
  it('refuses personal data about a lead, an organisation or a person, naming where it belongs', () => {
    expect(memoryWordsProblem('Write to jane@example.test', [uri('cos://cairn/lead/1')], false)).toContain('e-mail address')
    expect(memoryWordsProblem('Call 06 12 34 56 78', [anchor('organisation')], false)).toContain('phone number')
    expect(memoryWordsProblem('Lives at 12 rue des Lilas', [], true)).toContain('postal address')
  })

  it("refuses another system's record data, and says which system holds it", () => {
    const refusal = memoryWordsProblem('The quote came to 12 000 €', [uri('cos://cairn/lead/1')], false)
    expect(refusal).toContain('Affaires (cos://cairn/lead/1)')
  })

  it("checks personal data on any anchor that points at a record, a grouping included", () => {
    const grouping = { raw: 'team', target: { entityId: 'e2' }, anchor: { id: 'e2', key: 'team', kind: 'grouping', ref: 'cos://cairn/member/4' }, label: 'team' }
    expect(memoryWordsProblem('Call 06 12 34 56 78', [grouping], false)).toContain('phone number')
  })

  it('lets an engineering fact carry an address that is not about anyone', () => {
    expect(memoryWordsProblem('Alerts go to ops@example.test', [anchor('system')], false)).toBeNull()
    expect(memoryWordsProblem('The quote export takes 12 000 € worth of rows', [], false)).toBeNull()
  })
})

describe('who may erase', () => {
  it('lets a person, the erasure key, or the very key that wrote it forget one entry', () => {
    const shared = { authorKeyId: 'key-other', people: [] }
    expect(mayForget(person, shared)).toBe(true)
    expect(mayForget(agent({ agentName: 'erasure', keyId: 'key-erasure' }), shared)).toBe(true)
    expect(mayForget(agent(), { authorKeyId: 'key-claude', people: [] })).toBe(true)
    expect(mayForget(agent(), shared)).toBe(false)
  })

  it('matches "its own key" on the key id, never the label a user can rename', () => {
    // Another key whose display label was set to read like the writer's.
    const lookalike = agent({ keyId: 'key-lookalike', actorId: 'claude-code · Cal' })
    expect(mayForget(lookalike, { authorKeyId: 'key-claude', people: [] })).toBe(false)
    expect(mayForget(agent({ keyId: undefined }), { authorKeyId: null, people: [] })).toBe(false)
  })

  it("leaves a person's own memory to that person (and the erasure key)", () => {
    const theirs = { authorKeyId: 'key-claude', people: ['u2'] }
    expect(mayForget(person, theirs)).toBe(false)
    expect(mayForget(agent(), theirs)).toBe(false)
    expect(mayForget({ ...person, userId: 'u2' }, theirs)).toBe(true)
    expect(mayForget(agent({ agentName: 'erasure' }), theirs)).toBe(true)
    expect(mayForget({ ...person, role: 'admin' }, theirs)).toBe(true)
  })

  it('logs an erasure as a keyed mark: stable for one salt, unrecoverable without it', () => {
    expect(erasedMark('cos://cairn/lead/1', 'salt-a')).toBe(erasedMark('cos://cairn/lead/1', 'salt-a'))
    expect(erasedMark('cos://cairn/lead/1', 'salt-a')).not.toBe(erasedMark('cos://cairn/lead/1', 'salt-b'))
    expect(erasedMark('cos://cairn/lead/1', 'salt-a')).toMatch(/^[0-9a-f]{16}$/)
  })

  it('erases by record only under the erasure key or as an administrator (C8)', () => {
    expect(mayForgetAbout(agent({ agentName: 'erasure' }))).toBe(true)
    expect(mayForgetAbout({ ...person, role: 'admin' })).toBe(true)
    expect(mayForgetAbout(person)).toBe(false)
    expect(mayForgetAbout(agent({ agentName: 'cairn' }))).toBe(false)
    expect(mayForgetAbout(agent({ agentName: 'maintenance', role: 'admin' }))).toBe(false)
  })
})

describe('who may settle a proposal (C5, N5)', () => {
  const merge = { op: 'supersede' as const, proposedByKeyId: 'key-maintenance', subjectByHuman: false }

  it('lets a person settle anything, contradictions included', () => {
    expect(settleProblem(person, { ...merge, op: 'contradiction' }, 999)).toBeNull()
    expect(settleProblem(person, { ...merge, op: 'promote' }, 999)).toBeNull()
  })

  it('lets another agent accept a merge within the cap', () => {
    expect(settleProblem(agent(), merge, 0)).toBeNull()
    expect(settleProblem(agent(), merge, AGENT_ACCEPT_CAP)).toContain('nightly cap')
  })

  it('counts rejections apart: duplicates rejected after a learn never use up the accepts', () => {
    // The caller passes the count for the same decision: a day of rejections is not a day of accepts.
    expect(settleProblem(agent(), { ...merge, op: 'promote' }, AGENT_ACCEPT_CAP, 'rejected')).toBeNull()
    expect(settleProblem(agent(), merge, AGENT_ACCEPT_CAP - 1, 'accepted')).toBeNull()
    expect(settleProblem(agent(), { ...merge, op: 'promote' }, AGENT_REJECT_CAP, 'rejected')).toContain('rejected 60')
  })

  it('never lets the dreamer accept its own proposals, matched by key id', () => {
    expect(settleProblem(agent({ agentName: 'maintenance', keyId: 'key-maintenance' }), merge, 0)).toContain('dreamer')
    expect(settleProblem(agent({ keyId: 'key-maintenance' }), merge, 0)).toContain('dreamer')
    // A label that reads like the dreamer's is not its key.
    expect(settleProblem(agent({ actorId: 'maintenance · Cal' }), merge, 0)).toBeNull()
  })

  it('leaves contradictions to a person', () => {
    expect(settleProblem(agent(), { ...merge, op: 'contradiction' }, 0)).toContain("person's to settle")
  })

  it('lets only a person accept a promotion built from session notes; an agent may reject one', () => {
    expect(settleProblem(agent(), { ...merge, op: 'promote' }, 0)).toContain('a person accepts it')
    expect(settleProblem(agent(), { ...merge, op: 'promote' }, 0, 'rejected')).toBeNull()
  })

  it("refuses an agent's merge or archive that would retire a person's entry", () => {
    expect(settleProblem(agent(), { ...merge, subjectByHuman: true }, 0)).toContain('written by a person')
    expect(settleProblem(agent(), { ...merge, op: 'archive', subjectByHuman: true }, 0)).toContain('written by a person')
    expect(settleProblem(agent(), { ...merge, op: 'archive', subjectByHuman: false }, 0)).toBeNull()
  })
})

describe('anchors (C3)', () => {
  it('holds a person by reference only, with no name', () => {
    expect(anchorProblem({ kind: 'person', key: 'k', title: 'k', description: '', ref: null, titleGiven: false })).toContain('reference only')
    expect(anchorProblem({ kind: 'person', key: 'k', title: 'Jane Doe', description: '', ref: 'cos://cairn/member/1', titleGiven: true })).toContain('no name')
    expect(anchorProblem({ kind: 'person', key: 'k', title: 'k', description: '', ref: 'cos://cairn/member/1', titleGiven: false })).toBeNull()
  })

  it('refuses contact details on an organisation and record data on a record', () => {
    expect(anchorProblem({ kind: 'organisation', key: 'acme', title: 'Acme', description: 'billing@acme.example', ref: null, titleGiven: true })).toContain('e-mail')
    expect(anchorProblem({ kind: 'lead', key: 'l', title: 'Acme lead', description: 'quote at 4 000 €', ref: 'cos://cairn/lead/1', titleGiven: true })).toContain('Affaires')
  })

  it('derives a readable key from a URI, and a stable one when it is long', () => {
    expect(anchorKeyFor('cos://cairn/lead/01HZX9')).toBe('cos-cairn-lead-01hzx9')
    const long = anchorKeyFor(`cos://cairn/project/${'a'.repeat(60)}`)
    expect(long.length).toBeLessThanOrEqual(40)
    expect(long).toBe(anchorKeyFor(`cos://cairn/project/${'a'.repeat(60)}`))
  })
})

describe('the source of a write (C7, from the key)', () => {
  it("marks a key flagged cairn-os, or named like Cairn OS's runtimes (fail closed)", () => {
    expect(memorySourceOf(agent({ memorySource: 'cairn-os' }))).toBe('cairn-os')
    expect(memorySourceOf(agent({ agentName: 'cairn' }))).toBe('cairn-os')
    expect(memorySourceOf(agent({ agentName: 'cairn-speak' }))).toBe('cairn-os')
    expect(memorySourceOf(agent({ agentName: 'cairnish' }))).toBeNull()
    expect(memorySourceOf(agent())).toBeNull()
    expect(memorySourceOf(person)).toBeNull()
  })
})

describe('who may write where', () => {
  it("keeps a person's own memory to that person, and lets a signed-in administrator through", () => {
    expect(personScopeProblem({ userId: 'u1' }, ['u1'])).toBeNull()
    expect(personScopeProblem({ userId: 'u1' }, [])).toBeNull()
    expect(personScopeProblem({ userId: 'u2' }, ['u1'])).toContain("another person's own memory")
    expect(personScopeProblem({ userId: 'u2', actorType: 'human', role: 'admin' }, ['u1'])).toBeNull()
    // An administrator's agent key is not the administrator.
    expect(personScopeProblem({ userId: 'u2', actorType: 'agent', role: 'admin' }, ['u1'])).toContain("another person's own memory")
  })

  it("reserves the dream's episode slugs for the maintenance key", () => {
    expect(reservedSlugProblem(agent(), 'day-2026-12-16')).toContain("the dream's")
    expect(reservedSlugProblem(agent(), 'dream-2026-12-16')).toContain("the dream's")
    expect(reservedSlugProblem(person, 'month-2026-12')).toContain("the dream's")
    expect(reservedSlugProblem(agent({ agentName: 'maintenance' }), 'day-2026-12-16-cos')).toBeNull()
    expect(reservedSlugProblem(agent(), 'day-one-notes')).toBeNull()
  })
})

describe('who narrows an entry (third review)', () => {
  it('is its own key or a person', () => {
    expect(mayRescope({ actorType: 'agent', keyId: 'k1' }, { author_key_id: 'k1' })).toBe(true)
    expect(mayRescope({ actorType: 'agent', keyId: 'k2' }, { author_key_id: 'k1' })).toBe(false)
    expect(mayRescope({ actorType: 'agent', keyId: undefined }, { author_key_id: null })).toBe(false)
    expect(mayRescope({ actorType: 'human', keyId: undefined }, { author_key_id: 'k1' })).toBe(true)
  })
})
