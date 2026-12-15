import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { recallMemory } from '@/lib/api/memory-recall'
import { MEMORY_KINDS, MEMORY_STATES, recallQuery } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

const list = (raw: string | undefined, allowed: readonly string[], name: string): string[] | undefined => {
  if (!raw) return undefined
  const values = raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)
  const wrong = values.filter((v) => !allowed.includes(v))
  if (wrong.length > 0) throw new MemoryRefusal('validation_failed', `Unknown ${name}: ${wrong.join(', ')}. Valid: ${allowed.join(', ')}.`)
  return values
}

/** A ranked memory pack, each line with why it was picked (recall_memory). */
export const GET = route({
  handler: async ({ actor, url }) => {
    const parsed = recallQuery.safeParse(Object.fromEntries(url.searchParams))
    if (!parsed.success) return fail('validation_failed', 'Bad recall query.', { issues: parsed.error.issues })
    try {
      const { q, about, project, budget, limit } = parsed.data
      return ok(await recallMemory(actor, {
        q, about, project, budget, limit,
        kinds: list(parsed.data.kinds, MEMORY_KINDS, 'kinds'),
        states: list(parsed.data.states, MEMORY_STATES, 'states'),
      }))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
