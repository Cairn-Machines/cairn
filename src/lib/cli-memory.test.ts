import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { MEMORY_LINE } from '../../hooks/openclaw/cairn-briefing/handler'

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

  it('takes a record by URI as its scope, an engineering fact with --project', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'csv' } }, seen)
    await run(['remember', 'Their importer wants the legacy CSV dialect', '--kind', 'lesson', '--about', 'cos://cairn/client/7', '--project', 'BOUS'], base)
    expect(writes(seen)[0]?.body).toMatchObject({ about: ['cos://cairn/client/7'], kind: 'lesson', projects: ['BOUS'] })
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

  it("lists a record's own memories, then its bound projects' knowledge with why, and the sessions left out", async () => {
    const target = 'P-12'
    const seen: Seen[] = []
    const base = await serve({
      [`GET /api/v1/memory/about?target=${target}`]: {
        ...about, target: 'cos://cairn/project/12', mayResolveRecords: false,
        anchor: { key: 'p12', kind: 'project', title: 'p12', ref: 'cos://cairn/project/12', alias: 'P-12', projects: ['CIVIC'], label: 'chantier P-12' },
        memories: [
          ...about.memories,
          { slug: 'deploys-from-tags', title: 'Deploys from tags', kind: 'decision', state: 'active', via: 'project', projects: ['CIVIC'], score: 1.2, why: ['project CIVIC', 'names P-12'] },
        ],
        knowledge: { projects: ['CIVIC'], total: 40, shown: 1 },
        sessions: { count: 1, stubs: 0, leftOut: 200, results: [] },
      },
    }, seen)
    const r = await run(['about', target, '--no-resolve'], base)
    expect(r.stdout).toContain('csv-dialect  [lesson]  Their importer wants the legacy CSV dialect')
    expect(r.stdout).toContain('knowledge of CIVIC  1 of 40, ranked for it')
    expect(r.stdout).toContain('deploys-from-tags  [decision]  Deploys from tags  (names P-12)')
    expect(r.stdout).toContain('sessions  1; 200 more ran in its projects without naming it, left out')
    expect(r.stdout.indexOf('csv-dialect')).toBeLessThan(r.stdout.indexOf('knowledge of CIVIC'))
  })

  it('does not pass a stored address that reads as a flag on to another program', async () => {
    const odd = 'cos://-evil/client/7'
    const r = await aboutRun('echo \'{"data":{"label":"Acme"}}\'', [], { target: odd })
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('live label unavailable: not a well-formed record address')
    await expect(readFile(join(r.dir, 'argv'), 'utf8')).rejects.toThrow()
  })
})


/** The CLI alone on PATH beside a fake cairn-os, or none: a real cairn-os on this machine is never run. */
const runIsolated = async (args: string[], base: string, cairnOs: string | null, env: Record<string, string> = {}, projectMap?: Record<string, string>) => {
  const dir = await mkdtemp(join(tmpdir(), 'cairn-forward-path-'))
  const home = await mkdtemp(join(tmpdir(), 'cairn-forward-home-'))
  directories.push(dir, home)
  if (projectMap) {
    await mkdir(join(home, '.cairn'), { recursive: true })
    await writeFile(join(home, '.cairn', 'projects.json'), JSON.stringify(projectMap))
  }
  if (cairnOs !== null) {
    await writeFile(join(dir, 'cairn-os'), `#!/bin/sh\nprintf '%s\\0' "$@" > "${dir}/argv"\n${cairnOs}\n`)
    await chmod(join(dir, 'cairn-os'), 0o755)
  }
  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['cli/cairn.mjs', ...args], {
      env: { HOME: home, PATH: dir, CAIRN_BASE_URL: base, CAIRN_API_KEY: 'test-key', CAIRN_AGENT: 'test', ...env } as unknown as NodeJS.ProcessEnv,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString() })
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end('')
  })
  const argv = await readFile(join(dir, 'argv'), 'utf8').then((t) => t.split('\0').slice(0, -1), () => null)
  return { ...result, argv }
}

const KEPT = 'echo \'{"success":true,"data":{"id":"m1","kept":"client memory"}}\''

