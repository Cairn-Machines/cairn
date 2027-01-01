import type { OpenapiHelpers } from './openapi-lab'
import { dreamApplySchema } from './memory-dream'
import { DREAM_LINK_RELS } from '@/lib/memory-dream'
import { anchorErase, anchorMerge, anchorUpsert, forgetAbout, linkCreate, proposalDecision, LINK_RELS, MEMORY_KINDS, MEMORY_STATES } from '@/schemas/memory'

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
        'Memories linked `about` it or scoped to its anchor, then the knowledge of the projects bound to the anchor ' +
        '(`via: project`, ranked for the record, capped, each with `projects` and `why`; `knowledge` { projects, total, shown }), ' +
        'the anchor, tasks whose `external_ref` is the URI or that those memories link, subjects, and the sessions that name it. ' +
        'The record\'s live label is not here: the server never calls another system, ' +
        'the CLI resolves it with the caller\'s own key, and a cos:// or quarry:// label only when `mayResolveRecords` ' +
        '(a Cairn OS key) is true.',
      parameters: [{ name: 'target', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '200': okResponse('{ target, anchor, memories, knowledge, tasks, subjects, sessions, openIn, mayResolveRecords }.'), '404': errorResponse },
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
        'Episodes (at most 1,500 characters, contact details and secrets taken out), links (at most 80) and proposals ' +
        'only. Nothing is merged, superseded or archived here: those are proposals someone else accepts. Once per day, ' +
        'with a stamp under 12 hours old, maintenance key only. An item that names ' +
        'something its plan did not offer, an episode citing over 40 sessions and tasks, or a link whose `rel` is not ' +
        `one of ${DREAM_LINK_RELS.join(', ')}, is dropped, listed in \`skipped\` and counted in \`outsidePlan\`; the ` +
        '`journal` is then not stored. Such a partial night still claims its day: what was dropped is not dreamed ' +
        'again. A night with nothing left is refused and its day stays free. Applies the retention defaults on the way out.',
      requestBody: body(json(dreamApplySchema)),
      responses: { '200': okResponse('{ day, applied, skipped, outsidePlan, retention }.'), '403': errorResponse, '409': errorResponse },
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
  '/anchors': {
    get: {
      summary: 'Anchors under an address prefix (Cairn OS reconcile)',
      description:
        'Every anchor whose ref starts with `ref_prefix` (cos://<ledger>/ at least): address, kind, short ref (`alias`), ' +
        'bound Croft projects, and counts of joined sessions, memories and tasks. Never a label. Cairn OS keys and people ' +
        'signed in only (403 otherwise); an agent asks about one record with /anchors/{address}/about.',
      parameters: [{ name: 'ref_prefix', in: 'query', required: true, schema: { type: 'string' } }],
      responses: { '200': okResponse('{ count, results: [{ key, ref, kind, alias, projects, sessions, memories, tasks }] }.'), '400': errorResponse, '403': errorResponse },
    },
    put: {
      summary: 'Upsert anchors of Cairn OS records',
      description:
        'One anchor, or `{ anchors: [...] }` (at most 200), by address: the organisation (cos://<ledger>/org/<ledger>), a member, a ' +
        'client, a lead, a chantier (project) or a subject. The `cairn-sync` key only (403 otherwise, other Cairn OS keys included). No title or state: `alias` (or ' +
        '`shortRef`) is the short ref people type (P-12), unique per ledger (409 when another record has it). `projects`, when ' +
        'given, is the whole set of bound Croft projects. Idempotent.',
      requestBody: body(json(anchorUpsert)),
      responses: { '200': okResponse('{ key, ref, kind, alias, created, projects? } or { count, results }.'), '403': errorResponse, '409': errorResponse },
    },
  },
  '/anchors/merge': {
    post: {
      summary: "Merge one record's anchor into another's",
      description:
        "Links, scopes, project bindings and session and task joins move to `to`; `from`'s anchor goes and an `anchor_merged` " +
        'event is recorded. A missing `from` is a no-op (merged: false); a missing `to` is 404. The `cairn-sync` key only.',
      requestBody: body(json(anchorMerge)),
      responses: { '200': okResponse('{ from, to, merged, moved }.'), '403': errorResponse, '404': errorResponse },
    },
  },
  '/anchors/erase': {
    post: {
      summary: "Erase a record's anchor and everything about it",
      description:
        'forget-about for a record Cairn OS deleted with no survivor or erased: memories about it, its anchor, its joins, and stub ' +
        'sessions joined to it alone. The `cairn-sync` key for company records, the erasure key, or a signed-in administrator; ' +
        '`confirm` repeats the address.',
      requestBody: body(json(anchorErase)),
      responses: { '200': okResponse('{ uri, erased, anchor, stubSessions, mentions }.'), '403': errorResponse, '400': errorResponse },
    },
  },
  '/anchors/{address}/about': {
    get: {
      summary: "One record's side in Croft",
      description:
        'The same answer as /memory/about for a URL-encoded cos:// address, a short ref (P-12) or an anchor key: memories, tasks, ' +
        'subjects, the anchor with a `label` (kind and short ref), `openIn` (the Cairn OS console link, null when none is configured), ' +
        "the bound projects' knowledge after the record's own memories (`via: project`, at most 12, ranked for the record: what names it, " +
        "what was learned on its tasks or in its sessions, what shares its words, then kind and age) with `knowledge` { projects, total, shown }, " +
        "and `sessions` { count, stubs, leftOut, results }: only the sessions that name it (explicit, cos-cli, task); `leftOut` counts " +
        "those that only ran in a bound project. A stub's `request` is null: its words are in Cairn OS.",
      parameters: [{ name: 'address', in: 'path', required: true, schema: { type: 'string' } }],
      responses: { '200': okResponse('{ target, anchor, memories, knowledge, tasks, subjects, sessions, openIn, mayResolveRecords }.'), '404': errorResponse, '409': errorResponse },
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
      responses: { '200': okResponse('{ around, centre, depth, truncated, nodes, edges, anchor }. For an anchor of a Cairn OS record, `anchor` is { label (kind and short ref), alias, sessions, stubs, readIn, openIn } and its joined sessions and tasks are nodes.'), '404': errorResponse },
    },
  },
})
