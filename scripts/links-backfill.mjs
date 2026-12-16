#!/usr/bin/env node
/**
 * Re-runs the text rules of migrations 100 and 102 over everything already
 * written (CAIRN-463), and prints per rule how many links there were before
 * and after.
 *
 * Safe to run any time: links_backfill() and task_links_backfill() are
 * idempotent, each rule replacing what it made from the same text. --dry-run does the work inside a
 * transaction and rolls it back, so the counts are exact and nothing changes.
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
  const { rows } = await client.query(
    'select * from links_backfill() union all select * from task_links_backfill()',
  )
  let before = 0
  let after = 0
  for (const r of rows) {
    before += Number(r.before)
    after += Number(r.after)
    console.log([r.source, r.rule, r.before, r.after].join('\t'))
  }
  console.log(['total', '', before, after].join('\t'))
  await client.query(dry ? 'rollback' : 'commit')
  console.log(dry ? 'dry run: rolled back, nothing written' : 'written')
} catch (error) {
  await client.query('rollback').catch(() => {})
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await client.end()
}
