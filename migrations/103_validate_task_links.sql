-- ===========================================================================
-- 103: 102's mention constraints checked over what is already there
-- (CAIRN-463). Nothing is backfilled here: that is a separate step after the
-- deploy, `node scripts/links-backfill.mjs --dry-run` first.
-- ===========================================================================

set local lock_timeout = '3s';

alter table task_mentions validate constraint task_mentions_source_check;
alter table task_mentions validate constraint task_mentions_source_row;
alter table subject_mentions validate constraint subject_mentions_source_check;
alter table subject_mentions validate constraint subject_mentions_source_row;
