import { pool } from '@/lib/db/client'
import { linkSource } from '@/lib/link-sources'

/**
 * Is Croft still linking well (CAIRN-463): how much of the memory is joined to
 * nothing, how many references point at nothing, and what each source of
 * links wrote over the window. The map shows the picture; this is the figure
 * that says whether it is getting better or worse.
 *
 * A link kept from the text is written again when the text changes, so
 * "written" over a window counts links (re)written, not only new ones.
 */
export type LinkingHealth = {
  entries: number
  /** Joined to nothing at all: no link either way, no task or session it was learned on. */
  loose: number
  /** Joined to no other entry, whatever tasks it names: what the dream works through. */
  noEntry: number
  /** `[[slug]]` references in current entries that name no entry. */
  dangling: number
  /** Of those, read as their one sure nearest name (rule wiki-guess). */
  guessed: number
  written: { id: string; label: string; count: number }[]
  perDay: number
  /** Tasks, and of them those joined to nothing: no parent, child, dependency, follow-up, entry, session or mention from a non-hub task. */
  tasks: number
  tasksLoose: number
}

/**
 * A task whose text names more than this many tasks is a hub (a supervisor
 * log, a sweep): its mentions join nothing. The Around view and the map use
 * the same number.
 */
export const MENTION_HUB = 30

export const readLinkingHealth = async (hours: number): Promise<LinkingHealth> => {
  const [shape, dangling, written, tasks] = await Promise.all([
    pool().query<{ entries: number; loose: number; no_entry: number; guessed: number }>(
      `with live as (
         select k.id, k.source_task_id, k.source_session_id from knowledge k
          where k.state = 'active' and k.superseded_by is null
       ),
       to_entry as (
         select l.knowledge_id as id from knowledge_links l join live t on t.id = l.target_knowledge_id
         union
         select l.target_knowledge_id from knowledge_links l join live f on f.id = l.knowledge_id
          where l.target_knowledge_id is not null
       )
       select count(*)::int as entries,
              count(*) filter (
                where k.source_task_id is null and k.source_session_id is null
                  and not exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.target_knowledge_id is null)
                  and not exists (select 1 from to_entry e where e.id = k.id)
              )::int as loose,
              count(*) filter (where not exists (select 1 from to_entry e where e.id = k.id))::int as no_entry,
              (select count(*) from knowledge_links l join live f on f.id = l.knowledge_id where l.rule = 'wiki-guess')::int as guessed
         from live k`,
    ),
    pool().query<{ n: number }>(
      `select count(*)::int as n
         from knowledge k cross join lateral knowledge_body_slugs(k.body) s(slug)
        where k.state = 'active' and k.superseded_by is null and k.body like '%[[%'
          and s.slug <> k.slug
          and not exists (select 1 from knowledge x where x.slug = s.slug)`,
    ),
    pool().query<{ id: string; n: number }>(
      `select coalesce(rule, origin) as id, count(*)::int as n from knowledge_links
        where created_at > now() - make_interval(hours => $1) group by 1
       union all
       -- A mention's created_at is the date of its text; written_at is when it was written (102).
       select 'task:' || source, count(*)::int from task_mentions
        where written_at > now() - make_interval(hours => $1) group by 1
       union all
       select rule, count(*)::int from task_links
        where created_at > now() - make_interval(hours => $1) group by 1
       union all
       select rule, count(*)::int from task_deps
        where rule is not null and created_at > now() - make_interval(hours => $1) group by 1
       union all
       select rule, count(*)::int from session_mentions
        where written_at > now() - make_interval(hours => $1) group by 1`,
      [hours],
    ),
    pool().query<{ tasks: number; loose: number }>(
      `with hubs as (
         select source_task_id from task_mentions group by 1 having count(distinct target_task_id) > $1
       ),
       joined as (
         select id from tasks where parent_id is not null
         union select parent_id from tasks where parent_id is not null
         union select blocked_id from task_deps union select blocking_id from task_deps
         union select task_id from task_links union select target_task_id from task_links
         union select target_task_id from knowledge_links where target_task_id is not null
         union select source_task_id from knowledge where source_task_id is not null
         union select source_task_id from task_mentions where source_task_id not in (select source_task_id from hubs)
         union select target_task_id from task_mentions where source_task_id not in (select source_task_id from hubs)
         union select task_id from session_mentions
       )
       select count(*)::int as tasks, count(*) filter (where t.id not in (select id from joined))::int as loose
         from tasks t`,
      [MENTION_HUB],
    ),
  ])
  const row = shape.rows[0] ?? { entries: 0, loose: 0, no_entry: 0, guessed: 0 }
  const counts = written.rows
    .map((r) => ({ id: r.id, label: linkSource(r.id).label, count: r.n }))
    .sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1))
  const total = counts.reduce((t, c) => t + c.count, 0)
  return {
    entries: row.entries,
    loose: row.loose,
    noEntry: row.no_entry,
    dangling: dangling.rows[0]?.n ?? 0,
    guessed: row.guessed,
    written: counts,
    perDay: Math.round((total / Math.max(1, hours / 24)) * 10) / 10,
    tasks: tasks.rows[0]?.tasks ?? 0,
    tasksLoose: tasks.rows[0]?.loose ?? 0,
  }
}
