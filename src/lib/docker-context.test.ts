import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A deploy's image build type-checks every file under src, tests included, and
 * sees only what .dockerignore lets in. CI's image build skips that pass, so an
 * import of an ignored file stayed green there and failed the 0.30.0 deploy.
 */
const ignored = (path: string) => {
  let out = false
  for (const line of readFileSync('.dockerignore', 'utf8').split('\n').map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue
    const pattern = line.replace(/^!/, '')
    const re = new RegExp(`^${pattern.replace(/[.+^$()|[\]\\{}]/g, '\\$&').replace(/\*/g, '[^/]*')}(/|$)`)
    if (re.test(path)) out = !line.startsWith('!')
  }
  return out
}

describe('the Docker build context', () => {
  it('holds every file the sources import from outside src', () => {
    const missing = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .flatMap((f) => [...readFileSync(join('src', f), 'utf8').matchAll(/(?:from|import\() ?'(\.\.?\/[^']+)'/g)]
        .map((m) => relative('.', join('src', dirname(f), m[1] ?? '')))
        .filter((path) => !path.startsWith('src/') && ignored(path))
        .map((path) => `src/${f} -> ${path}`))
    expect(missing).toEqual([])
    expect(ignored('.github/workflows/ci.yml')).toBe(true)
  })
})
