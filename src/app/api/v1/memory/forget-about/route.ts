import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { forgetAbout, MemoryRefusal } from '@/lib/api/memory'
import { forgetAbout as forgetAboutSchema } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

/**
 * Erase every memory tied to a record another system erased (C8). Only the
 * dedicated erasure key or a signed-in administrator; the URI is typed back.
 */
export const POST = route({
  schema: forgetAboutSchema,
  handler: async ({ actor, body }) => {
    if (body.confirm.trim() !== body.uri.trim()) {
      return fail('validation_failed', `This erases every memory about ${body.uri} and its anchor. Send confirm equal to the URI.`)
    }
    try {
      return ok(await forgetAbout(actor, body.uri.trim(), body.reason))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
