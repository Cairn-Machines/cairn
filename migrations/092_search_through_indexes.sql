-- ===========================================================================
-- 092: search reads the notes through an index, and ranks only what matched
-- (CAIRN-461), step 2 of 2
--
-- `cairn check` runs search_all before every task, so it is the tracker's main
-- load. Measured on the Lab instance (cairn_lab, 2026-12-09): one search_all
-- call took 8.7 s and wrote 37 MB to disk, one search_tasks call 1.3 s and 9 MB,
-- and since the cluster started cairn_lab had written 13,528 temporary files,
-- 203 GB. Two causes.
--
-- 1. NOTES HAD NO STORED VECTOR. note_rows computed
--    to_tsvector('english', n.note) for every note on every call. 001's GIN
--    expression index covers that expression, but it sat in the SELECT list of
--    a CTE, so nothing ever asked the index a question, and ranking needs the
--    vector itself, which only a stored one gives cheaply. 091 added it; this
--    file fills it (below) and reads it.
--
-- 2. THE CANDIDATES WERE MATERIALISED BEFORE ANY FILTER RAN. search_all unioned
--    every row of every arm, display columns and all, into one CTE read twice
--    (precise and wide), and only then applied vec @@ query. Each row carried a
--    120-character title, a project key and a timestamp through a sort, which is
--    what spilled past work_mem (8 MB). search_tasks did the same with
--    `visible`, which carries every task's whole description.
--
--    Now every arm first asks its own GIN index for the rows matching the OR
--    query (the test both arms need: a row that clears the precise threshold or
--    the wide arm always matches it), carrying only (kind, id, rank).
--    The two heads are cut from that narrow set, with the same limits as before,
--    and only the survivors, a few dozen, are joined back for their display
--    columns by primary key. The sorts are top-N heapsorts over tuples of a few
--    bytes, so none of them can reach disk.
--
-- WHAT IS NOT CHANGED. The result: same rows, same ranks (the vector, the
-- 1|32 normalisation, the thresholds and the limits are the installed ones),
-- same order. Ties in rank are now broken by id, so an answer is repeatable.
--
-- ONE TRANSACTION. The backfill, the function switch and the drop of 001's
-- now-unread expression index (an index nothing reads still costs every insert)
-- commit together: before the commit the old functions run on the old index,
-- after it the new ones on a complete column. The backfill takes row locks only
-- (notes are append-only in practice), never a table lock until the final DROP
-- INDEX, an instant catalogue change at the end. Interrupted, it rolls back and
-- the next start runs it again.
--
-- Written as full replacements, not as 055's anchored edits: the structure of
-- both functions changes, so there is no anchor to edit. To keep 055's rule that
-- a migration must not silently revert what earlier ones installed, the
-- installed definitions are checked first for every behaviour this must carry.
--
-- Rollback: restore the bodies from 056 and 073 (as transformed by 055 and 064).
-- ===========================================================================

do $migration$
declare
  installed text;
begin
  select pg_get_functiondef(p.oid) into installed
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_all';
  if installed is null then
    raise exception 'search_all is not installed';
  end if;
  if installed like '%092: indexed%' then
    raise notice 'search_all already filters through the indexes; nothing to do';
  elsif installed not like '%055: both arms run%'
     or installed not like '%1|32%'
     or installed not like '%073: Lab subjects%'
     or installed not like '%join project_entities ep on ep.entity_id = ke.entity_id%'
     or installed not like '%case when hits.status = ''superseded'' then 0.4 else 1 end%'
     or installed like '%owner_user_id = p_owner%' then
    raise exception 'search_all: the installed definition is not the one 092 replaces (055, 064, 073 expected)';
  end if;

  select pg_get_functiondef(p.oid) into installed
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_tasks';
  if installed is null then
    raise exception 'search_tasks is not installed';
  end if;
  if installed not like '%092: indexed%'
     and (installed not like '%056: both arms run%' or installed like '%owner_user_id = p_owner%') then
    raise exception 'search_tasks: the installed definition is not the one 092 replaces (056 expected)';
  end if;
