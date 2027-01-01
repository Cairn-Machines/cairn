import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { pool, transaction } from '@/lib/db/client'
import type { Actor } from './auth'
import { recordActivity } from './activity'
import { createKnowledge, getKnowledge, updateKnowledge } from './knowledge'
import { addLink, MemoryRefusal, resolveTarget } from './memory'
import { distinctiveTerms } from './search'
import { detectSecret, redactSecrets } from '@/lib/secrets'
import { personalDataIn, withoutPersonalData } from '@/lib/memory-guard'
import { slugify } from '@/schemas/knowledge'
import { DAY_PATTERN } from './memory'
import {
  EPISODE_DAYS,
  NIGHT_CAPS,
  READS_DAYS,
  SEARCH_TEXT_DAYS,
  STALE_UNRECALLED_DAYS,
  STALE_UNVERIFIED_DAYS,
  archiveCap,
  capProblems,
  clipEpisode,
  dreamStamp,
  episodeSlug,
  learnedLines,
  monthOf,
  PLAN_TTL_HOURS,
  stampProblem,
  withinPlan,
  type DreamAllowed,
  type DreamLinkRel,
} from '@/lib/memory-dream'

/**
 * The dream's two server routes (0.27.0, C5, C10): a deterministic plan of
 * the day's inputs, and a checked apply. The model runs on the agent machine
 * (`cairn dream`, through `claude -p`); the server stays deterministic, and
 * only the maintenance key may apply.
 */

const DAY_MS = 86_400_000

const precise = async (text: string, states: string[], exclude: string[] = [], limit = 3) => {
  const terms = distinctiveTerms(text)
  if (terms.length === 0) return []
  const { rows } = await pool().query(
    'select slug, title, rank, matched, source from memory_candidates($1, null, $2, null, $3)',
    [terms, states, limit + exclude.length + 5],
  )
  return rows
    // Cairn OS's entries are outside text: the dream neither merges nor links them (B3).
    .filter((r) => r.source === null)
    .filter((r) => !exclude.includes(r.slug) && Number(r.matched) >= Math.min(terms.length, 2) && Number(r.matched) * 2 >= terms.length)
    .slice(0, limit)
    .map((r) => ({ slug: r.slug as string, title: r.title as string, matched: Number(r.matched), terms: terms.length }))
}

