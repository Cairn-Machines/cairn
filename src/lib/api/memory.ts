import type { PoolClient } from 'pg'
import { createHash, createHmac } from 'node:crypto'
import { pool, transaction } from '@/lib/db/client'
import type { Actor } from './auth'
import { recordActivity } from './activity'
import { getKnowledge, mayRescope, peopleOf, updateKnowledge, type AboutTarget, type KnowledgeRow, type MemoryExtras } from './knowledge'
import {
  ANCHOR_ALIAS,
  COMPANY_RECORD_KINDS,
  COMPANY_WORK_KINDS,
  LINK_RELS,
  PERSONAL_ANCHOR_KINDS,
  cosKindOf,
  RECORD_SCHEMES,
  isUriError,
  looksLikeUri,
  ownerOf,
  parseMemoryUri,
  type LinkRel,
} from '@/schemas/memory'
import { normalizeSlugRef } from '@/schemas/knowledge'
import { CAIRN_OS_SOURCE, MemoryRefusal, memorySourceOf, personScopeProblem } from './memory-access'
import { personalDataIn, personalDataRefusal, recordDataIn, recordDataRefusal } from '@/lib/memory-guard'

/**
 * The memory layer's writes and reads beyond plain knowledge (0.27.0).
 *
 * A memory is a knowledge row with a kind; what it is about is a link of rel
 * `about` to an anchor, a URI, an entry, a task or a subject. Everything here
 * is shared workspace data (047): scope is relevance, never secrecy, which is
 * why personal data and other systems' records are refused at the door.
 */

export { MemoryRefusal }

const TASK_REF = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,6})$/
const LAB_REF = /^LAB-(\d{1,6})$/i

export type ResolvedTarget = {
  /** As written. */
  raw: string
  target: AboutTarget
  /** For display and erasure: the anchor it lands on, when it lands on one. */
  anchor?: { id: string; key: string; kind: string; ref: string | null }
  /** The URI behind it: given directly, or the anchor's ref. */
  uri?: string
  label: string
}

/**
 * What a target names, resolved once: a URI (onto its anchor when one exists),
 * LAB-n, a task ref, an anchor key, or a slug. Nothing is invented: a name that
 * resolves to nothing is refused, saying what was looked for.
 */
export const resolveTarget = async (raw: string): Promise<ResolvedTarget> => {
  const value = raw.trim()
  if (looksLikeUri(value)) {
    const parsed = parseMemoryUri(value)
    if (isUriError(parsed)) throw new MemoryRefusal('validation_failed', parsed.error)
    const { rows } = await pool().query<{ id: string; key: string; kind: string; ref: string | null }>(
      'select id, key, kind, ref from entities where ref = $1', [parsed.uri])
    const anchor = rows[0]
    return anchor
      ? { raw, target: { entityId: anchor.id }, anchor, uri: parsed.uri, label: parsed.uri }
      : { raw, target: { uri: parsed.uri }, uri: parsed.uri, label: parsed.uri }
  }
  const lab = LAB_REF.exec(value)
  if (lab) {
    const { rows } = await pool().query<{ id: string }>('select id from subjects where number = $1', [Number(lab[1])])
    if (!rows[0]) throw new MemoryRefusal('not_found', `No subject ${value.toUpperCase()}.`)
    return { raw, target: { subjectId: rows[0].id }, label: value.toUpperCase() }
  }
  const task = TASK_REF.exec(value)
  if (task) {
    const { rows } = await pool().query<{ id: string }>(
      `select t.id from tasks t join projects p on p.id = t.project_id
        where p.key = $1 and t.number = $2
       union all
       select t.id from tasks t join project_former_keys f on f.project_id = t.project_id
        where f.key = $1 and t.number = $2
       limit 1`,
      [task[1]!.toUpperCase(), Number(task[2])],
    )
    if (rows[0]) return { raw, target: { taskId: rows[0].id }, label: value.toUpperCase() }
  }
  // A short ref (P-12, L-3, ORG) names the record whose anchor carries it, when one ledger does (COS-2417).
  if (ANCHOR_ALIAS.test(value.toUpperCase()) && !/^[a-z0-9-]+$/.test(value)) {
    const { rows } = await pool().query<{ id: string; key: string; kind: string; ref: string | null }>(
      'select id, key, kind, ref from entities where alias = $1 order by ref limit 2', [value.toUpperCase()])
    if (rows.length > 1) {
      throw new MemoryRefusal('conflict', `${value.toUpperCase()} names a record in more than one ledger: give its cos:// address.`)
    }
    const anchor = rows[0]
    if (anchor) return { raw, target: { entityId: anchor.id }, anchor, uri: anchor.ref ?? undefined, label: anchor.ref ?? anchor.key }
  }
  const key = value.toLowerCase()
  const anchors = await pool().query<{ id: string; key: string; kind: string; ref: string | null }>(
    'select id, key, kind, ref from entities where key = $1', [key])
  if (anchors.rows[0]) {
    const anchor = anchors.rows[0]
    return { raw, target: { entityId: anchor.id }, anchor, uri: anchor.ref ?? undefined, label: anchor.ref ?? anchor.key }
  }
  const slug = normalizeSlugRef(value)
  const entries = await pool().query<{ id: string; slug: string }>('select id, slug from knowledge where slug = $1', [slug])
  if (entries.rows[0]) return { raw, target: { knowledgeId: entries.rows[0].id }, label: entries.rows[0].slug }
  throw new MemoryRefusal(
    'not_found',
    `Nothing called "${value}": not a URI, a task, LAB-n, an anchor or an entry. A record another system owns is named by its URI (cos://<ledger>/<kind>/<id>).`,
  )
}

/** The CLI and the MCP say `me` and `self`; the server decides who that is. */
const ownPerson = (actor: Actor, people: string[] | undefined): string[] | undefined => {
  if (people === undefined) return undefined
  for (const person of people) {
    const mine = person === 'me' || person === actor.userId
    if (!mine) {
      throw new MemoryRefusal(
        'forbidden',
        "A person's memory is written only by that person's own key: --person me. Another person's preference is theirs to say.",
      )
    }
  }
  return people.length > 0 ? [actor.userId] : []
}

