-- ===========================================================================
-- 105: validate what 104 added NOT VALID (COS-2417)
--
-- Its own transaction: validating takes SHARE UPDATE EXCLUSIVE, which lets
-- reads and writes through. Nothing is backfilled here: the joins of sessions
-- already recorded are `node scripts/anchors-backfill.mjs --dry-run` first.
-- ===========================================================================

set local lock_timeout = '3s';

alter table entities validate constraint entities_kind_check;
alter table entities validate constraint entities_alias_shape;
alter table sessions validate constraint sessions_schedule_key_shape;
alter table task_activity_events validate constraint task_activity_events_event_check;
