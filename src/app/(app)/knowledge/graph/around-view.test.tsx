import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AnchorLine, AroundView } from './around-view'

describe('Around draws what names a task (CAIRN-463)', () => {
  const nodes = [
    { id: 't:ACME-1', type: 'task', label: 'Wire the relay' },
    { id: 't:ACME-2', type: 'task', label: 'Retry budget' },
    { id: 't:ACME-3', type: 'task', label: 'Relay epic' },
  ]
  it('draws a mention dotted and heavier the more it is made, beside solid structure, and says so', () => {
    const html = renderToStaticMarkup(
      <AroundView
        centre="t:ACME-1"
        nodes={nodes}
        edges={[
          { from: 't:ACME-2', to: 't:ACME-1', rel: 'mentions', weight: 4 },
          { from: 't:ACME-1', to: 't:ACME-3', rel: 'child_of' },
        ]}
      />,
    )
    expect(html).toContain('mentions ×4')
    expect(html).toContain('stroke-dasharray="2 3"')
    expect(html).toContain('names it, heavier the more often')
    expect(html).toContain('<title>child_of</title>')
  })

  it('has no mention line in the legend when nothing names it', () => {
    const html = renderToStaticMarkup(
      <AroundView centre="t:ACME-1" nodes={nodes} edges={[{ from: 't:ACME-1', to: 't:ACME-3', rel: 'child_of' }]} />,
    )
    expect(html).not.toContain('names it')
  })
})

describe("an anchor's own line (COS-2417)", () => {
  const anchor = {
    key: 'acme-p12',
    kind: 'project',
    ref: 'cos://acme/project/p12',
    alias: 'P-12',
    label: 'chantier P-12',
    sessions: 12,
    stubs: 4,
    readIn: 'Cairn OS' as const,
    openIn: 'https://os.acme.test/app/ref?uri=cos%3A%2F%2Facme%2Fproject%2Fp12',
  }

  it('names it by kind and ref, says where it is read, counts its sessions and opens it in Cairn OS', () => {
    const html = renderToStaticMarkup(<AnchorLine anchor={anchor} />)
    expect(html).toContain('chantier P-12')
    expect(html).toContain('read in Cairn OS')
    expect(html).toContain('12 sessions, 4 without words')
    expect(html).toMatch(
      /<a href="https:\/\/os\.acme\.test\/app\/ref\?uri=cos%3A%2F%2Facme%2Fproject%2Fp12" target="_blank" rel="noopener noreferrer"[^>]*>Ouvrir dans Cairn OS<\/a>/,
    )
  })

  it('has no link when no console is configured', () => {
    const html = renderToStaticMarkup(<AnchorLine anchor={{ ...anchor, openIn: null, sessions: 1, stubs: 0 }} />)
    expect(html).not.toContain('Ouvrir dans Cairn OS')
    expect(html).toContain('1 session<')
  })
})