const ownAgent = (actor: Actor, agents: string[] | undefined): string[] | undefined => {
  if (agents === undefined) return undefined
  if (agents.length === 0) return []
  if (!actor.agentName) throw new MemoryRefusal('validation_failed', '--agent self is for an agent key; a person signed in has no agent memory.')
  for (const agent of agents) {
    if (agent !== 'self' && agent !== actor.agentName) {
      throw new MemoryRefusal('forbidden', `An agent's working memory is its own: --agent self (this key is ${actor.agentName}).`)
    }
  }
  return [actor.agentName]
}


/**
 * The refusals that keep a shared, plain-text store clean (memory-guard.ts):
 * personal data on what is about a person, an organisation or a lead, and on
 * a person's own memory; another system's record data on what is about one.
 */
export const memoryWordsProblem = (
  text: string,
  about: readonly ResolvedTarget[],
  personScoped: boolean,
): string | null => {
  // An anchor of any kind that points at a record counts as the record: a grouping with a member's URI is still about them.
  const isRecord = (uri: string | null | undefined) => Boolean(uri) && RECORD_SCHEMES.has(uri!.slice(0, uri!.indexOf('://')))
  const personal = about.find((t) =>
    (t.anchor && (PERSONAL_ANCHOR_KINDS.has(t.anchor.kind) || isRecord(t.anchor.ref))) || isRecord(t.uri))
  if (personal || personScoped) {
    const found = personalDataIn(text)
    if (found) return personalDataRefusal(found, personal ? personal.label : 'a person')
  }
  const record = about.find((t) => t.uri && RECORD_SCHEMES.has(t.uri.slice(0, t.uri.indexOf('://'))))
  if (record?.uri) {
    const found = recordDataIn(text)
    if (found) return recordDataRefusal(found, ownerOf(record.uri))
  }
  return null
}

export type MemoryWrite = {
  title?: string
  body?: string
  kind?: string
  about?: string[]
  people?: string[]
  agents?: string[]
  expiresAt?: string
  /** Scope keys the write names: an anchor among them is checked like `about`. */
  entities?: string[]
  projects?: string[]
}

type AnchorRow = { id: string; key: string; kind: string; ref: string | null }

/** Entities named as scope, as targets the guard reads: an anchor of a person, an organisation or a lead counts as `about` it. */
const scopeAnchors = async (keys: readonly string[] | undefined, existingId?: string): Promise<ResolvedTarget[]> => {
  let rows: AnchorRow[] = []
  if (keys !== undefined) {
    rows = (await pool().query<AnchorRow>(
      `select id, key, kind, ref from entities where key = any($1::text[]) and kind <> 'grouping'`, [keys.map((k) => k.toLowerCase())])).rows
  } else if (existingId) {
    rows = (await pool().query<AnchorRow>(
      `select e.id, e.key, e.kind, e.ref from knowledge_entities ke join entities e on e.id = ke.entity_id
        where ke.knowledge_id = $1 and e.kind <> 'grouping'`, [existingId])).rows
  }
  return rows.map((r) => ({ raw: r.key, target: { entityId: r.id }, anchor: r, uri: r.ref ?? undefined, label: r.ref ?? r.key }))
}

/**
 * Resolve and check what a write adds before anything is written: targets,
 * scopes, source, and the words themselves. Throws MemoryRefusal.
 */
export const prepareMemory = async (
  actor: Actor,
  input: MemoryWrite,
  existing?: Pick<KnowledgeRow, 'title' | 'body' | 'id'> | null,
): Promise<{ extras: MemoryExtras; about: ResolvedTarget[] }> => {
  const about = input.about ? await Promise.all(input.about.map(resolveTarget)) : []
  if (existing && about.some((t) => 'knowledgeId' in t.target && t.target.knowledgeId === existing.id)) {
    throw new MemoryRefusal('validation_failed', 'A memory cannot be about itself.')
  }
  const people = ownPerson(actor, input.people)
  const agents = ownAgent(actor, input.agents)

  if (!existing && memorySourceOf(actor) === CAIRN_OS_SOURCE && about.length === 0 && (input.projects ?? []).length === 0) {
    throw new MemoryRefusal(
      'validation_failed',
      'Cairn OS writes here only about its own records or a project (C7): --about cos://<ledger>/<kind>/<id> or --project <KEY>.',
    )
  }

  // « Say what it is about; the address picks the store. » A fact about a company record and nothing
  // else is company memory: `cairn learn|remember --about cos://…` forwards it to Cairn OS, and a key
  // that writes it here directly is refused. With a project or an anchor scope it is engineering.
  // The dream (maintenance key) only re-files what is already here, so it is never refused for it.
  if (!existing && memorySourceOf(actor) !== CAIRN_OS_SOURCE && actor.agentName !== 'maintenance' &&
    (input.projects ?? []).length === 0 && (input.entities ?? []).length === 0 &&
    (input.people ?? []).length === 0 && (input.agents ?? []).length === 0) {
    const record = about.find((t) => COMPANY_WORK_KINDS.has(cosKindOf(t.uri) ?? ''))
    if (record) {
      throw new MemoryRefusal(
        'conflict',
        `company_fact: ${record.uri} is a company record, and what is known about it lives in Cairn OS memory. ` +
          `Run: cairn-os learn "<claim>" --about ${record.uri} (cairn learn|remember --about does it for you). ` +
          'A fact about its code stays here with --project <KEY>.',
      )
    }
  }

  let aboutForCheck = about
  if (!input.about && existing) aboutForCheck = await storedAbout(existing.id)
  aboutForCheck = [...aboutForCheck, ...await scopeAnchors(input.entities, existing?.id)]
  const personScoped = (people?.length ?? 0) > 0 || (!input.people && Boolean(existing) && await hasPerson(existing!.id))
  const text = `${input.title ?? existing?.title ?? ''}\n${input.body ?? existing?.body ?? ''}`
  const problem = memoryWordsProblem(text, aboutForCheck, personScoped)
  if (problem) throw new MemoryRefusal('validation_failed', problem)

  return {
    about,
    extras: {
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      ...(people !== undefined ? { people } : {}),
      ...(agents !== undefined ? { agents } : {}),
      ...(input.about !== undefined ? { about: about.map((t) => t.target) } : {}),
    },
  }
}

