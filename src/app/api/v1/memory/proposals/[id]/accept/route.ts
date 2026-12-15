import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal, settleProposal } from '@/lib/api/memory'
import { proposalDecision } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

type Params = { id: string }

/** Accept one proposal, by id (or a prefix) or by the slug it is about. */
export const POST = route<Params, unknown>({
  schema: proposalDecision,
  secretFields: ['reason'],
  handler: async ({ actor, params, body }) => {
    const { keep, reason } = body as { keep?: string; reason?: string }
    try {
      return ok(await settleProposal(actor, decodeURIComponent(params.id), 'accepted', { keep, reason }))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      if (error instanceof Error && /^No knowledge|cannot supersede/.test(error.message)) return fail('validation_failed', error.message)
      throw error
    }
  },
})
