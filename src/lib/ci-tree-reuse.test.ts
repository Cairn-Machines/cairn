import { describe, expect, test } from 'vitest'
import { decide, lookup, type PrRun } from '../../.github/scripts/ci-tree-reuse'

const REPO = 'Cairn-Machines/example'
const TREE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const BEFORE = 'c'.repeat(40)
const run = (over: Partial<PrRun> = {}): PrRun => ({
  id: 7, run_number: 7, head_sha: HEAD, head_branch: 'feat/x', status: 'completed', conclusion: 'success',
  head_commit: { tree_id: TREE }, head_repository: { full_name: REPO }, ...over,
})

type Answers = { runs?: PrRun[]; pulls?: { base: { ref: string } }[]; compare?: string; fail?: string }
const fakeFetch = (answers: Answers, seen: string[] = []) => (async (url: string | URL | Request) => {
  const path = String(url).replace(`https://api.github.com/repos/${REPO}/`, '')
  seen.push(path)
  if (answers.fail && path.startsWith(answers.fail)) return new Response('no', { status: 502 })
  if (path.startsWith('actions/workflows/ci.yml/runs?event=pull_request')) return Response.json({ workflow_runs: answers.runs ?? [run()] })
  if (path.startsWith('pulls?')) return Response.json(answers.pulls ?? [{ base: { ref: 'main' } }])
  if (path.startsWith('compare/')) return Response.json({ status: answers.compare ?? 'ahead' })
  return new Response('unexpected', { status: 404 })
}) as typeof fetch
const env = { REPO, GH_TOKEN: 'token', BEFORE, BRANCH: 'main' }

describe('ci tree reuse', () => {
  test('the newest same-repository pull_request run of the tree decides, and only a green one skips', () => {
    expect(decide(TREE, [run()], REPO).skip).toBe(true)
    expect(decide(TREE, [run({ id: 1, run_number: 1 }), run({ id: 2, run_number: 2, conclusion: 'failure' })], REPO).skip).toBe(false)
    expect(decide(TREE, [run({ status: 'in_progress', conclusion: null })], REPO).skip).toBe(false)
    expect(decide(TREE, [run({ head_repository: { full_name: 'fork/example' } })], REPO).skip).toBe(false)
    expect(decide(TREE, [run({ head_commit: { tree_id: 'd'.repeat(40) } })], REPO).skip).toBe(false)
    expect(decide('not-a-tree', [run()], REPO).skip).toBe(false)
  })

  test('skips when the run passed this tree, came from a branch whose pull requests are all into this one, and contained the previous tip', async () => {
    const seen: string[] = []
    const decision = await lookup({ env, tree: () => TREE, fetch: fakeFetch({}, seen) })
    expect(decision.skip).toBe(true)
    expect(seen).toEqual([
      'actions/workflows/ci.yml/runs?event=pull_request&per_page=100',
      'pulls?state=all&per_page=100&head=Cairn-Machines%3Afeat%2Fx',
      `compare/${BEFORE}...${HEAD}`,
    ])
    expect((await lookup({ env, tree: () => TREE, fetch: fakeFetch({ compare: 'identical' }) })).skip).toBe(true)
  })

  test('runs everything when anything is unsure', async () => {
    const cases: [Record<string, string | undefined>, Answers][] = [
      [{ ...env, BEFORE: '0'.repeat(40) }, {}],
      [{ ...env, BEFORE: undefined }, {}],
      [{ ...env, BRANCH: undefined }, {}],
      [env, { runs: [] }],
      [env, { pulls: [] }],
      [env, { pulls: [{ base: { ref: 'main' } }, { base: { ref: 'testing' } }] }],
      [env, { compare: 'diverged' }],
      [env, { compare: 'behind' }],
      [env, { fail: 'actions/' }],
      [env, { fail: 'pulls' }],
      [env, { fail: 'compare/' }],
    ]
    for (const [vars, answers] of cases) {
      const decision = await lookup({ env: vars, tree: () => TREE, fetch: fakeFetch(answers) })
      expect(decision.skip, JSON.stringify({ vars, answers })).toBe(false)
      expect(decision.reason).toMatch(/^running everything: /)
    }
  })
})
