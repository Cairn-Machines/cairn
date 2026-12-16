-- Loops in the task graph (CAIRN-463): run after scripts/links-backfill.mjs.
-- Every count must be 0. The database refuses a new loop (102); this checks
-- what is there.
with recursive walk(start, id, depth, path, cyc) as (
  select t.id, t.parent_id, 1, array[t.id], false from tasks t where t.parent_id is not null
  union all
  select w.start, t.parent_id, w.depth + 1, w.path || w.id, w.id = any(w.path)
    from walk w join tasks t on t.id = w.id
   where not w.cyc and t.parent_id is not null and w.depth < 200
)
select 'parent loops' as check, count(distinct start) as n from walk where cyc or id = start
union all
select 'dependency loops', count(*) from (
  with recursive w(origin, id, path, cyc) as (
    select d.blocked_id, d.blocking_id, array[d.blocked_id], false from task_deps d
    union all
    select w.origin, d.blocking_id, w.path || w.id, w.id = any(w.path)
      from w join task_deps d on d.blocked_id = w.id where not w.cyc
  )
  select distinct origin from w where cyc or id = origin
) x
union all
select 'own parent', count(*) from tasks where parent_id = id;
