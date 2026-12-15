-- ===========================================================================
-- Undo scripts/memory-layer-rollback.sql, back on 0.27:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/memory-layer-restore.sql
-- Deleting the parking entry sets every parked row's superseded_by back to
-- null (ON DELETE SET NULL), which is what each had before it was parked.
-- ===========================================================================

set local lock_timeout = '3s';

delete from knowledge_revisions where knowledge_id in (select id from knowledge where slug = 'memory-layer-parked');
delete from knowledge where slug = 'memory-layer-parked';
