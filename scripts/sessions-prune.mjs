#!/usr/bin/env node
/**
 * Deletes the machinery from the session record (COS-2417), for the rows the
 * recorder wrote before it learned to skip them, and keeps everything real.
 * It only looks at rows known to be automated: the scheduled flag, a cron id
 * listed as machinery, or a heartbeat's own schedule name at the start of the
 * stored request. A session nobody flagged is never touched.
 *
 *   extraction  memory-extraction runs: the extraction prompt with no       delete (unless it worked a task); the knowledge it
 *               summary of other work, a listed cron id, or a run whose     produced keeps a durable
 *               only files are the extractor (--extractor)                  provenance (extraction:<day>)
 *   heartbeat   a heartbeat, by its schedule name                           delete, unless it wrote
 *   noop        scheduled, its summary empty or only a no-op answer         delete, unless it wrote
 *   collapse    the other scheduled runs: one row per owner, platform,      merged into the newest:
 *               project, schedule family and UTC day                        summaries joined with their
 *                                                                           times, refs, files, joins
 *                                                                           and provenance moved
 *
 * A heartbeat or no-op run is kept when it wrote something or anything points
 * at it: a Croft write by its own agent while it ran, a summary that says
 * a message was sent, an explicit or cairn-os join to a record, knowledge
 * derived from it, or a task ref or file outside its schedule's boilerplate.
 * Boilerplate is what one schedule's runs touch over and over (on at least 50
 * runs by default): the state its prompt reads every time. A count, not a
 * share, so a second run finds nothing more to delete.
 *
 *   node scripts/sessions-prune.mjs --dry-run       counts only: one read, no lock, nothing written
 *   node scripts/sessions-prune.mjs                 writes, in batches of 500, each its own short transaction
 *     [--class extraction|noop|heartbeat|collapse] [--since <date>] [--owner <user id>]
 *     [--skip-schedule <cron id>]... [--extractor <script path>]...  (also skipSchedules and
 *     extractorScripts in ~/.cairn/config.json or CAIRN_CONFIG)  [--boilerplate-runs 50]
 *
 * Counts only, never a row's words. Sessions keep their updated_at.
 */
import pg from 'pg'
import { pathToFileURL } from 'node:url'
import { isExtractionPrompt, readHookConfig, scheduleKeyFor } from '../hooks/cairn-session-end.mjs'

export const CLASSES = ['extraction', 'noop', 'heartbeat', 'collapse']
const BATCH = 500

/** A heartbeat by its schedule's own words, at the start of what was stored: never a word inside a sentence. */
const HEARTBEAT_NAMES = [
  /^OpenClaw heartbeat context\b/i,
  /^Follow the heartbeat monitor\b/i,
  /^Read HEARTBEAT\.md if it exists\b/i,
  /^(?:\[[^\]]*\]\s*)?(?:hourly|scheduled) heartbeat\b/i,
  /^(?:\[[^\]]*\]\s*)?(?:battement (?:horaire|de c(?:œ|oe)ur)|v[ée]rification horaire|pouls horaire)\b/i,
]
export const isHeartbeatName = (text) => HEARTBEAT_NAMES.some((re) => re.test(String(text ?? '').trim()))

/** A summary that is nothing but a no-op answer, as a whole. */
const NOOP_SUMMARY = /^\s*(?:only (?:answered|replied)(?: with)? NO_REPLY|NO_REPLY(?: only)?|HEARTBEAT_OK|nothing (?:to do|to report|new))[.!]?\s*$/i
const isNoop = (row) => [row.completed, row.learned].every((text) => !text || NOOP_SUMMARY.test(text))
/** A summary saying a message went out: kept, since the database cannot show it. */
const SENT = /\b(?:sent|posted|replied to|messaged|emailed|envoy[ée]e?s?|post[ée]e?s?|publi[ée]e?s?|r[ée]pondu)\b/i

