import { NextResponse } from 'next/server'
import { route } from '@/lib/api/handler'
import { knowledgeGraph } from '@/lib/api/knowledge-graph'
import { packGraph } from '@/lib/knowledge-map'

export const dynamic = 'force-dynamic'

/**
 * The map's whole graph, for the page that draws it (CAIRN-463).
 *
 * Fetched by the browser rather than handed down with the page: the page is
 * refreshed every time an agent writes anything, and with every link drawn
 * the graph is a megabyte. Asked for by version, and a version names the build
 * and the data, so the browser keeps it a while and a refresh that moved
 * nothing costs the figures above the map and no more. Never immutable: a
 * cached map must not outlive the deploy that drew it (CAIRN-463).
 */
export const GET = route({
  handler: async ({ url }) => {
    const graph = await knowledgeGraph()
    const asked = url.searchParams.get('v')
    return NextResponse.json(packGraph(graph), {
      headers: {
        'cache-control':
          asked && asked === graph.version ? 'private, max-age=3600' : 'private, no-cache',
      },
    })
  },
})