describe('a company fact: say what it is about; the address picks the store', () => {
  const uri = 'cos://acme/client/c1'

  it('remember --about a company record is kept in Cairn OS memory, and nothing reaches Croft', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' } }, seen)
    const r = await runIsolated(['remember', 'Acme wants weekly reports', '--about', uri], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toEqual(['--instance', 'acme', 'learn', 'Acme wants weekly reports', '--about', uri, '--json'])
    expect(r.stdout.trim()).toBe(`kept in Cairn OS memory (company record ${uri}): say what it is about; the address picks the store.`)
    expect(seen).toEqual([])
  })

  it('passes the kind, and says what it did in --json', async () => {
    const seen: Seen[] = []
    const base = await serve({}, seen)
    const r = await runIsolated(['remember', 'Acme prefers calls', '--about', uri, '--kind', 'preference', '--json'], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toContain('preference')
    expect(JSON.parse(r.stdout)).toEqual({ forwarded: 'cairn-os', uri, result: { id: 'm1', kept: 'client memory' } })
    expect(seen).toEqual([])
  })

  it('learn sends its title and body as one claim when the directory maps to no project', async () => {
    const seen: Seen[] = []
    const base = await serve({}, seen)
    const lead = 'cos://acme/lead/l3'
    const r = await runIsolated(['learn', 'The lead buys in spring', '--body', 'Their budget opens in March.', '--about', lead], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toEqual(['--instance', 'acme', 'learn', 'The lead buys in spring\n\nTheir budget opens in March.', '--about', lead, '--json'])
    expect(seen).toEqual([])
  })

  it('stays in Croft with --project, an engineering fact linked to the record', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'csv' }, 'GET /api/v1/projects/BOUS/tasks?mine=true&limit=100': { tasks: [] } }, seen)
    const chantier = 'cos://acme/project/p1'
    const r = await runIsolated(['learn', 'Their importer wants the legacy CSV dialect', '--body', 'Seen on the export.', '--project', 'BOUS', '--about', chantier], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toBeNull()
    expect(writes(seen)[0]?.body).toMatchObject({ projects: ['BOUS'], about: [chantier] })
  })

  it('refuses, naming the command to run by hand, when cairn-os is not installed: nothing goes to Croft', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' } }, seen)
    const r = await runIsolated(['remember', 'Acme wants weekly reports', '--about', uri], base, null)
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('cairn-os is not installed here')
    expect(r.stderr).toContain(`run it by hand: cairn-os learn 'Acme wants weekly reports' --about ${uri}`)
    expect(r.stderr).toContain('Croft keeps code')
    expect(seen).toEqual([])
  })

  it('refuses when cairn-os refuses, and writes nothing to Croft', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' } }, seen)
    const r = await runIsolated(['remember', 'Acme wants weekly reports', '--about', uri], base, 'echo "Introuvable" >&2; exit 3')
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('cairn-os refused: Introuvable')
    expect(seen).toEqual([])
  })

  it('keeps a fact about a chantier here: a chantier is also code', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' } }, seen)
    const chantier = 'cos://acme/project/p1'
    const r = await runIsolated(['remember', 'The chantier deploys from the release branch', '--about', chantier], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toBeNull()
    expect(writes(seen)[0]?.body).toMatchObject({ about: [chantier] })
  })

  it('keeps it here when the checkout names its project, or with --global: only an explicit company address forwards', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' }, 'GET /api/v1/projects/BOUS/tasks?mine=true&limit=100': { tasks: [] } }, seen)
    const mapped = await runIsolated(['learn', 'Acme exports in Latin-1', '--body', 'Seen in their CSV.', '--about', uri], base, KEPT, {}, { [process.cwd()]: 'BOUS' })
    expect(mapped.code).toBe(0)
    expect(mapped.argv).toBeNull()
    expect(writes(seen)[0]?.body).toMatchObject({ projects: ['BOUS'], about: [uri] })
    const global = await runIsolated(['remember', 'Acme exports in Latin-1', '--about', uri, '--global'], base, KEPT)
    expect(global.argv).toBeNull()
    expect(writes(seen)).toHaveLength(2)
  })

  it('leaves the other Cairn OS kinds where they were', async () => {
    const seen: Seen[] = []
    const base = await serve({ 'POST /api/v1/knowledge': { slug: 'x' } }, seen)
    const entry = 'cos://acme/entry/e1'
    const r = await runIsolated(['remember', 'This entry fixed the import', '--about', entry], base, KEPT)
    expect(r.code).toBe(0)
    expect(r.argv).toBeNull()
    expect(writes(seen)[0]?.body).toMatchObject({ about: [entry] })
  })
})

