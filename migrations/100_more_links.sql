-- ===========================================================================
-- 100: more of what is already written becomes links (CAIRN-463)
--
-- The map drew 615 of 3788 entries as joined to anything, because it read
-- only [[slug]]. Most of the rest were joined all along: to the task they were
-- learned on, to tasks their body names, to tasks that name each other. What
-- was still missing is what nobody had turned into a row:
--
--   rule          origin    from                         to
--   wiki          body      [[slug]] in title or body    the entry
--   wiki-guess    body      a [[slug]] that resolves to  the one entry the prefix
--                           nothing                      tolerance is sure of
--   task-ref      body      KEY-N in title or body,      the task
--                           through retired keys too
--   subject-ref   body      LAB-N                        the subject
--   anchor-uri    body      a URI an anchor stands for   the anchor
--   note-mention  mention   [[slug]] in a task's notes,  the task, from the entry
--                           comments, description or
--                           resolution
--   (task_mentions source 'title')  KEY-N in a task's    the task named
--                                   title ("PR1-A of COS-12")
--
-- Every row says which rule made it (knowledge_links.rule) and who: origin
-- body and mention are kept by triggers from the text, so an edit that drops
-- a ref drops its link; explicit is a person or an agent; dream the night.
-- Only rel 'relates' is ever inferred: 'about' scopes an entry out of
-- everyone's context, so text never sets it. The workspace is shared (047):
-- a link widens nothing anyone can read.
--
-- The backfill is 101's, in its own transaction.
-- ===========================================================================

set local lock_timeout = '3s';

-- A task ref, as the app reads one: a live key, or a retired key for a task
-- that existed before the key was retired. HOL-114, filed the day after AC
-- became HOL, was never AC-114 (project-keys.ts, issuedUnderFormerKey).
create or replace function task_ref_id(p_key text, p_number integer) returns uuid
language sql
stable
set search_path = public
as $$
  select coalesce(
    (select t.id from projects p join tasks t on t.project_id = p.id and t.number = p_number where p.key = p_key),
    (select t.id from project_former_keys f
       join tasks t on t.project_id = f.project_id and t.number = p_number
      where f.key = p_key and t.created_at < f.retired_at
      limit 1))
$$;

alter table knowledge_links add column if not exists rule text;
comment on column knowledge_links.rule is
  'Which rule made an inferred link (wiki, wiki-guess, task-ref, subject-ref, anchor-uri, note-mention); null for a link a person, an agent or the dream added.';

alter table knowledge_links drop constraint if exists knowledge_links_origin_check;
alter table knowledge_links add constraint knowledge_links_origin_check
  check (origin in ('body', 'explicit', 'dream', 'mention')) not valid;

alter table task_mentions drop constraint if exists task_mentions_source_check;
alter table task_mentions add constraint task_mentions_source_check
  check (source in ('note', 'comment', 'description', 'resolution', 'title')) not valid;
alter table task_mentions drop constraint if exists task_mentions_source_row;
alter table task_mentions add constraint task_mentions_source_row check (
  (source = 'note' and note_id is not null and comment_id is null) or
  (source = 'comment' and comment_id is not null and note_id is null) or
  (source in ('description', 'resolution', 'title') and note_id is null and comment_id is null)
) not valid;

-- task_mentions_refresh (075) writes subject mentions from the same text.
alter table subject_mentions drop constraint if exists subject_mentions_source_check;
alter table subject_mentions add constraint subject_mentions_source_check
  check (source in ('note', 'comment', 'description', 'resolution', 'title')) not valid;
alter table subject_mentions drop constraint if exists subject_mentions_source_row;
alter table subject_mentions add constraint subject_mentions_source_row check (
  (source = 'note' and note_id is not null and comment_id is null) or
  (source = 'comment' and comment_id is not null and note_id is null) or
  (source in ('description', 'resolution', 'title') and note_id is null and comment_id is null)
) not valid;

