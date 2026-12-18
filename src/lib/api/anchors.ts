import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, transaction } from '@/lib/db/client'
import type { Actor } from './auth'
import { recordActivity } from './activity'
import { resolveProjectKeys } from './entity-projects'
import { CAIRN_OS_SOURCE, MemoryRefusal, memorySourceOf } from './memory-access'
import { anchorKeyFor } from './memory'
import {
  ANCHOR_ALIAS,
  ANCHOR_KIND_OF_COS,
  COMPANY_RECORD_KINDS,
  COMPANY_WORK_KINDS,
  cosKindOf,
  isUriError,
  looksLikeUri,
  parseMemoryUri,
  type AnchorKind,
} from '@/schemas/memory'

/**
 * Anchors for the records Cairn OS owns (COS-2417). Cairn OS writes one per
 * company record (the organisation, a member, a client, a lead, a chantier,
 * a subject) under its own sync key: the address, the kind and the short
 * ref, never a title or a state, which are read live. Renames need nothing
 * here; a merge moves every join to the survivor; an erasure goes through
 * forget-about.
 */

/** The runtime of Cairn OS's server-side sync key, the one key that writes, merges and erases its records' anchors. */
export const ANCHOR_SYNC_RUNTIME = 'cairn-sync'

/**
 * Only Cairn OS's sync key writes the anchors of Cairn OS's records: never a
 * coding agent, never a person's key, and never another Cairn OS key (the
 * hands, Speak): they may read and write memory, not the records' anchors.
 */
export const anchorWriteProblem = (actor: Pick<Actor, 'actorType' | 'memorySource' | 'agentName'>): string | null =>
  actor.actorType === 'agent' && actor.agentName === ANCHOR_SYNC_RUNTIME && memorySourceOf(actor) === CAIRN_OS_SOURCE
    ? null
    : "Anchors of Cairn OS records are written by Cairn OS's own sync key, never by hand or by another agent: Cairn OS adds them as its records open."

export type AnchorRow = { id: string; key: string; kind: string; ref: string | null; alias: string | null }

/** The runtimes of Cairn OS's server keys: its server (`cairn`) and its sync (`cairn-sync`). */
export const BACKFILL_READ_RUNTIMES: ReadonlySet<string> = new Set(['cairn', ANCHOR_SYNC_RUNTIME])

/**
 * Cairn OS's backfill reads (real sessions, company knowledge) cross every owner: only its server
 * keys read them, never another Cairn OS key such as the hands' VM.
 */
export const backfillReadProblem = (actor: Pick<Actor, 'actorType' | 'memorySource' | 'agentName'>): string | null =>
  actor.actorType === 'agent' && BACKFILL_READ_RUNTIMES.has(actor.agentName ?? '') && memorySourceOf(actor) === CAIRN_OS_SOURCE
    ? null
    : "Cairn OS's backfill read, for its server keys (runtime cairn or cairn-sync) only."

/** The list of anchors: Cairn OS keys and people signed in, not every agent key. */
export const anchorListProblem = (actor: Pick<Actor, 'actorType' | 'memorySource' | 'agentName'>): string | null =>
  actor.actorType === 'human' || (actor.actorType === 'agent' && memorySourceOf(actor) === CAIRN_OS_SOURCE)
    ? null
    : 'The list of anchors is read by Cairn OS keys and people signed in. An agent asks about one record: cairn about <uri|anchor>.'

/** The anchor kind a cos:// record takes, or why it takes none. */
export const anchorKindFor = (ref: string, asked?: AnchorKind): AnchorKind | { error: string } => {
  const parsed = parseMemoryUri(ref)
  if (isUriError(parsed)) return { error: parsed.error }
  const cos = cosKindOf(parsed.uri)
  if (!cos || !COMPANY_RECORD_KINDS.has(cos)) {
    return { error: `${parsed.uri}: Cairn OS anchors its company records only (cos://<ledger>/<${[...COMPANY_RECORD_KINDS].join('|')}>/<id>).` }
  }
  const kind = ANCHOR_KIND_OF_COS[cos]!
  if (asked && asked !== kind) return { error: `${parsed.uri} is a ${cos}: its anchor kind is ${kind}, not ${asked}.` }
  return kind
}

const keyFree = async (client: PoolClient, key: string): Promise<boolean> =>
  (await client.query('select 1 from entities where key = $1 limit 1', [key])).rowCount === 0

