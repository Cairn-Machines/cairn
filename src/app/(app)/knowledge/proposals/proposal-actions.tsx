'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/control'
import { mutate } from '@/lib/api/mutate'

type Props = { id: string; op: string; slug: string; other: string | null }

/** One row of buttons: a contradiction offers which entry stands; the rest accept or reject. */
export const ProposalActions = ({ id, op, slug, other }: Props) => {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [problem, setProblem] = useState<string | null>(null)

  const settle = (verb: 'accept' | 'reject', keep?: string) =>
    start(async () => {
      setProblem(null)
      const result = await mutate(`/api/v1/memory/proposals/${id}/${verb}`, { method: 'POST', body: keep ? { keep } : {} })
      if (!result.ok) return setProblem(result.error)
      router.refresh()
    })

  return (
    <div className="flex flex-wrap items-center gap-2">
      {op === 'contradiction' && other ? (
        <>
          <Button size="sm" variant="secondary" disabled={pending} onClick={() => settle('accept', slug)}>Keep the first</Button>
          <Button size="sm" variant="secondary" disabled={pending} onClick={() => settle('accept', other)}>Keep the second</Button>
          <Button size="sm" variant="quiet" disabled={pending} onClick={() => settle('reject')}>Both stand</Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="primary" disabled={pending} onClick={() => settle('accept')}>Accept</Button>
          <Button size="sm" variant="quiet" disabled={pending} onClick={() => settle('reject')}>Reject</Button>
        </>
      )}
      {problem ? <span role="alert" className="text-danger text-meta">{problem}</span> : null}
    </div>
  )
}
