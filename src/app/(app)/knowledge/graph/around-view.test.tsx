import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AroundView } from './around-view'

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