-- "What was learned on this task" is read backwards by the map and Around.
create index if not exists knowledge_source_task_idx on knowledge (source_task_id) where source_task_id is not null;
-- Links added per source per day, for Vitals.
create index if not exists knowledge_links_created_idx on knowledge_links (created_at);

-- ---------------------------------------------------------------------------
-- The prefix tolerance of closeSlugs (knowledge-graph.ts), sure ranks only:
-- the same name once a claude-mem type prefix is off, or one name's words a
-- subset of the other's with at least two in common.
-- ---------------------------------------------------------------------------

create or replace function knowledge_slug_core(p_slug text) returns text
language sql
immutable
as $$
  select regexp_replace(p_slug, '^(project|reference|feedback|discovery)-', '')
$$;

-- One expression, so the planner inlines it: called once per entry for each
-- dangling reference, a function body with subqueries cost 170ms a write.
create or replace function knowledge_slug_sure(p_ref text, p_candidate text) returns boolean
language sql
immutable
as $$
  select p_ref <> p_candidate and (
    knowledge_slug_core(p_ref) = knowledge_slug_core(p_candidate)
    or (string_to_array(knowledge_slug_core(p_candidate), '-') @> string_to_array(knowledge_slug_core(p_ref), '-')
        and cardinality(string_to_array(knowledge_slug_core(p_ref), '-')) >= 2)
    or (string_to_array(knowledge_slug_core(p_ref), '-') @> string_to_array(knowledge_slug_core(p_candidate), '-')
        and cardinality(string_to_array(knowledge_slug_core(p_candidate), '-')) >= 2))
$$;

create or replace function knowledge_links_sync(p_id uuid) returns void
language plpgsql
set search_path = public
as $$
declare
  v_text text;
  v_tasks uuid[];
begin
  select coalesce(title, '') || chr(10) || coalesce(body, '') into v_text from knowledge where id = p_id;
  with gone as (
    delete from knowledge_links where knowledge_id = p_id and origin = 'body' returning target_task_id
  )
  select array_agg(distinct target_task_id) filter (where target_task_id is not null) into v_tasks from gone;
  if v_text is not null then
    perform knowledge_links_sync_body(p_id, v_text);
  end if;
  -- A body link and a task note's mention of this entry share one key, so
  -- whichever came second was never written. A body that stops naming a task
  -- hands the link back to the note that still names the entry.
  if v_tasks is not null then
    perform knowledge_mentions_sync(t.id)
       from unnest(v_tasks) as t(id)
      where not exists (
        select 1 from knowledge_links l where l.knowledge_id = p_id and l.target_task_id = t.id)
        and exists (select 1 from tasks x where x.id = t.id);
  end if;
end;
$$;