export type AnchorUpsertInput = { ref: string; kind?: AnchorKind; alias?: string; shortRef?: string; projects?: string[] }

export type AnchorUpsertResult = {
  key: string
  ref: string
  kind: string
  alias: string | null
  created: boolean
  projects?: { added: number; removed: number }
}

/** Insert or update one anchor by its address. Idempotent: the same call twice changes nothing the second time. */
export const upsertAnchor = async (actor: Actor, input: AnchorUpsertInput): Promise<AnchorUpsertResult> => {
  const problem = anchorWriteProblem(actor)
  if (problem) throw new MemoryRefusal('forbidden', problem)
  const parsed = parseMemoryUri(input.ref)
  if (isUriError(parsed)) throw new MemoryRefusal('validation_failed', parsed.error)
  const kind = anchorKindFor(parsed.uri, input.kind)
  if (typeof kind !== 'string') throw new MemoryRefusal('validation_failed', kind.error)
  const alias = input.alias ?? input.shortRef ?? null
  if (alias && !ANCHOR_ALIAS.test(alias)) throw new MemoryRefusal('validation_failed', `"${alias}" is not a short ref (P-12, L-3, ORG).`)
  const projects = input.projects ? await resolveProjectKeys(input.projects) : null
  if (projects?.error) throw new Error(projects.error)
  if (projects && projects.missing.length > 0) throw new MemoryRefusal('not_found', `No such project: ${projects.missing.join(', ')}`)

  const result = await transaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('anchor:' || $1))", [parsed.uri])
    const existing = (await client.query<AnchorRow>(
      'select id, key, kind, ref, alias from entities where ref = $1 for update', [parsed.uri])).rows[0]
    let row: AnchorRow
    try {
      if (existing) {
        row = (await client.query<AnchorRow>(
          // A title or a description written by hand before goes: Croft holds the address, never the label.
          `update entities set kind = $2, alias = coalesce($3, alias), title = key, description = ''
            where id = $1 and (kind is distinct from $2 or ($3::text is not null and alias is distinct from $3)
                               or title <> key or description <> '')
            returning id, key, kind, ref, alias`, [existing.id, kind, alias])).rows[0] ?? existing
      } else {
        let key = anchorKeyFor(parsed.uri)
        if (!(await keyFree(client, key))) key = `${key.slice(0, 31).replace(/-+$/, '')}-${createHash('sha256').update(parsed.uri).digest('hex').slice(0, 8)}`
        row = (await client.query<AnchorRow>(
          `insert into entities (owner_user_id, key, title, description, kind, ref, alias)
           values ($1, $2, $2, '', $3, $4, $5) returning id, key, kind, ref, alias`,
          [actor.userId, key, kind, parsed.uri, alias])).rows[0]!
      }
    } catch (error) {
      if ((error as { code?: string }).code === '23505' && alias) {
        throw new MemoryRefusal('conflict', `The short ref ${alias} already names another record of this ledger: merge or move that anchor first.`)
      }
      throw error
    }
    let moved: AnchorUpsertResult['projects']
    if (projects) {
      const removed = await client.query(
        'delete from project_entities where entity_id = $1 and not (project_id = any($2::uuid[]))', [row.id, projects.ids])
      const added = await client.query(
        `insert into project_entities (project_id, entity_id) select unnest($2::uuid[]), $1 on conflict do nothing`, [row.id, projects.ids])
      moved = { added: added.rowCount ?? 0, removed: removed.rowCount ?? 0 }
    }
    return { row, created: !existing, moved }
  })

  if (result.created) {
    await recordActivity([{
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      event: 'anchor_created',
      data: { key: result.row.key, kind: result.row.kind, ref: parsed.uri },
    }], actor.userId, actor.host)
  }
  return {
    key: result.row.key,
    ref: parsed.uri,
    kind: result.row.kind,
    alias: result.row.alias,
    created: result.created,
    ...(result.moved ? { projects: result.moved } : {}),
  }
}

/**
 * One record merged into another (a client merged, a lead moved): links,
 * scopes, bindings and session and task joins move to the survivor, and the
 * old anchor goes. Merging an anchor that is not there is a no-op, so a
 * replayed ledger entry does nothing twice.
 */
