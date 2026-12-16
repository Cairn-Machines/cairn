import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { forgetAbout, mayForgetAbout, MemoryRefusal } from '@/lib/api/memory'
import { anchorWriteProblem } from '@/lib/api/anchors'
import { anchorErase } from '@/schemas/memory'
import { COMPANY_RECORD_KINDS, cosKindOf } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

/**
 * A record Cairn OS deleted with no survivor, or erased: its anchor, every
 * memory about it, its joins and the stub sessions about it alone go
 * (forget-about). Cairn OS's own keys for its company records; the erasure
 * key and a signed-in administrator as for forget-about. `confirm` repeats
 * the address.
 */
export const POST = route({
  schema: anchorErase,
  handler: async ({ actor, body }) => {
    const ref = body.ref.trim()
    if (body.confirm.trim() !== ref) {
      return fail('validation_failed', `This erases ${ref}'s anchor and every memory about it. Send confirm equal to the address.`)
    }
    const own = anchorWriteProblem(actor) === null && COMPANY_RECORD_KINDS.has(cosKindOf(ref) ?? '')
    if (!own && !mayForgetAbout(actor)) {
      return fail('forbidden', "Erasing a record's anchor is Cairn OS's own key's, the erasure key's or a signed-in administrator's.")
    }
    try {
      return ok(await forgetAbout(actor, ref, { allowed: own }))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
