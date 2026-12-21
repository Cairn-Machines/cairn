import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ATTACHMENT_CSP, signUrls } from '@/lib/attachments'
import { GET } from './route'

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>parent.fetch("/api/v1/me/keys")</script></svg>'

describe('GET /api/files', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cairn-files-'))
    process.env.CAIRN_ATTACHMENT_DIR = dir
    process.env.CAIRN_ATTACHMENT_SIGNING_KEY = 'test-signing-key-with-enough-entropy'
    delete process.env.CAIRN_ATTACHMENT_S3_BUCKET
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    delete process.env.CAIRN_ATTACHMENT_DIR
  })

  it('serves an uploaded SVG preview under a sandbox policy', async () => {
    const path = 'project/tasks/task/0-drawing.svg'
    await mkdir(join(dir, 'project/tasks/task'), { recursive: true })
    await writeFile(join(dir, path), SVG)
    const { previewUrl } = await signUrls(path, 'drawing.svg', 'image/svg+xml')
    const res = await GET(new Request(new URL(previewUrl, 'https://cairn.example.test')))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml')
    expect(res.headers.get('content-security-policy')).toBe(ATTACHMENT_CSP)
    expect(res.headers.get('content-disposition')).toBeNull()
  })

  it('refuses a link whose type was changed after signing', async () => {
    const { previewUrl } = await signUrls('project/tasks/task/0-drawing.svg', 'drawing.svg', 'image/svg+xml')
    const url = new URL(previewUrl, 'https://cairn.example.test')
    url.searchParams.set('mime', 'application/pdf')
    expect((await GET(new Request(url))).status).toBe(403)
  })
})
