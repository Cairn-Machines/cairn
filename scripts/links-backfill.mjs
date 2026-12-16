#!/usr/bin/env node
/**
 * Runs the text rules of migrations 100 and 102 over everything already
 * written (CAIRN-463), and prints per rule how many links there were before
 * and after, and what it skipped. The migrations install the rules; this is
 * the deliberate step after the deploy that applies them to the past.
 *
 *   node scripts/links-backfill.mjs --dry-run   counts, then rolls back
 *   node scripts/links-backfill.mjs             writes
 *   node scripts/links-backfill.mjs --undo [--dry-run]
 *                                               takes back every row 102's
 *                                               rules wrote (task_links_undo)
 *
 * Idempotent: each rule replaces what it made from the same text, never
 * writes a pair a person removed (task_link_tombstones), and never closes a
 * parent or dependency loop. Tasks keep their "last updated".
 */
import pg from 'pg'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.')
  process.exit(1)
}
const dry = process.argv.includes('--dry-run')
const undo = process.argv.includes('--undo')

const client = new pg.Client({ connectionString: url })
await client.connect()
try {
  await client.query('begin')
  // The whole store, once: no request's statement timeout applies here.
  await client.query("set local statement_timeout = '30min'")
  await client.query("set local lock_timeout = '10s'")
  if (undo) {
    const { rows } = await client.query('select * from task_links_undo()')
    for (const r of rows) console.log([r.what, r.removed].join('\t'))
  } else {
    // Both report task_mentions:checkpoint once it exists; the later count is the one that holds.
    const byKey = new Map()
    for (const r of [
      ...(await client.query('select * from links_backfill()')).rows,
      ...(await client.query('select * from task_links_backfill()')).rows,
    ])
      byKey.set(`${r.source}:${r.rule}`, r)
    const rows = [...byKey.values()]
    let before = 0
    let after = 0
    for (const r of rows) {
      if (r.source !== 'skipped') {
        before += Number(r.before)
        after += Number(r.after)
      }
      console.log([r.source, r.rule, r.before, r.after].join('\t'))
    }
    console.log(['total', '', before, after].join('\t'))
  }
  await client.query(dry ? 'rollback' : 'commit')
  console.log(dry ? 'dry run: rolled back, nothing written' : 'written')
} catch (error) {
  await client.query('rollback').catch(() => {})
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await client.end()
}
