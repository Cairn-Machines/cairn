import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { aboutTarget, MemoryRefusal } from '@/lib/api/memory'

export const dynamic = 'force-dynamic'

/** Everything Croft holds on a record or an anchor: memories, the anchor, tasks with that external ref, subjects. */
export const GET = route({
  handler: async ({ url }) => {
    const target = url.searchParams.get('target') ?? url.searchParams.get('uri')
    if (!target) return fail('validation_failed', 'Provide ?target=<uri|anchor|REF|LAB-n|slug>.')
    try {
      return ok(await aboutTarget(target))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