export const dreamPlan = async (day: string, now = Date.now()) => {
  if (!DAY_PATTERN.test(day)) throw new MemoryRefusal('validation_failed', 'A day is YYYY-MM-DD.')
  const start = new Date(`${day}T00:00:00Z`)
  const end = new Date(start.getTime() + DAY_MS)
  const [sessions, resolved, written, active, already, previous] = await Promise.all([
    pool().query(
      `select s.id, s.external_id, p.key as project, s.request, s.completed, s.learned
         from sessions s left join projects p on p.id = s.project_id
        where coalesce(s.ended_at, s.updated_at) >= $1 and coalesce(s.ended_at, s.updated_at) < $2 and s.memory_source is null
          and not s.scheduled and not s.stub
        order by coalesce(s.ended_at, s.updated_at) limit 200`, [start, end]),
    pool().query(
      `select p.key || '-' || t.number as ref, p.key as project, t.title, left(coalesce(t.resolution, ''), 400) as resolution, t.resolution_kind
         from tasks t join projects p on p.id = t.project_id
        where t.resolved_at >= $1 and t.resolved_at < $2 and (t.resolved_by is null or split_part(t.resolved_by, ' · ', 1) !~ '^cairn(-|$)') order by t.resolved_at limit 200`, [start, end]),
    pool().query(
      `select k.slug, k.title, k.kind,
              coalesce(array(select pr.key from knowledge_projects kp join projects pr on pr.id = kp.project_id where kp.knowledge_id = k.id), '{}') as projects
         from knowledge k
        where k.created_at >= $1 and k.created_at < $2 and k.kind <> 'episode' and k.state = 'active' and k.source is null
        order by k.created_at limit 200`, [start, end]),
    pool().query<{ n: number }>(`select count(*)::int as n from knowledge where state = 'active' and kind <> 'episode'`),
    pool().query('select 1 from memory_dreams where day = $1', [day]),
    pool().query<{ slug: string }>(`select slug from knowledge where kind = 'episode' and (slug = $1 or slug like $1 || '-%')`,
      [`day-${new Date(start.getTime() - DAY_MS).toISOString().slice(0, 10)}`]),
  ])

  const lines: { session: string; project: string | null; line: string; covered: string | null }[] = []
  for (const s of sessions.rows) {
    for (const line of learnedLines(s.learned)) {
      if (lines.length >= 60) break
      const hit = (await precise(line, ['active', 'proposed'], [], 1))[0]
      lines.push({ session: s.id as string, project: (s.project as string | null) ?? null, line, covered: hit?.slug ?? null })
    }
  }

  const duplicates: { slug: string; other: string; title: string; otherTitle: string }[] = []
  for (const k of written.rows) {
    if (duplicates.length >= NIGHT_CAPS.supersede) break
    const near = (await precise(k.title as string, ['active'], [k.slug as string], 1))[0]
    if (near && near.matched === near.terms && near.terms >= 3) {
      duplicates.push({ slug: near.slug, other: k.slug as string, title: near.title, otherTitle: k.title as string })
    }
  }

  // Joined to no other entry, whatever tasks it names: since 100 nearly every
  // entry links to the task it was learned on, so "no link at all" had
  // stopped finding anything. Yesterday's entries first, then the backlog in
  // an order that turns with the day, so the nights walk all of it rather than
  // offering the same fifty forever (CAIRN-463).
  const orphanRows = await pool().query(
    `select k.slug, k.title from knowledge k
      where k.state = 'active' and k.kind <> 'episode' and k.superseded_by is null and k.source is null
        and not exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.target_knowledge_id is not null)
        and not exists (select 1 from knowledge_links l where l.target_knowledge_id = k.id)
      order by (k.created_at > ($2::date - 1)) desc, md5(k.slug || $2) limit $1`, [NIGHT_CAPS.links, day])
  const orphans: { slug: string; title: string; candidates: { slug: string; title: string }[] }[] = []
  for (const o of orphanRows.rows) {
    const candidates = await precise(o.title as string, ['active'], [o.slug as string], 3)
    orphans.push({ slug: o.slug as string, title: o.title as string, candidates: candidates.map(({ slug, title }) => ({ slug, title })) })
  }

  const activeCount = active.rows[0]?.n ?? 0
  const stale = await pool().query(
    `select k.slug, k.title, coalesce(k.verified_at, k.created_at) as since, rs.last_recalled_at
       from knowledge k left join knowledge_recall_state rs on rs.knowledge_id = k.id
      where k.state = 'active' and k.kind in ('fact', 'lesson') and k.superseded_by is null and k.source is null
        and coalesce(k.verified_at, k.created_at) < now() - make_interval(days => $1)
        and (rs.last_recalled_at is null or rs.last_recalled_at < now() - make_interval(days => $2))
        and k.created_at < now() - make_interval(days => $2)
        and not exists (select 1 from memory_proposals p where p.knowledge_id = k.id and p.decision is null)
      order by coalesce(rs.last_recalled_at, k.created_at) limit $3`,
    [STALE_UNVERIFIED_DAYS, STALE_UNRECALLED_DAYS, archiveCap(activeCount)])

  const stamp = dreamStamp(day, now, randomBytes(16).toString('hex'))
  const allowed: DreamAllowed = {
    sessions: sessions.rows.map((s) => s.id as string),
    tasks: resolved.rows.map((t) => t.ref as string),
    slugs: [...new Set([
      ...written.rows.map((k) => k.slug as string),
      ...lines.flatMap((l) => (l.covered ? [l.covered] : [])),
      ...duplicates.flatMap((d) => [d.slug, d.other]),
      ...orphans.flatMap((o) => [o.slug, ...o.candidates.map((c) => c.slug)]),
      ...stale.rows.map((r) => r.slug as string),
    ])],
  }
  await pool().query(
    `delete from memory_dream_plans where created_at < now() - make_interval(hours => $1)`, [PLAN_TTL_HOURS])
  await pool().query('insert into memory_dream_plans (stamp, day, allowed) values ($1, $2, $3)', [stamp, day, JSON.stringify(allowed)])

  return {
    day,
    stamp,
    alreadyDreamed: (already.rowCount ?? 0) > 0,
    activeCount,
    caps: { ...NIGHT_CAPS, archive: archiveCap(activeCount) },
    sessions: sessions.rows.map((s) => ({
      id: s.id as string,
      project: (s.project as string | null) ?? null,
      request: (s.request as string | null) ?? null,
      completed: (s.completed as string | null) ?? null,
      learned: (s.learned as string | null) ?? null,
    })),
    resolved: resolved.rows,
    written: written.rows,
    learned: lines,
    duplicates,
    orphans,
    stale: stale.rows.map((r) => ({ slug: r.slug as string, title: r.title as string })),
    previousEpisodes: previous.rows.map((r) => r.slug),
  }
}

