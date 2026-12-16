import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { anchorListProblem, listAnchors, upsertAnchor, type AnchorUpsertResult } from '@/lib/api/anchors'
import { anchorUpsert } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

/**
 * The anchors under an address prefix, for Cairn OS's nightly reconcile:
 * address, kind, short ref, bound projects and counts. Never a label. Cairn
 * OS keys and people signed in only.
 */
export const GET = route({
  handler: async ({ actor, url }) => {
    const refused = anchorListProblem(actor)
    if (refused) return fail('forbidden', refused)
    const prefix = (url.searchParams.get('ref_prefix') ?? '').trim()
    if (!/^[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/]+\//.test(prefix)) {
      return fail('validation_failed', 'Provide ?ref_prefix=cos://<ledger>/ (a scheme, a host and a slash at least).')
    }
    const results = await listAnchors(prefix)
    return ok({ count: results.length, results })
  },
})

/**
 * Upsert one anchor, or up to 200 as { anchors: [...] }, by address. The
 * cairn-sync key only; no title, no state. `projects`, when given, is the whole set of
 * Croft projects bound to the record.
 */
export const PUT = route({
  schema: anchorUpsert,
  handler: async ({ actor, body }) => {
    const items = 'anchors' in body ? body.anchors : [body]
    const results: AnchorUpsertResult[] = []
    try {
      for (const item of items) results.push(await upsertAnchor(actor, item))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message, results.length > 0 ? { written: results } : undefined)
      throw error
    }
    return ok('anchors' in body ? { count: results.length, results } : results[0])
  },
})
