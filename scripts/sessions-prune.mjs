#!/usr/bin/env node
/**
 * Takes the machinery out of the session record (COS-2417), for the rows the
 * recorder wrote before it learned to skip them:
 *
 *   extraction  scheduled memory-extraction / summariser runs        delete
 *   noop        scheduled, no task, no file, said only NO_REPLY      delete
 *   heartbeat   heartbeats in any language, flagged or not           delete
 *   collapse    the other scheduled runs (company-session sweeps     one row per
 *               included): one schedule, one UTC day                 schedule per day
 *
 * A session a knowledge row derives from (knowledge.source_session_id, a
 * knowledge_links target) is never deleted: it is counted kept-linked. The
 * collapse keeps the newest run of each group, gives it the schedule key, the
 * group's external ids, task refs and files, and deletes the rest.
 *
 *   node scripts/sessions-prune.mjs --dry-run       counts, then rolls back: run this first
 *   node scripts/sessions-prune.mjs                 writes
 *     [--class extraction|noop|heartbeat|collapse] [--since <date>] [--owner <user id>]
 *
 * Counts only, never a row's words. The classifiers are the recorder's own
 * (hooks/cairn-session-end.mjs), so what this deletes is what it now skips.
 * Sessions keep their updated_at.
 */
import pg from 'pg'
import { pathToFileURL } from 'node:url'
import { isExtractionPrompt, isHeartbeat, scheduleKeyFor } from '../hooks/cairn-session-end.mjs'

export const CLASSES = ['extraction', 'noop', 'heartbeat', 'collapse']

// What a summary says of a run that did nothing.
const NOOP_SUMMARY = /only (?:answered|replied) (?:with )?NO_REPLY|NO_REPLY only|nothing to do|HEARTBEAT_OK/i
const SWEEP = /company[- ]session/i

const classOf = (row) => {
  if (SWEEP.test(row.request ?? '')) return 'collapse'
  if (row.scheduled && [row.request, row.learned, row.completed].some((text) => text && isExtractionPrompt(text))) {
    return 'extraction'
  }
  if (row.request && isHeartbeat(row.request)) return 'heartbeat'
  const prose = [row.request, row.learned, row.completed, row.next_steps]
  if (
    row.scheduled &&
    row.task_refs.length === 0 &&
    row.files.length === 0 &&
    (prose.every((text) => text === null) || NOOP_SUMMARY.test(row.completed ?? '') || NOOP_SUMMARY.test(row.learned ?? ''))
  ) {
    return 'noop'
  }
  return row.scheduled ? 'collapse' : null
}

// Legacy rows keep no cron id: a sweep's request is a paraphrase that changes
// every run, so all company-session sweeps share one family key.
const keyOf = (row) =>
  row.schedule_key ??
  (SWEEP.test(row.request ?? '')
    ? scheduleKeyFor({ scheduled: true, requests: ['company-session sweep'] })
    : scheduleKeyFor({ scheduled: true, requests: [row.request ?? ''] }))

const at = (row) => row.ended_at ?? row.started_at ?? row.created_at
const union = (lists) => {
  const seen = new Map()
  for (const item of lists.flat()) seen.set(JSON.stringify(item), item)
  return [...seen.values()]
}

