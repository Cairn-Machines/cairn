#!/usr/bin/env node
/**
 * Takes the machinery out of the session record (COS-2417), for the rows the
 * recorder wrote before it learned to skip them. It only ever looks at rows
 * already known to be automated: the scheduled flag, a cron id listed as
 * machinery (skipSchedules), or a heartbeat's own schedule name at the start of
 * the stored request. A session nobody flagged is never touched, whatever its
 * summary says.
 *
 *   extraction  scheduled memory-extraction runs with no summary of other  delete
 *               work, or a listed cron id
 *   heartbeat   a heartbeat by its schedule name                          delete
 *   noop        scheduled, its summary empty or only a no-op answer       delete
 *   collapse    the other scheduled runs: one row per owner, platform,     the newest kept,
 *               schedule and UTC day                                      the others' summaries
 *                                                                         joined into it
 *
 * Never deleted, whatever its class (counted kept): a row with task refs,
 * files or file touches, a join to an anchor (explicit, a cairn-os command, a
 * task, a project; a stub included), a task it names, or anything that points
 * at it: knowledge.source_session_id, knowledge.source_session_ref (its
 * external id or one of its runs), a knowledge_links target, a revision's
 * edited_session. The check runs again inside every delete.
 *
 *   node scripts/sessions-prune.mjs --dry-run       counts only: reads, takes no lock, writes nothing
 *   node scripts/sessions-prune.mjs                 writes, in batches of 500, each its own short transaction
 *     [--class extraction|noop|heartbeat|collapse] [--since <date>] [--owner <user id>]
 *     [--skip-schedule <cron id>]...  (also read from skipSchedules in ~/.cairn/config.json or CAIRN_CONFIG)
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

// Legacy sweep rows keep no cron id, and their request is a paraphrase that changes every run.
const SWEEP = /^company[- ]session\b/i
const FAMILY = { scheduled: true, requests: ['company-session sweep'] }

const CRON = /^\[cron:([0-9a-f-]{8,})/i
const listedCron = (row, skip) => {
  const id = row.schedule_key ?? CRON.exec(String(row.request ?? '').trim())?.[1] ?? null
  return Boolean(id) && skip.has(id.toLowerCase())
}

export const classOf = (row, skip = new Set()) => {
  const listed = listedCron(row, skip)
  const heartbeat = isHeartbeatName(row.request)
  if (!row.scheduled && !listed && !heartbeat) return null
  // The stored request of a legacy row can be the summariser's paraphrase of a sweep ("Summarise the session…"):
  // a row whose summary says it did something is not an extraction run, whatever its request reads.
  if (listed || (row.scheduled && isExtractionPrompt(row.request ?? '') && isNoop(row))) return 'extraction'
  if (heartbeat) return 'heartbeat'
  if (isNoop(row)) return 'noop'
  return 'collapse'
}

/** What keeps a row, as SQL over `s`: work, a join, or anything pointing at it. */
const PROTECTED = `(
  cardinality(s.task_refs) > 0
  or jsonb_array_length(coalesce(s.files, '[]'::jsonb)) > 0
  or exists (select 1 from file_touches ft where ft.session_id = s.id)
  or exists (select 1 from session_anchors sa where sa.session_id = s.id)
  or exists (select 1 from session_mentions sm where sm.session_id = s.id)
  or exists (select 1 from knowledge k where k.source_session_id = s.id
               or k.source_session_ref = s.external_id or k.source_session_ref = any(s.schedule_runs))
  or exists (select 1 from knowledge_links kl where kl.target_session_id = s.id)
  or exists (select 1 from knowledge_revisions kr where kr.edited_session = s.external_id
               or kr.edited_session = any(s.schedule_runs))
)`

const at = (row) => row.ended_at ?? row.started_at ?? row.created_at
const stamp = (row) => `${new Date(row.started_at ?? row.created_at).toISOString().slice(11, 16)} UTC`
const joined = (members, field) => {
  const texts = members.filter((row) => row[field] && !NOOP_SUMMARY.test(row[field]))
  if (texts.length < 2) return null
  return texts.map((row) => `${stamp(row)}: ${row[field]}`).join('\n\n')
}

/** One owner's runs of one schedule on one platform and UTC day share a group, never another owner's. */
export const collapseKey = (row) => {
  const key = row.schedule_key ?? scheduleKeyFor(SWEEP.test(row.request ?? '') ? FAMILY : { scheduled: true, requests: [row.request ?? ''] })
  const day = new Date(row.started_at ?? row.created_at).toISOString().slice(0, 10)
  return { key, group: `${row.owner_user_id}|${row.platform_source}|${key ?? row.id}|${day}` }
}

