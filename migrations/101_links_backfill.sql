-- ===========================================================================
-- 101: what is already written, through 100's rules (CAIRN-463)
--
-- links_backfill() re-runs every text rule over everything already written and
-- says, per rule, how many links there were before and after. It is the same
-- functions the triggers call, so the backfill and the triggers cannot
-- disagree, and it is idempotent: each rule replaces what that rule made from
-- the same text, so a second run changes nothing. Rerun it any time with
-- `node scripts/links-backfill.mjs` (--dry-run rolls back and only counts).
-- ===========================================================================

set local lock_timeout = '3s';

alter table knowledge_links validate constraint knowledge_links_origin_check;
alter table task_mentions validate constraint task_mentions_source_check;
alter table task_mentions validate constraint task_mentions_source_row;
alter table subject_mentions validate constraint subject_mentions_source_check;
alter table subject_mentions validate constraint subject_mentions_source_row;

create or replace function links_backfill()
returns table (source text, rule text, before bigint, after bigint)
language plpgsql
set search_path = public
as $$
declare
  v_before jsonb;
begin
  select coalesce(jsonb_object_agg(x.k, x.n), '{}'::jsonb) into v_before from (
    select 'knowledge_links:' || coalesce(l.rule, l.origin) as k, count(*) as n from knowledge_links l group by 1
    union all
    select 'task_mentions:' || m.source, count(*) from task_mentions m group by 1
  ) x;

  perform knowledge_links_sync(k.id) from knowledge k;
  perform knowledge_mentions_sync(t.id)
     from tasks t
    where t.description like '%[[%' or t.resolution like '%[[%'
       or exists (select 1 from task_notes n where n.task_id = t.id and n.note like '%[[%')
       or exists (select 1 from task_comments c where c.task_id = t.id and c.content like '%[[%');
  perform task_mentions_refresh('title', t.id, null, null, t.title, t.created_at)
     from tasks t
    where t.title ~ '[A-Z][A-Z0-9]{1,9}-[0-9]';

  return query
    with now_counts as (
      select 'knowledge_links:' || coalesce(l.rule, l.origin) as k, count(*) as n from knowledge_links l group by 1
      union all
      select 'task_mentions:' || m.source, count(*) from task_mentions m group by 1
    ),
    keys as (select k from now_counts union select jsonb_object_keys(v_before))
    select split_part(keys.k, ':', 1), split_part(keys.k, ':', 2),
           coalesce((v_before ->> keys.k)::bigint, 0), coalesce(c.n, 0)
      from keys left join now_counts c on c.k = keys.k
     order by 1, 2;
end;
$$;

revoke all on function links_backfill() from public;

do $$
declare
  r record;
begin
  for r in select * from links_backfill() loop
    if r.before <> r.after then
      raise notice '101: % % % -> %', r.source, r.rule, r.before, r.after;
    end if;
  end loop;
end;
$$;
