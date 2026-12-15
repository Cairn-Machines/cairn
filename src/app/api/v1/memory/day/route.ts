import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { dayEpisodes, MemoryRefusal } from '@/lib/api/memory'

export const dynamic = 'force-dynamic'

/** A day's episodes (the instance's and each project's) and the dream's journal. */
export const GET = route({
  handler: async ({ url }) => {
    const day = url.searchParams.get('day') ?? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    try {
      return ok(await dayEpisodes(day, url.searchParams.get('project') ?? undefined))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
