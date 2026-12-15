-- ===========================================================================
-- 099: validate 098's check, and backfill the link mirror (096)
--
-- Their own transaction: validating takes SHARE UPDATE EXCLUSIVE, and the
-- backfill writes only knowledge_links (no knowledge row is touched and no
-- updated_at moves), so writes to knowledge go on while it runs.
-- ===========================================================================

set local lock_timeout = '3s';

alter table api_keys validate constraint api_keys_memory_source_check;

select knowledge_links_sync(id) from knowledge;
