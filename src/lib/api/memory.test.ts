import { describe, expect, it } from 'vitest'
import { AGENT_ACCEPT_CAP, anchorKeyFor, anchorProblem, mayForget, mayForgetAbout, memoryWordsProblem, settleProblem, sourceFor, type ResolvedTarget } from './memory'
import type { Actor } from './auth'

const agent = (over: Partial<Actor> = {}): Actor => ({
  userId: 'u1', actorType: 'agent', actorId: 'claude-code · Cal', userDisplayName: 'Cal', role: 'member',
  rateKey: 'k', sessionId: null, agentName: 'claude-code', ...over,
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

  it('lets an engineering fact carry an address that is not about anyone', () => {
    expect(memoryWordsProblem('Alerts go to ops@example.test', [anchor('system')], false)).toBeNull()
    expect(memoryWordsProblem('The quote export takes 12 000 € worth of rows', [], false)).toBeNull()
  })
})

describe('who may erase', () => {
  it('lets a person, the erasure key, or the writing agent forget one entry', () => {
    expect(mayForget(person, 'someone else')).toBe(true)
    expect(mayForget(agent({ agentName: 'erasure' }), 'someone else')).toBe(true)
    expect(mayForget(agent(), 'claude-code · Cal')).toBe(true)
    expect(mayForget(agent(), 'codex · Cal')).toBe(false)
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
  const merge = { op: 'supersede' as const, proposedBy: 'maintenance · Cal' }

  it('lets a person settle anything, contradictions included', () => {
    expect(settleProblem(person, { op: 'contradiction', proposedBy: 'maintenance · Cal' }, 999)).toBeNull()
  })

  it('lets another agent accept a merge within the cap', () => {
    expect(settleProblem(agent(), merge, 0)).toBeNull()
    expect(settleProblem(agent(), merge, AGENT_ACCEPT_CAP)).toContain('nightly cap')
  })

  it('never lets the dreamer accept its own proposals', () => {
    expect(settleProblem(agent({ agentName: 'maintenance', actorId: 'maintenance · Cal' }), merge, 0)).toContain('dreamer')
    expect(settleProblem(agent({ actorId: 'maintenance · Cal' }), merge, 0)).toContain('dreamer')
  })

  it('leaves contradictions to a person', () => {
    expect(settleProblem(agent(), { op: 'contradiction', proposedBy: 'maintenance · Cal' }, 0)).toContain("person's to settle")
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

describe('the source of a write (C7)', () => {
  it("marks Cairn OS's key as cairn-os whatever it says", () => {
    expect(sourceFor(agent({ agentName: 'cairn' }), undefined)).toBe('cairn-os')
    expect(sourceFor(agent(), 'cairn-os')).toBe('cairn-os')
    expect(sourceFor(agent(), undefined)).toBeNull()
  })
})