describe('cairn session end|checkpoint, what the run was about', () => {
  const sessionRoute = { 'POST /api/v1/sessions': { id: 's1' } }

  it('sends --about, --cos-refs, --schedule-key and --stub', async () => {
    const seen: Seen[] = []
    const base = await serve(sessionRoute, seen)
    const r = await runIsolated([
      'session', 'end', '--id', 'ext-1', '--platform', 'openclaw', '--about', 'cos://acme/client/c1',
      '--cos-refs', 'P-12,L-3', '--schedule-key', 'cron-7', '--stub',
    ], base, null)
    expect(r.code).toBe(0)
    expect(writes(seen)[0]?.body).toMatchObject({
      externalId: 'ext-1', about: ['cos://acme/client/c1'], cosRefs: ['P-12', 'L-3'], scheduleKey: 'cron-7', stub: true,
    })
  })

  it('reads CAIRN_ABOUT when --about is not given, on a checkpoint too', async () => {
    const seen: Seen[] = []
    const base = await serve(sessionRoute, seen)
    const r = await runIsolated(['session', 'checkpoint', '--id', 'ext-2', '--platform', 'openclaw'], base, null, {
      CAIRN_ABOUT: 'cos://acme/org/acme,cos://acme/lead/l3',
    })
    expect(r.code).toBe(0)
    const body = writes(seen)[0]?.body
    expect(body).toMatchObject({ about: ['cos://acme/org/acme', 'cos://acme/lead/l3'], ongoing: true })
    expect(body).not.toHaveProperty('stub')
    expect(body).not.toHaveProperty('cosRefs')
  })
})

describe('cairn about: where to open it, and the sessions joined to it', () => {
  const sessions = {
    count: 3, stubs: 1,
    results: [
      { id: 'a', externalId: 'x1', platform: 'claude', agent: 'claude-code', startedAt: '2026-12-14T10:00:00Z', endedAt: '2026-12-14T11:00:00Z', scheduled: false, stub: false, rules: ['task', 'project'], request: 'Fix the export for the chantier', taskRefs: ['BOUS-4'] },
      { id: 'b', externalId: 'x2', platform: 'openclaw', agent: 'openclaw', startedAt: '2026-12-13T09:00:00Z', endedAt: null, scheduled: false, stub: true, rules: ['explicit'], request: null, taskRefs: [] },
    ],
  }
  const anchored = (openIn: string | null) => ({
    target: 'P-12', memories: [], tasks: [], subjects: [], mayResolveRecords: false, openIn, sessions,
    anchor: { key: 'cos-acme-project-p1', kind: 'project', ref: 'cos://acme/project/p1', alias: 'P-12', label: 'chantier P-12' },
  })

  it('sends a short ref as it is, and prints the label, the console link and the sessions', async () => {
    const seen: Seen[] = []
    const link = 'https://os.example.test/app/ref?uri=cos%3A%2F%2Facme%2Fproject%2Fp1'
    const base = await serve({ 'GET /api/v1/memory/about?target=P-12': anchored(link) }, seen)
    const r = await runIsolated(['about', 'P-12'], base, null)
    expect(r.code).toBe(0)
    expect(seen[0]?.path).toBe('/api/v1/memory/about?target=P-12')
    expect(r.stdout).toContain('  anchor  chantier P-12')
    expect(r.stdout).toContain(`  Cairn OS: ${link}`)
    expect(r.stdout).toContain('sessions  3 (1 company, words in Cairn OS)')
    expect(r.stdout).toContain('  2026-12-14  claude-code  claude  [task,project]  Fix the export for the chantier')
    expect(r.stdout).toContain('  2026-12-13  openclaw  openclaw  [explicit]  (company session: words in Cairn OS)')
    expect(r.stdout).toContain('  +1 more')
  })

  it('names the cairn-os command when no console is configured', async () => {
    const base = await serve({ 'GET /api/v1/memory/about?target=P-12': anchored(null) }, [])
    const r = await runIsolated(['about', 'P-12'], base, null)
    expect(r.stdout).toContain('  Cairn OS: cairn-os ref show cos://acme/project/p1')
  })

  it('passes the link and the sessions through --json', async () => {
    const base = await serve({ 'GET /api/v1/memory/about?target=P-12': anchored(null) }, [])
    const out = JSON.parse((await runIsolated(['about', 'P-12', '--json'], base, null)).stdout)
    expect(out.openIn).toBeNull()
    expect(out.anchor.label).toBe('chantier P-12')
    expect(out.sessions.count).toBe(3)
  })
})

describe('the briefing says where a memory goes, once', () => {
  it('prints the one memory line, the same words as the OpenClaw briefing', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { project: 'ACME', held: [{ ref: 'ACME-7', title: 'Wire it', status: 'doing', quiet: false }], inFlight: [], knowledge: [], staleClaims: [], lastSession: null } }))
    })
    servers.push(server)
    const base = await new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)))
    const r = await runIsolated(['context', '--project', 'ACME'], base, null)
    expect(r.code).toBe(0)
    expect(r.stdout.split('\n').filter((line) => line === MEMORY_LINE)).toHaveLength(1)
    expect(r.stdout.split('the address picks the store')).toHaveLength(2)
  })
})
