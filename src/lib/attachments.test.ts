import { beforeEach, describe, expect, it } from 'vitest'
import { ATTACHMENT_CSP, attachmentHeaders, signUrls, verifyAttachmentToken } from './attachments'

describe('native attachment links', () => {
  beforeEach(() => {
    process.env.CAIRN_ATTACHMENT_SIGNING_KEY = 'test-signing-key-with-enough-entropy'
  })

  it('signs preview and download intent separately', async () => {
    const links = await signUrls('project/tasks/task/file.pdf', 'report final.pdf', 'application/pdf')
    const preview = new URL(links.previewUrl, 'https://tasks.example.com')
    const download = new URL(links.downloadUrl, 'https://tasks.example.com')
    const valid = (url: URL) => verifyAttachmentToken(
      url.searchParams.get('path')!,
      Number(url.searchParams.get('expires')),
      url.searchParams.get('download') || '',
      url.searchParams.get('mime')!,
    )(url.searchParams.get('signature')!)
    expect(valid(preview)).toBe(true)
    expect(valid(download)).toBe(true)
    preview.searchParams.set('download', 'other.pdf')
    expect(valid(preview)).toBe(false)
  })
})

describe('attachment response headers', () => {
  it('serves an uploaded SVG sandboxed, so its scripts never run on the app origin', () => {
    const headers = attachmentHeaders('image/svg+xml', '')
    expect(headers.get('content-type')).toBe('image/svg+xml')
    expect(headers.get('content-security-policy')).toBe(ATTACHMENT_CSP)
    expect(ATTACHMENT_CSP).toMatch(/(^|; )sandbox($|;)/)
    expect(ATTACHMENT_CSP).toContain("default-src 'none'")
    expect(ATTACHMENT_CSP).not.toMatch(/script-src/)
  })

  it('sandboxes every inline type but PDF, which a sandboxed viewer refuses', () => {
    for (const mime of ['image/png', 'text/plain', 'application/json', 'video/mp4']) {
      expect(attachmentHeaders(mime, '').get('content-security-policy')).toBe(ATTACHMENT_CSP)
    }
    expect(attachmentHeaders('application/pdf', '').get('content-security-policy')).toBeNull()
  })

  it('forces a download only when asked', () => {
    expect(attachmentHeaders('image/png', '').get('content-disposition')).toBeNull()
    expect(attachmentHeaders('image/png', 'shot 1.png').get('content-disposition')).toBe("attachment; filename*=UTF-8''shot%201.png")
  })
})