/** The plan, from one read: nothing is locked or written. */
export const plan = async (client, { only = null, since = null, owner = null, skip = new Set() } = {}) => {
  const { rows } = await client.query(
    `select s.id, s.owner_user_id, s.external_id, s.platform_source, s.scheduled, s.request, s.learned, s.completed,
            s.schedule_key, s.schedule_runs, s.started_at, s.created_at, s.ended_at, ${PROTECTED} as protected
       from sessions s
      where (s.scheduled or s.request ~* '^\\s*(\\[[^]]*\\]\\s*)?(openclaw heartbeat|follow the heartbeat|read heartbeat|hourly heartbeat|scheduled heartbeat|battement|v[ée]rification horaire|pouls horaire|\\[cron:)')
        and ($1::timestamptz is null or coalesce(s.started_at, s.created_at) >= $1::timestamptz)
        and ($2::uuid is null or s.owner_user_id = $2::uuid)`,
    [since, owner],
  )
  const result = Object.fromEntries(CLASSES.map((name) => [name, { matched: 0, deleted: 0, updated: 0, kept: 0, groups: 0 }]))
  const doomed = []
  const groups = new Map()
  for (const row of rows) {
    const name = classOf(row, skip)
    if (!name || (only && only !== name)) continue
    const count = result[name]
    count.matched += 1
    if (row.protected) {
      count.kept += 1
    } else if (name === 'collapse') {
      const { key, group } = collapseKey(row)
      groups.set(group, [...(groups.get(group) ?? []), { ...row, key }])
    } else {
      count.deleted += 1
      doomed.push({ id: row.id, name })
    }
  }
  const collapses = []
  for (const members of groups.values()) {
    if (members.length < 2) continue
    members.sort((a, b) => new Date(at(a)).getTime() - new Date(at(b)).getTime() || String(a.id).localeCompare(String(b.id)))
    const keep = members[members.length - 1]
    collapses.push({ keep, gone: members.slice(0, -1), members })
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

const deleteUnprotected = (client, ids) =>
  client.query(`delete from sessions s where s.id = any($1::uuid[]) and not ${PROTECTED} returning s.id`, [ids])

export const prune = async (client, { dryRun = true, ...options } = {}) => {
  const { result, doomed, collapses } = await plan(client, options)
  if (dryRun) return result
  // What was planned is checked again where it is deleted: a row that gained work or a join meanwhile stays.
  for (const name of CLASSES) result[name].deleted = 0
  result.collapse.updated = 0
  for (let i = 0; i < doomed.length; i += BATCH) {
    const batch = doomed.slice(i, i + BATCH)
    const { rows } = await inBatch(client, () => deleteUnprotected(client, batch.map((d) => d.id)))
    const gone = new Set(rows.map((row) => row.id))
    for (const d of batch) if (gone.has(d.id)) result[d.name].deleted += 1
  }
  for (const { keep, members } of collapses) {
    await inBatch(client, async () => {
      const { rows } = await client.query(
        `select s.id from sessions s where s.id = any($1::uuid[]) and not ${PROTECTED} for update`,
        [members.filter((row) => row.id !== keep.id).map((row) => row.id)],
      )
      const going = new Set(rows.map((row) => row.id))
      if (going.size === 0) return
      const kept = members.filter((row) => row.id === keep.id || going.has(row.id))
      const runs = [...new Set(kept.flatMap((row) => [...(row.schedule_runs ?? []), row.external_id]))]
      await client.query(
        `update sessions set completed = coalesce($2, completed), learned = coalesce($3, learned),
                schedule_key = coalesce(schedule_key, $4), schedule_runs = $5::text[] where id = $1`,
        [keep.id, joined(kept, 'completed'), joined(kept, 'learned'), keep.key, runs],
      )
      const deleted = await deleteUnprotected(client, [...going])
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
  const skip = new Set([...readHookConfig().skipSchedules, ...options('--skip-schedule')].map((id) => id.toLowerCase()))
  const dryRun = process.argv.includes('--dry-run')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const result = await prune(client, { dryRun, only, since, owner: option('--owner'), skip })
    console.log(['class', 'matched', 'deleted', 'updated', 'kept', 'groups'].join('\t'))
    for (const [name, c] of Object.entries(result)) {
      console.log([name, c.matched, c.deleted, c.updated, c.kept, c.groups].join('\t'))
    }
    console.log(dryRun ? 'dry run: read only, nothing written' : 'written')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  } finally {
    await client.end()
  }
}
