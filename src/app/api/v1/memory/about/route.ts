import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { aboutTarget, MemoryRefusal } from '@/lib/api/memory'
import { CAIRN_OS_SOURCE, memorySourceOf } from '@/lib/api/memory-access'

export const dynamic = 'force-dynamic'

/**
 * Everything Croft holds on a record or an anchor: memories, the anchor, tasks with that external ref, subjects.
 * `mayResolveRecords` tells the CLI whether to read a cos:// or quarry:// label at all: only a Cairn OS key
 * does, so a coding agent never pulls a ledger's words into its session.
 */
export const GET = route({
  handler: async ({ actor, url }) => {
    const target = url.searchParams.get('target') ?? url.searchParams.get('uri')
    if (!target) return fail('validation_failed', 'Provide ?target=<uri|anchor|REF|LAB-n|slug>.')
    try {
      return ok({ ...await aboutTarget(target), mayResolveRecords: memorySourceOf(actor) === CAIRN_OS_SOURCE })
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
