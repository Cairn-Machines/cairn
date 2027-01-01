import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const exec = promisify(execFile)
const ended = { id: 'a', agent: 'claude-code', host: 'desk', endedAt: '2027-01-01T10:00:00Z', updatedAt: '2027-01-01T10:05:00Z', files: 0 }
const open = { ...ended, id: 'b', endedAt: null, updatedAt: '2027-01-01T09:00:00Z' }

/** The CLI against a server answering every session read with `results`. */
const run = async (args: string[], results: object[] = []) => {
  const seen: URLSearchParams[] = []
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/sessions')) seen.push(new URL(req.url, 'http://x').searchParams)
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ success: true, data: { results } }))
  })
  const home = mkdtempSync(join(tmpdir(), 'cairn-session-list-'))
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    const result = await exec('node', ['cli/cairn.mjs', 'session', 'list', ...args], {
      env: { ...process.env, HOME: home, CAIRN_API_KEY: 'test-key', CAIRN_BASE_URL: `http://127.0.0.1:${port}` },
    }).catch((error: { stdout: string; stderr: string }) => error)
    return { stdout: result.stdout, stderr: result.stderr, seen }
  } finally {
    server.close()
    rmSync(home, { recursive: true, force: true })
  }
}

describe('cairn session list', () => {
  it('shows the host, and the last activity of a session with no end as ongoing', async () => {
    const { stdout } = await run([], [ended, open])
    const [header, first, second] = stdout.slice(stdout.indexOf('ended')).split('\n').map((line) => line.split('\t'))
    expect(header?.slice(0, 3)).toEqual(['ended', 'host', 'agent'])
    expect(first?.slice(0, 2)).toEqual([expect.stringMatching(/^2027-01-01 \d\d:00$/), 'desk'])
    expect(second?.[0]).toMatch(/^2027-01-01 \d\d:00 ongoing$/)
  })

  it.each([['24h', 24], ['7d', 168]])('--since %s is sent as an instant', async (value, hours) => {
    const { seen } = await run(['--since', value])
    const age = Date.now() - Date.parse(seen[0]?.get('since') ?? '')
    expect(Math.abs(age - hours * 3_600_000)).toBeLessThan(60_000)
  })

  it('--since takes an ISO instant with an offset, and refuses anything else before asking', async () => {
    expect((await run(['--since', '2027-01-01T10:00:00+01:00'])).seen[0]?.get('since')).toBe('2027-01-01T09:00:00.000Z')
    for (const args of [['--since', 'yesterday'], ['--since', '7'], ['--since']]) {
      const { seen, stderr } = await run(args)
      expect(seen).toEqual([])
      expect(stderr).toContain('24h, 7d or an ISO instant')
    }
  })

  it('--host is sent, and refused when an older server ignores it', async () => {
    const { seen, stdout } = await run(['--host', 'desk'], [ended])
    expect(seen[0]?.get('host')).toBe('desk')
    expect(stdout).toContain('claude-code')
    const older = await run(['--host', 'desk'], [{ ...ended, host: undefined }])
    expect(older.stdout).toBe('')
    expect(older.stderr).toContain('does not know --host')
  })
})
