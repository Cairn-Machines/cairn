import { describe, expect, it } from 'vitest'
import { anchorLabel, cairnOsOrigin, cairnOsRefUrl } from './cairn-os-link'

describe('Ouvrir dans Cairn OS (COS-2417)', () => {
  it('links a cos:// record to the console route that resolves it behind the reader\'s gates', () => {
    const env = { CAIRN_OS_ORIGIN: 'https://os.example.test/' }
    expect(cairnOsRefUrl('cos://acme/project/p1', env)).toBe('https://os.example.test/app/ref?uri=cos%3A%2F%2Facme%2Fproject%2Fp1')
  })

  it('takes a ledger its own origin, and links nothing when none is configured', () => {
    const env = { CAIRN_OS_ORIGIN: 'https://os.example.test', CAIRN_OS_ORIGINS: 'beta=https://beta.example.test' }
    expect(cairnOsOrigin('beta', env)).toBe('https://beta.example.test')
    expect(cairnOsOrigin('acme', env)).toBe('https://os.example.test')
    expect(cairnOsRefUrl('cos://acme/client/c1', {})).toBeNull()
    expect(cairnOsRefUrl('https://example.test/x', env)).toBeNull()
    expect(cairnOsOrigin('acme', { CAIRN_OS_ORIGIN: 'javascript:alert(1)' })).toBeNull()
  })

  it('labels an anchor by kind and short ref, never by title', () => {
    expect(anchorLabel({ kind: 'project', ref: 'cos://acme/project/p1', alias: 'P-12', key: 'cos-acme-project-p1' })).toBe('chantier P-12')
    expect(anchorLabel({ kind: 'organisation', ref: 'cos://acme/org/acme', alias: 'ORG', key: 'k' })).toBe('organisation ORG')
    expect(anchorLabel({ kind: 'lead', ref: 'cos://acme/lead/l1', alias: null, key: 'k' })).toBe('lead')
    expect(anchorLabel({ kind: 'grouping', ref: null, key: 'stack' })).toBe('stack')
  })
})
