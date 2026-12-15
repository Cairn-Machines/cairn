-- ===========================================================================
-- 095: validate what 094 added NOT VALID
--
-- Its own file, so its own transaction: validating takes SHARE UPDATE
-- EXCLUSIVE, which lets reads and writes through, where 094's ADD CONSTRAINT
-- took ACCESS EXCLUSIVE. Validating a valid constraint is a no-op, so this can
-- run again.
-- ===========================================================================

-- Fail fast rather than queue behind a long read with every later query queued
-- behind this one: on a timeout the migration rolls back; run it again.
set local lock_timeout = '3s';

alter table knowledge validate constraint knowledge_kind_check;
alter table knowledge validate constraint knowledge_state_check;
alter table knowledge validate constraint knowledge_source_shape;
alter table entities validate constraint entities_kind_check;
alter table entities validate constraint entities_ref_shape;
alter table task_activity_events validate constraint task_activity_events_event_check;