end
$migration$;

-- Rows that predate 091's trigger. Row locks only, and the tasks' updated_at is
-- not stamped: 091 taught touch_task_from_note to ignore a change of the vector alone.
update task_notes
   set search_vector = to_tsvector('english'::regconfig, coalesce(note, ''))
 where search_vector is null;

-- A note written across 091/092, or loaded with triggers off, would be invisible
-- to the new functions. Refuse to switch over while any note has no vector.
do $migration$
begin
  if exists (select 1 from task_notes where search_vector is null) then
    raise exception '092: task_notes rows still have no search_vector; refusing to switch search over';
  end if;
end
$migration$;


create or replace function search_all(
  p_owner uuid,
  p_query text,
  p_terms text[] default null,
  p_project text default null,
  p_kinds text[] default null,
  p_limit int default 20,
  p_min_precise int default 3
) returns table (
  kind text, id uuid, ref text, title text, subtitle text, project_key text,
  status text, type text, answered boolean, updated_at timestamptz,
  body_bytes int, rank real, widened boolean
)
language sql stable security definer set search_path = public
as $function$
  with
  -- 092: indexed. Every arm filters through its own GIN index first and carries
  -- only (kind, id, rank); the display columns are fetched for the
  -- rows that survive the limits.
  --
  -- 055: both arms run and the precise one asks for N of M terms.
  terms as (
    -- The distinctive terms as the text-search configuration will actually
    -- see them, built once rather than once per candidate row. Stopwords
    -- (does, their, than...) make an empty tsquery that no row can match, so
    -- they must not count towards the threshold.
    select plainto_tsquery('english', term) as tq
      from unnest(coalesce(p_terms, '{}'::text[])) as term
     where numnode(plainto_tsquery('english', term)) > 0
  ),

  q as (
    select
      websearch_to_tsquery('english', p_query) as precise,
      -- nullif, because `q.wide is null` is the test for "there is no OR
      -- query to widen to", and a query whose every distinctive term is an
      -- English stopword produces an EMPTY tsquery rather than a null one.
      nullif(case
        when p_terms is not null and cardinality(p_terms) >= 2
        then websearch_to_tsquery('english', array_to_string(p_terms, ' OR '))
      end, ''::tsquery) as wide,
      -- N of M. Half the live terms, and never fewer than two.
      greatest(2, ceil((select count(*) from terms) / 2.0))::int as threshold
  ),
  -- The one query every arm asks its index. A row in the precise head matches
  -- the wide query (and carries enough terms), a row in the wide tail matches
  -- it, and with no wide query the precise one is the whole test: nothing that
  -- qualifies for either arm is missed by this filter.
  m as (
    select coalesce(q.wide, q.precise) as tq from q
  ),
  want as (
    select p_kinds is null as all_kinds, coalesce(p_kinds, '{}'::text[]) as kinds
  ),

  task_hits as (
    select 'task'::text as kind, t.id,
           ts_rank(t.search_vector, (select tq from m), 1|32) as rank
    from tasks t
    join projects p on p.id = t.project_id
    cross join want w
    where t.search_vector @@ (select tq from m)
      and (p_project is null or p.key = upper(p_project))
      and (w.all_kinds or 'task' = any (w.kinds))
  ),

  note_hits as (
    select 'note'::text as kind, n.id,
           ts_rank(n.search_vector, (select tq from m), 1|32) as rank
    from task_notes n
    join tasks t    on t.id = n.task_id
    join projects p on p.id = t.project_id
    cross join want w
    where n.search_vector @@ (select tq from m)
      and (p_project is null or p.key = upper(p_project))
      and (w.all_kinds or 'note' = any (w.kinds))
  ),

  knowledge_hits as (
    select 'knowledge'::text as kind, k.id,
           ts_rank(k.search_vector, (select tq from m), 1|32) as rank
    from knowledge k
    cross join want w
    where k.search_vector @@ (select tq from m)
      and (w.all_kinds or 'knowledge' = any (w.kinds))
      -- Scope (038): a fact with no project and no entity is true everywhere; a
      -- fact scoped to an entity appears when the named project belongs to it.
      and (
        p_project is null
        or not exists (select 1 from knowledge_projects kp where kp.knowledge_id = k.id)
           and not exists (select 1 from knowledge_entities ke where ke.knowledge_id = k.id)
        or exists (
          select 1 from knowledge_projects kp
          join projects pr on pr.id = kp.project_id
          where kp.knowledge_id = k.id and pr.key = upper(p_project)
        )
        or exists (
          select 1 from knowledge_entities ke
          join project_entities ep on ep.entity_id = ke.entity_id
          join projects pr on pr.id = ep.project_id
          where ke.knowledge_id = k.id and pr.key = upper(p_project)
        )
      )
  ),

  session_hits as (
    select 'session'::text as kind, s.id,
           ts_rank(s.search_vector, (select tq from m), 1|32) as rank
    from sessions s
    left join projects p on p.id = s.project_id
    cross join want w
    where s.search_vector @@ (select tq from m)
      and (p_project is null or p.key = upper(p_project))
      and (w.all_kinds or 'session' = any (w.kinds))
  ),

  -- 073: Lab subjects. Nothing while the Lab is off.
  subject_hits as (
    select 'subject'::text as kind, s.id,
           ts_rank(s.search_vector, (select tq from m), 1|32) as rank
    from subjects s
    join lab_stages st on st.id = s.stage_id
    left join projects sp on sp.id = s.project_id
    cross join want w
    where s.search_vector @@ (select tq from m)
      and exists (select 1 from lab_settings ls where ls.enabled)
      and (p_project is null or sp.key = upper(p_project))
      and (w.all_kinds or 'subject' = any (w.kinds))
  ),

  scored as materialized (
    select * from task_hits      union all
    select * from note_hits      union all
    select * from knowledge_hits union all
    select * from session_hits   union all
    select * from subject_hits
  ),

  precise as (
    -- At least half of the distinctive terms, counted per row (055). A head,
    -- not a block: p_min_precise is the size of the confident head.
    --
    -- Coverage costs one test per term per row, so it is not computed for every
    -- match: the rows are sorted by rank in a subquery that OFFSET 0 keeps from
    -- being flattened, the test sits above it, and the sort order carries
    -- through, so the test runs lazily in rank order and the limit stops it as
    -- soon as the head is full.
    select o.kind, o.id, o.rank, false as widened
    from (
      select s.kind, s.id, s.rank
      from scored s
      order by s.rank desc, s.id
      offset 0
    ) o
    where (select q.wide is null from q)
       or (select count(*) from terms x
            where (case o.kind
                     when 'task'      then (select t.search_vector from tasks t where t.id = o.id)
                     when 'note'      then (select n.search_vector from task_notes n where n.id = o.id)
                     when 'knowledge' then (select k.search_vector from knowledge k where k.id = o.id)
                     when 'session'   then (select s.search_vector from sessions s where s.id = o.id)
                     else                  (select j.search_vector from subjects j where j.id = o.id)
                   end) @@ x.tq) >= (select threshold from q)
    order by o.rank desc, o.id
    limit (select case when q.wide is null then p_limit
                       else least(p_limit, greatest(p_min_precise, 1)) end from q)
  ),

  wide as (
    select s.kind, s.id, s.rank, true as widened
    from scored s
    where (select q.wide is not null from q)
      and s.id not in (select precise.id from precise)
    order by s.rank desc, s.id
    limit p_limit * 2
  ),

  picked as (
    select * from precise union all select * from wide
  ),

  -- The display columns, for the rows that survived, by primary key.
  detail as (
    select 'task'::text as kind, t.id,
           p.key || '-' || t.number as ref,
           t.title,
           nullif(concat_ws(' · ', t.priority, nullif(array_to_string(t.labels, ', '), '')), '') as subtitle,
           p.key as project_key, t.status, t.type,
           t.has_resolution as answered, t.updated_at,
           (coalesce(length(t.description), 0) + coalesce(length(t.resolution), 0))::int as body_bytes
    from tasks t
    join projects p on p.id = t.project_id
    where t.id in (select pk.id from picked pk where pk.kind = 'task')

    union all
    select 'note'::text, n.id,
           p.key || '-' || t.number,
           left(regexp_replace(n.note, '\s+', ' ', 'g'), 120),
           n.kind,
           p.key, t.status, t.type,
           (n.kind in ('finding', 'decision')),
           n.created_at,
           coalesce(length(n.note), 0)::int
    from task_notes n
    join tasks t    on t.id = n.task_id
    join projects p on p.id = t.project_id
    where n.id in (select pk.id from picked pk where pk.kind = 'note')

    union all
    select 'knowledge'::text, k.id,
           k.slug,
           k.title,
           nullif(array_to_string(k.labels, ', '), ''),
           -- Projects are narrower, so they win; entities only when there are none.
           coalesce(
             (select string_agg(pr.key, ',' order by pr.key)
                from knowledge_projects kp
                join projects pr on pr.id = kp.project_id
               where kp.knowledge_id = k.id),
             (select string_agg(e.key, ',' order by e.key)
                from knowledge_entities ke
                join entities e on e.id = ke.entity_id
               where ke.knowledge_id = k.id)
           ),
           case when k.superseded_by is not null then 'superseded' else 'current' end,
           'knowledge'::text,
           (k.verified_at is not null),
           k.updated_at,
           coalesce(length(k.body), 0)::int
    from knowledge k
    where k.id in (select pk.id from picked pk where pk.kind = 'knowledge')

    union all
    select 'session'::text, s.id,
           to_char(coalesce(s.ended_at, s.created_at), 'YYYY-MM-DD'),
           coalesce(s.request, s.completed, '(session)'),
           nullif(concat_ws(' · ', s.platform_source, s.cwd), ''),
           p.key,
           s.platform_source,
           'session'::text,
           (s.next_steps is not null),
           coalesce(s.ended_at, s.created_at),
           (coalesce(length(s.learned), 0) + coalesce(length(s.completed), 0)
            + coalesce(length(s.next_steps), 0))::int
    from sessions s
    left join projects p on p.id = s.project_id
    where s.id in (select pk.id from picked pk where pk.kind = 'session')

    union all
    select 'subject'::text, s.id,
           'LAB-' || s.number,
           s.title,
           nullif(left(regexp_replace(coalesce(s.conclusion, ''), '\s+', ' ', 'g'), 120), ''),
           sp.key,
           st.name,
           'subject'::text,
           (s.conclusion is not null),
           s.updated_at,
           (coalesce(length(s.body), 0) + coalesce(length(s.conclusion), 0))::int
    from subjects s
    join lab_stages st on st.id = s.stage_id
    left join projects sp on sp.id = s.project_id
    where s.id in (select pk.id from picked pk where pk.kind = 'subject')
  )

  select hits.kind, hits.id, hits.ref, hits.title, hits.subtitle, hits.project_key,
         hits.status, hits.type, hits.answered, hits.updated_at, hits.body_bytes,
         hits.rank, hits.widened
  from (
    select d.kind, d.id, d.ref, d.title, d.subtitle, d.project_key, d.status,
           d.type, d.answered, d.updated_at, d.body_bytes, pk.rank, pk.widened
    from picked pk
    join detail d on d.kind = pk.kind and d.id = pk.id
  ) hits
  order by
    hits.widened asc,
    -- A correction beats the claim it corrects (033): a demotion, not a sink.
    (hits.rank * case when hits.status = 'superseded' then 0.4 else 1 end)::real desc,
    hits.answered desc,
    case hits.kind when 'task' then 0 when 'knowledge' then 1
                   when 'note' then 2 else 3 end,
    hits.updated_at desc,
    hits.id
  limit p_limit;
