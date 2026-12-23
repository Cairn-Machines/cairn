import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('release validation boundary', () => {
  it('allows production deploy only after the main CI workflow succeeds', () => {
    const deploy = readFileSync(join(process.cwd(), '.github/workflows/deploy.yml'), 'utf8')
    expect(deploy).toContain('workflow_run:')
    expect(deploy).toContain('workflows: [ci]')
    expect(deploy).toContain("workflow_run.conclusion == 'success'")
    expect(deploy).toContain("workflow_run.event == 'push'")
    expect(deploy).toContain("workflow_run.head_branch == 'main'")
    expect(deploy).toContain('workflow_run.head_repository.full_name == github.repository')
    expect(deploy).not.toContain('workflow_dispatch:')
    expect(deploy).not.toMatch(/\n\s+push:\s*\n/)

    const workflowRun = {
      conclusion: 'success', event: 'pull_request', head_branch: 'main',
      head_repository: { full_name: 'attacker/cairn' },
    }
    const repository = 'montytorr/cairn'
    const canDeploy = workflowRun.conclusion === 'success' &&
      workflowRun.event === 'push' &&
      workflowRun.head_branch === 'main' &&
      workflowRun.head_repository.full_name === repository
    expect(canDeploy).toBe(false)
  })

  it('deploys only the commit main is on, so a late CI run cannot roll it back (CAIRN-318)', () => {
    const deploy = readFileSync(join(process.cwd(), '.github/workflows/deploy.yml'), 'utf8')
    expect(deploy).toMatch(/\n  gate:\n/)
    expect(deploy).toContain('repos/$REPO/commits/main')
    expect(deploy).toMatch(/\n  deploy:\n    needs: gate\n    if: needs\.gate\.outputs\.current == 'true'/)
  })

  it('runs the PostgreSQL integrity suite as a local merge check, not in GitHub CI', () => {
    const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')
    expect(ci).not.toMatch(/\n  integration:\n/)
    expect(ci).not.toMatch(/run: npm run (db:migrate|test:integration)/)
    expect(ci).toMatch(/\n  image:\n/)

    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
    expect(pkg.scripts['test:integration:local']).toContain('scripts/with-throwaway-postgres.sh')
    expect(pkg.scripts['test:integration:local']).toContain('npm run db:migrate && npm run test:integration')

    const wrapper = readFileSync(join(process.cwd(), 'scripts/with-throwaway-postgres.sh'), 'utf8')
    expect(wrapper).toContain('postgres:16')
    expect(wrapper).toContain('--tmpfs /var/lib/postgresql/data')
    expect(wrapper).toContain('-p 127.0.0.1::5432')
    expect(wrapper).toMatch(/trap cleanup EXIT/)

    const { checks } = JSON.parse(readFileSync(join(process.cwd(), '.drove.json'), 'utf8'))
    const at = (s: string) => checks.findIndex((c: string) => c === s || c.endsWith(' ' + s))
    expect(at('npm run test:integration:local')).toBeGreaterThan(at('npm run build'))
    expect(at('npm run build')).toBeGreaterThanOrEqual(0)
  })

  it('builds the app once, in the image, and type-checks it once, in check (COS-2670)', () => {
    const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')
    expect(ci).not.toMatch(/run: npm run build/)
    expect(ci).toContain('run: npm run typecheck')
    expect(ci).toContain('--build-arg NEXT_SKIP_TYPECHECK=1')
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
    // Route types first, so tsc checks what next build's own pass used to.
    expect(pkg.scripts.typecheck).toBe('next typegen && tsc --noEmit')
    expect(readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8')).toMatch(/\nARG NEXT_SKIP_TYPECHECK=\nRUN npm run build\n/)
    expect(readFileSync(join(process.cwd(), 'next.config.ts'), 'utf8'))
      .toContain("ignoreBuildErrors: process.env.NEXT_SKIP_TYPECHECK === '1'")
    for (const file of ['deploy.yml', 'production.yml']) {
      expect(readFileSync(join(process.cwd(), '.github/workflows', file), 'utf8'), file).not.toContain('NEXT_SKIP_TYPECHECK')
    }
    expect(readFileSync(join(process.cwd(), 'docker-compose.example.yml'), 'utf8')).not.toContain('NEXT_SKIP_TYPECHECK')
  })

  it('skips image on a push to main whose tree a green pull request run passed, and only then; check always runs and saves the caches (COS-2670)', () => {
    const ci = readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8')
    const gate = "    needs: scope\n    if: ${{ !cancelled() && needs.scope.outputs.skip != 'true' }}\n"
    expect(ci).toContain("  check:\n    needs: scope\n    if: ${{ !cancelled() }}\n")
    expect(ci).toContain(`  image:\n${gate}`)
    expect(ci).toContain("if: github.event_name == 'push' && github.repository == 'Cairn-Machines/cairn'")
    expect(ci).toContain('run: node .github/scripts/ci-tree-reuse.ts')
    // Caches: every run restores, only a push to main saves.
    expect(ci.match(/actions\/cache\/save@/g)).toHaveLength(1)
    expect(ci).toMatch(/if: success\(\) && github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\n\s+uses: actions\/cache\/save@v4/)
    expect(ci).toContain('--cache --cache-strategy content --cache-location')
  })

  it('no workflow calls cairn-discord-send', () => {
    const dir = join(process.cwd(), '.github/workflows')
    const files = readdirSync(dir)
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.filter((f) => readFileSync(join(dir, f), 'utf8').includes('cairn-discord-send'))
    expect(offenders).toEqual([])
  })
})
