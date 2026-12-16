'use client'

import { useEffect, useState } from 'react'
import type { KnowledgeGraph } from '@/lib/api/knowledge-graph'
import { unpackGraph, type PackedGraph } from '@/lib/knowledge-map'
import { GraphView } from './graph-view'

/**
 * The map's graph, fetched by version (CAIRN-463).
 *
 * The page around it is refreshed whenever an agent writes anything; the
 * graph is a megabyte and changes far less often than that. The page names
 * the version and this fetches it once, so a refresh that moved nothing
 * costs nothing here, and one that did keeps the old map on screen until the
 * new one has arrived rather than flashing empty.
 */
export const GraphLoader = ({ version, entries }: { version: string; entries: number }) => {
  const [loaded, setLoaded] = useState<{ version: string; graph: KnowledgeGraph } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetch(`/api/v1/knowledge/map?v=${encodeURIComponent(version)}`, {
      signal: controller.signal,
      credentials: 'same-origin',
    })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`the server answered ${res.status}`))))
      .then((packed: PackedGraph) => {
        setLoaded({ version, graph: unpackGraph(packed) })
        setFailed(null)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setFailed(error instanceof Error ? error.message : 'it could not be read')
      })
    return () => controller.abort()
  }, [version])

  if (loaded) return <GraphView graph={loaded.graph} />
  return (
    <div className="text-fg-subtle flex h-full items-center justify-center text-ui" role="status">
      {failed ? `The map could not be drawn: ${failed}.` : `Drawing ${entries} entries and what joins them…`}
    </div>
  )
}
