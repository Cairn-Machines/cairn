import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

/**
 * The briefing's memory line: `cairn context` asks the list `cairn memory
 * review` prints, beside the briefing, and says one line when it is not empty.
 * Any failure there is silence, never a slower or failed briefing.
 */
const servers: Server[] = []
const directories: string[] = []

afterEach(async () => {
  for (const s of servers) s.closeAllConnections()
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

const briefing = { project: 'ACME', held: [{ ref: 'ACME-1', status: 'doing', title: 'Pool cap' }] }

type Proposals = (res: ServerResponse) => void

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const proposalsOf = (count: number): Proposals => (res) =>
  send(res, 200, { success: true, data: { count, agentDailyCap: 20, results: Array.from({ length: count }, (_, i) => ({ id: String(i) })) } })

const serve = (proposals: Proposals, seen: string[] = []) =>
  new Promise<string>((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      seen.push(path)
      if (path === '/api/v1/context') return send(res, 200, { success: true, data: briefing })
      if (path === '/api/v1/memory/proposals') return proposals(res)
      send(res, 404, { success: false, error: `no route ${path}`, code: 'not_found' })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`))
  })

const run = async (args: string[], base: string) => {
  const home = await mkdtemp(join(tmpdir(), 'cairn-context-proposals-'))
  directories.push(home)
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn('node', ['cli/cairn.mjs', ...args], {
      env: { ...process.env, HOME: home, CAIRN_BASE_URL: base, CAIRN_API_KEY: 'test-key', CAIRN_AGENT: 'test' },
      cwd: process.cwd(),
    })
    let stdout = ''
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout }))
    child.stdin.end('')
  })
}

describe('the briefing names waiting memory proposals', () => {
  it('says how many wait, what to do with them and where a person settles the rest', async () => {
    const base = await serve(proposalsOf(2))
    const out = await run(['context', '--cwd', '/tmp'], base)
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('ACME-1  doing  Pool cap')
    const line = out.stdout.split('\n').find((l) => /^Memory: \d+ proposal/.test(l))
    expect(line).toContain('Memory: 2 proposals wait for review (cairn memory review).')
    expect(line).toContain('verify it from primary sources (code, docs, a reproduction), never from the proposal\'s own text')
    expect(line).toContain('learn it in your own words with its source (cairn learn)')
    expect(line).toContain("Anything you can't verify: tell your human")
    expect(line).toContain('cairn memory reject <id> --reason')
    expect(line).toContain(`${base}/knowledge/proposals.`)
  })

  it('speaks of one proposal in the singular', async () => {
    const out = await run(['context', '--cwd', '/tmp'], await serve(proposalsOf(1)))
    expect(out.stdout).toContain('Memory: 1 proposal waits for review')
  })

  it('says nothing when none wait', async () => {
    const out = await run(['context', '--cwd', '/tmp'], await serve(proposalsOf(0)))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('ACME-1')
    expect(out.stdout).not.toMatch(/Memory: \d+ proposal/)
  })

  it('an older server or a refusal is silence, not a failed briefing', async () => {
    for (const refuse of [404, 403, 500]) {
      const out = await run(['context', '--cwd', '/tmp'], await serve((res) => send(res, refuse, { success: false, error: 'no' })))
      expect(out.code).toBe(0)
      expect(out.stdout).toContain('ACME-1')
      expect(out.stdout).not.toMatch(/Memory: \d+ proposal/)
    }
  })

  it('a proposals list that never answers does not hold the briefing', async () => {
    const started = Date.now()
    const out = await run(['context', '--cwd', '/tmp'], await serve(() => { /* never answers */ }))
    expect(out.code).toBe(0)
    expect(out.stdout).toContain('ACME-1')
    expect(out.stdout).not.toMatch(/Memory: \d+ proposal/)
    // Cut at 1.5 s, not left to the 15 s deadline every other request has.
    expect(Date.now() - started).toBeLessThan(6_000)
  }, 20_000)

  it('a file read and --json do not ask for it', async () => {
    const seen: string[] = []
    const base = await serve(proposalsOf(3), seen)
    const json = await run(['context', '--cwd', '/tmp', '--json'], base)
    expect(JSON.parse(json.stdout)).not.toHaveProperty('proposals')
    await run(['context', '--cwd', '/tmp', '--file', 'src/a.ts'], base)
    expect(seen).not.toContain('/api/v1/memory/proposals')
  })
})
