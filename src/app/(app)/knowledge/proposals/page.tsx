import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { LiveUpdates } from '@/components/live-updates'
import { MobileNavButton } from '@/components/mobile-nav-context'
import { EmptyState } from '@/components/empty-state'
import { currentUser } from '@/lib/data'
import { openProposals } from '@/lib/api/memory'
import { ProposalActions } from './proposal-actions'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = { title: 'Memory proposals' }

const WHAT: Record<string, string> = {
  promote: 'Keep this new entry',
  supersede: 'Replace the first with the second',
  archive: 'Archive it: unverified and not recalled for months',
  contradiction: 'These two cannot both be true',
}

/**
 * What Croft's dream proposed (0.27.0, C5). Nothing here applied itself: a
 * person settles any of it, and only a person settles a contradiction, by
 * naming the entry that stands.
 */
const ProposalsPage = async () => {
  const user = await currentUser()
  if (!user) redirect('/login')
  const proposals = await openProposals()

  return (
    <div className="flex h-dvh flex-col">
      <LiveUpdates />
      <header className="page-header border-border flex h-[2.75rem] shrink-0 items-center gap-1.5 border-b px-2.5 md:px-4 pr-live-status">
        <MobileNavButton />
        <Link href="/knowledge" className="text-fg-muted hover:text-fg text-ui">
          Knowledge
        </Link>
        <ChevronRight size={13} className="text-fg-subtle" aria-hidden />
        <h1 className="text-fg text-ui">Proposals</h1>
        <span className="text-fg-subtle ml-auto text-meta tabular-nums">{proposals.length} open</span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {proposals.length === 0 ? (
          <EmptyState title="Nothing proposed." />
        ) : (
          <ul className="divide-border/70 divide-y">
            {proposals.map((p) => (
              <li key={p.id} className="flex flex-col gap-2 px-3 py-3 sm:px-4">
                <p className="text-fg-subtle text-meta">
                  {p.op === 'contradiction' ? <span className="text-danger font-medium">A person decides · </span> : null}
                  {WHAT[p.op]}
                  {p.reason ? ` — ${p.reason}` : ''}
                </p>
                <div className="flex flex-col gap-1 text-ui">
                  <Link href={`/knowledge/${p.slug}`} className="text-fg hover:underline">{p.title}</Link>
                  {p.other ? (
                    <Link href={`/knowledge/${p.other}`} className="text-fg hover:underline">{p.otherTitle}</Link>
                  ) : null}
                </div>
                <ProposalActions id={p.id} op={p.op} slug={p.slug} other={p.other} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

export default ProposalsPage
