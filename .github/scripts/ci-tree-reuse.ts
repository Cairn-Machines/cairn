// One proof per tree, after cairn-os (COS-1662): a push whose tree a green pull_request run of this workflow already passed
// skips the heavy work and still concludes success. Anything unsure, a failed lookup included, runs everything.
// A pull_request run tests merge(head, base), not head. The two are the same tree only when the head already contained the
// branch as it was before this push, and only when that pull request was into this branch: both are required.
// No dependency and no install: ci.yml's scope job runs it with node alone: node .github/scripts/ci-tree-reuse.ts
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export type PrRun = {
  id: number; run_number: number; head_sha: string; head_branch: string | null; status: string; conclusion: string | null
  head_commit: { tree_id: string } | null; head_repository: { full_name: string } | null
}

export type Decision = { skip: boolean; reason: string; run?: PrRun }

const SHA = /^[0-9a-f]{40,64}$/

// The newest run of a tree speaks for it. A fork's run does not count.
export const decide = (tree: string, runs: PrRun[], repo: string): Decision => {
  if (!SHA.test(tree)) return { skip: false, reason: 'running everything: the tree of HEAD is unknown' }
  const run = runs
    .filter((r) => r.head_commit?.tree_id === tree && r.head_repository?.full_name === repo)
    .sort((a, b) => b.run_number - a.run_number)[0]
  if (!run) return { skip: false, reason: `running everything: no pull_request run for tree ${tree}` }
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return { skip: false, reason: `running everything: pull_request run ${run.id} of tree ${tree} is not green` }
  }
  return { skip: true, reason: `skipping: pull_request run ${run.id} already passed tree ${tree}`, run }
}

export type Deps = { env: Record<string, string | undefined>; tree: () => string; fetch: typeof fetch }

export const lookup = async ({ env, tree, fetch: request }: Deps): Promise<Decision> => {
  const api = async (path: string) => {
    const res = await request(`https://api.github.com/repos/${env.REPO}/${path}`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) throw new Error(`GitHub API answered ${res.status}`)
    return res.json()
  }
  try {
    // github.event.before: all zeros for a new branch, which has no previous tip to compare.
    const before = env.BEFORE ?? ''
    if (!SHA.test(before) || /^0+$/.test(before)) return { skip: false, reason: 'running everything: this push has no previous tip' }
    if (!env.BRANCH) return { skip: false, reason: 'running everything: the pushed branch is unknown' }
    const { workflow_runs: runs } = (await api('actions/workflows/ci.yml/runs?event=pull_request&per_page=100')) as { workflow_runs: PrRun[] }
    const decision = decide(tree(), runs, env.REPO ?? '')
    if (!decision.run) return decision
    // A merged pull request's run no longer names its base, so ask which pull requests came from its head branch: every one
    // of them must be into this branch, or the run may have tested this tree merged into another one.
    const owner = (env.REPO ?? '').split('/')[0]
    const head = encodeURIComponent(`${owner}:${decision.run.head_branch ?? ''}`)
    const pulls = (await api(`pulls?state=all&per_page=100&head=${head}`)) as { base?: { ref?: string } }[]
    if (pulls.length === 0 || pulls.some((pull) => pull.base?.ref !== env.BRANCH)) {
      return { skip: false, reason: `running everything: the pull requests from ${decision.run.head_branch} are not all into ${env.BRANCH}` }
    }
    const { status } = (await api(`compare/${before}...${decision.run.head_sha}`)) as { status?: string }
    if (status !== 'ahead' && status !== 'identical') {
      return { skip: false, reason: `running everything: the head of pull_request run ${decision.run.id} did not contain the previous tip (${status ?? 'unknown'})` }
    }
    return decision
  } catch (error) {
    return { skip: false, reason: `running everything: the lookup failed (${(error as Error).message})` }
  }
}

const headTree = () => {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { skip, reason } = await lookup({ env: process.env, tree: headTree, fetch })
  appendFileSync(process.env.GITHUB_OUTPUT ?? '/dev/null', `skip=${skip}\n`)
  console.log(`::notice title=ci tree reuse::${reason}`)
}