const hasPerson = async (id: string): Promise<boolean> =>
  (await pool().query('select 1 from knowledge_people where knowledge_id = $1 limit 1', [id])).rowCount !== 0

const storedAbout = async (id: string): Promise<ResolvedTarget[]> => {
  const { rows } = await pool().query<{ id: string; key: string; kind: string; ref: string | null; uri: string | null }>(
    `select e.id, e.key, e.kind, e.ref, l.target_uri as uri
       from knowledge_links l left join entities e on e.id = l.target_entity_id
      where l.knowledge_id = $1 and l.rel = 'about' and (l.target_entity_id is not null or l.target_uri is not null)`,
    [id],
  )
  return rows.map((r) => r.uri
    ? { raw: r.uri, target: { uri: r.uri }, uri: r.uri, label: r.uri }
    : { raw: r.key, target: { entityId: r.id }, anchor: { id: r.id, key: r.key, kind: r.kind, ref: r.ref }, uri: r.ref ?? undefined, label: r.ref ?? r.key })
}

// --- links --------------------------------------------------------------------

export type LinkRow = {
  direction: 'out' | 'in'
  rel: LinkRel
  /** The other end, as an address: a slug, a task ref, LAB-n, an anchor's URI or key, a URI, or a session id. */
  target: string
  targetKind: 'knowledge' | 'task' | 'subject' | 'anchor' | 'uri' | 'session'
  origin: string
  reason: string | null
  actor_id: string | null
  created_at: string
}

const LINK_SELECT = `
  l.rel, l.origin, l.reason, l.actor_id, l.created_at,
  case when l.target_knowledge_id is not null then 'knowledge'
       when l.target_task_id is not null then 'task'
       when l.target_subject_id is not null then 'subject'
       when l.target_entity_id is not null then 'anchor'
       when l.target_session_id is not null then 'session'
       else 'uri' end as target_kind,
  coalesce(tk.slug, p.key || '-' || t.number, 'LAB-' || s.number, e.ref, e.key, se.external_id, l.target_uri) as target`

const LINK_JOINS = `
  left join knowledge tk on tk.id = l.target_knowledge_id
  left join tasks t on t.id = l.target_task_id
  left join projects p on p.id = t.project_id
  left join subjects s on s.id = l.target_subject_id
  left join entities e on e.id = l.target_entity_id
  left join sessions se on se.id = l.target_session_id`

/** Every link from an entry, and every link to it from another entry. */
/** The anchors an entry is scoped to or linked about, with their kind and record URI. */
export const anchorsOf = async (knowledgeId: string): Promise<{ key: string; kind: string; ref: string | null; title: string }[]> => {
  const { rows } = await pool().query(
    `select distinct e.key, e.kind, e.ref, e.title from entities e
      where e.kind <> 'grouping' and (
        e.id in (select entity_id from knowledge_entities where knowledge_id = $1)
        or e.id in (select target_entity_id from knowledge_links where knowledge_id = $1 and target_entity_id is not null))
      order by e.kind, e.key`, [knowledgeId])
  return rows.map((r) => ({ key: r.key as string, kind: r.kind as string, ref: (r.ref as string | null) ?? null, title: r.title as string }))
}

export const linksOf = async (slug: string): Promise<{ entry: string; links: LinkRow[] } | null> => {
  const entry = await getKnowledge('', slug)
  if (!entry) return null
  const [out, incoming] = await Promise.all([
    pool().query(`select ${LINK_SELECT} from knowledge_links l ${LINK_JOINS} where l.knowledge_id = $1 order by l.rel, 7`, [entry.id]),
    pool().query(
      `select l.rel, l.origin, l.reason, l.actor_id, l.created_at, 'knowledge' as target_kind, k.slug as target
         from knowledge_links l join knowledge k on k.id = l.knowledge_id
        where l.target_knowledge_id = $1 order by l.rel, k.slug`, [entry.id]),
  ])
  const shape = (direction: 'out' | 'in') => (r: Record<string, unknown>): LinkRow => ({
    direction,
    rel: r.rel as LinkRel,
    target: String(r.target ?? ''),
    targetKind: r.target_kind as LinkRow['targetKind'],
    origin: r.origin as string,
    reason: (r.reason as string | null) ?? null,
    actor_id: (r.actor_id as string | null) ?? null,
    created_at: new Date(r.created_at as string).toISOString(),
  })
  return { entry: entry.slug, links: [...out.rows.map(shape('out')), ...incoming.rows.map(shape('in'))] }
}

const TARGET_COLUMN: Record<string, string> = {
  entityId: 'target_entity_id',
  uri: 'target_uri',
  knowledgeId: 'target_knowledge_id',
  taskId: 'target_task_id',
  subjectId: 'target_subject_id',
}

