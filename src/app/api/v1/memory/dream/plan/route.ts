import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { dreamPlan } from '@/lib/api/memory-dream'

export const dynamic = 'force-dynamic'

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)

/** The day's inputs for the nightly dream, numbered and capped. Maintenance key only. */
export const GET = route({
  handler: async ({ actor, url }) => {
    if (actor.agentName !== 'maintenance') return fail('forbidden', 'The dream runs under the maintenance key only.')
    try {
      return ok(await dreamPlan(url.searchParams.get('day') ?? yesterday()))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
