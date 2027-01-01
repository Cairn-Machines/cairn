import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const exec = promisify(execFile)
const ID = 'ab12cd34-0000-4000-8000-000000000001'
const session = { id: ID, externalId: 'run-of-clawdius', request: 'Record three debits', learned: 'No receipt', nextSteps: 'Ask for it' }
const other = { ...session, id: 'ffffffff-0000-4000-8000-000000000002', externalId: 'other' }

/** The CLI against a server answering every session read with `results`. */
const run = async (args: string[], results: object[]) => {
  const seen: string[] = []
  const server = createServer((req, res) => {
    seen.push(req.url ?? '')
    res.setHeader('Content-Type', 'application/json')
    const hit = { kind: 'session', ref: '2026-12-31', id: ID, title: 'Record three debits', tokens: 80 }
    res.end(JSON.stringify({ success: true, data: { results: req.url?.startsWith('/api/v1/search') ? [hit] : results } }))
  })
  const home = mkdtempSync(join(tmpdir(), 'cairn-session-show-'))
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const result = await exec('node', ['cli/cairn.mjs', ...args], {
      env: { ...process.env, HOME: home, CAIRN_API_KEY: 'test-key', CAIRN_BASE_URL: `http://127.0.0.1:${port}` },
    }).catch((error: { stdout: string; stderr: string }) => error)
    return { stdout: result.stdout, stderr: result.stderr, seen }
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}

describe('reading one session', () => {
  it('check prints a ref that show opens, with what the session learned and left', async () => {
    expect((await run(['check', 'debits'], [])).stdout).toContain('2026-12-31/ab12cd34')
    for (const args of [['show', '2026-12-31/ab12cd34'], ['session', 'show', '2026-12-31/ab12cd34']]) {
      const { stdout, seen } = await run(args, [session])
      expect(seen).toContain('/api/v1/sessions?id=ab12cd34')
      expect(stdout).toContain('No receipt')
      expect(stdout).toContain('Ask for it')
    }
  })

  it('never shows another session when the server ignores the filter', async () => {
    const { stdout, stderr } = await run(['session', 'show', ID], [other])
    expect(stdout).toBe('')
    expect(stderr).toContain('no session')
  })

  it('refuses a prefix two sessions share', async () => {
    const { stderr } = await run(['session', 'show', 'ab12cd34'], [session, { ...other, id: 'ab12cd34-0000-4000-8000-000000000003' }])
    expect(stderr).toContain('fits 2 sessions')
  })
})