const CRON = /^\[cron:([0-9a-f-]{8,})/i
const listedCron = (row, skip) => {
  const id = row.schedule_key ?? CRON.exec(String(row.request ?? '').trim())?.[1] ?? null
  return Boolean(id) && skip.has(id.toLowerCase())
}
const filesOf = (row) => (Array.isArray(row.files) ? row.files.map(String) : [])
const isExtractor = (path, scripts) => scripts.some((s) => path === s || path.endsWith(`/${s}`) || s.endsWith(`/${path}`))

export const classOf = (row, { skip = new Set(), extractors = [] } = {}) => {
  const listed = listedCron(row, skip)
  const heartbeat = isHeartbeatName(row.request)
  if (!row.scheduled && !listed && !heartbeat) return null
  const files = filesOf(row)
  const extractorOnly = extractors.length > 0 && files.length > 0 && files.every((f) => isExtractor(f, extractors))
  // The stored request of a legacy row can be the summariser's paraphrase of a sweep ("Summarise the session…"):
  // a row whose summary says it did something is not an extraction run, whatever its request reads.
  if (listed || (row.scheduled && (extractorOnly || (isExtractionPrompt(row.request ?? '') && isNoop(row))))) return 'extraction'
  if (heartbeat) return 'heartbeat'
  if (isNoop(row)) return 'noop'
  return 'collapse'
}

// A legacy row keeps no cron id, and its request is the summariser's paraphrase, reworded every run:
// a company-session sweep is known by its vocabulary, anything else by its first words.
const SWEEP_WORDS = /company[- ]session|session[- ]prep|\bagenda\b|\bsweep|pr[ée]parer (?:la file|les)/i
const words = (text) =>
  String(text ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s-]/g, ' ').split(/\s+/).filter(Boolean)
export const familyOf = (row) => {
  if (row.schedule_key) return row.schedule_key
  if (isHeartbeatName(row.request)) return `heartbeat:${words(row.request).slice(0, 3).join(' ')}`
  if (SWEEP_WORDS.test(row.request ?? '')) return 'company-session'
  return scheduleKeyFor({ scheduled: true, requests: [words(row.request).slice(0, 3).join(' ') || 'none'] })
}

/** One owner's runs of one schedule family on one platform, project and UTC day share a group. */
export const collapseKey = (row) => {
  const day = new Date(row.started_at ?? row.created_at).toISOString().slice(0, 10)
  const key = familyOf(row)
  return { key, group: [row.owner_user_id, row.platform_source, row.project_id ?? '-', row.stub ? 'stub' : '', key, day].join('|') }
}

const pathKey = (path) => String(path).split('/').filter(Boolean).slice(-2).join('/')

/**
 * What a schedule touches on at least `runs` of its runs: the state its prompt reads every time.
 * Deleting can only lower these counts, so what was kept stays kept on the next pass.
 */
export const boilerplateOf = (rows, runs = 50) => {
  const families = new Map()
  for (const row of rows) {
    const id = `${row.owner_user_id}|${familyOf(row)}`
    const f = families.get(id) ?? { runs: 0, seen: new Map() }
    f.runs += 1
    for (const item of new Set([...filesOf(row).map((p) => `f:${pathKey(p)}`), ...(row.task_refs ?? []).map((r) => `r:${r}`)])) {
      f.seen.set(item, (f.seen.get(item) ?? 0) + 1)
    }
    families.set(id, f)
  }
  const boiler = new Map()
  for (const [id, f] of families) boiler.set(id, new Set([...f.seen].filter(([, n]) => n >= runs).map(([item]) => item)))
  return (row) => {
    const set = boiler.get(`${row.owner_user_id}|${familyOf(row)}`) ?? new Set()
    return {
      files: filesOf(row).every((p) => set.has(`f:${pathKey(p)}`)),
      refs: (row.task_refs ?? []).every((r) => set.has(`r:${r}`)),
    }
  }
}

/** Why a heartbeat or no-op run stays: what it wrote, or what points at it. */
export const keepReason = (row, boiler) => {
  if (row.wrote_task || row.wrote_entry) return 'croft-write'
  if (SENT.test(row.completed ?? '') || SENT.test(row.learned ?? '')) return 'message-sent'
  if (row.joined) return 'record-join'
  if (row.knowledge) return 'knowledge'
  const b = boiler(row)
  if (!b.refs) return 'own-task-refs'
  if (!b.files) return 'own-files'
  return null
}

