import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ authenticate: vi.fn() }))
vi.mock('@/lib/api/auth', () => ({ authenticate: mocks.authenticate }))

import { PUT } from './route'
import { POST as MERGE } from './merge/route'
import { POST as ERASE } from './erase/route'

const ORIGIN = 'https://cairn.example.test'
const call = (handler: (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>, path: string, method: string, body: unknown) =>
  handler(
    new Request(`${ORIGIN}/api/v1/anchors${path}`, {
      method,
      headers: { authorization: 'Bearer test-only', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  )

const agent = (agentName: string) => ({
  userId: 'user-1', actorId: `${agentName} · os@example.test`, role: 'member', actorType: 'agent', agentName,
  memorySource: 'cairn-os', userDisplayName: 'OS', rateKey: `anchors-${Math.random()}`, sessionId: null, keyId: 'k1',
})

describe("anchor writes are Cairn OS's sync key's alone (COS-2417)", () => {
  beforeEach(() => mocks.authenticate.mockReset())

  for (const runtime of ['cairn', 'cairn-hands']) {
    it(`answers 403 to another Cairn OS key (${runtime}) on upsert, merge and erase`, async () => {
      mocks.authenticate.mockResolvedValue(agent(runtime))
      const upsert = await call(PUT, '', 'PUT', { ref: 'cos://acme/client/c1', alias: 'C-1' })
      const merge = await call(MERGE, '/merge', 'POST', { from: 'cos://acme/client/c1', to: 'cos://acme/client/c2' })
      const erase = await call(ERASE, '/erase', 'POST', { ref: 'cos://acme/client/c1', confirm: 'cos://acme/client/c1' })
      for (const response of [upsert, merge, erase]) {
        expect(response.status).toBe(403)
        expect((await response.json()).code).toBe('forbidden')
      }
    })
  }
})
