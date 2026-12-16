-- ===========================================================================
-- 103: what is already written, through 102's rules (CAIRN-463)
--
-- task_links_backfill() is idempotent: a parent it set is the parent the
-- rule would set again, a follows or dependency row is kept once, and the
-- mention rules replace what they made from the same text. Rerun it with
-- `node scripts/links-backfill.mjs` (--dry-run rolls back and only counts).
-- ===========================================================================

set local lock_timeout = '3s';

alter table task_mentions validate constraint task_mentions_source_check;
alter table task_mentions validate constraint task_mentions_source_row;
alter table subject_mentions validate constraint subject_mentions_source_check;
alter table subject_mentions validate constraint subject_mentions_source_row;

do $$
declare
  r record;
begin
  for r in select * from task_links_backfill() loop
    if r.before <> r.after then
      raise notice '103: % % % -> %', r.source, r.rule, r.before, r.after;
    end if;
  end loop;
end;
$$;