export const mergeAnchors = async (actor: Actor, from: string, to: string) => {
  const problem = anchorWriteProblem(actor)
  if (problem) throw new MemoryRefusal('forbidden', problem)
  const [a, b] = [parseMemoryUri(from), parseMemoryUri(to)]
  if (isUriError(a)) throw new MemoryRefusal('validation_failed', a.error)
  if (isUriError(b)) throw new MemoryRefusal('validation_failed', b.error)
  if (a.uri === b.uri) throw new MemoryRefusal('validation_failed', 'A record cannot be merged into itself.')
  const moved = await transaction(async (client) => {
    const rows = (await client.query<AnchorRow>(
      'select id, key, kind, ref, alias from entities where ref = any($1::text[]) order by ref for update', [[a.uri, b.uri]])).rows
    const source = rows.find((r) => r.ref === a.uri)
    const target = rows.find((r) => r.ref === b.uri)
    if (!target) throw new MemoryRefusal('not_found', `No anchor for ${b.uri}: upsert the survivor first.`)
    if (!source) return null
    return (await client.query<{ moved: Record<string, number> }>('select anchor_merge($1, $2) as moved', [source.id, target.id])).rows[0]!.moved
  })
  if (moved) {
    await recordActivity([{
      actor_type: actor.actorType,
      actor_id: actor.actorId,
      event: 'anchor_merged',
      data: { from: a.uri, to: b.uri, ...moved },
    }], actor.userId, actor.host)
  }
  return { from: a.uri, to: b.uri, merged: Boolean(moved), moved: moved ?? null }
}

export type AnchorListRow = {
  key: string
  ref: string
  kind: string
  alias: string | null
  projects: string[]
  sessions: number
  memories: number
  tasks: number
}

/**
 * A session names a record by its own act: its explicit about, a cairn-os
 * command on it, or a task anchored to it. Running in a project bound to the
 * record names nothing: those joins (rule `project`) stay in the table but are
 * never read or counted as the record's sessions, which they swamped.
 */
export const NAMING_JOIN = `sa.rule <> 'project'`

/** The anchors under one address prefix, for Cairn OS's nightly reconcile: references and counts only. */
export const listAnchors = async (prefix: string, limit = 2000): Promise<AnchorListRow[]> => {
  const { rows } = await pool().query(
    `select e.key, e.ref, e.kind, e.alias,
            coalesce(array(select p.key from project_entities pe join projects p on p.id = pe.project_id
                            where pe.entity_id = e.id order by p.key), '{}') as projects,
            (select count(distinct sa.session_id) from session_anchors sa where sa.entity_id = e.id and ${NAMING_JOIN})::int as sessions,
            ((select count(*) from knowledge_links l where l.target_entity_id = e.id and l.rel = 'about')
             + (select count(*) from knowledge_entities ke where ke.entity_id = e.id))::int as memories,
            (select count(*) from task_anchors ta where ta.entity_id = e.id)::int as tasks
       from entities e
      where e.ref is not null and starts_with(e.ref, $1)
      order by e.ref limit $2`, [prefix, limit])
  return rows as AnchorListRow[]
}

// --- company knowledge --------------------------------------------------------

export type CompanyKnowledgeRow = {
  slug: string
  title: string
  body: string
  kind: string
  /** How it touches a company record: about one, scoped to one's anchor, or filed under a project bound to a client or lead. */
  via: 'about' | 'anchor' | 'client-project'
  records: string[]
  projects: string[]
  updatedAt: string
}

/**
 * Live knowledge that touches a company record, for Cairn OS's memory
 * backfill (COS-2417): Cairn OS weighs it as outside notes, and Croft keeps
 * or forgets its copy. What Cairn OS wrote itself is left out.
 */