const ROWS = `select s.id, s.owner_user_id, s.external_id, s.platform_source, s.project_id, s.scheduled, s.stub, s.request,
    s.learned, s.completed, s.task_refs, s.files, s.schedule_key, s.schedule_runs, s.started_at, s.created_at, s.ended_at,
    s.updated_at::text as stamp,
    exists (select 1 from session_anchors sa where sa.session_id = s.id and sa.rule in ('explicit', 'cos-cli')) as joined,
    (exists (select 1 from knowledge k where k.source_session_id = s.id
               or k.source_session_ref = s.external_id or k.source_session_ref = any(s.schedule_runs))
     or exists (select 1 from knowledge_links kl where kl.target_session_id = s.id)
     or exists (select 1 from knowledge_revisions kr where kr.edited_session = s.external_id
               or kr.edited_session = any(s.schedule_runs))) as knowledge,
    -- A Croft write by the run's own agent while it ran (five minutes either side): on a task, or an entry.
    exists (select 1 from task_activity_events e
             where e.owner_user_id = s.owner_user_id and e.actor_id = s.agent_id
               and e.created_at between coalesce(s.started_at, s.created_at) - interval '5 minutes'
                                    and coalesce(s.ended_at, s.started_at, s.created_at) + interval '5 minutes') as wrote_task,
    exists (select 1 from knowledge k where k.owner_user_id = s.owner_user_id and k.actor_id = s.agent_id
             and k.created_at between coalesce(s.started_at, s.created_at) - interval '5 minutes'
                                  and coalesce(s.ended_at, s.started_at, s.created_at) + interval '5 minutes') as wrote_entry
  from sessions s
 where (s.scheduled or s.request ~* '^\\s*(\\[[^]]*\\]\\s*)?(openclaw heartbeat|follow the heartbeat|read heartbeat|hourly heartbeat|scheduled heartbeat|battement|v[ée]rification horaire|pouls horaire|\\[cron:)')
   and ($1::timestamptz is null or coalesce(s.started_at, s.created_at) >= $1::timestamptz)
   and ($2::uuid is null or s.owner_user_id = $2::uuid)`

const at = (row) => row.ended_at ?? row.started_at ?? row.created_at
const stamp = (row) => `${new Date(row.started_at ?? row.created_at).toISOString().slice(11, 16)} UTC`
const joined = (members, field) => {
  const texts = members.filter((row) => row[field] && !NOOP_SUMMARY.test(row[field]))
  if (texts.length < 2) return null
  return texts.map((row) => `${stamp(row)}: ${row[field]}`).join('\n\n')
}
const union = (lists) => [...new Map(lists.flat().map((item) => [JSON.stringify(item), item])).values()]

/** The plan, from one read: nothing is locked or written. */
export const plan = async (client, { only = null, since = null, owner = null, skip = new Set(), extractors = [], boilerplateRuns = 50 } = {}) => {
  const { rows } = await client.query(ROWS, [since, owner])
  const result = Object.fromEntries(CLASSES.map((name) => [name, { matched: 0, deleted: 0, updated: 0, kept: 0, groups: 0, why: {} }]))
  const classed = rows.map((row) => ({ ...row, name: classOf(row, { skip, extractors }) })).filter((row) => row.name)
  const boiler = boilerplateOf(classed.filter((row) => row.name === 'heartbeat' || row.name === 'noop'), boilerplateRuns)
  const doomed = []
  const groups = new Map()
  for (const row of classed) {
    if (only && only !== row.name) continue
    const count = result[row.name]
    count.matched += 1
    // An extraction run's entries are its product and keep their own provenance; work on a task is not extraction.
    const why = row.name === 'extraction' ? (row.joined ? 'record-join' : row.wrote_task ? 'croft-write' : null)
      : row.name === 'collapse' ? null
        : keepReason(row, boiler)
    if (why) {
      count.kept += 1
      count.why[why] = (count.why[why] ?? 0) + 1
    } else if (row.name === 'collapse') {
      const { key, group } = collapseKey(row)
      groups.set(group, [...(groups.get(group) ?? []), { ...row, key }])
    } else {
      count.deleted += 1
      doomed.push(row)
    }
  }
  const collapses = []
  for (const members of groups.values()) {
    if (members.length < 2) continue
    members.sort((a, b) => new Date(at(a)).getTime() - new Date(at(b)).getTime() || String(a.id).localeCompare(String(b.id)))
    collapses.push({ keep: members[members.length - 1], members })
    result.collapse.groups += 1
    result.collapse.updated += 1
    result.collapse.deleted += members.length - 1
  }
  return { result, doomed, collapses }
}

