import Link from 'next/link'
import { Waypoints } from 'lucide-react'
import type { LinkRow } from '@/lib/api/memory'

/**
 * What the memory layer knows about one entry (0.27.0): its kind, state and
 * source, the anchors it is about, and its typed links in both directions,
 * each to where it can be opened. Pure markup: no hooks, no fetches.
 */

export type MemoryFactsProps = {
  slug: string
  kind: string
  state: string
  source: string | null
  expiresAt: string | null
  anchors: { key: string; kind: string; ref: string | null; title: string }[]
  links: Pick<LinkRow, 'direction' | 'rel' | 'target' | 'targetKind' | 'origin'>[]
}

export const linkHref = (targetKind: string, target: string): string | null => {
  if (targetKind === 'knowledge') return `/knowledge/${encodeURIComponent(target)}`
  if (targetKind === 'task') {
    const m = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(target)
    return m ? `/projects/${m[1]}/tasks/${m[2]}` : null
  }
  if (targetKind === 'subject') {
    const m = /^LAB-(\d+)$/.exec(target)
    return m ? `/lab/subjects/${m[1]}` : null
  }
  if (targetKind === 'anchor' || targetKind === 'uri') return `/knowledge/graph?around=${encodeURIComponent(target)}`
  return null
}

const Row = ({ term, children }: { term: string; children: React.ReactNode }) => (
  <div className="flex min-w-0 gap-3">
    <dt className="text-fg-subtle w-[5.5rem] shrink-0 text-meta">{term}</dt>
    <dd className="text-fg min-w-0 flex-1 text-ui break-words">{children}</dd>
  </div>
)

const LinkList = ({ links }: { links: MemoryFactsProps['links'] }) => (
  <ul className="flex flex-col gap-1">
    {links.map((l) => {
      const href = linkHref(l.targetKind, l.target)
      return (
        <li key={`${l.direction}|${l.rel}|${l.targetKind}|${l.target}`} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="text-fg-subtle text-meta">{l.rel}</span>
          {href ? (
            <Link href={href} className="text-accent min-w-0 break-all hover:underline">{l.target}</Link>
          ) : (
            <span className="min-w-0 break-all">{l.target}</span>
          )}
          <span className="text-fg-subtle text-meta">{l.targetKind}{l.origin !== 'explicit' ? ` · ${l.origin}` : ''}</span>
        </li>
      )
    })}
  </ul>
)

export const MemoryFacts = ({ slug, kind, state, source, expiresAt, anchors, links }: MemoryFactsProps) => {
  const out = links.filter((l) => l.direction === 'out')
  const incoming = links.filter((l) => l.direction === 'in')
  return (
    <section aria-label="Memory" className="border-border/70 mx-auto w-full max-w-[60rem] border-t px-4 py-4 md:px-6">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-fg text-ui font-medium">Memory</h2>
        <Link
          href={`/knowledge/graph?around=${encodeURIComponent(slug)}`}
          className="text-fg-muted hover:text-fg ml-auto inline-flex items-center gap-1.5 text-meta"
        >
          <Waypoints size={13} aria-hidden />
          Its graph
        </Link>
      </div>
      <dl className="flex flex-col gap-2">
        <Row term="Kind">{kind}</Row>
        <Row term="State">{state}{expiresAt ? ` · until ${expiresAt.slice(0, 10)}` : ''}</Row>
        <Row term="Source">{source ?? 'written here'}</Row>
        <Row term="Anchors">
          {anchors.length === 0 ? (
            <span className="text-fg-subtle">none</span>
          ) : (
            <ul className="flex flex-col gap-1">
              {anchors.map((a) => (
                <li key={a.key}>
                  <Link href={`/knowledge/graph?around=${encodeURIComponent(a.ref ?? a.key)}`} className="text-accent hover:underline">
                    {a.kind === 'person' ? a.ref ?? a.key : a.title}
                  </Link>
                  <span className="text-fg-subtle text-meta"> {a.kind}{a.ref && a.kind !== 'person' ? ` · ${a.ref}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </Row>
        <Row term="Links out">{out.length ? <LinkList links={out} /> : <span className="text-fg-subtle">none</span>}</Row>
        <Row term="Links in">{incoming.length ? <LinkList links={incoming} /> : <span className="text-fg-subtle">none</span>}</Row>
      </dl>
    </section>
  )
}