create or replace function knowledge_links_sync_body(p_id uuid, v_text text) returns void
language plpgsql
set search_path = public
as $$
begin

  insert into knowledge_links (knowledge_id, rel, target_knowledge_id, origin, rule)
  select p_id, 'relates', k.id, 'body', 'wiki'
    from knowledge_body_slugs(v_text) as s(slug)
    join knowledge k on k.slug = s.slug
   where k.id <> p_id
  on conflict do nothing;

  -- A reference to nothing, read as the one entry it surely meant. Two sure
  -- candidates is a guess between them, and no link is made.
  insert into knowledge_links (knowledge_id, rel, target_knowledge_id, origin, rule, reason)
  select p_id, 'relates', g.id, 'body', 'wiki-guess', '[[' || s.slug || ']] read as ' || g.slug
    from knowledge_body_slugs(v_text) as s(slug)
    cross join lateral (
      select min(k.id::text)::uuid as id, min(k.slug) as slug, count(*) as n
        from knowledge k
       where k.id <> p_id and k.superseded_by is null and knowledge_slug_sure(s.slug, k.slug)
    ) g
   where g.n = 1
     and not exists (select 1 from knowledge k where k.slug = s.slug)
  on conflict do nothing;

  insert into knowledge_links (knowledge_id, rel, target_task_id, origin, rule)
  select distinct p_id, 'relates', x.id, 'body', 'task-ref'
    from knowledge_body_task_refs(v_text) r
    cross join lateral (select task_ref_id(r.project_key, r.number) as id) x
   where x.id is not null
  on conflict do nothing;

  insert into knowledge_links (knowledge_id, rel, target_subject_id, origin, rule)
  select distinct p_id, 'relates', s.id, 'body', 'subject-ref'
    from regexp_matches(knowledge_body_prose(v_text), '\mLAB-([0-9]{1,6})\M', 'g') as m
    join subjects s on s.number = m[1]::integer
   where not exists (select 1 from projects p where p.key = 'LAB')
  on conflict do nothing;

  insert into knowledge_links (knowledge_id, rel, target_entity_id, origin, rule)
  select distinct p_id, 'relates', e.id, 'body', 'anchor-uri'
    from regexp_matches(knowledge_body_prose(v_text), '([a-z][a-z0-9+.-]{1,15}://[^[:space:]<>()"'']+)', 'g') as m
    join entities e on e.ref = rtrim(m[1], '.,;:!?')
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
        and k.body like '%[[%'
        and position('[[' || new.slug || ']]' in replace(lower(k.body), '_', '-')) > 0;
  end if;
  return null;
end;
$$;

drop trigger if exists knowledge_links_sync on knowledge;
create trigger knowledge_links_sync
  after insert or update of body, title on knowledge
  for each row execute function knowledge_links_sync_trigger();

-- ---------------------------------------------------------------------------
-- [[slug]] written on a task: in its description, resolution, notes or
-- comments. Kept per task, so a note withdrawn takes its links with it.
-- ---------------------------------------------------------------------------

create or replace function knowledge_mentions_sync(p_task uuid) returns void
language plpgsql
set search_path = public
as $$
declare
  v_gone uuid[];
begin
  with gone as (
    delete from knowledge_links where target_task_id = p_task and origin = 'mention' returning knowledge_id
  )
  select array_agg(distinct knowledge_id) into v_gone from gone;
  insert into knowledge_links (knowledge_id, rel, target_task_id, origin, rule)
  select distinct k.id, 'relates', p_task, 'mention', 'note-mention'
    from (
      select t.description as txt from tasks t where t.id = p_task and t.description like '%[[%'
      union all
      select t.resolution from tasks t where t.id = p_task and t.resolution like '%[[%'
      union all
      select n.note from task_notes n where n.task_id = p_task and n.note like '%[[%'
      union all
      select c.content from task_comments c where c.task_id = p_task and c.content like '%[[%'
    ) x
    cross join lateral knowledge_body_slugs(x.txt) as s(slug)
    join knowledge k on k.slug = s.slug
  on conflict do nothing;
  -- The other half of the shared key: an entry whose body names this task
  -- gets its body link back when the note that stood in for it goes.
  if v_gone is not null then
    insert into knowledge_links (knowledge_id, rel, target_task_id, origin, rule)
    select distinct k.id, 'relates', p_task, 'body', 'task-ref'
      from knowledge k
      cross join lateral knowledge_body_task_refs(coalesce(k.title, '') || chr(10) || coalesce(k.body, '')) r
     where k.id = any(v_gone)
       and task_ref_id(r.project_key, r.number) = p_task
    on conflict do nothing;
  end if;
end;
$$;

-- A new note or comment only adds: nothing it could have replaced exists yet.
create or replace function knowledge_mentions_add(p_task uuid, p_text text) returns void
language sql
set search_path = public
as $$
  insert into knowledge_links (knowledge_id, rel, target_task_id, origin, rule)
  select distinct k.id, 'relates', p_task, 'mention', 'note-mention'
    from knowledge_body_slugs(p_text) as s(slug)
    join knowledge k on k.slug = s.slug
  on conflict do nothing