const inBatch = async (client, work) => {
  await client.query('begin')
  try {
    await client.query("set local lock_timeout = '3s'")
    await client.query("set local statement_timeout = '60s'")
    // Bookkeeping, not activity: a pruned or collapsed row must not read as just edited.
    await client.query("set local cairn.keep_updated_at = 'on'")
    const out = await work()
    await client.query('commit')
    return out
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  }
}

/**
 * The knowledge an extraction run produced is the value; the run is noise. Its provenance becomes a
 * durable marker with the run's day, and a link to the run goes (the entry keeps the marker).
 */
const repointExtraction = async (client, rows) => {
  for (const row of rows) {
    const marker = `extraction:${new Date(row.started_at ?? row.created_at).toISOString().slice(0, 10)}`
    const refs = [row.external_id, ...(row.schedule_runs ?? [])]
    await client.query(
      `update knowledge set source_session_id = null, source_session_ref = $3
        where source_session_id = $1 or source_session_ref = any($2::text[])`, [row.id, refs, marker])
    await client.query(
      `update knowledge k set source_session_ref = $2 from knowledge_links kl
        where kl.target_session_id = $1 and kl.knowledge_id = k.id and k.source_session_id is null and k.source_session_ref is null`,
      [row.id, marker])
    await client.query('update knowledge_revisions set edited_session = $2 where edited_session = any($1::text[])', [refs, marker])
  }
}

// Deleted only if unchanged since the plan: a row that gained work or a join meanwhile stays.
const deletePlanned = (client, rows) =>
  client.query(
    `delete from sessions s using unnest($1::uuid[], $2::timestamptz[]) p(id, stamp)
      where s.id = p.id and s.updated_at = p.stamp returning s.id`,
    [rows.map((row) => row.id), rows.map((row) => row.stamp)],
  )

/** Everything a merged run carried moves to the row kept for its day. */
const mergeInto = async (client, keep, gone) => {
  const ids = gone.map((row) => row.id)
  const refs = gone.flatMap((row) => [row.external_id, ...(row.schedule_runs ?? [])])
  await client.query('update file_touches set session_id = $1 where session_id = any($2::uuid[])', [keep.id, ids])
  await client.query(
    `insert into session_mentions (session_id, task_id, field, rule, ref_as_written)
     select $1, task_id, field, rule, ref_as_written from session_mentions where session_id = any($2::uuid[])
     on conflict do nothing`, [keep.id, ids])
  await client.query(
    `insert into session_anchors (session_id, entity_id, rule)
     select $1, entity_id, rule from session_anchors where session_id = any($2::uuid[]) and rule in ('explicit', 'cos-cli')
     on conflict do nothing`, [keep.id, ids])
  await client.query(
    'update knowledge set source_session_id = $1 where source_session_id = any($2::uuid[])', [keep.id, ids])
  await client.query(
    'update knowledge set source_session_ref = $1 where source_session_ref = any($2::text[])', [keep.external_id, refs])
  await client.query(
    `update knowledge_links kl set target_session_id = $1 where kl.target_session_id = any($2::uuid[])
       and not exists (select 1 from knowledge_links x where x.knowledge_id = kl.knowledge_id and x.rel = kl.rel and x.target_session_id = $1)`,
    [keep.id, ids])
  await client.query('update knowledge_revisions set edited_session = $1 where edited_session = any($2::text[])', [keep.external_id, refs])
}

