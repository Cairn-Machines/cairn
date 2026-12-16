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

export const ANCHOR_KINDS = ['grouping', 'person', 'organisation', 'lead', 'project', 'system', 'subject'] as const
export type AnchorKind = (typeof ANCHOR_KINDS)[number]

/** Anchors about people or businesses: personal data is refused on them and on what is about them. */
export const PERSONAL_ANCHOR_KINDS: ReadonlySet<string> = new Set(['person', 'organisation', 'lead'])

export const LINK_RELS = ['about', 'relates', 'supports', 'contradicts', 'derived_from', 'supersedes', 'follows'] as const
export type LinkRel = (typeof LINK_RELS)[number]

/** Same as the CHECK in 094. */
export const URI_PATTERN = /^[a-z][a-z0-9+.-]{1,15}:\/\/\S{1,400}$/

export const COS_KINDS = ['org', 'client', 'lead', 'project', 'subject', 'entry', 'member', 'meeting', 'document'] as const
export type CosKind = (typeof COS_KINDS)[number]

/**
 * The company records Cairn OS anchors here (COS-2417): the organisation, a
 * member, a client, a lead, a chantier (project) and a subject. A fact about
 * one of them is company memory and lives in Cairn OS; Croft keeps code.
 * « Say what it is about; the address picks the store. »
 */
export const COMPANY_RECORD_KINDS: ReadonlySet<string> = new Set(['org', 'member', 'client', 'lead', 'project', 'subject'])

/**
 * Company work: a fact about one of these is forwarded to Cairn OS (and
 * refused here from a key that writes it bare), and a session explicitly about
 * one is a stub. A chantier (project) is not among them: a chantier is also
 * code, and every coding session of a product joins its chantier.
 */
export const COMPANY_WORK_KINDS: ReadonlySet<string> = new Set(['org', 'member', 'client', 'lead', 'subject'])

/** The anchor kind each Cairn OS record kind takes. */
export const ANCHOR_KIND_OF_COS: Readonly<Partial<Record<CosKind, AnchorKind>>> = {
  org: 'organisation',
  member: 'person',
  client: 'organisation',
  lead: 'lead',
  project: 'project',
  subject: 'subject',
}

/** The short ref people type for a record: P-12, L-3, C-4, R-7, M-2, ORG. Same as the CHECK in 104. */
export const ANCHOR_ALIAS = /^[A-Z]{1,6}(-[0-9]{1,9})?$/

/** The cos kind a URI names, or null for anything else. */
export const cosKindOf = (raw: string | null | undefined): CosKind | null => {
  if (!raw) return null
  const parsed = parseMemoryUri(raw)
  return !isUriError(parsed) && parsed.scheme === 'cos' && 'ledger' in parsed ? parsed.kind : null
}

/** The systems whose records Croft refers to and never copies. */
export const RECORD_SCHEMES: ReadonlySet<string> = new Set(['cos', 'quarry'])

export type MemoryUri =
  | { scheme: 'cos'; uri: string; ledger: string; kind: CosKind; id: string }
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
    return { scheme, uri, ledger, kind: kind as CosKind, id }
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
    const where = parsed.kind === 'lead' || parsed.kind === 'client' ? 'Affaires' : parsed.kind === 'member' || parsed.kind === 'org' ? 'the Registre' : 'Cairn OS'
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

/**
 * One anchor as Cairn OS's sync writes it (COS-2417): the address, the kind
 * and the short ref, never a title or a state. `projects`, when given, is
 * the whole set of Croft projects the record's tracker links name.
 */
export const anchorUpsertItem = z.object({
  ref: memoryUri,
  kind: z.enum(ANCHOR_KINDS).optional(),
  alias: z.string().trim().regex(ANCHOR_ALIAS, 'A short ref is P-12, L-3, ORG: capitals, optionally a dash and a number.').optional(),
  /** The same as alias, as Cairn OS names it. */
  shortRef: z.string().trim().regex(ANCHOR_ALIAS, 'A short ref is P-12, L-3, ORG: capitals, optionally a dash and a number.').optional(),
  projects: z.array(z.string().min(1).max(10)).max(60).optional(),
}).strict()

export const anchorUpsert = z.union([
  anchorUpsertItem,
  z.object({ anchors: z.array(anchorUpsertItem).min(1).max(200) }).strict(),
])

export const anchorMerge = z.object({
  from: memoryUri,
  to: memoryUri,
}).strict()

export const anchorErase = z.object({
  ref: memoryUri,
  /** Typed back, as forget-about takes it. */
  confirm: z.string().max(420),
}).strict()

export const forgetAbout = z.object({
  uri: memoryUri,
  /** Typed back, as a project delete is: an erasure takes everything tied to the record. */
  confirm: z.string().max(420),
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