$$;

create or replace function knowledge_mentions_from_text() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' and tg_table_name = 'task_notes' then
    perform knowledge_mentions_add(new.task_id, new.note);
  elsif tg_op = 'INSERT' and tg_table_name = 'task_comments' then
    perform knowledge_mentions_add(new.task_id, new.content);
  elsif tg_table_name = 'tasks' then
    perform knowledge_mentions_sync(coalesce(new.id, old.id));
  else
    perform knowledge_mentions_sync(coalesce(new.task_id, old.task_id));
  end if;
  return null;
end;
$$;

-- Guarded in WHEN, so the many notes that name no entry cost nothing.
drop trigger if exists knowledge_mentions_note_ins on task_notes;
create trigger knowledge_mentions_note_ins
  after insert on task_notes
  for each row when (new.note like '%[[%') execute function knowledge_mentions_from_text();
drop trigger if exists knowledge_mentions_note_upd on task_notes;
create trigger knowledge_mentions_note_upd
  after update of note on task_notes
  for each row when (new.note like '%[[%' or old.note like '%[[%') execute function knowledge_mentions_from_text();
drop trigger if exists knowledge_mentions_note_del on task_notes;
create trigger knowledge_mentions_note_del
  after delete on task_notes
  for each row when (old.note like '%[[%') execute function knowledge_mentions_from_text();

drop trigger if exists knowledge_mentions_comment_ins on task_comments;
create trigger knowledge_mentions_comment_ins
  after insert on task_comments
  for each row when (new.content like '%[[%') execute function knowledge_mentions_from_text();
drop trigger if exists knowledge_mentions_comment_upd on task_comments;
create trigger knowledge_mentions_comment_upd
  after update of content on task_comments
  for each row when (new.content like '%[[%' or old.content like '%[[%') execute function knowledge_mentions_from_text();
drop trigger if exists knowledge_mentions_comment_del on task_comments;
create trigger knowledge_mentions_comment_del
  after delete on task_comments
  for each row when (old.content like '%[[%') execute function knowledge_mentions_from_text();

drop trigger if exists knowledge_mentions_task_ins on tasks;
create trigger knowledge_mentions_task_ins
  after insert on tasks
  for each row when (new.description like '%[[%' or new.resolution like '%[[%')
  execute function knowledge_mentions_from_text();
drop trigger if exists knowledge_mentions_task_upd on tasks;
create trigger knowledge_mentions_task_upd
  after update of description, resolution on tasks
  for each row when (new.description like '%[[%' or old.description like '%[[%'
                     or new.resolution like '%[[%' or old.resolution like '%[[%')
  execute function knowledge_mentions_from_text();

-- ---------------------------------------------------------------------------
-- A task's title names its parent work more often than its parent_id does:
-- "PR1-A of COS-1800". Read as a mention, never as a parent: who a task
-- belongs to stays a decision somebody makes.
-- ---------------------------------------------------------------------------

create or replace function task_mentions_from_task() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' or new.description is distinct from old.description then
    perform task_mentions_refresh('description', new.id, null, null, new.description, new.created_at);
  end if;
  if tg_op = 'INSERT' or new.resolution is distinct from old.resolution then
    perform task_mentions_refresh('resolution', new.id, null, null, new.resolution,
                                  coalesce(new.resolved_at, new.updated_at));
  end if;
  if tg_op = 'INSERT' or new.title is distinct from old.title then
    perform task_mentions_refresh('title', new.id, null, null, new.title, new.created_at);
  end if;
  return null;
end
$$;

drop trigger if exists task_mentions_task on tasks;
create trigger task_mentions_task
  after insert or update of description, resolution, title on tasks
  for each row execute function task_mentions_from_task();

revoke all on function knowledge_mentions_add(uuid, text) from public;
revoke all on function knowledge_mentions_sync(uuid) from public;