export const companyKnowledge = async (options: { since?: string; limit: number }): Promise<CompanyKnowledgeRow[]> => {
  const { rows } = await pool().query(
    `with hits as (
       select l.knowledge_id as id, 'about' as via, coalesce(e.ref, l.target_uri) as record, 1 as rank
         from knowledge_links l left join entities e on e.id = l.target_entity_id
        where l.rel = 'about' and coalesce(e.ref, l.target_uri) like 'cos://%'
       union all
       select ke.knowledge_id, 'anchor', e.ref, 2 from knowledge_entities ke join entities e on e.id = ke.entity_id
        where e.ref like 'cos://%'
       union all
       select kp.knowledge_id, 'client-project', e.ref, 3
         from knowledge_projects kp join project_entities pe on pe.project_id = kp.project_id
         join entities e on e.id = pe.entity_id
        where e.ref ~ '^cos://[^/]+/(client|lead)/'
     )
     select k.slug, k.title, k.body, k.kind, k.updated_at,
            (array_agg(h.via order by h.rank))[1] as via,
            array_agg(distinct h.record) as records,
            coalesce(array(select p.key from knowledge_projects kp join projects p on p.id = kp.project_id
                            where kp.knowledge_id = k.id order by p.key), '{}') as projects
       from hits h join knowledge k on k.id = h.id
      where k.state = 'active' and k.superseded_by is null and k.source is distinct from 'cairn-os'
        and ($1::timestamptz is null or k.updated_at >= $1::timestamptz)
      group by k.id
      order by k.updated_at desc
      limit $2`, [options.since ?? null, options.limit])
  return rows.map((r) => ({
    slug: r.slug as string,
    title: r.title as string,
    body: r.body as string,
    kind: r.kind as string,
    via: r.via as CompanyKnowledgeRow['via'],
    records: (r.records as string[]).filter(Boolean),
    projects: r.projects as string[],
    updatedAt: new Date(r.updated_at as string).toISOString(),
  }))
}

// --- sessions ---------------------------------------------------------------

export type AnchorSession = {
  id: string
  externalId: string
  platform: string
  agent: string | null
  startedAt: string | null
  endedAt: string | null
  scheduled: boolean
  stub: boolean
  rules: string[]
  /** Null for a stub: its words are in Cairn OS. */
  request: string | null
  taskRefs: string[]
}

/** `leftOut`: sessions joined only because they ran in a project bound to the record, which do not name it. */
export type AnchorSessions = { count: number; stubs: number; leftOut: number; results: AnchorSession[] }

const iso = (value: unknown): string | null => (value ? new Date(value as string).toISOString() : null)

/** The sessions that name one anchor, newest first, scheduled runs last. */
export const anchorSessions = async (entityId: string, limit = 30): Promise<AnchorSessions> => {
  const [list, counts] = await Promise.all([
    pool().query(
      `select s.id, s.external_id, s.platform_source, s.agent_id, s.started_at, s.ended_at, s.scheduled, s.stub,
              case when s.stub then null else s.request end as request, s.task_refs,
              array_agg(distinct sa.rule order by sa.rule) as rules
         from session_anchors sa join sessions s on s.id = sa.session_id
        where sa.entity_id = $1
        group by s.id
       having bool_or(${NAMING_JOIN})
        order by s.scheduled, coalesce(s.ended_at, s.updated_at) desc nulls last
        limit $2`, [entityId, limit]),
    pool().query<{ count: number; stubs: number; joined: number }>(
      `select count(distinct s.id) filter (where ${NAMING_JOIN})::int as count,
              count(distinct s.id) filter (where ${NAMING_JOIN} and s.stub)::int as stubs,
              count(distinct s.id)::int as joined
         from session_anchors sa join sessions s on s.id = sa.session_id where sa.entity_id = $1`, [entityId]),
  ])
  const count = counts.rows[0]?.count ?? 0
  return {
    count,
    stubs: counts.rows[0]?.stubs ?? 0,
    leftOut: (counts.rows[0]?.joined ?? 0) - count,
    results: list.rows.map((r) => ({
      id: r.id as string,
      externalId: r.external_id as string,
      platform: r.platform_source as string,
      agent: (r.agent_id as string | null) ?? null,
      startedAt: iso(r.started_at),
      endedAt: iso(r.ended_at),
      scheduled: Boolean(r.scheduled),
      stub: Boolean(r.stub),
      rules: (r.rules as string[]) ?? [],
      request: (r.request as string | null) ?? null,
      taskRefs: (r.task_refs as string[]) ?? [],
    })),
  }
}

export type SessionJoin = { entityId: string; rule: 'explicit' | 'cos-cli' | 'task'; ref: string | null }

/**
 * What a session being recorded is about, resolved onto anchors that exist:
 * its explicit `about` (CAIRN_ABOUT), the records its cairn-os commands named
 * (a short ref resolves only when exactly one ledger uses it) and the anchors
 * of the tasks it worked. Nothing is created; what names no anchor is
 * returned as `unresolved`.
 */
