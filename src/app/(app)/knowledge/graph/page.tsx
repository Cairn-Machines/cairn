import { Suspense } from 'react'
import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { LiveUpdates } from '@/components/live-updates'
import { MobileNavButton } from '@/components/mobile-nav-context'
import { BrandName } from '@/components/brand'
import { currentUser } from '@/lib/data'
import { knowledgeGraph } from '@/lib/api/knowledge-graph'
import { memoryGraph } from '@/lib/api/memory-graph'
import { MemoryRefusal } from '@/lib/api/memory'
import { filterKinds } from '@/lib/memory-graph-layout'
import { MEMORY_KINDS } from '@/schemas/memory'
import { Button, Checkbox, Input, Select } from '@/components/ui/control'
import { GraphLoader } from './graph-loader'
import { AnchorLine, AroundView } from './around-view'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Knowledge map' }

/**
 * The corpus as a map, and specifically as a map of what it is NOT joined to.
 *
 * Built after counting the edges in the model and finding only one real graph
 * in it: the `[[slug]]` references between knowledge entries. Everything
 * relational is a tree or a fan — two dependency edges across three thousand
 * tasks — so this draws the one structure that has a shape worth seeing.
 *
 * As navigation it would be decoration; the references have been clickable
 * since CAIRN-192 and one click beats hunting a dot. What earns it is the
 * other half: a quarter of the corpus is joined to nothing, it falls into
 * nineteen separate islands, and dozens of references point at entries nobody
 * ever wrote. None of that appears in a list, because a list shows what is
 * there.
 *
 * The page does not scroll, and that is a fix rather than a style. The map
 * takes the wheel for zooming, which is right for a canvas and wrong for a
 * document — with a caption below the frame, scrolling down to read it zoomed
 * the map out instead. Nothing is behind the map now, so nothing is stolen.
 *
 * page-scroll-guard: fills the viewport on purpose
 */
/**
 * The neighbourhood of one thing (0.27.0): memories, anchors, tasks, subjects
 * and URIs around a slug, a ref, an anchor or a URI, with its own pure layout.
 */
const AroundPage = async ({ around, depth, kinds }: { around: string; depth: number; kinds: string[] }) => {
  let graph: Awaited<ReturnType<typeof memoryGraph>> | null = null
  let problem: string | null = null
  try {
    graph = await memoryGraph(around, depth)
  } catch (error) {
    if (!(error instanceof MemoryRefusal)) throw error
    problem = error.message
  }
  const shown = graph?.centre ? filterKinds(graph.nodes, graph.edges, kinds, graph.centre) : null
  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <LiveUpdates />
      <header className="page-header border-border flex h-[2.75rem] shrink-0 items-center gap-1.5 border-b px-2.5 md:px-4 pr-live-status">
        <MobileNavButton />
        <Link href="/knowledge" className="text-fg-muted hover:text-fg text-ui">
          Knowledge
        </Link>
        <ChevronRight size={13} className="text-fg-subtle" aria-hidden />
        <Link href="/knowledge/graph" className="text-fg-muted hover:text-fg text-ui">
          Map
        </Link>
        <ChevronRight size={13} className="text-fg-subtle" aria-hidden />
        <h1 className="text-fg min-w-0 truncate text-ui">Around {graph?.anchor?.label ?? graph?.around ?? around}</h1>
      </header>
      <form method="get" className="border-border/70 flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-meta md:px-4">
        <input type="hidden" name="around" value={around} />
        <Select size="sm" name="depth" defaultValue={String(depth)} aria-label="Depth" className="max-w-[7rem]">
          {[1, 2, 3].map((d) => <option key={d} value={d}>{d === 1 ? '1 hop' : `${d} hops`}</option>)}
        </Select>
        <fieldset className="flex flex-wrap items-center gap-3">
          <legend className="sr-only">Memory kinds</legend>
          {MEMORY_KINDS.map((k) => (
            <Checkbox key={k} name="kinds" value={k} defaultChecked={kinds.length === 0 || kinds.includes(k)} label={k} />
          ))}
        </fieldset>
        <Button size="sm" type="submit">Show</Button>
        {shown ? (
          <span className="text-fg-subtle ml-auto tabular-nums">
            {shown.nodes.length} nodes · {shown.edges.length} links{graph?.truncated ? ' · cut at 300' : ''}
          </span>
        ) : null}
      </form>
      {graph?.anchor ? <AnchorLine anchor={graph.anchor} /> : null}
      <div className="min-h-0 flex-1">
        {problem || !graph || !shown ? (
          <p className="text-fg-muted px-4 py-8 text-ui">{problem ?? 'Nothing to draw.'}</p>
        ) : (
          <AroundView centre={graph.centre!} nodes={shown.nodes} edges={shown.edges} />
        )}
      </div>
    </div>
  )
}

