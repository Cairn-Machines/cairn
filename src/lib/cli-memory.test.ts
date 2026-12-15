import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

/**
 * The memory verbs (0.27.0), spawned against a fake server: what reaches the
 * wire, what is printed, and what is refused before anything is sent.
 */
const servers: Server[] = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))))
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

type Seen = { method?: string; path?: string; body?: Record<string, unknown> }

const serve = (routes: Record<string, unknown>, seen: Seen[]) =>
  new Promise<string>((resolve) => {
    const server = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => { raw += c })
      req.on('end', () => {
        const entry: Seen = { method: req.method, path: req.url }
        if (raw) try { entry.body = JSON.parse(raw) } catch { /* not json */ }
        seen.push(entry)
        const key = `${req.method} ${req.url}`
        const found = key in routes
        res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(found ? { success: true, data: routes[key] } : { success: false, error: `no route ${key}`, code: 'not_found' }))
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`))
  })

const run = async (args: string[], base: string, env: Record<string, string> = {}) => {
  const home = await mkdtemp(join(tmpdir(), 'cairn-memory-'))
  directories.push(home)
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('node', ['cli/cairn.mjs', ...args], {
      env: { ...process.env, HOME: home, CAIRN_BASE_URL: base, CAIRN_API_KEY: 'test-key', CAIRN_AGENT: 'test', ...env },
      cwd: process.cwd(),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end('')
  })
}

const writes = (seen: Seen[]) => seen.filter((s) => s.method !== 'GET')

describe('cairn remember', () => {
  it('sends a short claim with its kind and what it is about, and no body', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'headless', title: 'x' } }, seen)
    const r = await run(['remember', 'Browser checks run headless', '--kind', 'preference', '--person', 'me'], base)
    expect(r.code).toBe(0)
    expect(writes(seen)[0]?.body).toMatchObject({ title: 'Browser checks run headless', body: '', kind: 'preference', people: ['me'], projects: [] })
  })

  it('takes a record by URI as its scope', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'csv' } }, seen)
    await run(['remember', 'Their importer wants the legacy CSV dialect', '--kind', 'lesson', '--about', 'cos://cairn/client/7'], base)
    expect(writes(seen)[0]?.body).toMatchObject({ about: ['cos://cairn/client/7'], kind: 'lesson' })
  })
})

describe('cairn recall', () => {
  it('asks the memory for a query, and prints why each line is there', async () => {
    const seen: Seen[] = []
    const base = await serve({
      'GET /api/v1/memory/recall?q=pool+cap&about=cos%3A%2F%2Fcairn%2Flead%2F1': {
        query: 'pool cap', about: 'cos://cairn/lead/1', omitted: 2,
        results: [{ slug: 'pool-cap', title: 'Pools cap at 15', kind: 'fact', state: 'active', scope: 'about', source: null, superseded: false, why: ['about cos://cairn/lead/1', 'matched 2/2 terms'] }],
      },
    }, seen)
    const r = await run(['recall', 'pool cap', '--about', 'cos://cairn/lead/1'], base)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('pool-cap  [fact, about]')
    expect(r.stdout).toContain('about cos://cairn/lead/1; matched 2/2 terms')
    expect(r.stdout).toContain('2 more left out')
  })

  it('keeps a task ref on the task recall it always was', async () => {
    const seen: Seen[] = []
    const base = await serve({
      'GET /api/v1/tasks/CIVIC-1/recall': { ref: 'CIVIC-1', title: 'T', decisions: [], knowledge: [], omitted: { decisions: 0, knowledge: 0 } },
    }, seen)
    expect((await run(['recall', 'CIVIC-1'], base)).code).toBe(0)
    expect(seen[0]?.path).toBe('/api/v1/tasks/CIVIC-1/recall')
  })
})

describe('cairn forget', () => {
  it('sends nothing until the slug is typed back', async () => {
    const seen: Seen[] = []
    const base = await serve({}, seen)
    const r = await run(['forget', 'pool-cap'], base)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('--confirm pool-cap')
    expect(seen).toEqual([])
  })

  it('erases with purge and sends no reason: an erasure leaves no words behind', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'DELETE /api/v1/knowledge/pool-cap?purge=1': { erased: 'pool-cap' } }, seen)
    expect((await run(['forget', 'pool-cap', '--confirm', 'pool-cap', '--reason', 'the client asked'], base)).code).toBe(0)
    expect(seen[0]).toMatchObject({ method: 'DELETE', path: '/api/v1/knowledge/pool-cap?purge=1' })
  })

  it('erases by record with the URI typed back, and lists the mentions it cannot erase', async () => {
    const seen: Seen[] = []
    const uri = 'cos://cairn/lead/1'
    const base = await serve({
      'POST /api/v1/memory/forget-about': { uri, erased: ['a', 'b'], anchor: 'lead-1', mentions: [{ kind: 'task', ref: 'CIVIC-9', title: 'names it' }] },
    }, seen)
    const r = await run(['forget', '--about', uri, '--confirm', uri], base, { CAIRN_AGENT: 'erasure', CAIRN_API_KEY_ERASURE: 'erasure-key' })
    expect(r.code).toBe(0)
    expect(writes(seen)[0]?.body).toEqual({ uri, confirm: uri })
    expect(r.stdout).toContain('erased 2 memories and the anchor lead-1')
    expect(r.stdout).toContain('task  CIVIC-9  names it')
  })
})

describe('anchors and links', () => {
  it('anchors a record by its URI, with no key or name of its own', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/entities': { key: 'cos-cairn-member-4' } }, seen)
    await run(['anchor', 'add', 'cos://cairn/member/4', '--kind', 'person'], base)
    expect(writes(seen)[0]?.body).toEqual({ kind: 'person', ref: 'cos://cairn/member/4', description: '', projects: [] })
  })

  it('adds and removes a typed link', async () => {
    const seen: Seen[] = []
    const base = await serve({
      'POST /api/v1/knowledge/pool-cap/links': { added: true },
      'DELETE /api/v1/knowledge/pool-cap/links?rel=supports&to=CIVIC-1': { removed: true },
    }, seen)
    await run(['link', 'pool-cap', '--to', 'CIVIC-1', '--rel', 'supports'], base)
    await run(['link', 'pool-cap', '--to', 'CIVIC-1', '--rel', 'supports', '--undo'], base)
    expect(writes(seen).map((s) => [s.method, s.body])).toEqual([
      ['POST', { rel: 'supports', to: 'CIVIC-1' }],
      ['DELETE', undefined],
    ])
  })
})

describe('the proposals', () => {
  it('accepts with the entry that stands', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/memory/proposals/abc12345/accept': { decision: 'accepted' } }, seen)
    await run(['memory', 'accept', 'abc12345', '--keep', 'pool-tenant'], base)
    expect(writes(seen)[0]?.body).toEqual({ keep: 'pool-tenant' })
  })
})

describe('cairn dream', () => {
  const plan = {
    day: '2026-12-14', stamp: '2026-12-14.1', alreadyDreamed: false, activeCount: 100,
    caps: { episodes: 40, links: 50, promote: 40, supersede: 20, contradiction: 20, archive: 5 },
    sessions: [{ id: 's1', project: 'CIVIC', request: 'Fix the pool', completed: 'Raised it to 40', learned: '' }],
    resolved: [{ ref: 'CIVIC-1', project: 'CIVIC', title: 'Pool cap', resolution_kind: 'fixed' }],
    written: [],
    learned: [
      { session: 's1', project: 'CIVIC', line: 'Supavisor caps pools per tenant', covered: null },
      { session: 's1', project: 'CIVIC', line: 'Already known', covered: 'known' },
    ],
    duplicates: [{ slug: 'old', other: 'new', title: 'x', otherTitle: 'x' }],
    orphans: [{ slug: 'lonely', title: 'x', candidates: [{ slug: 'friend', title: 'y' }] }, { slug: 'alone', title: 'z', candidates: [] }],
    stale: [{ slug: 'stale-1', title: 's' }],
    previousEpisodes: [],
  }

  it('dreams by rule when asked not to use a model, proposing and never deciding', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'GET /api/v1/memory/dream/plan?day=2026-12-14': plan }, seen)
    const r = await run(['dream', '--day', '2026-12-14', '--no-model', '--dry-run', '--json'], base, { CAIRN_AGENT: 'maintenance', CAIRN_API_KEY_MAINTENANCE: 'm' })
    expect(r.code).toBe(0)
    const night = JSON.parse(r.stdout)
    expect(night.episodes).toEqual([{ project: 'CIVIC', body: '- Fix the pool -> Raised it to 40\n- CIVIC-1 fixed: Pool cap', sessions: ['s1'], tasks: ['CIVIC-1'] }])
    expect(night.links).toEqual([{ slug: 'lonely', to: 'friend', rel: 'relates', reason: 'same subject, found by the dream' }])
    expect(night.proposals.map((p: { op: string }) => p.op)).toEqual(['promote', 'supersede', 'archive'])
    expect(night.proposals.some((p: { op: string }) => p.op === 'contradiction')).toBe(false)
    expect(writes(seen)).toEqual([])
  })

  it('does not run inside a dream', async () => {
    const seen: Seen[] = []
    const base = await serve({}, seen)
    const r = await run(['dream', '--no-model'], base, { CAIRN_DREAMER: '1' })
    expect(r.code).toBe(1)
    expect(seen).toEqual([])
  })
})

describe('cairn about, when the live label cannot be read', () => {
  const uri = 'cos://cairn/client/7'
  const about = {
    target: uri, anchor: null, subjects: [],
    memories: [{ slug: 'csv-dialect', title: 'Their importer wants the legacy CSV dialect', kind: 'lesson', state: 'active' }],
    tasks: [{ ref: 'CIVIC-3', status: 'doing', title: 'Export for the client' }],
    // These runs stand for a Cairn OS key; the last block below is a coding agent's.
    mayResolveRecords: true,
  }
  const routeFor = (target: string, mayResolveRecords: boolean) =>
    ({ [`GET /api/v1/memory/about?target=${encodeURIComponent(target)}`]: { ...about, target, mayResolveRecords } })

  /** A PATH holding only the fake cairn-os given, or nothing at all. */
  const pathWith = async (script: string | null) => {
    const dir = await mkdtemp(join(tmpdir(), 'cairn-about-path-'))
    directories.push(dir)
    if (script !== null) {
      await writeFile(join(dir, 'cairn-os'), `#!/bin/sh\necho "$@" > "${dir}/argv"\n${script}\n`)
      await chmod(join(dir, 'cairn-os'), 0o755)
    }
    return dir
  }

  const aboutRun = async (script: string | null, extra: string[] = [], options: { mayResolveRecords?: boolean; target?: string } = {}) => {
    const seen: Seen[] = []
    const target = options.target ?? uri
    const base = await serve(routeFor(target, options.mayResolveRecords ?? true), seen)
    const dir = await pathWith(script)
    const home = await mkdtemp(join(tmpdir(), 'cairn-about-home-'))
    directories.push(home)
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['cli/cairn.mjs', 'about', target, ...extra], {
        // Only the fake on PATH: the real environment may have a cairn-os installed.
        env: { HOME: home, PATH: dir, CAIRN_BASE_URL: base, CAIRN_API_KEY: 'test-key', CAIRN_AGENT: 'test' } as unknown as NodeJS.ProcessEnv,
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
      child.stdin.end('')
    })
    return { ...result, dir }
  }

  const holdsTheRest = (stdout: string) => {
    expect(stdout).toContain(`  record  ${uri}`)
    expect(stdout).toContain('csv-dialect  [lesson]  Their importer wants the legacy CSV dialect')
    expect(stdout).toContain('CIVIC-3  doing  Export for the client')
  }

  it('says so when cairn-os is not installed, and exits 0', async () => {
    const r = await aboutRun(null)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('live label unavailable: cairn-os is not installed here')
    holdsTheRest(r.stdout)
  })

  it('says so when cairn-os has no ref show yet', async () => {
    const r = await aboutRun('echo "unknown command: ref" >&2; exit 2')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('live label unavailable: cairn-os refused: unknown command: ref')
    holdsTheRest(r.stdout)
  })

  it.each([
    ['text instead of JSON', 'echo "Acme, a client"', 'cairn-os answered something other than JSON'],
    ['JSON with no label', 'echo \'{"data":{"id":"7","kind":"client"}}\'', 'the resolver answered in another shape'],
    ['a JSON list', 'echo \'[{"label":"Acme"}]\'', 'the resolver answered in another shape'],
    ['JSON null', 'echo null', 'the resolver answered in another shape'],
  ])('says so when cairn-os answers %s', async (_name, script, said) => {
    const r = await aboutRun(script)
    expect(r.code).toBe(0)
    expect(r.stdout).toContain(`live label unavailable: ${said}`)
    holdsTheRest(r.stdout)
  })

  it('shows the label when cairn-os answers, asked with the ledger and the URI', async () => {
    const r = await aboutRun('echo \'{"success":true,"data":{"label":"Acme","state":"active"}}\'')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('  label   Acme  [active]')
    expect((await readFile(join(r.dir, 'argv'), 'utf8')).trim()).toBe(`--instance cairn ref show ${uri} --json`)
    holdsTheRest(r.stdout)
  })

  it('carries the reason in --json, with the stored URI', async () => {
    const r = await aboutRun(null, ['--json'])
    expect(r.code).toBe(0)
    const out = JSON.parse(r.stdout)
    expect(out.record).toEqual({ uri, label: null, state: null, unavailable: 'cairn-os is not installed here' })
    expect(out.memories).toHaveLength(1)
  })

  it("never reads a ledger record under a coding agent's key: the bare URI, and cairn-os is not run", async () => {
    const r = await aboutRun('echo \'{"data":{"label":"Acme"}}\'', [], { mayResolveRecords: false })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain("live label unavailable: cos:// records are read with Cairn OS's key only; this key is not one")
    expect(r.stdout).not.toContain('Acme')
    await expect(readFile(join(r.dir, 'argv'), 'utf8')).rejects.toThrow()
    holdsTheRest(r.stdout)
  })

  it('does not pass a stored address that reads as a flag on to another program', async () => {
    const odd = 'cos://-evil/client/7'
    const r = await aboutRun('echo \'{"data":{"label":"Acme"}}\'', [], { target: odd })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('live label unavailable: not a well-formed record address')
    await expect(readFile(join(r.dir, 'argv'), 'utf8')).rejects.toThrow()
  })
})