$function$;

comment on function search_all(uuid, text, text[], text, text[], int, int) is
  'Prior-work retrieval over tasks, notes, knowledge, sessions and Lab subjects (073; only while '
  'the Lab is on). Both arms always run and are merged: the precise arm returns rows carrying at '
  'least half the distinctive terms, the wide arm everything matching any of them, and a row '
  'found by both appears once, in the precise head. p_min_precise caps how many precise rows '
  'lead the answer. 092: every arm filters through its GIN index and ranks only what matched; '
  'display columns are fetched for the survivors.';

create or replace function search_tasks(
  p_owner uuid,
  p_query text,
  p_terms text[] default null,
  p_project text default null,
  p_type text default null,
  p_status text default null,
  p_limit int default 20,
  p_min_precise int default 3
) returns table (
  id uuid, number int, title text, type text, status text, priority text,
  resolution text, resolution_kind text, description text, claimed_by text,
  updated_at timestamptz, external_ref text, project_key text,
  rank real, coverage int, widened boolean
)
language sql stable security definer set search_path = public
as $function$
  with
  -- 092: indexed. The filter runs through tasks_search_idx and only
  -- (id, rank, coverage) travel until the limits are applied; the rows, with
  -- their descriptions, are fetched for the survivors.
  --
  -- 056: both arms run and the precise one asks for N of M terms.
  terms as (
    select plainto_tsquery('english', term) as tq
      from unnest(coalesce(p_terms, '{}'::text[])) as term
     where numnode(plainto_tsquery('english', term)) > 0
  ),

  q as (
    select
      websearch_to_tsquery('english', p_query) as precise,
      nullif(case
        when p_terms is not null and cardinality(p_terms) >= 2
        then websearch_to_tsquery('english', array_to_string(p_terms, ' OR '))
      end, ''::tsquery) as wide,
      greatest(2, ceil((select count(*) from terms) / 2.0))::int as threshold
  ),
  m as (
    select coalesce(q.wide, q.precise) as tq from q
  ),
  scored as materialized (
    select t.id,
           ts_rank(t.search_vector, (select tq from m)) as rank
    from tasks t
    join projects p on p.id = t.project_id
    where t.search_vector @@ (select tq from m)
      and (p_project is null or p.key = upper(p_project))
      and (p_type    is null or t.type   = p_type)
      and (p_status  is null or t.status = p_status)
  ),
  precise as (
    -- Coverage is tested lazily in rank order (see search_all).
    select o.id, o.rank, false as widened
    from (
      select s.id, s.rank from scored s order by s.rank desc, s.id offset 0
    ) o
    where (select q.wide is null from q)
       or (select count(*) from terms x
            where (select t.search_vector from tasks t where t.id = o.id) @@ x.tq) >= (select threshold from q)
    order by o.rank desc, o.id
    limit (select case when q.wide is null then p_limit
                       else least(p_limit, greatest(p_min_precise, 1)) end from q)
  ),
  wide as (
    select s.id, s.rank, true as widened
    from scored s
    where (select q.wide is not null from q)
      and s.id not in (select precise.id from precise)
    order by s.rank desc, s.id
    limit p_limit * 2
  ),
  hits as (select * from precise union all select * from wide)
  select t.id, t.number, t.title, t.type, t.status, t.priority,
         t.resolution, t.resolution_kind, t.description, t.claimed_by,
         t.updated_at, t.external_ref, p.key,
         h.rank,
         -- Counted, not assumed: returned to the caller and used to break ties.
         (select count(*)::int from terms x where t.search_vector @@ x.tq) as coverage,
         h.widened
  from hits h
  join tasks t on t.id = h.id
  join projects p on p.id = t.project_id
  order by
    h.widened asc,                       -- precise beats widened
    h.rank desc,                         -- relevance, measured to be the best signal
    coverage desc,                       -- coverage only breaks ties
    (t.resolution is not null) desc,
    t.updated_at desc,
    t.id
  limit p_limit;
$function$;

