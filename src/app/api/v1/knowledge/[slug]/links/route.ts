import { route } from '@/lib/api/handler'
import { fail, ok } from '@/lib/api/response'
import { addLink, linksOf, MemoryRefusal, removeLink } from '@/lib/api/memory'
import { LINK_RELS, linkCreate, type LinkRel } from '@/schemas/memory'

export const dynamic = 'force-dynamic'

type Params = { slug: string }

const refused = (error: unknown) => {
  if (error instanceof MemoryRefusal) return fail(error.code, error.message)
  throw error
}

/** Every typed link from this entry, and from other entries to it. */
export const GET = route<Params>({
  handler: async ({ params }) => {
    const found = await linksOf(params.slug)
    if (!found) return fail('not_found', `No knowledge "${params.slug}".`)
    return ok(found)
  },
})

/** A typed link to an entry, a task, LAB-n, an anchor or a URI. */
export const POST = route<Params, unknown>({
  schema: linkCreate,
  secretFields: ['reason'],
  handler: async ({ actor, params, body }) => {
    try {
      return ok(await addLink(actor, params.slug, body as { rel: LinkRel; to: string; reason?: string }), { status: 201 })
    } catch (error) {
      return refused(error)
    }
  },
})

/** `?rel=&to=`: removes a link someone added. A link the body states goes with the body. */
export const DELETE = route<Params>({
  handler: async ({ actor, params, url }) => {
    const rel = url.searchParams.get('rel') ?? 'relates'
    const to = url.searchParams.get('to')
    if (!to) return fail('validation_failed', 'Provide ?to=<target>&rel=<rel>.')
    if (!(LINK_RELS as readonly string[]).includes(rel)) return fail('validation_failed', `Unknown rel "${rel}"; one of ${LINK_RELS.join(', ')}.`)
    try {
      const removed = await removeLink(actor, params.slug, rel as LinkRel, to)
      if (!removed) return fail('not_found', `No ${rel} link from ${params.slug} to ${to} that a person or the dream added.`)
      return ok({ removed: true, rel, to })
    } catch (error) {
      return refused(error)
    }
  },
})
