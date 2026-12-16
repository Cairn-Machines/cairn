import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { mergeAnchors } from '@/lib/api/anchors'
import { anchorMerge } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

/** One record merged into another: every link and join moves to `to`, and `from`'s anchor goes. The `cairn-sync` key only. */
export const POST = route({
  schema: anchorMerge,
  handler: async ({ actor, body }) => {
    try {
      return ok(await mergeAnchors(actor, body.from, body.to))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