/** A typed link, written as given. `supersedes` goes through `unlearn --superseded-by`, which keeps a revision. */
export const addLink = async (
  actor: Actor,
  slug: string,
  input: { rel: LinkRel; to: string; reason?: string },
  origin: 'explicit' | 'dream' = 'explicit',
): Promise<{ added: boolean; rel: LinkRel; to: string }> => {
  if (!(LINK_RELS as readonly string[]).includes(input.rel)) throw new MemoryRefusal('validation_failed', `Unknown rel "${input.rel}".`)
  const entry = await getKnowledge('', slug)
  if (!entry) throw new MemoryRefusal('not_found', `No knowledge "${slug}".`)
  const target = await resolveTarget(input.to)
  if ('knowledgeId' in target.target && target.target.knowledgeId === entry.id) {
    throw new MemoryRefusal('validation_failed', 'An entry cannot link to itself.')
  }
  const people = await peopleOf(entry.id)
  const owner = personScopeProblem(actor, people)
  if (owner) throw new MemoryRefusal('forbidden', owner)
  // An `about` scopes the entry to that thing and out of everyone's context: its writer's, or a person's, to add.
  if (input.rel === 'about' && !mayRescope(actor, entry)) {
    throw new MemoryRefusal('forbidden', 'Only the key that wrote it, or a person, ties an entry to what it is about; link it with relates instead.')
  }
  // Any link to a person's, an organisation's or a lead's anchor, or to a record, is "about" it for the guard.
  const problem = memoryWordsProblem(`${entry.title}\n${entry.body}`, [target], people.length > 0)
  if (problem) throw new MemoryRefusal('validation_failed', problem)
  const [key, value] = Object.entries(target.target)[0] as [string, string]
  const result = await pool().query(
    `insert into knowledge_links (knowledge_id, rel, ${TARGET_COLUMN[key]}, reason, origin, actor_type, actor_id, actor_key_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`,
    [entry.id, input.rel, value, input.reason ?? null, origin, actor.actorType, actor.actorId, actor.keyId ?? null],
  )
  const added = (result.rowCount ?? 0) > 0
  if (added) {
    await recordActivity([{
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      event: 'knowledge_linked',
      data: { slug: entry.slug, rel: input.rel, to: target.label },
    }], actor.userId, actor.host)
  }
  return { added, rel: input.rel, to: target.label }
}

/**
 * Remove a link someone added. A link read from text belongs to that text: a
 * body's to the body, a mention's to the task note that names the entry, and
 * deleting the row would only see it written again at the next edit. A person may; an agent only the links its own
 * key added, and the maintenance key the dream's. Never on another person's
 * own memory: dropping an `about` would take an entry out of an erasure's
 * reach, or make a scoped entry global.
 */
export const removeLink = async (actor: Actor, slug: string, rel: LinkRel, to: string): Promise<boolean> => {
  const entry = await getKnowledge('', slug)
  if (!entry) throw new MemoryRefusal('not_found', `No knowledge "${slug}".`)
  const owner = personScopeProblem(actor, await peopleOf(entry.id))
  if (owner) throw new MemoryRefusal('forbidden', owner)
  const target = await resolveTarget(to)
  const [key, value] = Object.entries(target.target)[0] as [string, string]
  const where = `knowledge_id = $1 and rel = $2 and ${TARGET_COLUMN[key]} = $3 and origin not in ('body', 'mention')`
  // Checked and removed in one statement: a link another key adds meanwhile is never swept along.
  const removed = await pool().query(
    `delete from knowledge_links
      where ${where}
        and ($4::boolean or (actor_key_id is not null and actor_key_id = $5::uuid) or ($6::boolean and origin = 'dream'))`,
    [entry.id, rel, value, actor.actorType === 'human', actor.keyId ?? null, actor.agentName === 'maintenance'])
  if ((removed.rowCount ?? 0) > 0) return true
  const left = await pool().query(`select 1 from knowledge_links where ${where} limit 1`, [entry.id, rel, value])
  if (left.rowCount) throw new MemoryRefusal('forbidden', 'An agent removes only the links its own key added; a person removes any other.')
  return false
}

// --- erasure ------------------------------------------------------------------

/**
 * A body-free trace of what was erased: a keyed hash, so the log can count
 * and match a later erasure of the same thing, and a guessable slug or URI
 * cannot be recovered from it without the instance's salt (098).
 */
export const erasedMark = (value: string, salt: string): string =>
  createHmac('sha256', salt).update(value).digest('hex').slice(0, 16)

const erasureSalt = async (): Promise<string> => {
  const { rows } = await pool().query<{ erasure_salt: string }>('select erasure_salt from memory_settings limit 1')
  if (!rows[0]) throw new Error('memory_settings has no erasure salt: run the migrations (098).')
  return rows[0].erasure_salt
}

/**
 * Whether this caller may erase one entry: the erasure key; for someone's own
 * memory, only that person; otherwise a person, or the very key that wrote it
 * (matched on the key id, never the display label).
 */
export const mayForget = (
  actor: Pick<Actor, 'actorType' | 'agentName' | 'keyId' | 'userId'> & Partial<Pick<Actor, 'role'>>,
  entry: { authorKeyId: string | null; people: readonly string[] },
): boolean => {
  if (actor.agentName === 'erasure') return true
  if (entry.people.length > 0) return entry.people.includes(actor.userId) || (actor.actorType === 'human' && actor.role === 'admin')
  return actor.actorType === 'human' || (Boolean(actor.keyId) && entry.authorKeyId === actor.keyId)
}

/**
 * Forget one entry for real (`cairn forget <slug>`): the row and every trace
 * keyed by it (097 knowledge_erase). `unlearn` keeps meaning "it was wrong".
 */
export const forgetKnowledge = async (actor: Actor, slug: string): Promise<{ forgotten: string } | null> => {
  const entry = await getKnowledge('', slug)
  if (!entry) return null
  if (!mayForget(actor, { authorKeyId: entry.author_key_id ?? null, people: await peopleOf(entry.id) })) {
    throw new MemoryRefusal(
      'forbidden',
      'Forgetting erases an entry and its history. An agent forgets only what its own key wrote; anything else is a person\'s to erase, or `unlearn` it.',
    )
  }
  await transaction(async (client) => {
    await client.query('select knowledge_erase($1)', [entry.id])
  })
  await recordActivity([{
    actor_type: actor.actorType,
    actor_id: actor.actorId,
    event: 'knowledge_forgotten',
    data: { mark: erasedMark(entry.slug, await erasureSalt()) },
  }], actor.userId, actor.host)
  return { forgotten: entry.slug }
}

/** Only the dedicated erasure key, or a signed-in administrator, erases by record (C8). */
export const mayForgetAbout = (actor: Actor): boolean =>
  actor.agentName === 'erasure' || (actor.actorType === 'human' && actor.role === 'admin')