export const dreamApplySchema = z.object({
  day: z.string().regex(DAY_PATTERN),
  stamp: z.string().max(60),
  episodes: z.array(z.object({
    project: z.string().max(10).nullable().optional(),
    title: z.string().min(1).max(200).optional(),
    body: z.string().min(1).max(4000),
    sessions: z.array(z.string().max(120)).max(200).default([]),
    tasks: z.array(z.string().max(40)).max(200).default([]),
  })).max(100).default([]),
  links: z.array(z.object({
    slug: z.string().max(120),
    to: z.string().max(420),
    // Any short word: withinPlan drops a link of another type, where an enum
    // here would refuse the whole night for it.
    rel: z.string().max(40).default('relates'),
    reason: z.string().max(300).optional(),
  })).max(200).default([]),
  proposals: z.array(z.object({
    op: z.enum(['promote', 'supersede', 'archive', 'contradiction']),
    slug: z.string().max(120).optional(),
    other: z.string().max(120).optional(),
    title: z.string().min(1).max(280).optional(),
    body: z.string().max(4000).optional(),
    kind: z.enum(['fact', 'lesson']).optional(),
    project: z.string().max(10).nullable().optional(),
    session: z.string().max(120).optional(),
    reason: z.string().max(500).optional(),
  })).max(200).default([]),
  journal: z.string().max(4000).optional(),
})
export type DreamApply = z.infer<typeof dreamApplySchema>

const sessionId = async (raw: string): Promise<string | null> => {
  const { rows } = await pool().query<{ id: string }>(
    `select id from sessions where id::text = $1 or external_id = $1 order by created_at limit 1`, [raw])
  return rows[0]?.id ?? null
}

const dreamLink = async (knowledgeId: string, column: string, value: string, rel: string, actor: Actor) =>
  pool().query(
    `insert into knowledge_links (knowledge_id, rel, ${column}, origin, actor_type, actor_id, actor_key_id)
     values ($1, $2, $3, 'dream', $4, $5, $6) on conflict do nothing`,
    [knowledgeId, rel, value, actor.actorType, actor.actorId, actor.keyId ?? null])

/** A promotion carries its session's taint: built from a Cairn OS session, it is Cairn OS's. */
const sessionSource = async (raw: string | undefined): Promise<{ source?: string }> => {
  if (!raw) return {}
  const { rows } = await pool().query<{ memory_source: string | null }>(
    'select memory_source from sessions where id::text = $1 or external_id = $1 order by created_at limit 1', [raw])
  return rows[0]?.memory_source ? { source: rows[0].memory_source } : {}
}

const promoteSlug = (title: string): string => {
  const slug = slugify(title)
  return /^(day|dream|month)-\d{4}-\d{2}/.test(slug) ? `lesson-${slug}` : slug
}

const cleanText = (text: string) => redactSecrets(withoutPersonalData(text)).text

/**
 * Where a day's episode lives. An entry written under that slug before 0.27
 * (098 lists any) is left as it is, and the episode goes beside it.
 */
