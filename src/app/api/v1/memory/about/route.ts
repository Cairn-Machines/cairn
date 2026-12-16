import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { anchorAbout } from '@/lib/api/anchor-about'

export const dynamic = 'force-dynamic'

/**
 * Everything Croft holds on a record or an anchor: memories, the anchor, tasks with that external ref, subjects,
 * and the sessions joined to the anchor. `mayResolveRecords` tells the CLI whether to read a cos:// or quarry://
 * label at all: only a Cairn OS key does, so a coding agent never pulls a ledger's words into its session.
 * `openIn` is the Cairn OS console link, which resolves the record behind the reader's own gates.
 */
export const GET = route({
  handler: async ({ actor, url }) => {
    const target = url.searchParams.get('target') ?? url.searchParams.get('uri')
    if (!target) return fail('validation_failed', 'Provide ?target=<uri|anchor|REF|LAB-n|slug>.')
    try {
      return ok(await anchorAbout(actor, target))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
