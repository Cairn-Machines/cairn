import type { Actor } from './auth'

/**
 * Who may write what in the memory layer, decided from the key and never from
 * the request (0.27.0 security review): the source of a write, the reserved
 * slugs, and a person's own scope. Kept apart from memory.ts so knowledge.ts,
 * which every write goes through, can enforce it without a cycle.
 */

export class MemoryRefusal extends Error {
  readonly code: 'validation_failed' | 'forbidden' | 'not_found' | 'conflict'
  constructor(code: MemoryRefusal['code'], message: string) {
    super(message)
    this.code = code
  }
}

export const CAIRN_OS_SOURCE = 'cairn-os'

/**
 * Runtimes named like Cairn's own keys. The database flags these at minting
 * (098), and an administrator approves them; reading the name here as well
 * means a key that somehow escaped the flag fails closed: its writes are
 * marked as Cairn OS's and never injected.
 */
export const CAIRN_OS_RUNTIME = /^cairn(-|$)/

/** The source of a write, from the key alone: `cairn-os` for Cairn OS's keys, else none. */
export const memorySourceOf = (actor: Pick<Actor, 'memorySource' | 'agentName'>): string | null =>
  actor.memorySource === CAIRN_OS_SOURCE || (actor.agentName && CAIRN_OS_RUNTIME.test(actor.agentName))
    ? CAIRN_OS_SOURCE
    : null

/** Slugs the dream writes. An entry made under one in advance would receive a night's text. */
const RESERVED_SLUG = /^(day|dream|month)-\d{4}-\d{2}/

export const reservedSlugProblem = (actor: Pick<Actor, 'agentName'>, slug: string): string | null =>
  RESERVED_SLUG.test(slug) && actor.agentName !== 'maintenance'
    ? `"${slug}" is the dream's (day-, dream- and month- dates are its episodes): choose another --slug.`
    : null

/** A person's own memory is written, edited and erased only by that person's own keys or session. */
export const personScopeProblem = (
  actor: Pick<Actor, 'userId'> & Partial<Pick<Actor, 'actorType' | 'role'>>,
  people: readonly string[],
): string | null =>
  people.length > 0 && !people.includes(actor.userId) && !(actor.actorType === 'human' && actor.role === 'admin')
    ? "This is another person's own memory: only they (or an administrator, signed in) change or erase it."
    : null