export const prune = async (client, { dryRun = true, ...options } = {}) => {
  const { result, doomed, collapses } = await plan(client, options)
  if (dryRun) return result
  for (const name of CLASSES) result[name].deleted = 0
  result.collapse.updated = 0
  for (let i = 0; i < doomed.length; i += BATCH) {
    const batch = doomed.slice(i, i + BATCH)
    const { rows } = await inBatch(client, async () => {
      await repointExtraction(client, batch.filter((row) => row.name === 'extraction'))
      return deletePlanned(client, batch)
    })
    const gone = new Set(rows.map((row) => row.id))
    for (const row of batch) if (gone.has(row.id)) result[row.name].deleted += 1
  }
  for (const { keep, members } of collapses) {
    await inBatch(client, async () => {
      const { rows } = await client.query(
        `select s.id from sessions s join unnest($1::uuid[], $2::timestamptz[]) p(id, stamp)
           on s.id = p.id and s.updated_at = p.stamp for update of s`,
        [members.map((row) => row.id), members.map((row) => row.stamp)],
      )
      const live = new Set(rows.map((row) => row.id))
      if (!live.has(keep.id)) return
      const gone = members.filter((row) => row.id !== keep.id && live.has(row.id))
      if (gone.length === 0) return
      const kept = [...gone, keep]
      await mergeInto(client, keep, gone)
      await client.query(
        `update sessions set completed = coalesce($2, completed), learned = coalesce($3, learned),
                schedule_key = coalesce(schedule_key, $4), schedule_runs = $5::text[], task_refs = $6::text[], files = $7::jsonb
          where id = $1`,
        [keep.id, joined(kept, 'completed'), joined(kept, 'learned'), keep.key.length <= 120 && !/\s/.test(keep.key) ? keep.key : null,
          union(kept.map((row) => [...(row.schedule_runs ?? []), row.external_id])),
          union(kept.map((row) => row.task_refs ?? [])).sort(), JSON.stringify(union(kept.map(filesOf)))],
      )
      const deleted = await deletePlanned(client, gone)
      result.collapse.updated += 1
      result.collapse.deleted += deleted.rows.length
    })
  }
  return result
}

const option = (name) => {
  const index = process.argv.indexOf(name)
  return index === -1 ? null : (process.argv[index + 1] ?? null)
}
const options = (name) => process.argv.flatMap((arg, i) => (arg === name && process.argv[i + 1] ? [process.argv[i + 1]] : []))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL is not set. See .env.example.')
    process.exit(1)
  }
  const only = option('--class')
  if (only && !CLASSES.includes(only)) {
    console.error(`--class is one of ${CLASSES.join(', ')}`)
    process.exit(2)
  }
  const since = option('--since')
  if (since && Number.isNaN(Date.parse(since))) {
    console.error('--since takes a date, such as 2026-11-01')
    process.exit(2)
  }
  const boilerplateRuns = Number(option('--boilerplate-runs') ?? 50)
  if (!Number.isInteger(boilerplateRuns) || boilerplateRuns < 2) {
    console.error('--boilerplate-runs is a number of runs, such as 50')
    process.exit(2)
  }
  const config = readHookConfig()
  const skip = new Set([...config.skipSchedules, ...options('--skip-schedule')].map((id) => id.toLowerCase()))
  const extractors = [...config.extractorScripts, ...options('--extractor')]
  const dryRun = process.argv.includes('--dry-run')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const result = await prune(client, { dryRun, only, since, owner: option('--owner'), skip, extractors, boilerplateRuns })
    console.log(['class', 'matched', 'deleted', 'updated', 'kept', 'groups'].join('\t'))
    for (const [name, c] of Object.entries(result)) {
      console.log([name, c.matched, c.deleted, c.updated, c.kept, c.groups].join('\t'))
    }
    for (const [name, c] of Object.entries(result)) {
      for (const [why, n] of Object.entries(c.why)) console.log(['kept', name, why, n].join('\t'))
    }
    console.log(dryRun ? 'dry run: read only, nothing written' : 'written')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  } finally {
    await client.end()
  }
}
