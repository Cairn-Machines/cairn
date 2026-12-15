import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { dreamApply, dreamApplySchema } from '@/lib/api/memory-dream'

export const dynamic = 'force-dynamic'

/**
 * Apply one night: episodes, links and proposals only, within the caps, once.
 * Secrets and contact details are taken out of what it writes, item by item,
 * so one bad line does not lose the night.
 */
export const POST = route({
  schema: dreamApplySchema,
  handler: async ({ actor, body }) => {
    try {
      return ok(await dreamApply(actor, body))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