export type ForgetAboutResult = {
  uri: string
  erased: string[]
  anchor: string | null
  /** Company sessions kept as stubs and joined to this record alone, deleted with it. */
  stubSessions: number
  /** What still names the record in its words, anywhere: a person reads and purges them. */
  mentions: { kind: 'knowledge' | 'task' | 'comment' | 'session'; ref: string; title: string }[]
}

/**
 * Erase every memory tied to a record another system erased: those linked
 * `about` its URI or its anchor, those scoped to its anchor, and the anchor.
 * Mentions in free text are listed, never guessed at.
 */
export const forgetAbout = async (
  actor: Actor,
  uri: string,
  /** The caller already holds another right to erase this record: Cairn OS's sync key on its own anchor (COS-2417). */
  options: { allowed?: boolean } = {},
): Promise<ForgetAboutResult> => {
  if (!options.allowed && !mayForgetAbout(actor)) {
    throw new MemoryRefusal(
      'forbidden',
      'Erasing by record runs under the dedicated erasure key (an administrator issues it), never an ordinary agent key.',
    )
  }
  const parsed = parseMemoryUri(uri)
  if (isUriError(parsed)) throw new MemoryRefusal('validation_failed', parsed.error)

  const result = await transaction(async (client) => {
    const anchor = (await client.query<{ id: string; key: string; title: string }>(
      'select id, key, title from entities where ref = $1 for update', [parsed.uri])).rows[0] ?? null
    const { rows } = await client.query<{ id: string; slug: string }>(
      `select distinct k.id, k.slug from knowledge k
        where exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.rel = 'about'
                       and (l.target_uri = $1 or ($2::uuid is not null and l.target_entity_id = $2::uuid)))
           or ($2::uuid is not null and exists (select 1 from knowledge_entities ke where ke.knowledge_id = k.id and ke.entity_id = $2::uuid))`,
      [parsed.uri, anchor?.id ?? null],
    )
    for (const row of rows) await client.query('select knowledge_erase($1)', [row.id])
    await client.query('delete from knowledge_links where target_uri = $1', [parsed.uri])
    // A company session kept as a stub was about this record alone: nothing worded is left to purge, so it goes.
    // Its joins (session_anchors, task_anchors) go with the anchor, by cascade.
    const stubs = anchor
      ? (await client.query(
          `delete from sessions s
            where s.stub and exists (select 1 from session_anchors sa where sa.session_id = s.id and sa.entity_id = $1)
              and not exists (select 1 from session_anchors sa where sa.session_id = s.id and sa.entity_id <> $1)`,
          [anchor.id])).rowCount ?? 0
      : 0
    if (anchor) await client.query('delete from entities where id = $1', [anchor.id])
    // The events that carried the record's address: the anchor's creation and links to it.
    const addresses = [parsed.uri, ...(anchor ? [anchor.key] : [])]
    await client.query(
      `delete from task_activity_events
        where (event = 'anchor_created' and (data->>'ref' = any($1::text[]) or data->>'key' = any($1::text[])))
           or (event = 'anchor_merged' and (data->>'from' = any($1::text[]) or data->>'to' = any($1::text[])))
           or (event = 'knowledge_linked' and data->>'to' = any($1::text[]))`, [addresses])

    const needles = [parsed.uri, ...(anchor && anchor.title !== anchor.key ? [anchor.title] : [])]
    const hit = (column: string) => needles.map((_, i) => `position(lower($${i + 1}) in lower(${column})) > 0`).join(' or ')
    const knowledge = await client.query<{ ref: string; title: string }>(
      `select slug as ref, title from knowledge where ${hit("title || ' ' || body")} order by slug limit 50`, needles)
    const tasks = await client.query<{ ref: string; title: string }>(
      `select p.key || '-' || t.number as ref, t.title from tasks t join projects p on p.id = t.project_id
        where t.external_ref = $1 or ${hit("t.title || ' ' || coalesce(t.description, '') || ' ' || coalesce(t.resolution, '')")}
        order by 1 limit 50`, needles)
    const comments = await client.query<{ ref: string; title: string }>(
      `select p.key || '-' || t.number as ref, left(c.content, 80) as title
         from task_comments c join tasks t on t.id = c.task_id join projects p on p.id = t.project_id
        where ${hit('c.content')} order by 1 limit 50`, needles)
    const sessions = await client.query<{ ref: string; title: string }>(
      `select coalesce(s.external_id, s.id::text) as ref, left(coalesce(s.request, ''), 80) as title from sessions s
        where ${hit("coalesce(s.request, '') || ' ' || coalesce(s.learned, '') || ' ' || coalesce(s.completed, '') || ' ' || coalesce(s.next_steps, '')")}
        order by 1 limit 50`, needles)
    const mentions: ForgetAboutResult['mentions'] = [
      ...knowledge.rows.map((r) => ({ kind: 'knowledge' as const, ...r })),
      ...tasks.rows.map((r) => ({ kind: 'task' as const, ...r })),
      ...comments.rows.map((r) => ({ kind: 'comment' as const, ...r })),
      ...sessions.rows.map((r) => ({ kind: 'session' as const, ...r })),
    ]
    return { erased: rows.map((r) => r.slug).sort(), anchor: anchor?.key ?? null, stubSessions: stubs, mentions }
  })

  await recordActivity([{
    actor_type: actor.actorType,
    actor_id: actor.actorId,
    event: 'memory_forgotten_about',
    // No address and no words: a keyed mark, and counts.
    data: { mark: erasedMark(parsed.uri, await erasureSalt()), erased: result.erased.length, anchor: Boolean(result.anchor), stubs: result.stubSessions },
  }], actor.userId, actor.host)

  return { uri: parsed.uri, ...result }
}

// --- about ------------------------------------------------------------------