export const resolveSessionJoins = async (
  input: { about: readonly string[]; cosRefs: readonly string[]; taskRefs: readonly string[] },
  given?: Pick<PoolClient, 'query'>,
): Promise<{ joins: SessionJoin[]; unresolved: string[] }> => {
  const refs = input.taskRefs.filter((r) => /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/.test(r))
  if (input.about.length === 0 && input.cosRefs.length === 0 && refs.length === 0) return { joins: [], unresolved: [] }
  const db = given ?? pool()
  const joins: SessionJoin[] = []
  const unresolved: string[] = []
  const byRef = async (uri: string) =>
    (await db.query<{ id: string; ref: string | null }>('select id, ref from entities where ref = $1', [uri])).rows[0]
  const one = async (raw: string, rule: 'explicit' | 'cos-cli') => {
    const value = raw.trim()
    if (!value) return
    let hit: { id: string; ref: string | null } | undefined
    if (looksLikeUri(value)) {
      const parsed = parseMemoryUri(value)
      hit = isUriError(parsed) ? undefined : await byRef(parsed.uri)
    } else if (ANCHOR_ALIAS.test(value.toUpperCase())) {
      const rows = (await db.query<{ id: string; ref: string | null }>(
        'select id, ref from entities where alias = $1 limit 2', [value.toUpperCase()])).rows
      hit = rows.length === 1 ? rows[0] : undefined
    }
    if (!hit && rule === 'explicit' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)) {
      hit = (await db.query<{ id: string; ref: string | null }>('select id, ref from entities where key = $1', [value])).rows[0]
    }
    if (hit) joins.push({ entityId: hit.id, rule, ref: hit.ref })
    else unresolved.push(value)
  }
  for (const raw of input.about) await one(raw, 'explicit')
  for (const raw of input.cosRefs) await one(raw, 'cos-cli')
  if (refs.length > 0) {
    const { rows } = await db.query<{ id: string; ref: string | null }>(
      `select distinct e.id, e.ref from unnest($1::text[]) r(ref)
         join task_anchors ta on ta.task_id = task_ref_id(split_part(r.ref, '-', 1), split_part(r.ref, '-', 2)::int)
         join entities e on e.id = ta.entity_id`, [refs])
    for (const row of rows) joins.push({ entityId: row.id, rule: 'task', ref: row.ref })
  }
  return { joins, unresolved }
}

const companyWork = (ref: string | null | undefined) => COMPANY_WORK_KINDS.has(cosKindOf(ref ?? null) ?? '')

/**
 * Company work keeps no words in Croft: a session whoever started it said is about a client, a lead,
 * a member, a subject or the organisation (CAIRN_ABOUT), or an OpenClaw scheduled run joined to one.
 * Working a task anchored to a client or reading a record through cairn-os does not make a coding
 * session a stub: it keeps its words and gets the join.
 */
export const isCompanySession = (
  joins: readonly Pick<SessionJoin, 'ref' | 'rule'>[],
  run: { about?: readonly string[]; platform?: string; scheduled?: boolean } = {},
): boolean =>
  (run.about ?? []).some(companyWork) ||
  joins.some((j) => j.rule === 'explicit' && companyWork(j.ref)) ||
  (run.platform === 'openclaw' && Boolean(run.scheduled) && joins.some((j) => companyWork(j.ref)))

/** Writes the explicit and cos-cli joins; task and project joins are kept by trigger (104). */
export const writeSessionJoins = async (sessionId: string, joins: readonly SessionJoin[]): Promise<void> => {
  const own = joins.filter((j) => j.rule === 'explicit' || j.rule === 'cos-cli')
  if (own.length === 0) return
  await pool().query(
    `insert into session_anchors (session_id, entity_id, rule)
     select $1, x.entity_id, x.rule from unnest($2::uuid[], $3::text[]) x(entity_id, rule)
     on conflict do nothing`,
    [sessionId, own.map((j) => j.entityId), own.map((j) => j.rule)],
  )
}

/** The id under which one owner's runs of one schedule on one day share a row: never another owner's. */
export const scheduleRowId = (ownerId: string, scheduleKey: string, at: string | null | undefined): string =>
  `schedule:${ownerId}:${scheduleKey}:${(at ?? new Date().toISOString()).slice(0, 10)}`
