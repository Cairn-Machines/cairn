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
}

export const readLinkingHealth = async (hours: number): Promise<LinkingHealth> => {
  const [shape, dangling, written] = await Promise.all([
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
       select 'task:' || source, count(*)::int from task_mentions
        where created_at > now() - make_interval(hours => $1) group by 1`,
      [hours],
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
  }
}
