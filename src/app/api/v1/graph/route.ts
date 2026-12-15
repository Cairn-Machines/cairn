import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { memoryGraph } from '@/lib/api/memory-graph'
import { MEMORY_KINDS } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

/** The neighbourhood of a memory, task, subject, anchor or URI, as nodes and typed edges. */
export const GET = route({
  handler: async ({ url }) => {
    const around = url.searchParams.get('around')
    if (!around) return fail('validation_failed', 'Provide ?around=<slug|REF|LAB-n|uri|anchor>.')
    const depth = Number(url.searchParams.get('depth') ?? '1')
    if (!Number.isInteger(depth) || depth < 1 || depth > 3) return fail('validation_failed', 'depth is 1, 2 or 3.')
    const kinds = url.searchParams.get('kinds')?.split(',').map((k) => k.trim()).filter(Boolean)
    const wrong = (kinds ?? []).filter((k) => !(MEMORY_KINDS as readonly string[]).includes(k))
    if (wrong.length > 0) return fail('validation_failed', `Unknown kinds: ${wrong.join(', ')}.`)
    try {
      return ok(await memoryGraph(around, depth, kinds))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