const episodeAt = async (slug: string): Promise<{ slug: string; id: string | null }> => {
  const existing = await getKnowledge('', slug)
  if (!existing) return { slug, id: null }
  if (existing.kind === 'episode') return { slug, id: existing.id }
  const beside = await getKnowledge('', `${slug}-episode`)
  return { slug: `${slug}-episode`, id: beside?.kind === 'episode' ? beside.id : null }
}

const writeEpisode = async (actor: Actor, wanted: string, title: string, body: string, project: string | null) => {
  const { slug, id } = await episodeAt(wanted)
  if (id) {
    await updateKnowledge(actor, slug, { body, title, reason: 'dream' })
    return id
  }
  const row = await createKnowledge(actor, {
    slug, title, body, labels: [], projects: project ? [project] : [], entities: [],
  }, { kind: 'episode' })
  return row!.id
}

export const dreamApply = async (actor: Actor, input: DreamApply, now = Date.now()) => {
  if (actor.agentName !== 'maintenance') {
    throw new MemoryRefusal('forbidden', 'The dream applies under the maintenance key only (cairn setup --maintenance).')
  }
  const stampIssue = stampProblem(input.stamp, input.day, now)
  if (stampIssue) throw new MemoryRefusal('validation_failed', stampIssue)
  const plan = await pool().query<{ allowed: DreamAllowed }>(
    'select allowed from memory_dream_plans where stamp = $1 and day = $2', [input.stamp, input.day])
  if (!plan.rows[0]) throw new MemoryRefusal('validation_failed', 'This stamp was not drawn by the server.')
  const activeCount = (await pool().query<{ n: number }>(
    `select count(*)::int as n from knowledge where state = 'active' and kind <> 'episode'`)).rows[0]?.n ?? 0
  const caps = capProblems(input, activeCount)
  if (caps.length > 0) throw new MemoryRefusal('validation_failed', `Over the night's caps: ${caps.join('; ')}.`)
  // Only what the plan offered goes further. A night with nothing left is
  // refused before it is claimed, so it can be dreamed again.
  const { kept, dropped } = withinPlan(input, plan.rows[0].allowed)
  if (dropped.length > 0 && kept.episodes.length + kept.links.length + kept.proposals.length === 0) {
    throw new MemoryRefusal(
      'validation_failed',
      `Nothing valid is left of this night, so nothing was written. Not in this night's plan: ${dropped.slice(0, 10).join('; ')}` +
        `${dropped.length > 10 ? ` and ${dropped.length - 10} more` : ''}.`,
    )
  }
  // The night is claimed before anything is written, so two applies cannot
  // both pass; a failure gives it back. A partial night claims its day too:
  // what was dropped is not dreamed again.
  const claimed = await pool().query(
    'insert into memory_dreams (day, stamp, actor_id) values ($1, $2, $3) on conflict (day) do nothing',
    [input.day, input.stamp, actor.actorId])
  if (!claimed.rowCount) throw new MemoryRefusal('conflict', `${input.day} was already dreamed; a night is applied once.`)
  try {
    return await applyNight(actor, { ...input, ...kept }, dropped)
  } catch (error) {
    await pool().query('delete from memory_dreams where day = $1 and stamp = $2', [input.day, input.stamp])
    throw error
  } finally {
    await pool().query('delete from memory_dream_plans where stamp = $1', [input.stamp])
  }
}

