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
-- * The new functions lose PUBLIC execute, as in 016 and 048.
-- ===========================================================================

set local lock_timeout = '3s';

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

alter table sessions add column if not exists memory_source text;

alter table knowledge
  add column if not exists author_key_id uuid,
  add column if not exists last_writer_user_id uuid,
  add column if not exists last_writer_key_id uuid;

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
