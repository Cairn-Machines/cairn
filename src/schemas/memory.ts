import { z } from 'zod'

/**
 * The memory layer's vocabulary (0.27.0). Knowledge grew a kind and a state
 * rather than a second store being added beside it, and entities grew into
 * anchors: things a memory is about, each optionally pointing at a record
 * another system owns. Reference, never copy: a record Croft does not own is
 * a URI here, never its fields.
 */

export const MEMORY_KINDS = ['fact', 'preference', 'decision', 'lesson', 'episode'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/** What a writer may choose. Episodes are the dream's, written under the maintenance key. */
export const WRITABLE_KINDS = ['fact', 'preference', 'decision', 'lesson'] as const

export const MEMORY_STATES = ['active', 'proposed', 'archived'] as const
export type MemoryState = (typeof MEMORY_STATES)[number]

export const ANCHOR_KINDS = ['grouping', 'person', 'organisation', 'lead', 'project', 'system'] as const
export type AnchorKind = (typeof ANCHOR_KINDS)[number]

/** Anchors about people or businesses: personal data is refused on them and on what is about them. */
export const PERSONAL_ANCHOR_KINDS: ReadonlySet<string> = new Set(['person', 'organisation', 'lead'])

export const LINK_RELS = ['about', 'relates', 'supports', 'contradicts', 'derived_from', 'supersedes', 'follows'] as const
export type LinkRel = (typeof LINK_RELS)[number]

/** Same as the CHECK in 094. */
export const URI_PATTERN = /^[a-z][a-z0-9+.-]{1,15}:\/\/\S{1,400}$/

export const COS_KINDS = ['client', 'lead', 'project', 'subject', 'entry', 'member', 'meeting', 'document'] as const

/** The systems whose records Croft refers to and never copies. */
export const RECORD_SCHEMES: ReadonlySet<string> = new Set(['cos', 'quarry'])

export type MemoryUri =
  | { scheme: 'cos'; uri: string; ledger: string; kind: (typeof COS_KINDS)[number]; id: string }
  | { scheme: 'quarry'; uri: string; instance: string; kind: 'lead' | 'deal'; id: string }
  | { scheme: 'croft'; uri: string; instance: string; ref: string }
  | { scheme: 'gh'; uri: string; owner: string; repo: string; kind: 'issue' | 'pull'; number: number }
  | { scheme: 'https'; uri: string }
  | { scheme: string; uri: string; other: true }

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/

/**
 * A URI as the memory layer reads it, or an error naming what is wrong.
 *
 * Unknown schemes pass the general grammar and are kept as weak links; the
 * known ones are held to their shape, because a cos:// URI that names no kind
 * cannot be resolved and cannot be erased by the record it meant.
 */
export const parseMemoryUri = (raw: string): MemoryUri | { error: string } => {
  const uri = raw.trim()
  if (!URI_PATTERN.test(uri)) {
    return { error: `"${raw}" is not a URI: scheme://… with no spaces, at most 400 characters after the scheme.` }
  }
  const [scheme, rest] = [uri.slice(0, uri.indexOf('://')), uri.slice(uri.indexOf('://') + 3)]
  const parts = rest.split('/')

  if (scheme === 'cos') {
    const [ledger, kind, id, ...extra] = parts
    if (!ledger || !SEGMENT.test(ledger) || !kind || !id || !SEGMENT.test(id) || extra.length > 0) {
      return { error: `"${uri}": a Cairn OS reference is cos://<ledger>/<${COS_KINDS.join('|')}>/<id>.` }
    }
    if (!(COS_KINDS as readonly string[]).includes(kind)) {
      return { error: `"${uri}": unknown Cairn OS kind "${kind}"; one of ${COS_KINDS.join(', ')}.` }
    }
    return { scheme, uri, ledger, kind: kind as (typeof COS_KINDS)[number], id }
  }
  if (scheme === 'quarry') {
    const [instance, kind, id, ...extra] = parts
    if (!instance || !SEGMENT.test(instance) || (kind !== 'lead' && kind !== 'deal') || !id || !SEGMENT.test(id) || extra.length > 0) {
      return { error: `"${uri}": a Quarry reference is quarry://<instance>/<lead|deal>/<id>.` }
    }
    return { scheme, uri, instance, kind, id }
  }
  if (scheme === 'croft') {
    const [instance, ref, ...extra] = parts
    if (!instance || !SEGMENT.test(instance) || !ref || !SEGMENT.test(ref) || extra.length > 0) {
      return { error: `"${uri}": another Cairn instance is croft://<instance>/<REF|slug>.` }
    }
    return { scheme, uri, instance, ref }
  }
  if (scheme === 'gh') {
    const [owner, repo, kind, n, ...extra] = parts
    if (!owner || !SEGMENT.test(owner) || !repo || !SEGMENT.test(repo) || (kind !== 'issue' && kind !== 'pull') || !/^\d{1,9}$/.test(n ?? '') || extra.length > 0) {
      return { error: `"${uri}": a GitHub reference is gh://<owner>/<repo>/<issue|pull>/<n>.` }
    }
    return { scheme, uri, owner, repo, kind, number: Number(n) }
  }
  if (scheme === 'https') return { scheme, uri }
  return { scheme, uri, other: true }
}

export const isUriError = (parsed: MemoryUri | { error: string }): parsed is { error: string } => 'error' in parsed

/** Whether a string is meant as a URI at all (rather than an anchor key, a slug or a task ref). */
export const looksLikeUri = (raw: string): boolean => /^[a-z][a-z0-9+.-]{1,15}:\/\//.test(raw.trim())

/** A record another system owns: what it says belongs to that system, not to a memory about it. */
export const isRecordUri = (raw: string): boolean => {
  const parsed = parseMemoryUri(raw)
  return !isUriError(parsed) && RECORD_SCHEMES.has(parsed.scheme)
}

/** Which system to point a writer at when a memory copies a record's data. */
export const ownerOf = (raw: string): string => {
  const parsed = parseMemoryUri(raw)
  if (isUriError(parsed)) return raw
  if (parsed.scheme === 'cos' && 'ledger' in parsed) {
    const where = parsed.kind === 'lead' || parsed.kind === 'client' ? 'Affaires' : parsed.kind === 'member' ? 'the Registre' : 'Cairn OS'
    return `${where} (${parsed.uri})`
  }
  if (parsed.scheme === 'quarry') return `Quarry (${parsed.uri})`
  return parsed.uri
}

const anchorKey = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase words separated by single hyphens.')

/** Where a memory points: a URI, an anchor key, a slug, a task ref or LAB-n. Resolved by the server. */
export const memoryTarget = z.string().trim().min(2).max(420)

export const memoryUri = z.string().trim().max(420).refine((v) => !isUriError(parseMemoryUri(v)), {
  message: 'Not a URI the memory layer reads: scheme://… (cos://<ledger>/<kind>/<id>, quarry://, croft://, gh://, https://).',
})

/** The fields a memory write adds to a knowledge write (POST and PATCH /knowledge). */
export const memoryWriteFields = {
  kind: z.enum(WRITABLE_KINDS).optional(),
  /** What it is about: URIs, anchor keys, slugs, task refs or LAB-n. A link of rel `about` each. */
  about: z.array(memoryTarget).max(20).optional(),
  /** Only the caller's own person (`me`): a person's memory is written by that person's own key. */
  people: z.array(z.string().min(1).max(120)).max(1).optional(),
  /** Only the calling agent (`self`). */
  agents: z.array(z.string().min(1).max(40)).max(1).optional(),
  /** The system that wrote it, when it is not this workspace's own agents. It can be set, never cleared. */
  source: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
}

export const linkCreate = z.object({
  rel: z.enum(LINK_RELS).default('relates'),
  to: memoryTarget,
  reason: z.string().min(1).max(500).optional(),
})

export const anchorFields = {
  kind: z.enum(ANCHOR_KINDS).optional(),
  ref: memoryUri.optional(),
}

export const forgetAbout = z.object({
  uri: memoryUri,
  /** Typed back, as a project delete is: an erasure takes everything tied to the record. */
  confirm: z.string().max(420),
  reason: z.string().min(1).max(300).optional(),
})

export const proposalDecision = z.object({
  /** For a contradiction: the entry that stands; the other is superseded by it. */
  keep: z.string().max(120).optional(),
  reason: z.string().min(1).max(300).optional(),
})

export const recallQuery = z.object({
  q: z.string().max(500).default(''),
  about: memoryTarget.optional(),
  kinds: z.string().max(120).optional(),
  project: z.string().max(10).optional(),
  states: z.string().max(60).optional(),
  budget: z.coerce.number().int().min(50).max(20_000).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(12),
})

export { anchorKey }

export type LinkCreate = z.infer<typeof linkCreate>
