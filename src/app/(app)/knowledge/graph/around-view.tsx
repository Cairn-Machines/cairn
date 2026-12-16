import Link from 'next/link'
import type { AroundAnchor } from '@/lib/api/memory-graph'
import { edgeWidth, LABEL_LINE_H, layoutAround, nodeRadius, placeLabels, type AroundEdge, type AroundNode } from '@/lib/memory-graph-layout'

/**
 * One thing's neighbourhood, drawn on the server from a pure layout: rings by
 * distance, coloured by what each node is. No canvas and no physics, so it is
 * the same picture every time and reads at 390 as at 1440.
 */

const TONE: Record<string, string> = {
  memory: 'var(--accent)',
  anchor: 'var(--status-in-review)',
  task: 'var(--status-doing, var(--fg-muted))',
  subject: 'var(--status-todo, var(--fg-muted))',
  project: 'var(--fg-muted)',
  session: 'var(--fg-subtle)',
  uri: 'var(--danger)',
}

const KIND_TONE: Record<string, string> = {
  preference: 'var(--status-in-review)',
  decision: 'var(--danger)',
  lesson: 'var(--status-doing, var(--accent))',
  episode: 'var(--fg-subtle)',
}

const hrefOf = (id: string) => {
  const [prefix, ...rest] = id.split(':')
  const value = rest.join(':')
  if (prefix === 'k') return `/knowledge/${value}`
  if (prefix === 't') {
    const m = /^([A-Za-z0-9]+)-(\d+)$/.exec(value)
    return m ? `/projects/${m[1]}/tasks/${m[2]}` : null
  }
  return `/knowledge/graph?around=${encodeURIComponent(value)}`
}

const LINK = 'text-accent decoration-accent/50 underline-offset-[3px] hover:underline rounded-sm'

/**
 * The centre's own line when it is an anchor (COS-2417): its kind and short
 * ref, where it is read, how many sessions joined it, and the console link.
 * Croft holds a record's address, never its label, so the label is Cairn OS's.
 */
export const AnchorLine = ({ anchor }: { anchor: AroundAnchor }) => {
  const sessions = `${anchor.sessions} session${anchor.sessions === 1 ? '' : 's'}${anchor.stubs ? `, ${anchor.stubs} without words` : ''}`
  return (
    <p className="border-border/70 text-fg-muted flex shrink-0 flex-wrap items-baseline gap-x-2 gap-y-1 border-b px-3 py-2 text-meta md:px-4">
      <span className="text-fg font-medium">{anchor.label}</span>
      {anchor.ref && anchor.ref !== anchor.label ? <span className="text-fg-subtle break-all font-mono">{anchor.ref}</span> : null}
      {anchor.readIn ? <span>· read in {anchor.readIn}</span> : null}
      <span className="tabular-nums">· {sessions}</span>
      {anchor.openIn ? (
        <a href={anchor.openIn} target="_blank" rel="noopener noreferrer" className={LINK}>
          Ouvrir dans Cairn OS
        </a>
      ) : null}
    </p>
  )
}

export const AroundView = ({
  centre,
  nodes,
  edges,
}: {
  centre: string
  nodes: AroundNode[]
  edges: AroundEdge[]
}) => {
  const { placed, extent: nodesExtent } = layoutAround(centre, nodes, edges)
  const { labels, extent: labelsExtent } = placeLabels(centre, placed)
  const extent = Math.max(nodesExtent, labelsExtent)
  const labelOf = new Map(labels.map((l) => [l.id, l]))
  const at = new Map(placed.map((p) => [p.id, p]))
  const types = [...new Set(placed.map((p) => p.type))].sort()
  const mentions = edges.some((e) => e.rel === 'mentions')
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ul className="flex shrink-0 flex-wrap gap-x-3 gap-y-1 px-3 py-2 text-meta md:px-4" aria-label="Node types">
        {types.map((type) => (
          <li key={type} className="text-fg-muted flex items-center gap-1.5">
            <span className="size-[0.5rem] rounded-full" style={{ backgroundColor: TONE[type] ?? 'var(--fg-muted)' }} aria-hidden />
            {type}
          </li>
        ))}
        {mentions ? (
          <li className="text-fg-muted flex items-center gap-1.5">
            <svg width="18" height="6" aria-hidden>
              <line x1="0" y1="3" x2="18" y2="3" stroke="var(--border-strong, var(--border))" strokeWidth={1.6} strokeDasharray="2 3" />
            </svg>
            names it, heavier the more often
          </li>
        ) : null}
      </ul>
      <svg
        role="img"
        aria-label={`${placed.length} nodes and ${edges.length} links around this`}
        viewBox={`${-extent} ${-extent} ${extent * 2} ${extent * 2}`}
        className="min-h-0 w-full flex-1"
        preserveAspectRatio="xMidYMid meet"
      >
        {edges.map((e) => {
          const a = at.get(e.from)
          const b = at.get(e.to)
          if (!a || !b) return null
          return (
            <g key={`${e.from}|${e.rel}|${e.to}`}>
              <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="var(--border-strong, var(--border))" strokeWidth={edgeWidth(e)}
                strokeDasharray={e.rel === 'contradicts' ? '4 3' : e.rel === 'mentions' ? '2 3' : undefined} />
              <title>{e.weight ? `${e.rel} ×${e.weight}` : e.rel}</title>
            </g>
          )
        })}
        {labels.map((l) =>
          l.leader ? (
            <line key={`leader-${l.id}`} x1={l.leader.x1} y1={l.leader.y1} x2={l.leader.x2} y2={l.leader.y2}
              stroke="var(--border)" strokeWidth={0.8} />
          ) : null,
        )}
        {placed.map((p) => {
          const href = hrefOf(p.id)
          const fill = p.type === 'memory' && p.kind ? (KIND_TONE[p.kind] ?? TONE.memory) : (TONE[p.type] ?? 'var(--fg-muted)')
          const label = labelOf.get(p.id)
          // Whole, on as many lines as it needs, clear of every other label (placeLabels).
          const dot = (
            <g>
              <circle cx={p.x} cy={p.y} r={nodeRadius(p.id, centre)} fill={fill} stroke="var(--surface)" strokeWidth={2} />
              {label ? (
                <text
                  x={label.x}
                  y={label.y}
                  textAnchor={label.anchor}
                  className={p.id === centre ? 'fill-[var(--fg)]' : 'fill-[var(--fg-muted)]'}
                  style={{ fontSize: 11, paintOrder: 'stroke', stroke: 'var(--surface)', strokeWidth: 3, strokeLinejoin: 'round' }}
                >
                  {label.lines.map((line, i) => (
                    <tspan key={i} x={label.x} dy={i === 0 ? 0 : LABEL_LINE_H}>
                      {line}
                    </tspan>
                  ))}
                </text>
              ) : null}
              <title>{`${p.type}${p.kind ? ` · ${p.kind}` : ''}: ${p.label}`}</title>
            </g>
          )
          return href ? <Link key={p.id} href={href}>{dot}</Link> : <g key={p.id}>{dot}</g>
        })}
      </svg>
    </div>
  )
}
