-- ===========================================================================
-- The memory layer's down path (0.27.0 -> 0.26.x)
--
-- 094-099 only add: columns with defaults, tables, functions and triggers.
-- 0.26 code runs on that schema unchanged, but it knows none of the new
-- columns, so it would hand every session what 0.27 keeps back: proposals,
-- archived entries, episodes, Cairn OS's entries, one person's or one
-- agent's own memory, and entries scoped only by what they are about, all as
-- plain global facts.
--
-- Run this BEFORE starting 0.26 code, in one transaction:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/memory-layer-rollback.sql
-- It parks those rows the only way 0.26 reads: superseded, by one parking
-- entry (memory-layer-parked). Nothing is deleted or rewritten. 0.26 hides
-- superseded entries from context and from default lists.
--
-- Back on 0.27, before serving:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/memory-layer-restore.sql
-- which deletes the parking entry; superseded_by is ON DELETE SET NULL, so
-- every parked row returns exactly as it was (only rows with no superseded_by
-- are parked).
--
-- The schema stays: dropping 094's tables would lose the memory itself. The
-- triggers are harmless under 0.26 (it never writes source; the link mirror
-- keeps following body edits).
-- ===========================================================================

set local lock_timeout = '3s';

do $$
declare
  v_owner  uuid;
  v_first  uuid;
  v_parked uuid;
  v_count  integer;
begin
  if exists (select 1 from knowledge where slug = 'memory-layer-parked') then
    raise notice 'already parked: run memory-layer-restore.sql first to park again';
    return;
  end if;

  create temporary table memory_layer_parking on commit drop as
    select k.id
      from knowledge k
     where k.superseded_by is null
       and (k.state <> 'active'
            or k.kind in ('episode', 'preference')
            or k.source is not null
            or (k.expires_at is not null and k.expires_at <= now())
            or exists (select 1 from knowledge_people p where p.knowledge_id = k.id)
            or exists (select 1 from knowledge_agents a where a.knowledge_id = k.id)
            -- Scoped only by what it is about: 0.26 sees no project or entity and reads it as global.
            or exists (select 1 from knowledge_links l where l.knowledge_id = k.id and l.rel = 'about'));

  select count(*), min(id::text)::uuid into v_count, v_first from memory_layer_parking;
  if v_count = 0 then
    raise notice 'nothing to park';
    return;
  end if;

  select id into v_owner from app_users order by created_at limit 1;
  insert into knowledge (owner_user_id, slug, title, body, labels, actor_type, actor_id, kind, state)
  values (v_owner, 'memory-layer-parked',
          'Parked by the memory layer rollback (not a fact)',
          'Entries 0.26 cannot scope are superseded by this one until scripts/memory-layer-restore.sql runs.',
          '{}', 'agent', 'maintenance', 'fact', 'archived')
  returning id into v_parked;

  update knowledge set superseded_by = v_parked where id in (select id from memory_layer_parking);
  -- The parking entry is hidden the same way, by one of the rows it parks.
  update knowledge set superseded_by = v_first where id = v_parked;
  raise notice 'parked % entries', v_count;
end;
$$;
