import { route } from '@/lib/api/handler'
import { ok } from '@/lib/api/response'
import { AGENT_ACCEPT_CAP, AGENT_REJECT_CAP, openProposals } from '@/lib/api/memory'

export const dynamic = 'force-dynamic'

/** What the dream proposed and nobody has settled yet; contradictions first, they need a person. */
export const GET = route({
  handler: async () => {
    const results = await openProposals()
    return ok({ count: results.length, agentDailyCap: AGENT_ACCEPT_CAP, agentDailyRejectCap: AGENT_REJECT_CAP, results })
  },
})
