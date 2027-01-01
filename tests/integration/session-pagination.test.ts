import { randomUUID } from 'node:crypto'
import { Client } from 'pg'
import { expect, it } from 'vitest'
import type { Actor } from '../../src/lib/api/auth'
import { listSessions, sessionCursor, upsertSession } from '../../src/lib/api/sessions'
import { sessionUpsert } from '../../src/schemas/session'

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required for integration tests')

it('paginates live and ended sessions without losing ties or microseconds', async () => {
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  const owner = randomUUID()
  const cwd = `/pagination-test/${owner}`
  try {
    await client.query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)',
      [owner, `pagination-${owner}@example.test`, 'not-used'])
    // More completed rows than the web page size; equal timestamps also cross
    // a page boundary, including a timestamp with sub-millisecond precision.
    for (let i = 0; i < 45; i += 1) {
      await client.query(
        `insert into sessions (owner_user_id, external_id, platform_source, cwd, ended_at)
         values ($1,$2,'other',$3,$4::timestamptz)`,
        [owner, `pagination:${owner}:${i}`, cwd,
          i < 42 ? '2026-09-23T12:00:00.123456Z' : '2026-09-22T12:00:00.654321Z'],
      )
    }
    for (let i = 0; i < 3; i += 1) {
      await client.query(
        `insert into sessions (owner_user_id, external_id, platform_source, cwd, ended_at)
         values ($1,$2,'other',$3,null)`,
        [owner, `pagination:${owner}:live:${i}`, cwd],
      )
    }

    const first = await listSessions(owner, { cwd, limit: 40 })
    expect(first).toHaveLength(40)
    expect(first.filter((row) => row.ended_at === null)).toHaveLength(3)
    const second = await listSessions(owner, { cwd, limit: 40, before: sessionCursor(first.at(-1)!) })
    expect(second).toHaveLength(8)
    expect(new Set([...first, ...second].map((row) => row.id)).size).toBe(48)

    // `cairn session show`: by the start of the id, or the runtime's own id.
    const one = second[0]!
    expect((await listSessions(owner, { id: one.id.slice(0, 13), limit: 5 })).map((row) => row.id)).toEqual([one.id])
    expect((await listSessions(owner, { id: one.external_id, limit: 5 })).map((row) => row.id)).toEqual([one.id])

    const seen: string[] = []
    let before: string | undefined
    for (let page = 0; page < 60; page += 1) {
      const rows = await listSessions(owner, { cwd, before, limit: 2 })
      if (rows.length === 0) break
      seen.push(...rows.map((row) => row.id))
      if (page === 0) expect(rows.every((row) => row.ended_at === null)).toBe(true)
      before = sessionCursor(rows.at(-1)!)
    }
    expect(seen).toHaveLength(48)
    expect(new Set(seen).size).toBe(48)
    expect((await listSessions(owner, { cwd, before, limit: 2 }))).toEqual([])
  } finally {
    await client.query('delete from sessions where cwd = $1', [cwd])
    await client.query('delete from app_users where id = $1', [owner])
    await client.end()
  }
})

it('orders by last activity, takes cursors from before, and keeps the host', async () => {
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  const owner = randomUUID()
  const cwd = `/last-activity-test/${owner}`
  const ids = async (filters: Partial<Parameters<typeof listSessions>[1]> = {}) =>
    (await listSessions(owner, { cwd, limit: 10, ...filters })).map((row) => row.external_id.split(':')[1])
  try {
    await client.query('insert into app_users (id, email, encrypted_password) values ($1,$2,$3)',
      [owner, `activity-${owner}@example.test`, 'not-used'])
    for (const [name, endedAt, updatedAt] of [
      ['stale', null, '2026-10-05T12:00:00Z'],
      ['done', '2026-12-31T12:00:00Z', '2026-12-31T12:00:00Z'],
      ['live', null, '2027-01-01T12:00:00Z'],
      // Ended long ago and edited since: its end is what counts.
      ['old', '2026-09-01T12:00:00Z', '2027-01-01T13:00:00Z'],
    ]) {
      await client.query(
        `insert into sessions (owner_user_id, external_id, platform_source, cwd, ended_at, updated_at)
         values ($1,$2,'other',$3,$4,$5)`,
        [owner, `${owner}:${name}`, cwd, endedAt, updatedAt],
      )
    }
    expect(await ids()).toEqual(['live', 'done', 'stale', 'old'])
    expect(await ids({ since: '2026-12-31T00:00:00Z' })).toEqual(['live', 'done'])

    expect(await ids({ before: '2026-12-31T12:00:00Z' })).toEqual(['stale', 'old'])
    const stale = (await listSessions(owner, { cwd, limit: 10 }))[2]!
    const nullCursor = (id: string) => Buffer.from(JSON.stringify([null, id])).toString('base64url')
    expect(await ids({ before: nullCursor(stale.id) })).toEqual(['old'])
    expect(await ids({ before: nullCursor(randomUUID()) })).toEqual(['live', 'done', 'stale', 'old'])

    const actor = (host: string | null): Actor => ({
      userId: owner, actorId: 'agent', userDisplayName: 'Agent', actorType: 'agent', role: 'member',
      rateKey: 'agent', sessionId: null, host,
    })
    const record = (host: string | null, extra: object) =>
      upsertSession(actor(host), sessionUpsert.parse({ externalId: `${owner}:hosted`, platformSource: 'other', cwd, ...extra }))
    expect((await record('desk', { ongoing: true })).session.host).toBe('desk')
    expect((await record(null, {})).session.host).toBe('desk')
    expect((await record('laptop', {})).session.host).toBe('laptop')
    expect(await ids({ host: 'laptop' })).toEqual(['hosted'])
    expect(await ids({ host: 'desk' })).toEqual([])

    const sweep = { scheduled: true, scheduleKey: `sweep-${owner}`, startedAt: '2027-01-01T08:00:00Z' }
    expect((await record('desk', sweep)).session.host).toBe('desk')
    expect((await record(null, { ...sweep, externalId: `${owner}:second` })).session.host).toBe('desk')
  } finally {
    await client.query('delete from sessions where cwd = $1', [cwd])
    await client.query('delete from app_users where id = $1', [owner])
    await client.end()
  }
})