/**
 * The figures and the map, streamed after the page's frame: on the first
 * request of a process the graph is built here, and the header and the frame
 * do not wait for it (CAIRN-463).
 */
const MapBody = async () => {
  const graph = await knowledgeGraph()
  const { stats } = graph

  const kinds = stats.kinds ?? {}
  const betweenEntries = (kinds.reference ?? 0) + (kinds.guess ?? 0) + (kinds.link ?? 0) + (kinds.dream ?? 0)
  const junctions = graph.junctions?.length ?? 0
  const figures: [string, string, string][] = [
    [
      `${stats.entries}`,
      'entries',
      stats.truncated
        ? `the ${stats.shown} most recent are drawn`
        : junctions > 0
          ? `${junctions} tasks and others join them`
          : `${stats.withReferences} reference another`,
    ],
    [`${graph.edges.length}`, 'links', `${betweenEntries} between entries, the rest through work`],
    [
      `${stats.islands}`,
      stats.islands === 1 ? 'island' : 'islands',
      graph.islands.length > 0 ? `largest holds ${graph.islands[0]}` : '',
    ],
    [
      `${stats.isolated}`,
      'joined to nothing',
      stats.entries > 0 ? `${Math.round((stats.isolated / stats.entries) * 100)}% of the corpus` : '',
    ],
    [
      `${graph.missing.length}`,
      'never written',
      stats.dangling > 0 ? `${stats.dangling} references point at them` : '',
    ],
  ]


  return (
    <>
        {/* Five instruments over the map: flat tiles, each a label, a reading
            and what the reading means. */}
        <dl className="grid shrink-0 grid-cols-2 gap-1.5 px-2.5 py-2 sm:grid-cols-3 md:px-4 lg:grid-cols-5">
          {figures.map(([value, label, note]) => (
            <div
              key={label}
              className="border-border bg-surface min-w-0 rounded-lg border px-3 py-1.5"
            >
              <dt className="text-fg-subtle text-label font-medium tracking-[0.08em] uppercase">
                {label}
              </dt>
              <dd className="font-display text-fg text-[1.15rem] leading-tight font-medium tracking-tight tabular-nums">
                {value}
              </dd>
              {note ? <p className="text-fg-subtle text-meta">{note}</p> : null}
            </div>
          ))}
        </dl>

        <div className="border-border/70 min-h-0 flex-1 border-t">
          <GraphLoader version={graph.version ?? ''} entries={stats.shown ?? stats.entries} />
        </div>
    </>
  )
}

const MapPending = () => (
  <div className="border-border/70 text-fg-subtle flex min-h-0 flex-1 items-center justify-center border-t text-meta">
    Drawing the map…
  </div>
)

const KnowledgeGraphPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ around?: string; depth?: string; kinds?: string | string[] }>
}) => {
  const user = await currentUser()
  if (!user) redirect('/login')

  const params = await searchParams
  const around = params.around?.trim()
  if (around) {
    const depth = Math.min(Math.max(Number(params.depth) || 1, 1), 3)
    const raw = Array.isArray(params.kinds) ? params.kinds : params.kinds ? params.kinds.split(',') : []
    const kinds = raw.filter((k) => (MEMORY_KINDS as readonly string[]).includes(k))
    return <AroundPage around={around} depth={depth} kinds={kinds.length === MEMORY_KINDS.length ? [] : kinds} />
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      {/* agents write knowledge while you are reading it */}
      <LiveUpdates />
      <header className="page-header border-border flex h-[2.75rem] shrink-0 items-center gap-1.5 border-b px-2.5 md:px-4 pr-live-status">
        <MobileNavButton />
        <Link
          href="/"
          className="text-fg-muted hover:text-fg hidden text-ui transition-colors sm:block"
        >
          <BrandName />
        </Link>
        <ChevronRight size={13} className="text-fg-subtle hidden sm:block" aria-hidden />
        <Link href="/knowledge" className="text-fg-muted hover:text-fg text-ui">
          Knowledge
        </Link>
        <ChevronRight size={13} className="text-fg-subtle" aria-hidden />
        <span className="text-fg text-ui">Map</span>
        {/* Around one thing: a slug, a task ref, an anchor or a URI (0.27.0). */}
        <form method="get" className="ml-auto flex items-center gap-1.5" role="search">
          <label htmlFor="graph-around" className="sr-only">Around</label>
          <Input
            id="graph-around"
            size="sm"
            name="around"
            placeholder="Around a slug, ref or URI"
            className="w-[11rem] sm:w-[15rem]"
          />
        </form>
      </header>

      <Suspense fallback={<MapPending />}>
        <MapBody />
      </Suspense>
    </div>
  )
}

export default KnowledgeGraphPage