export type AboutResult = {
  target: string
  anchor: { key: string; kind: string; title: string; ref: string | null; alias: string | null; projects: string[] } | null
  memories: { slug: string; title: string; kind: string; state: string; source: string | null; via: 'about' | 'anchor' }[]
  tasks: { ref: string; title: string; status: string; via: 'external_ref' | 'link' }[]
  subjects: { ref: string; title: string }[]
}

/** At most this many memories about one record. */
const ABOUT_MEMORIES_MAX = 200

/**
 * What about may hand out (as recall does, recall.ts): live, current, not
 * expired, and nobody else's own. A person's own entry reaches only that
 * person, a runtime's own only that runtime, and neither a Cairn OS key,
 * which reads for everyone who governs. $6 the viewer's user, $7 its agent.
 */
const LIVE_AND_SHARED = `k.state = 'active' and k.superseded_by is null and (k.expires_at is null or k.expires_at > now())
            and not exists (select 1 from knowledge_people x where x.knowledge_id = k.id and x.user_id is distinct from $6::uuid)
            and not exists (select 1 from knowledge_agents x where x.knowledge_id = k.id and x.agent_name is distinct from $7::text)`

/**
 * Everything Croft holds on one record or anchor, without its label: the CLI
 * resolves that live. `viewer`: whose own entries may be shown; none, only
 * what is shared.
 */
export const aboutTarget = async (raw: string, viewer: { userId: string; agentName?: string | null } | null = null): Promise<AboutResult> => {
  const target = await resolveTarget(raw)
  const anchorId = target.anchor?.id ?? null
  const uri = target.uri ?? null
  const [anchorRow, memories, tasks, subjects] = await Promise.all([
    anchorId
      ? pool().query(
          `select e.key, e.kind, e.title, e.ref, e.alias,
                  coalesce(array(select p.key from project_entities pe join projects p on p.id = pe.project_id
                                  where pe.entity_id = e.id order by p.key), '{}') as projects
             from entities e where e.id = $1`, [anchorId])
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    pool().query(
      `select * from (
         select k.slug, k.title, k.kind, k.state, k.source, 'about' as via from knowledge k
          where exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.rel = 'about'
                         and (($1::text is not null and l.target_uri = $1)
                           or ($2::uuid is not null and l.target_entity_id = $2::uuid)
                           or ($3::uuid is not null and l.target_knowledge_id = $3::uuid)
                           or ($4::uuid is not null and l.target_task_id = $4::uuid)
                           or ($5::uuid is not null and l.target_subject_id = $5::uuid)))
            and ${LIVE_AND_SHARED}
         union
         select k.slug, k.title, k.kind, k.state, k.source, 'anchor' from knowledge k
           join knowledge_entities ke on ke.knowledge_id = k.id
          where $2::uuid is not null and ke.entity_id = $2::uuid
            and ${LIVE_AND_SHARED}
       ) m
       order by 1 limit ${ABOUT_MEMORIES_MAX}`,
      [uri, anchorId,
        'knowledgeId' in target.target ? target.target.knowledgeId : null,
        'taskId' in target.target ? target.target.taskId : null,
        'subjectId' in target.target ? target.target.subjectId : null,
        viewer?.userId ?? null, viewer?.agentName ?? null],
    ),
    pool().query(
      `select p.key || '-' || t.number as ref, t.title, t.status, 'external_ref' as via
         from tasks t join projects p on p.id = t.project_id
        where $1::text is not null and t.external_ref = $1
       union
       select p.key || '-' || t.number, t.title, t.status, 'link'
         from knowledge_links l join tasks t on t.id = l.target_task_id join projects p on p.id = t.project_id
         join knowledge k on k.id = l.knowledge_id
        where exists (select 1 from knowledge_links a where a.knowledge_id = k.id and a.rel = 'about'
                       and (($1::text is not null and a.target_uri = $1) or ($2::uuid is not null and a.target_entity_id = $2::uuid)))
       order by 1 limit 50`,
      [uri, anchorId],
    ),
    pool().query(
      `select 'LAB-' || s.number as ref, s.title from subjects s
         join knowledge_links l on l.target_subject_id = s.id
         join knowledge k on k.id = l.knowledge_id
        where exists (select 1 from knowledge_links a where a.knowledge_id = k.id and a.rel = 'about'
                       and (($1::text is not null and a.target_uri = $1) or ($2::uuid is not null and a.target_entity_id = $2::uuid)))
        group by s.number, s.title order by 1 limit 50`,
      [uri, anchorId],
    ),
  ])
  const a = anchorRow.rows[0] as { key: string; kind: string; title: string; ref: string | null; alias: string | null; projects: string[] } | undefined
  return {
    target: target.label,
    anchor: a ? { key: a.key, kind: a.kind, title: a.title, ref: a.ref, alias: a.alias ?? null, projects: a.projects } : null,
    memories: memories.rows as AboutResult['memories'],
    tasks: tasks.rows as AboutResult['tasks'],
    subjects: subjects.rows as AboutResult['subjects'],
  }
}

// --- anchors ------------------------------------------------------------------