export const prune = async (client, { dryRun = true, only = null, since = null, owner = null } = {}) => {
  await client.query('begin')
  try {
    await client.query("set local statement_timeout = '30min'")
    await client.query("set local lock_timeout = '10s'")
    const { rows } = await client.query(
      `select s.id, s.external_id, s.platform_source, s.scheduled, s.request, s.learned, s.completed, s.next_steps,
              s.task_refs, s.files, s.schedule_key, s.schedule_runs, s.started_at, s.created_at, s.ended_at,
              (exists (select 1 from knowledge k where k.source_session_id = s.id)
               or exists (select 1 from knowledge_links kl where kl.target_session_id = s.id)) as linked
         from sessions s
        where ($1::timestamptz is null or coalesce(s.started_at, s.created_at) >= $1::timestamptz)
          and ($2::uuid is null or s.owner_user_id = $2::uuid)`,
      [since, owner],
    )
    const result = Object.fromEntries(CLASSES.map((name) => [name, { matched: 0, deleted: 0, updated: 0, keptLinked: 0, groups: 0 }]))
    const doomed = []
    const flag = []
    const groups = new Map()
    for (const row of rows) {
      row.files = Array.isArray(row.files) ? row.files : []
      row.task_refs = row.task_refs ?? []
      const name = classOf(row)
      if (!name || (only && only !== name)) continue
      const count = result[name]
      count.matched += 1
      if (name === 'collapse') {
        const key = keyOf(row)
        if (!key) continue
        const day = new Date(row.started_at ?? row.created_at).toISOString().slice(0, 10)
        const group = `${row.platform_source}|${key}|${day}`
        groups.set(group, [...(groups.get(group) ?? []), { ...row, key }])
      } else if (row.linked) {
        count.keptLinked += 1
        if (name === 'heartbeat' && !row.scheduled) flag.push(row.id)
      } else {
        count.deleted += 1
        doomed.push(row.id)
      }
    }

    // Bookkeeping, not activity: a pruned or collapsed row must not read as just edited.
    await client.query('alter table sessions disable trigger sessions_touch')
    if (flag.length) {
      await client.query('update sessions set scheduled = true where id = any($1::uuid[])', [flag])
      result.heartbeat.updated += flag.length
    }
    const collapse = result.collapse
    for (const members of groups.values()) {
      members.sort((a, b) => new Date(at(b)).getTime() - new Date(at(a)).getTime() || String(b.id).localeCompare(String(a.id)))
      const [keep, ...rest] = members
      const gone = rest.filter((row) => !row.linked)
      collapse.keptLinked += rest.length - gone.length
      if (gone.length === 0) {
        if (!keep.schedule_key) {
          await client.query('update sessions set schedule_key = $2 where id = $1', [keep.id, keep.key])
          collapse.updated += 1
        }
        continue
      }
      collapse.groups += 1
      const runs = union([keep.schedule_runs ?? [], [keep.external_id], ...gone.map((row) => [...(row.schedule_runs ?? []), row.external_id])])
      await client.query(
        `update sessions set schedule_key = coalesce(schedule_key, $2), schedule_runs = $3::text[],
                task_refs = $4::text[], files = $5::jsonb where id = $1`,
        [keep.id, keep.key, runs, union([keep.task_refs, ...gone.map((row) => row.task_refs)]),
          JSON.stringify(union([keep.files, ...gone.map((row) => row.files)]))],
      )
      collapse.updated += 1
      const ids = gone.map((row) => row.id)
      // What the deleted runs touched and were joined to stays with the one kept.
      await client.query(
        `update file_touches ft set session_id = $1
          where ft.session_id = any($2::uuid[])
            and not exists (select 1 from file_touches x where x.session_id = $1 and x.path = ft.path and x.kind = ft.kind)`,
        [keep.id, ids],
      )
      await client.query(
        `insert into session_anchors (session_id, entity_id, rule)
         select $1, entity_id, rule from session_anchors
          where session_id = any($2::uuid[]) and rule in ('explicit', 'cos-cli')
         on conflict do nothing`,
        [keep.id, ids],
      )
      doomed.push(...ids)
      collapse.deleted += ids.length
    }
    await client.query('alter table sessions enable trigger sessions_touch')
    if (doomed.length) await client.query('delete from sessions where id = any($1::uuid[])', [doomed])
    await client.query(dryRun ? 'rollback' : 'commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  }
}

const option = (name) => {
  const index = process.argv.indexOf(name)
  return index === -1 ? null : (process.argv[index + 1] ?? null)
}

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
  const dryRun = process.argv.includes('--dry-run')
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    const result = await prune(client, { dryRun, only, since, owner: option('--owner') })
    console.log(['class', 'matched', 'deleted', 'updated', 'kept-linked', 'groups'].join('\t'))
    for (const [name, c] of Object.entries(result)) {
      console.log([name, c.matched, c.deleted, c.updated, c.keptLinked, c.groups].join('\t'))
    }
    console.log(dryRun ? 'dry run: rolled back, nothing written' : 'written')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  } finally {
    await client.end()
  }
}