/** `input` is the night already cut to its plan; `dropped` says what was cut. */
const applyNight = async (
  actor: Actor,
  input: Omit<DreamApply, 'links'> & { links: (DreamApply['links'][number] & { rel: DreamLinkRel })[] },
  dropped: string[],
) => {
  const skipped = dropped.map((d) => `not in this night's plan: ${d}`)
  const done = { episodes: 0, links: 0, promote: 0, supersede: 0, archive: 0, contradiction: 0 }
  const previousDay = new Date(Date.parse(`${input.day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10)

  for (const episode of input.episodes) {
    const project = episode.project ? episode.project.toUpperCase() : null
    const slug = episodeSlug(input.day, project)
    const body = clipEpisode(cleanText(episode.body))
    const title = episode.title ?? `Day ${input.day}${project ? ` · ${project}` : ''}`
    try {
      const id = await writeEpisode(actor, slug, cleanText(title), body, project)
      for (const raw of episode.sessions) {
        const sid = await sessionId(raw)
        if (sid) await dreamLink(id, 'target_session_id', sid, 'derived_from', actor)
      }
      for (const ref of episode.tasks) {
        const target = await resolveTarget(ref).catch(() => null)
        if (target && 'taskId' in target.target) await dreamLink(id, 'target_task_id', target.target.taskId, 'derived_from', actor)
      }
      const before = await episodeAt(episodeSlug(previousDay, project))
      if (before.id) await dreamLink(id, 'target_knowledge_id', before.id, 'follows', actor)
      done.episodes += 1
    } catch (error) {
      skipped.push(`episode ${slug}: ${error instanceof Error ? error.message : 'failed'}`)
    }
  }

  for (const link of input.links) {
    try {
      const result = await addLink(actor, link.slug, { rel: link.rel, to: link.to, reason: link.reason }, 'dream')
      if (result.added) done.links += 1
    } catch (error) {
      skipped.push(`link ${link.slug} → ${link.to}: ${error instanceof Error ? error.message : 'failed'}`)
    }
  }

  for (const proposal of input.proposals) {
    try {
      if (proposal.op === 'promote') {
        if (!proposal.title) throw new Error('a promotion needs its claim')
        const text = `${proposal.title}\n${proposal.body ?? ''}`
        if (detectSecret(text)) throw new Error('it carries a secret')
        if (personalDataIn(text)) throw new Error('it carries personal data')
        const row = await createKnowledge(actor, {
          // Never an episode's slug, even for a title that reads like a date.
          slug: promoteSlug(proposal.title), title: proposal.title, body: proposal.body ?? '', labels: [],
          projects: proposal.project ? [proposal.project.toUpperCase()] : [], entities: [],
        }, { kind: proposal.kind ?? 'lesson', state: 'proposed', ...(await sessionSource(proposal.session)) })
        if (proposal.session) {
          const sid = await sessionId(proposal.session)
          if (sid) await dreamLink(row!.id, 'target_session_id', sid, 'derived_from', actor)
        }
        await pool().query(
          `insert into memory_proposals (op, knowledge_id, reason, proposed_by, proposed_by_key_id) values ('promote', $1, $2, $3, $4)`,
          [row!.id, proposal.reason ?? 'learned in a session, not yet known', actor.actorId, actor.keyId ?? null])
        done.promote += 1
        continue
      }
      const subject = proposal.slug ? await getKnowledge('', proposal.slug) : null
      if (!subject || subject.state !== 'active') throw new Error(`no active entry "${proposal.slug ?? ''}"`)
      let otherId: string | null = null
      if (proposal.op === 'supersede' || proposal.op === 'contradiction') {
        const other = proposal.other ? await getKnowledge('', proposal.other) : null
        if (!other || other.state !== 'active' || other.id === subject.id) throw new Error(`no other active entry "${proposal.other ?? ''}"`)
        otherId = other.id
      }
      const inserted = await pool().query(
        `insert into memory_proposals (op, knowledge_id, other_id, reason, proposed_by, proposed_by_key_id)
         values ($1, $2, $3, $4, $5, $6) on conflict do nothing`,
        [proposal.op, subject.id, otherId, proposal.reason ?? null, actor.actorId, actor.keyId ?? null])
      if (proposal.op === 'contradiction' && otherId) {
        await dreamLink(subject.id, 'target_knowledge_id', otherId, 'contradicts', actor)
      }
      if ((inserted.rowCount ?? 0) > 0) done[proposal.op] += 1
    } catch (error) {
      skipped.push(`${proposal.op} ${proposal.slug ?? proposal.title ?? ''}: ${error instanceof Error ? error.message : 'failed'}`)
    }
  }

  const retention = await applyRetention(actor)

  const journal = [
    `Dream of ${input.day}: ${done.episodes} episode(s), ${done.links} link(s), proposals: ` +
      `${done.promote} promote, ${done.supersede} supersede, ${done.archive} archive, ${done.contradiction} contradiction.`,
    retention.expired + retention.folded + retention.reads + retention.queries > 0
      ? `Retention: ${retention.expired} proposal(s) expired, ${retention.folded} old episode(s) folded into months, ` +
        `${retention.reads} old read(s) and ${retention.queries} old search text(s) cleared.`
      : '',
    skipped.length > 0 ? `Skipped: ${skipped.length}.` : '',
    // The model's own words stand only for a night that stayed in its plan: free
    // text has no reference to check, and may come from where the dropped did.
    dropped.length > 0
      ? `Dropped as outside the night's plan: ${dropped.length}. The model's own journal was not kept.`
      : input.journal ? cleanText(input.journal) : '',
  ].filter(Boolean).join('\n\n')
  await writeEpisode(actor, `dream-${input.day}`, `Dream journal ${input.day}`, clipEpisode(journal), null)

  const summary = { ...done, skipped: skipped.length, outsidePlan: dropped.length, retention }
  await pool().query('update memory_dreams set summary = $2 where day = $1', [input.day, JSON.stringify(summary)])
  await recordActivity([{
    actor_type: actor.actorType,
    actor_id: actor.actorId,
    event: 'memory_dreamed',
    data: { day: input.day, ...summary },
  }], actor.userId, actor.host)

  return { day: input.day, applied: done, skipped, outsidePlan: dropped.length, retention }
}

/**
 * The retention defaults (C6): proposals 30 days, episodes 180 days (then one
 * line each in a month episode), search text 180 days, direct reads a year.
 * Facts, preferences and decisions stay until superseded, archived or forgotten.
 */
export const applyRetention = async (actor: Actor) => {
  const expired = await pool().query<{ knowledge_id: string; op: string }>(
    `update memory_proposals set decision = 'expired', decided_at = now(), decided_by = $1, decided_by_type = 'agent'
      where decision is null and expires_at <= now() returning knowledge_id, op`, [actor.actorId])
  for (const row of expired.rows) {
    if (row.op !== 'promote') continue
    await transaction(async (client) => {
      await client.query(`select knowledge_erase(id) from knowledge where id = $1 and state = 'proposed'`, [row.knowledge_id])
    })
  }
  const queries = await pool().query(
    `update search_events set query = '' where created_at < now() - make_interval(days => $1) and query <> ''`, [SEARCH_TEXT_DAYS])
  const reads = await pool().query(
    'delete from knowledge_reads where created_at < now() - make_interval(days => $1)', [READS_DAYS])

  const old = await pool().query<{ id: string; slug: string; body: string }>(
    `select id, slug, body from knowledge
      where kind = 'episode' and (slug ~ '^day-' or slug ~ '^dream-') and created_at < now() - make_interval(days => $1)
      order by slug limit 400`, [EPISODE_DAYS])
  const months = new Map<string, { project: string | null; lines: string[] }>()
  for (const row of old.rows) {
    const m = monthOf(row.slug)
    if (!m) continue
    const key = `month-${m.month}${m.suffix ? `-${m.suffix}` : ''}`
    const first = row.body.split('\n').find((l) => l.trim())?.trim().slice(0, 160) ?? ''
    const entry = months.get(key) ?? { project: m.suffix ? m.suffix.toUpperCase() : null, lines: [] }
    entry.lines.push(`- ${row.slug.slice(4, 14)}: ${first}`)
    months.set(key, entry)
  }
  for (const [slug, { project, lines }] of months) {
    const existing = await getKnowledge('', slug)
    const body = clipEpisode([existing?.body ?? '', ...lines].filter(Boolean).join('\n'))
    const projectExists = project
      ? ((await pool().query('select 1 from projects where key = $1', [project])).rowCount ?? 0) > 0
      : false
    await writeEpisode(actor, slug, `Month ${slug.slice(6, 13)}${project ? ` · ${project}` : ''}`, body, projectExists ? project : null)
  }
  for (const row of old.rows) {
    await transaction(async (client) => { await client.query('select knowledge_erase($1)', [row.id]) })
  }
  return {
    expired: expired.rowCount ?? 0,
    folded: old.rowCount ?? 0,
    queries: queries.rowCount ?? 0,
    reads: reads.rowCount ?? 0,
  }
}