/** A key for an anchor made from its URI: readable, and stable for the same URI. */
export const anchorKeyFor = (uri: string): string => {
  const parsed = parseMemoryUri(uri)
  const base = isUriError(parsed) ? uri : parsed.uri
  const words = base.toLowerCase().replace(/^[a-z0-9+.-]+:\/\//, (m) => m.replace('://', '-')).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (words.length <= 40) return words
  const tail = createHash('sha256').update(base).digest('hex').slice(0, 8)
  return `${words.slice(0, 31).replace(/-+$/, '')}-${tail}`
}

/**
 * What an anchor may say about itself (C3): a person is held by reference
 * only, never by name; personal data is refused on every person, organisation
 * and lead anchor.
 */
export const anchorProblem = (input: { kind: string; key: string; title: string; description: string; ref?: string | null; titleGiven: boolean }): string | null => {
  if (input.kind === 'person') {
    if (!input.ref) return 'A person is anchored by reference only: give the record\'s URI (cos://<ledger>/member/<id>), never a name.'
    if (input.titleGiven || input.description) return 'A person anchor carries no name or details: Croft is read by everyone here. The URI is resolved to a name live, for whoever may read it.'
  }
  if (PERSONAL_ANCHOR_KINDS.has(input.kind)) {
    const found = personalDataIn(`${input.title}\n${input.description}`)
    if (found) return personalDataRefusal(found, `this ${input.kind}`)
  }
  if (input.ref && RECORD_SCHEMES.has(input.ref.slice(0, input.ref.indexOf('://')))) {
    const found = recordDataIn(`${input.title}\n${input.description}`)
    if (found) return recordDataRefusal(found, ownerOf(input.ref))
  }
  if (COMPANY_RECORD_KINDS.has(cosKindOf(input.ref) ?? '') && (input.titleGiven || input.description)) {
    return "A Cairn OS record's anchor holds its address, kind and short ref, never a title or details: they are read live in Cairn OS."
  }
  return null
}

// --- proposals ----------------------------------------------------------------

/** How many proposals agents may accept in a rolling day, all agents together. */
export const AGENT_ACCEPT_CAP = 20
/**
 * How many they may reject, counted apart (CAIRN-463): an agent that verifies
 * a proposal, learns it in its own words and rejects the proposal as a
 * duplicate must not use up the day's accepts a supersede or an archive needs.
 * A rejection changes no memory; the cap only stops a runaway loop.
 */
export const AGENT_REJECT_CAP = 60

export type ProposalRow = {
  id: string
  op: 'promote' | 'supersede' | 'archive' | 'contradiction'
  slug: string
  title: string
  other: string | null
  otherTitle: string | null
  reason: string | null
  proposedBy: string
  /** The key that proposed it (098): "your own proposal" is matched on this. */
  proposedByKeyId: string | null
  /** The entry it would retire was written by a person. */
  subjectByHuman: boolean
  createdAt: string
  expiresAt: string
  /** A person's to settle: a contradiction (C5), a promotion built from session text, or retiring a person's entry. */
  needsPerson: boolean
}

export const openProposals = async (limit = 100): Promise<ProposalRow[]> => {
  const { rows } = await pool().query(
    `select p.id, p.op, k.slug, k.title, o.slug as other, o.title as other_title, p.reason, p.proposed_by,
            p.proposed_by_key_id, k.actor_type = 'human' as subject_by_human, p.created_at, p.expires_at
       from memory_proposals p
       join knowledge k on k.id = p.knowledge_id
       left join knowledge o on o.id = p.other_id
      where p.decision is null and p.expires_at > now()
      order by (p.op = 'contradiction') desc, p.created_at, k.slug
      limit $1`, [limit])
  return rows.map((r) => ({
    id: r.id as string,
    op: r.op as ProposalRow['op'],
    slug: r.slug as string,
    title: r.title as string,
    other: (r.other as string | null) ?? null,
    otherTitle: (r.other_title as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    proposedBy: r.proposed_by as string,
    proposedByKeyId: (r.proposed_by_key_id as string | null) ?? null,
    subjectByHuman: Boolean(r.subject_by_human),
    createdAt: new Date(r.created_at as string).toISOString(),
    expiresAt: new Date(r.expires_at as string).toISOString(),
    needsPerson: needsPerson({ op: r.op as ProposalRow['op'], subjectByHuman: Boolean(r.subject_by_human) }),
  }))
}

/**
 * Who may settle a proposal, pure (C5, N5): a person always; an agent never
 * a contradiction, never one it proposed, never as the dreamer (the
 * maintenance key), and only while the day's cap holds.
 */
const needsPerson = (proposal: Pick<ProposalRow, 'op' | 'subjectByHuman'>): boolean =>
  proposal.op === 'contradiction' || proposal.op === 'promote' ||
  ((proposal.op === 'supersede' || proposal.op === 'archive') && proposal.subjectByHuman)

export const settleProblem = (
  actor: Pick<Actor, 'actorType' | 'agentName' | 'keyId'>,
  proposal: Pick<ProposalRow, 'op' | 'proposedByKeyId' | 'subjectByHuman'>,
  /** How many proposals agents settled the same way in the last day. */
  settledByAgentsToday: number,
  decision: 'accepted' | 'rejected' = 'accepted',
): string | null => {
  if (actor.actorType === 'human') return null
  if (proposal.op === 'contradiction') return 'Two entries that contradict each other are a person\'s to settle: open Knowledge › Proposals.'
  // A promotion's words come from session notes, which outside text can reach: only a person makes them memory.
  if (proposal.op === 'promote' && decision === 'accepted') {
    return 'A promotion is built from session notes: a person accepts it (Knowledge › Proposals); an agent may only reject it.'
  }
  if ((proposal.op === 'supersede' || proposal.op === 'archive') && decision === 'accepted' && proposal.subjectByHuman) {
    return 'The entry this would retire was written by a person: a person settles it.'
  }
  if (actor.agentName === 'maintenance' || (Boolean(actor.keyId) && proposal.proposedByKeyId === actor.keyId)) {
    return 'The dreamer does not accept its own proposals: another agent or a person settles them.'
  }
  const cap = decision === 'accepted' ? AGENT_ACCEPT_CAP : AGENT_REJECT_CAP
  if (settledByAgentsToday >= cap) {
    return `Agents have ${decision} ${cap} proposals in the last day, the nightly cap; the rest wait for tomorrow or a person.`
  }
  return null
}

const findProposal = async (idOrSlug: string): Promise<ProposalRow> => {
  const open = await openProposals(500)
  const byId = open.filter((p) => p.id === idOrSlug || p.id.startsWith(idOrSlug.toLowerCase()))
  const matches = byId.length > 0 ? byId : open.filter((p) => p.slug === normalizeSlugRef(idOrSlug))
  if (matches.length === 0) throw new MemoryRefusal('not_found', `No open proposal "${idOrSlug}" (cairn memory review lists them).`)
  if (matches.length > 1) throw new MemoryRefusal('conflict', `"${idOrSlug}" names ${matches.length} open proposals; use an id from cairn memory review.`)
  return matches[0]!
}

/** Accept or reject one open proposal. */
export const settleProposal = async (
  actor: Actor,
  idOrSlug: string,
  decision: 'accepted' | 'rejected',
  options: { keep?: string; reason?: string } = {},
): Promise<{ id: string; op: string; slug: string; decision: string; effect: string }> => {
  const found = await findProposal(idOrSlug)
  // One settlement at a time, the proposal held until it is marked: two
  // agents cannot both pass the cap, nor settle the same proposal twice. The
  // effect runs before the mark, so a failed effect leaves it open.
  const { proposal, effect } = await transaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('memory_proposals_settle'))")
    const held = await client.query('select 1 from memory_proposals where id = $1 and decision is null for update', [found.id])
    if (!held.rowCount) throw new MemoryRefusal('conflict', 'That proposal was settled in the meantime.')
    const { rows } = await client.query<{ n: number }>(
      `select (select count(*) from memory_proposals
                where decided_by_type = 'agent' and decision = $1 and decided_at > now() - interval '1 day')
             -- A rejected promotion is erased with its proposal; its event is what is left to count.
             + (select count(*) from task_activity_events
                where $1 = 'rejected' and event = 'knowledge_rejected' and actor_type = 'agent' and data->>'op' = 'promote'
                  and created_at > now() - interval '1 day')::int as n`, [decision])
    const problem = settleProblem(actor, found, rows[0]?.n ?? 0, decision)
    if (problem) throw new MemoryRefusal('forbidden', problem)
    const effect = await settleEffect(client, actor, found, decision, options)
    await client.query(
      `update memory_proposals set decision = $2, decided_at = now(), decided_by = $3, decided_by_type = $4, decided_by_key_id = $5
        where id = $1 and decision is null`,
      [found.id, decision, actor.actorId, actor.actorType, actor.keyId ?? null],
    )
    return { proposal: found, effect }
  })
  if (decision === 'rejected' && proposal.op === 'promote') {
    // The entry and its proposal are erased: who rejected it stays, keyed by a mark, never by its words.
    await recordActivity([{
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      event: 'knowledge_rejected',
      data: { op: 'promote', mark: erasedMark(proposal.slug, await erasureSalt()), ...(actor.keyId ? { key: actor.keyId } : {}) },
    }], actor.userId, actor.host)
  } else {
    await recordActivity([{
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      event: decision === 'accepted' ? 'knowledge_accepted' : 'knowledge_rejected',
      data: { slug: proposal.slug, op: proposal.op, ...(proposal.other ? { other: proposal.other } : {}) },
    }], actor.userId, actor.host)
  }
  return { id: proposal.id, op: proposal.op, slug: proposal.slug, decision, effect }
}

