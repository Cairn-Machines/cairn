import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ sql: [] as string[] }))

const ROWS: [RegExp, Record<string, unknown>[]][] = [
  [/as sessions, \(count/, [{ id: 'e1', key: 'acme-p12', kind: 'project', title: 'Secret chantier title', ref: 'cos://acme/project/p12', alias: 'P-12', sessions: 2, stubs: 1 }]],
  [/from knowledge_projects kp/, [{ slug: 'a:acme-p12', key: 'ACME' }]],
  [/from task_anchors ta/, [{ key: 'acme-p12', t_id: 't1', ref: 'ACME-7', title: 'Ship the importer' }]],
  [/from session_anchors sa where sa.entity_id = any/, [
    { key: 'acme-p12', rule: 'explicit', id: 's1', external_id: 'x1', started_at: '2026-12-10T10:00:00Z', request: 'Fix the importer\nand more', stub: false, agent_id: 'claude-code', platform_source: 'claude' },
    { key: 'acme-p12', rule: 'cos-cli', id: 's2', external_id: 'x2', started_at: '2026-12-11T09:00:00Z', request: null, stub: true, agent_id: 'openclaw-main', platform_source: 'openclaw' },
  ]],
]

vi.mock('@/lib/db/client', () => ({
  pool: () => ({
    query: async (sql: string) => {
      state.sql.push(sql)
      return { rows: ROWS.find(([re]) => re.test(sql))?.[1] ?? [] }
    },
  }),
}))
vi.mock('./memory', () => ({
  resolveTarget: async (raw: string) => ({
    raw,
    target: { entityId: 'e1' },
    anchor: { id: 'e1', key: 'acme-p12', kind: 'project', ref: raw },
    uri: raw,
    label: raw,
  }),
}))

import { memoryGraph, sessionLabel } from './memory-graph'

/**
 * Around a Cairn OS record (COS-2417): the sessions and tasks joined to it, its
 * bound project, and a line saying it is read in Cairn OS, with the console
 * link when one is configured. Never its title.
 */
describe('Around an anchor', () => {
  beforeEach(() => {
    state.sql = []
    vi.stubEnv('CAIRN_OS_ORIGINS', '')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('draws its sessions through session_anchors and its tasks through task_anchors', async () => {
    vi.stubEnv('CAIRN_OS_ORIGIN', '')
    const graph = await memoryGraph('cos://acme/project/p12')
    const ids = graph.nodes.map((n) => n.id)
    expect(graph.centre).toBe('a:acme-p12')
    expect(graph.nodes.find((n) => n.id === 'a:acme-p12')?.label).toBe('chantier P-12')
    expect(ids).toEqual(expect.arrayContaining(['t:ACME-7', 'p:ACME', 'se:x1', 'se:x2']))
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        { from: 't:ACME-7', to: 'a:acme-p12', rel: 'about' },
        { from: 'se:x1', to: 'a:acme-p12', rel: 'about' },
        { from: 'se:x2', to: 'a:acme-p12', rel: 'acted_on' },
        { from: 'a:acme-p12', to: 'p:ACME', rel: 'groups' },
      ]),
    )
    // A full session says what was asked; a stub only who ran it and when.
    expect(graph.nodes.find((n) => n.id === 'se:x1')?.label).toBe('Fix the importer')
    expect(graph.nodes.find((n) => n.id === 'se:x2')?.label).toBe('openclaw-main · 2026-12-11')
    expect(JSON.stringify(graph)).not.toContain('Secret chantier title')
  })

  it('says it is read in Cairn OS, with the console link when one is configured', async () => {
    vi.stubEnv('CAIRN_OS_ORIGIN', 'https://os.acme.test')
    const graph = await memoryGraph('cos://acme/project/p12')
    expect(graph.anchor).toEqual({
      key: 'acme-p12',
      kind: 'project',
      ref: 'cos://acme/project/p12',
      alias: 'P-12',
      label: 'chantier P-12',
      sessions: 2,
      stubs: 1,
      readIn: 'Cairn OS',
      openIn: 'https://os.acme.test/app/ref?uri=cos%3A%2F%2Facme%2Fproject%2Fp12',
    })
  })

  it('has no link when no console is configured', async () => {
    vi.stubEnv('CAIRN_OS_ORIGIN', '')
    const graph = await memoryGraph('cos://acme/project/p12')
    expect(graph.anchor?.readIn).toBe('Cairn OS')
    expect(graph.anchor?.openIn).toBeNull()
  })
})

describe('how a session reads', () => {
  it('falls back to its day without a request, and never shows a stub prose', () => {
    expect(sessionLabel({ started_at: '2026-12-01T08:00:00Z', request: null })).toBe('Session of 2026-12-01')
    expect(sessionLabel({ started_at: null, request: '' })).toBe('A session')
    expect(sessionLabel({ started_at: '2026-12-01T08:00:00Z', request: 'leaked words', stub: true, agent_id: null, platform_source: 'codex' })).toBe('codex · 2026-12-01')
  })
})
