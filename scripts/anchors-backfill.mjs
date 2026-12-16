#!/usr/bin/env node
/**
 * Joins the sessions recorded before 104 to the anchors of Cairn OS records
 * (COS-2417): a session whose task has an anchor (task_anchors) or whose
 * project is bound to a record's anchor (project_entities) gets its task and
 * project rows in session_anchors. 104 installs the triggers that keep these
 * from now on; this is the deliberate step after the deploy that applies them
 * to the past, once Cairn OS's sync has written the anchors.
 *
 *   node scripts/anchors-backfill.mjs --dry-run   counts per rule, then rolls back
 *   node scripts/anchors-backfill.mjs             writes
 *
 * Idempotent. No session's words are touched and none is turned into a stub:
 * a session recorded in full before it was known to be about a client stays
 * listed by forget-about for a person to read.
 */
import pg from 'pg'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.')
  process.exit(1)
}
const dry = process.argv.includes('--dry-run')

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  await client.query('begin')
  await client.query("set local statement_timeout = '30min'")
  await client.query("set local lock_timeout = '10s'")
  const { rows } = await client.query('select * from session_anchors_backfill()')
  console.log(['rule', 'before', 'after'].join('\t'))
  for (const r of rows) console.log([r.rule, r.before, r.after].join('\t'))
  await client.query(dry ? 'rollback' : 'commit')
  console.log(dry ? 'dry run: rolled back, nothing written' : 'written')
} catch (error) {
  await client.query('rollback').catch(() => {})
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await client.end()
}