/** Runs on the settling transaction's own connection: a second one would wait on the proposal row it holds. */
const settleEffect = async (
  client: PoolClient,
  actor: Actor,
  proposal: ProposalRow,
  decision: 'accepted' | 'rejected',
  options: { keep?: string; reason?: string },
): Promise<string> => {
  let effect = 'nothing changed'
  if (decision === 'accepted') {
    if (proposal.op === 'promote') {
      await updateKnowledge(actor, proposal.slug, { reason: options.reason ?? 'proposal accepted' }, { state: 'active' }, client)
      effect = `${proposal.slug} is now active`
    } else if (proposal.op === 'archive') {
      await updateKnowledge(actor, proposal.slug, {}, { state: 'archived' }, client)
      effect = `${proposal.slug} archived`
    } else if (proposal.op === 'supersede') {
      await updateKnowledge(actor, proposal.slug, { supersededBy: proposal.other!, reason: options.reason ?? proposal.reason ?? 'merged by proposal' }, {}, client)
      effect = `${proposal.slug} superseded by ${proposal.other}`
    } else {
      const keep = options.keep ? normalizeSlugRef(options.keep) : ''
      if (keep !== proposal.slug && keep !== proposal.other) {
        throw new MemoryRefusal('validation_failed', `Say which entry stands: keep ${proposal.slug} or keep ${proposal.other}.`)
      }
      const loser = keep === proposal.slug ? proposal.other! : proposal.slug
      await updateKnowledge(actor, loser, { supersededBy: keep, reason: options.reason ?? 'contradiction settled' }, {}, client)
      effect = `${loser} superseded by ${keep}`
    }
  } else if (proposal.op === 'promote') {
    const entry = await getKnowledge('', proposal.slug)
    if (entry?.state === 'proposed') {
      await client.query('select knowledge_erase($1)', [entry.id])
      effect = 'the proposed entry was dropped'
    }
  } else if (proposal.op === 'contradiction') {
    await client.query(
      `delete from knowledge_links l using knowledge a, knowledge b
        where l.rel = 'contradicts' and l.origin = 'dream' and l.knowledge_id = a.id and l.target_knowledge_id = b.id
          and a.slug = $1 and b.slug = $2`, [proposal.slug, proposal.other])
    effect = 'both entries stand'
  }
  return effect
}

// --- days ----------------------------------------------------------------------

export const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** A day's episodes, the instance's and each project's, and the dream's journal. */
export const dayEpisodes = async (day: string, project?: string) => {
  if (!DAY_PATTERN.test(day)) throw new MemoryRefusal('validation_failed', 'A day is YYYY-MM-DD.')
  const prefix = `day-${day}`
  const { rows } = await pool().query(
    `select slug, title, body, updated_at from knowledge
      where kind = 'episode' and (slug = $1 or slug like $1 || '-%' or slug = $2)
      order by slug`, [prefix, `dream-${day}`])
  const wanted = project ? `${prefix}-${project.toLowerCase()}` : null
  return {
    day,
    episodes: rows
      .filter((r) => !wanted || r.slug === wanted)
      .map((r) => ({ slug: r.slug as string, title: r.title as string, body: r.body as string, updatedAt: new Date(r.updated_at as string).toISOString() })),
  }
}
