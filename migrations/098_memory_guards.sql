-- ===========================================================================
-- 098: the memory layer's guards (0.27.0 security review)
--
-- * api_keys.memory_source: 'cairn-os' marks a Cairn OS key. Set at minting
--   for runtimes named cairn or cairn-<x> (approved by an administrator, see
--   connect.ts), and settable by an administrator for any other key. The
--   source of a knowledge write comes from here, never from the request.
-- * knowledge.source is fixed once set: a trigger refuses any change to a
--   non-null source, so no key can clear 'cairn-os' to get an entry injected.
-- * knowledge.author_key_id, last_writer_user_id, last_writer_key_id: "your
--   own" is matched on the key id and the user id, never the display label;
--   a person's preference is injected only while that person wrote it last.
-- * sessions.memory_source: the dream leaves Cairn OS's sessions out.
-- * memory_proposals.proposed_by_key_id / decided_by_key_id.
-- * memory_dream_plans: the stamp a plan hands out is a random token kept
--   here with what the plan allowed; apply accepts nothing else.
-- * memory_settings.erasure_salt: the erasure log's marks are keyed hashes.
-- * knowledge_links.actor_key_id: a link is removed by the key that added it.
-- * Rows Cairn OS's existing keys wrote before this are marked as such
--   (knowledge.source, sessions.memory_source), by the agent name recorded
--   on them; the counts and the key names that match are raised as notices.
-- * The new functions lose PUBLIC execute, as in 016 and 048.
--
-- api_keys comes last: every authenticated request reads it, so its ACCESS
-- EXCLUSIVE lock is taken when everything else is already done and held for
-- the shortest time this transaction allows.
-- ===========================================================================

set local lock_timeout = '3s';

alter table sessions add column if not exists memory_source text;

alter table knowledge
  add column if not exists author_key_id uuid,
  add column if not exists last_writer_user_id uuid,
  add column if not exists last_writer_key_id uuid;

alter table knowledge_links add column if not exists actor_key_id uuid;

alter table memory_proposals
  add column if not exists proposed_by_key_id uuid,
  add column if not exists decided_by_key_id uuid;

create or replace function knowledge_source_fixed() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.source is not null and new.source is distinct from old.source then
    raise exception 'knowledge.source is fixed once set (it is %)', old.source
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists knowledge_source_fixed on knowledge;
create trigger knowledge_source_fixed
  before update of source on knowledge
  for each row execute function knowledge_source_fixed();

create table if not exists memory_dream_plans (
  stamp      text primary key,
  day        date not null,
  allowed    jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists memory_settings (
  id           boolean primary key default true check (id),
  erasure_salt text not null
);
insert into memory_settings (erasure_salt)
values (replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (id) do nothing;

revoke all on function knowledge_erase(uuid) from public;
revoke all on function memory_candidates(text[], text[], text[], uuid[], integer) from public;
revoke all on function knowledge_links_sync(uuid) from public;

-- What Cairn OS's keys wrote before this release: never injected from now on.
-- actor_id / agent_id read "<agent> · <person>" (049); the agent half decides.
update knowledge set source = 'cairn-os'
 where source is null and actor_type = 'agent' and split_part(actor_id, ' · ', 1) ~ '^cairn(-|$)';
update sessions set memory_source = 'cairn-os'
 where memory_source is null and split_part(coalesce(agent_id, ''), ' · ', 1) ~ '^cairn(-|$)';

-- Said at migrate time, for the operator to read (names and counts, no secrets).
do $$
declare
  r record;
begin
  for r in
    select agent_name, count(*) as n from api_keys where agent_name ~ '^cairn(-|$)' group by 1 order by 1
  loop
    raise notice '098: key runtime % (% key(s)) is now flagged cairn-os: its writes are never injected', r.agent_name, r.n;
  end loop;
  for r in
    select 'knowledge rows marked cairn-os' as what, count(*) as n from knowledge where source = 'cairn-os'
    union all
    select 'sessions marked cairn-os', count(*) from sessions where memory_source = 'cairn-os'
    union all
    select 'entries already under a dream slug (the episode is written beside them, as <slug>-episode)', count(*)
      from knowledge where slug ~ '^(day|dream|month)-\d{4}-\d{2}' and kind <> 'episode'
  loop
    if r.n > 0 then raise notice '098: % = %', r.what, r.n; end if;
  end loop;
end;
$$;

alter table api_keys add column if not exists memory_source text;
alter table api_keys drop constraint if exists api_keys_memory_source_check;
alter table api_keys add constraint api_keys_memory_source_check
  check (memory_source is null or memory_source = 'cairn-os') not valid;

create or replace function api_keys_flag_cairn() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.agent_name ~ '^cairn(-|$)' then
    new.memory_source := 'cairn-os';
  end if;
  return new;
end;
$$;

drop trigger if exists api_keys_flag_cairn on api_keys;
create trigger api_keys_flag_cairn
  before insert on api_keys
  for each row execute function api_keys_flag_cairn();

update api_keys set memory_source = 'cairn-os'
 where agent_name ~ '^cairn(-|$)' and memory_source is null;
