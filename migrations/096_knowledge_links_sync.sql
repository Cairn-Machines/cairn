-- ===========================================================================
-- 096: the links a body already states, kept as rows
--
-- `[[slug]]` has always been how one entry points at another, and bare task
-- refs (ACME-42) how it points at work. Both lived in prose only, so "what
-- links here" meant re-reading every body. A trigger mirrors them into
-- knowledge_links with origin 'body', the way knowledge_files_sync mirrors
-- paths (060): every write path fills them, none can forget. Rows a person or
-- the dream added (explicit, dream) are never touched by the mirror.
--
-- The body rule follows wikiRefsIn (src/lib/api/knowledge-graph.ts): fenced
-- blocks and inline code are not prose, underscores read as hyphens.
-- ===========================================================================

-- Fail fast rather than queue behind a long read with every later query queued
-- behind this one: on a timeout the migration rolls back; run it again.
set local lock_timeout = '3s';

create or replace function knowledge_body_prose(p_body text) returns text
language sql
immutable
as $$
  select regexp_replace(
           regexp_replace(coalesce(p_body, ''), '```.*?```', ' ', 'gs'),
           '`[^`' || chr(10) || ']*`', ' ', 'g')
$$;

create or replace function knowledge_body_slugs(p_body text) returns setof text
language sql
immutable
as $$
  select distinct replace(lower(m[1]), '_', '-')
    from regexp_matches(knowledge_body_prose(p_body),
                        '\[\[([A-Za-z0-9][A-Za-z0-9_-]{1,118}[A-Za-z0-9])\]\]', 'g') as m
$$;

create or replace function knowledge_body_task_refs(p_body text) returns table (project_key text, number integer)
language sql
immutable
as $$
  select distinct m[1], m[2]::integer
    from regexp_matches(
           regexp_replace(knowledge_body_prose(p_body),
                          '\[\[[^]]*\]\]', ' ', 'g'),
           '\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'g') as m
$$;

create or replace function knowledge_links_sync(p_id uuid) returns void
language plpgsql
set search_path = public
as $$
declare
  v_body text;
begin
  select body into v_body from knowledge where id = p_id;
  delete from knowledge_links where knowledge_id = p_id and origin = 'body';
  if v_body is null then return; end if;

  insert into knowledge_links (knowledge_id, rel, target_knowledge_id, origin)
  select p_id, 'relates', k.id, 'body'
    from knowledge_body_slugs(v_body) as s(slug)
    join knowledge k on k.slug = s.slug
   where k.id <> p_id
  on conflict do nothing;

  insert into knowledge_links (knowledge_id, rel, target_task_id, origin)
  select p_id, 'relates', t.id, 'body'
    from knowledge_body_task_refs(v_body) r
    join projects p on p.key = r.project_key
    join tasks t on t.project_id = p.id and t.number = r.number
  on conflict do nothing;
end;
$$;

create or replace function knowledge_links_sync_trigger() returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform knowledge_links_sync(new.id);
  -- A new entry can be what an older body was already pointing at.
  if tg_op = 'INSERT' then
    perform knowledge_links_sync(k.id)
       from knowledge k
      where k.id <> new.id
        and position('[[' || new.slug || ']]' in replace(lower(k.body), '_', '-')) > 0;
  end if;
  return null;
end;
$$;

drop trigger if exists knowledge_links_sync on knowledge;
create trigger knowledge_links_sync
  after insert or update of body on knowledge
  for each row execute function knowledge_links_sync_trigger();

-- The backfill of existing bodies is 099's, in its own transaction, so this
-- one holds the trigger's lock on knowledge only as long as the DDL takes.
