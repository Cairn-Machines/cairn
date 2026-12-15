import { describe, expect, it } from 'vitest'
import { isRecordUri, isUriError, looksLikeUri, ownerOf, parseMemoryUri } from './memory'
import { knowledgeCreate } from './knowledge'

describe('the URI grammar', () => {
  it.each([
    ['cos://cairn/lead/01HZX9', { scheme: 'cos', ledger: 'cairn', kind: 'lead', id: '01HZX9' }],
    ['cos://acme/project/p-12', { scheme: 'cos', kind: 'project' }],
    ['quarry://main/deal/42', { scheme: 'quarry', kind: 'deal', id: '42' }],
    ['croft://personal/CAIRN-458', { scheme: 'croft', instance: 'personal', ref: 'CAIRN-458' }],
    ['gh://Cairn-Machines/cairn/pull/175', { scheme: 'gh', owner: 'Cairn-Machines', kind: 'pull', number: 175 }],
    ['https://example.test/x?y=1', { scheme: 'https' }],
    ['s3://bucket/key', { scheme: 's3', other: true }],
  ])('reads %s', (raw, shape) => {
    expect(parseMemoryUri(raw)).toMatchObject(shape)
  })

  it.each([
    ['cos://cairn/invoice/1', 'unknown Cairn OS kind'],
    ['cos://cairn/lead', 'cos://<ledger>'],
    ['cos://cairn/lead/1/extra', 'cos://<ledger>'],
    ['quarry://main/contact/1', 'quarry://<instance>'],
    ['gh://o/r/issue/abc', 'gh://<owner>'],
    ['not a uri', 'is not a URI'],
    ['cos://cairn/lead/has space', 'is not a URI'],
    [`https://${'x'.repeat(401)}`, 'is not a URI'],
  ])('refuses %s, saying the shape', (raw, said) => {
    const parsed = parseMemoryUri(raw)
    expect(isUriError(parsed) && parsed.error).toContain(said)
  })

  it('tells a URI from an anchor key, a slug or a task ref', () => {
    expect(looksLikeUri('cos://cairn/lead/1')).toBe(true)
    for (const other of ['issého', 'pool-cap', 'ABC-12', 'LAB-3']) expect(looksLikeUri(other)).toBe(false)
  })

  it('knows which systems own records, and names them in a refusal', () => {
    expect(isRecordUri('cos://cairn/client/9')).toBe(true)
    expect(isRecordUri('quarry://main/lead/9')).toBe(true)
    expect(isRecordUri('gh://o/r/issue/1')).toBe(false)
    expect(ownerOf('cos://cairn/lead/9')).toBe('Affaires (cos://cairn/lead/9)')
    expect(ownerOf('cos://cairn/member/9')).toBe('the Registre (cos://cairn/member/9)')
  })
})

describe('a memory body (0.27.0)', () => {
  it('may be left out of a short claim with a kind, as remember writes it', () => {
    expect(knowledgeCreate.safeParse({ title: 'Cal: browser checks run headless', kind: 'preference' }).success).toBe(true)
  })

  it('is still required for learn, which sends no kind, and for a long claim', () => {
    expect(knowledgeCreate.safeParse({ title: 'A claim' }).success).toBe(false)
    expect(knowledgeCreate.safeParse({ title: 'x'.repeat(290), kind: 'fact' }).success).toBe(false)
  })

  it('takes only the kinds a writer may choose: episodes are the dream\'s', () => {
    expect(knowledgeCreate.safeParse({ title: 'A day', kind: 'episode', body: 'x' }).success).toBe(false)
  })
})
