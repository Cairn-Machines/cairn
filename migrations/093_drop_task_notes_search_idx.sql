-- ===========================================================================
-- 093: drop 001's expression index on task_notes (CAIRN-461)
--
-- 092 moved search onto task_notes.search_vector, so the GIN index on
-- to_tsvector('english', coalesce(note, '')) has no reader and still costs every
-- note insert. Its own file, because DROP INDEX needs ACCESS EXCLUSIVE on the
-- table: inside 092 it would wait for that lock while holding every note row lock
-- from the backfill. The lock_timeout makes it fail and retry on the next start
-- rather than queue behind a long transaction and stall note writes behind itself.
--
-- Rollback: create index task_notes_search_idx on task_notes
--   using gin (to_tsvector('english'::regconfig, coalesce(note, '')));
-- ===========================================================================

set local lock_timeout = '5s';

drop index if exists task_notes_search_idx;
