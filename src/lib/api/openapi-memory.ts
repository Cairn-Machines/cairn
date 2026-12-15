import type { OpenapiHelpers } from './openapi-lab'
import { dreamApplySchema } from './memory-dream'
import { forgetAbout, linkCreate, proposalDecision, LINK_RELS, MEMORY_KINDS, MEMORY_STATES } from '@/schemas/memory'

/**
 * The memory layer's half of the spec (0.27.0). Bodies come from the Zod
 * schemas the routes validate with.
 */
export const memoryPaths = ({ json, body, okResponse, errorResponse }: OpenapiHelpers) => ({
  '/memory/recall': {
    get: {
      summary: 'A ranked memory pack (recall_memory)',
      description:
        'Full text (the precise and wide arms of search), times a scope boost (about-match 1.3 > project 1.0 > ' +
        'anchor 0.85 > person or agent 0.8 > instance 0.6), a kind weight (decision and preference 1.1, episode 0.6), ' +
        'recency (half-lives of 120 days for lessons and 365 for facts; decisions, preferences and verified facts do ' +
        'not decay) and the superseded penalty, then one hop of links from the top five at half the score. Each line ' +
        'says `why`. Proposed and archived entries are left out unless `states` asks; entries another system wrote ' +
        'carry `source`. With `budget`, titles are packed first, then bodies, and `omitted` says what was left out.',
      parameters: [
        { name: 'q', in: 'query', schema: { type: 'string' } },
        { name: 'about', in: 'query', schema: { type: 'string' }, description: 'A URI, anchor key, slug, task ref or LAB-n.' },
        { name: 'kinds', in: 'query', schema: { type: 'string' }, description: `Comma list of ${MEMORY_KINDS.join(', ')}.` },
        { name: 'states', in: 'query', schema: { type: 'string' }, description: `Comma list of ${MEMORY_STATES.join(', ')}; active by default.` },
        { name: 'project', in: 'query', schema: { type: 'string' } },
        { name: 'budget', in: 'query', schema: { type: 'integer', minimum: 50, maximum: 20000 } },
        { name: 'limit', in: 'query', schema: { type: 'integer', default: 12, maximum: 50 } },
      ],
      responses: { '200': okResponse('{ query, terms, about, results: [{ slug, title, kind, state, scope, source, score, why, linkedFrom? }], omitted }.'), '404': errorResponse },
    },
  },
  '/memory/about': {
    get: {
      summary: 'Everything held on one record or anchor',
      description:
        'Memories linked `about` it or scoped to its anchor, the anchor, tasks whose `external_ref` is the URI or that ' +
        'those memories link, and subjects. The record\'s live label is not here: the server never calls another system, ' +
        'the CLI resolves it with the caller\'s own key, and a cos:// or quarry:// label only when `mayResolveRecords` ' +
        '(a Cairn OS key) is true.',
      parameters: [{ name: 'target', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '200': okResponse('{ target, anchor, memories, tasks, subjects, mayResolveRecords }.'), '404': errorResponse },
    },
  },
  '/memory/forget-about': {
    post: {
      summary: 'Erase everything tied to a record another system erased',
      description:
        'Every memory linked `about` the URI or scoped to its anchor is erased with its revisions, links, proposals, ' +
        'reads, searches and events; the anchor goes too, with the events that carried its address. Only the dedicated ' +
        '`erasure` key or a signed-in administrator; `confirm` repeats the URI. Logged as a keyed mark and counts ' +
        '(`memory_forgotten_about`), never the URI. `mentions` lists entries, tasks, comments and sessions that still ' +
        'name the record in their text ({ kind, ref, title }), for a person to read: free text is never guessed at.',
      requestBody: body(json(forgetAbout)),
      responses: { '200': okResponse('{ uri, erased, anchor, mentions }.'), '403': errorResponse, '400': errorResponse },
    },
  },
  '/memory/proposals': {
    get: {
      summary: 'What the dream proposed and nobody has settled',
      description: 'Contradictions first: they need a person. Proposals expire after 30 days.',
      responses: { '200': okResponse('{ count, agentDailyCap, results }.') },
    },
  },
  '/memory/proposals/{id}/accept': {
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'The id, a prefix of it, or the slug.' }],
    post: {
      summary: 'Accept a proposal',
      description:
        'A person may settle any proposal. An agent may accept a promotion, a merge or an archive within a cap of 20 a ' +
        'day for all agents together, never one it proposed and never as the maintenance key (the dreamer). A ' +
        'contradiction is a person\'s: `keep` names the entry that stands, and the other is superseded by it.',
      requestBody: body(json(proposalDecision)),
      responses: { '200': okResponse('{ id, op, slug, decision, effect }.'), '403': errorResponse, '404': errorResponse },
    },
  },
  '/memory/proposals/{id}/reject': {
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    post: {
      summary: 'Reject a proposal',
      description: 'A rejected promotion drops the proposed entry; a rejected contradiction leaves both entries standing.',
      requestBody: body(json(proposalDecision)),
      responses: { '200': okResponse('{ id, op, slug, decision, effect }.'), '403': errorResponse, '404': errorResponse },
    },
  },
  '/memory/dream/plan': {
    get: {
      summary: 'The day\'s inputs for the nightly dream',
      description:
        'Sessions, resolutions and entries of the day; learned lines not yet known; near-duplicate pairs; up to 50 ' +
        'orphans with candidate links; stale entries up to 5% of the active store; a `stamp`. Maintenance key only.',
      parameters: [{ name: 'day', in: 'query', schema: { type: 'string', format: 'date' }, description: 'Defaults to yesterday (UTC).' }],
      responses: { '200': okResponse('The plan.'), '403': errorResponse },
    },
  },
  '/memory/dream/apply': {
    post: {
      summary: 'Apply one night',
      description:
        'Episodes (at most 1,500 characters, contact details and secrets taken out), links (at most 50) and proposals ' +
        'only. Nothing is merged, superseded or archived here: those are proposals someone else accepts. Once per day, ' +
        'with a stamp under 12 hours old, maintenance key only. Applies the retention defaults on the way out.',
      requestBody: body(json(dreamApplySchema)),
      responses: { '200': okResponse('{ day, applied, skipped, retention }.'), '403': errorResponse, '409': errorResponse },
    },
  },
  '/memory/day': {
    get: {
      summary: 'A day\'s episodes',
      parameters: [
        { name: 'day', in: 'query', schema: { type: 'string', format: 'date' } },
        { name: 'project', in: 'query', schema: { type: 'string' } },
      ],
      responses: { '200': okResponse('{ day, episodes }.') },
    },
  },
  '/knowledge/{slug}/links': {
    parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
    get: {
      summary: 'Typed links from and to an entry',
      responses: { '200': okResponse('{ entry, links: [{ direction, rel, target, targetKind, origin, reason }] }.'), '404': errorResponse },
    },
    post: {
      summary: 'Link it to an entry, a task, LAB-n, an anchor or a URI',
      description: `\`rel\` is one of ${LINK_RELS.join(', ')}. An \`about\` link to a record runs the same refusals as a write.`,
      requestBody: body(json(linkCreate)),
      responses: { '201': okResponse('{ added, rel, to }.'), '400': errorResponse, '404': errorResponse },
    },
    delete: {
      summary: 'Remove a link a person or the dream added',
      parameters: [
        { name: 'rel', in: 'query', schema: { type: 'string', enum: [...LINK_RELS] } },
        { name: 'to', in: 'query', required: true, schema: { type: 'string' } },
      ],
      responses: { '200': okResponse('Removed.'), '404': errorResponse },
    },
  },
  '/graph': {
    get: {
      summary: 'The neighbourhood of one thing',
      description:
        'Nodes (memories by kind, anchors by kind, tasks, subjects, projects, sessions, URIs) and typed edges ' +
        '(knowledge links, scope rows, the task a memory was learned on, dependencies, parents), breadth-first.',
      parameters: [
        { name: 'around', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'depth', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 3, default: 1 } },
        { name: 'kinds', in: 'query', schema: { type: 'string' } },
      ],
      responses: { '200': okResponse('{ around, centre, depth, truncated, nodes, edges }.'), '404': errorResponse },
    },
  },
})
