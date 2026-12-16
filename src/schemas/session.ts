import { z } from 'zod'

/**
 * A session is the episodic record: what was asked, what was learned, where it
 * was left. One row per agent session, checkpointed while live or at its end.
 *
 * Everything except the four prose fields is extracted from the transcript
 * without a model — which is what makes this affordable where the store it
 * replaces, summarising every individual tool call, was not.
 */

export const PLATFORM_SOURCES = ['claude', 'codex', 'openclaw', 'other'] as const
export const platformSource = z.enum(PLATFORM_SOURCES)

export const sessionUpsert = z.object({
  /** The run was started by a schedule rather than a person. */
  scheduled: z.boolean().optional(),
  externalId: z.string().min(1).max(200)
    // The server names the rows a schedule's runs share (schedule:<owner>:<key>:<day>); a client never does.
    .refine((id) => !id.startsWith('schedule:'), 'externalId may not start with "schedule:": the server names schedule rows'),
  platformSource: platformSource.default('claude'),
  agentId: z.string().max(80).optional().describe(
    'Runtime name reported by the session hook. The server qualifies it with the authenticated user identity.',
  ),
  cwd: z.string().max(500).optional(),
  project: z.string().max(10).optional(),
  /**
   * The checkout's `origin`, raw. Lets the server attribute the session when
   * the caller's map has no entry for this directory, exactly as it does for
   * `cairn context`.
   */
  repo: z.string().max(500).optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  /** A live checkpoint, not a session end. Omitted remains the legacy end path. */
  ongoing: z.boolean().default(false),

  request: z.string().max(4_000).optional(),
  learned: z.string().max(20_000).optional(),
  completed: z.string().max(20_000).optional(),
  nextSteps: z.string().max(8_000).optional(),

  files: z.array(z.string().max(500)).max(400).default([]),
  /**
   * Task refs as scraped, not as vetted. A transcript yields `SHA-256`,
   * `HTTP-01` and `Z0-9` alongside real refs, so the cap is generous here and
   * the server drops everything whose project key it does not recognise.
   */
  taskRefs: z.array(z.string().max(40)).max(400).default([]),
  toolCalls: z.number().int().min(0).optional(),

  /**
   * Checkpoint any task this agent still holds, using the session summary.
   * This is the discipline mechanism: whatever the agent did or did not
   * record, the claim it is holding stops being a phantom.
   */
  checkpointHeld: z.boolean().optional(),

  /**
   * What the session was about, said by whoever started it (CAIRN_ABOUT):
   * cos:// addresses or anchor keys. Only anchors that exist join; Croft
   * never creates one from a session (COS-2417).
   */
  about: z.array(z.string().trim().min(2).max(420)).max(20).optional(),
  /**
   * Records the session acted on through a `cairn-os` command, as the
   * recorder read them from the commands it ran: short refs (P-12, L-3) or
   * cos:// addresses. Never read from summary text.
   */
  cosRefs: z.array(z.string().trim().min(1).max(420)).max(50).optional(),
  /**
   * The schedule a scheduled run belongs to (its cron id, or a hash of its
   * normalised prompt): the runs of one schedule on one day share one row.
   */
  scheduleKey: z.string().trim().min(1).max(120).regex(/^\S+$/, 'A schedule key has no spaces.').optional(),
  /** Keep only times, agent, task refs and files: a company session's words stay in Cairn OS. */
  stub: z.boolean().optional(),
}).refine(
  (input) => !input.ongoing || (!input.endedAt && input.checkpointHeld !== true),
  { message: 'An ongoing session cannot have endedAt or checkpointHeld.', path: ['ongoing'] },
).transform((input) => ({ ...input, checkpointHeld: input.checkpointHeld ?? !input.ongoing }))

export type SessionUpsert = z.infer<typeof sessionUpsert>
export type PlatformSource = z.infer<typeof platformSource>
