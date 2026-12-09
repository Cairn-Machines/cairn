-- ===========================================================================
-- 091: a stored search vector for task notes (CAIRN-461), step 1 of 2
--
-- search_all computed to_tsvector('english', n.note) for every note on every
-- call (see 092). A stored vector fixes that, and a GENERATED ... STORED column
-- is the obvious way to get one, but it rewrites task_notes under ACCESS
-- EXCLUSIVE, which at any size stalls every reader and writer of the notes
-- (and one deployment mode runs migrations on start, with traffic arriving).
--
-- So: a plain nullable column (a catalogue change, no rewrite), a trigger that
-- keeps it equal to to_tsvector('english'::regconfig, coalesce(note, '')) on
-- every insert and every update of note, and a GIN index built while the
-- column is still empty, so the build only has to read the heap. 092 fills the
-- existing rows and switches the search functions over in ONE transaction, so
-- a search never sees a half-filled column. The runner wraps each file in its
-- own transaction (scripts/migrate.mjs), which is why this is two files: the
-- ALTER's lock must not be held through the backfill.
--
-- This file does hold ACCESS EXCLUSIVE on task_notes until it commits, through the
-- index build too: the build only reads the heap of an all-null column, so it is
-- brief (about 0.2 s at 400,000 notes) but not instantaneous, and note reads and
-- writes wait for it.
--
-- The lock_timeout makes the migration fail, and be retried on the next start,
-- rather than queue behind a long transaction and stall every note write
-- behind itself.
--
-- Rollback: drop trigger task_notes_search_vector_trg on task_notes;
-- drop function task_notes_set_search_vector(); drop index
-- task_notes_search_vector_idx; alter table task_notes drop column
-- search_vector. (After 092, restore the 056/073 function bodies first.)
-- ===========================================================================

set local lock_timeout = '10s';

alter table task_notes add column if not exists search_vector tsvector;

create or replace function task_notes_set_search_vector() returns trigger
language plpgsql as $$
begin
  new.search_vector := to_tsvector('english'::regconfig, coalesce(new.note, ''));
  return new;
end
$$;

drop trigger if exists task_notes_search_vector_trg on task_notes;
create trigger task_notes_search_vector_trg
  before insert or update of note on task_notes
  for each row execute function task_notes_set_search_vector();

-- 092 fills the column with an UPDATE, and touch_task_from_note fires on every
-- update of a note and stamps the task as just-edited (CONTRIBUTING: "a backfill
-- must not advertise itself as user activity"). Disabling the trigger would take
-- a SHARE ROW EXCLUSIVE lock and stop note inserts for the whole backfill, so
-- the trigger learns instead that a change to the vector alone is not an edit.
create or replace function touch_task_from_note() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and (to_jsonb(new) - 'search_vector') = (to_jsonb(old) - 'search_vector') then
    return null;
  end if;
  update tasks set updated_at = now()
   where id = coalesce(new.task_id, old.task_id);
  return null;
end $$;

create index if not exists task_notes_search_vector_idx on task_notes using gin (search_vector);
