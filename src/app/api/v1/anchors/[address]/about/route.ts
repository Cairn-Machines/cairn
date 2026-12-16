import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { MemoryRefusal } from '@/lib/api/memory'
import { anchorAbout } from '@/lib/api/anchor-about'

export const dynamic = 'force-dynamic'

/**
 * One record's side in Croft (COS-2417), addressed by its cos:// address
 * (URL-encoded), its short ref (P-12) or its anchor key: knowledge, tasks,
 * and the session stubs and sessions joined to it. Read like /memory/about:
 * the workspace is shared, labels are never here.
 */
export const GET = route<{ address: string }>({
  handler: async ({ actor, params }) => {
    let address: string
    try {
      address = decodeURIComponent(params.address ?? '').trim()
    } catch {
      return fail('validation_failed', 'The address is not URL-encoded properly.')
    }
    if (!address) return fail('validation_failed', 'Name a record: /api/v1/anchors/<cos:// address, URL-encoded | P-12 | key>/about.')
    try {
      return ok(await anchorAbout(actor, address))
    } catch (error) {
      if (error instanceof MemoryRefusal) return fail(error.code, error.message)
      throw error
    }
  },
})
