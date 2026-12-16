-- ===========================================================================
-- 102: tasks joined the way their own text says (CAIRN-463)
--
-- An audit of the production store found tasks linked mostly by what is
-- written in them, and almost none of that drawn. This migration turns the
-- unambiguous phrasings into the relation they state, each under its own
-- rule so a link always says where it came from:
--
--   parent-phrase   "Child of / Part (N) of / Piece of X", "Follow-up to|of|
--                   from X", "Follow-up on|after X" (the ref right after),
--                   "<repair|recovery|fix|work|piece|…> under X": X becomes
--                   the parent of a task that has none (tasks.parent_rule
--                   says so; a person reparenting clears it). Never from a
--                   line that says revert, duplicate of, broke or regression.
--   follows-phrase  the same phrase naming another task than the parent the
--                   task already has: a "follows" row in task_links.
--   blocked-phrase  "blocked by / depends on X" (not "no longer blocked by",
--                   not "after X"): a task_deps row. A real dependency: the
--                   blocked task leaves `cairn next` while X is open.
--   checkpoint      a task ref in a checkpoint is a mention, like one in a
--                   note (the automatic "still held" checkpoint excepted).
--   session-text-ref  a task named in a session's request or completed
--                   summary and not among its task_refs (session_mentions;
--                   task_refs, which drive the checkpoint, are untouched).
--
-- Installed here; the phrase rules run on each task created from now on.
-- What is already written is a separate, deliberate step after the deploy:
-- `node scripts/links-backfill.mjs --dry-run`, then without. The backfill
-- never makes a loop (row by row, each check seeing the last write, and a
-- guard in the database besides) and never redoes what a person undid
-- (task_link_tombstones). task_links_undo() takes every rule's rows back.
-- ===========================================================================

set local lock_timeout = '3s';

alter table tasks add column if not exists parent_rule text;
comment on column tasks.parent_rule is
  'Set when the parent was read from the task''s own text (parent-phrase, CAIRN-463); null when somebody chose it.';
alter table task_deps add column if not exists rule text;
comment on column task_deps.rule is
  'Set when the dependency was read from the task''s own text (blocked-phrase, CAIRN-463); null when somebody added it.';
-- created_at is the date of the text a mention was read from; written_at is
-- when the row was written. Rows already there keep their date: they were
-- written when their text was.
alter table task_mentions add column if not exists written_at timestamptz;
update task_mentions set written_at = created_at where written_at is null;
alter table task_mentions alter column written_at set default now();
alter table task_mentions alter column written_at set not null;
create index if not exists task_mentions_written_idx on task_mentions (written_at);

-- ---------------------------------------------------------------------------
-- No loops, ever. 010's walk had no guard of its own: one loop and every
-- reparent under it ran until the statement timeout. It now stops on a row it
-- has seen, and the database refuses a parent or a dependency that closes a
-- loop, whoever writes it.
-- ---------------------------------------------------------------------------

create or replace function task_is_descendant(p_candidate uuid, p_ancestor uuid)
returns boolean
language sql
stable
as $$
  with recursive up(id, parent_id) as (
    select id, parent_id from tasks where id = p_candidate
    union
    select t.id, t.parent_id from tasks t join up on t.id = up.parent_id
  )
  select exists (select 1 from up where id = p_ancestor);
$$;

-- Volatile and inline on purpose: each row of a multi-row statement sees the
-- rows written before it, which a STABLE function called here would not.
create or replace function tasks_parent_no_loop() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.parent_id is not null and (tg_op = 'INSERT' or new.parent_id is distinct from old.parent_id) then
    if exists (
      with recursive up(id, parent_id) as (
        select id, parent_id from tasks where id = new.parent_id
        union
        select t.id, t.parent_id from tasks t join up on t.id = up.parent_id
      )
      select 1 from up where id = new.id
    ) then
      raise exception 'A task cannot sit under its own sub-task.' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end
$$;

drop trigger if exists tasks_parent_no_loop on tasks;
create trigger tasks_parent_no_loop
  before insert or update of parent_id on tasks
  for each row execute function tasks_parent_no_loop();

create or replace function task_deps_no_loop() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if exists (
    with recursive waits(id) as (
      select new.blocking_id
      union
      select d.blocking_id from task_deps d join waits w on d.blocked_id = w.id
    )
    select 1 from waits where id = new.blocked_id
  ) then
    raise exception 'That would create a cycle: the other task already waits on this one.' using errcode = 'check_violation';
  end if;
  return new;
end
$$;

drop trigger if exists task_deps_no_loop on task_deps;
create trigger task_deps_no_loop
  before insert or update on task_deps
  for each row execute function task_deps_no_loop();

-- ---------------------------------------------------------------------------
-- What a person undid stays undone: a parent removed or replaced, a
-- dependency or a follow-up deleted. The backfill reads these and skips the
-- pair. No foreign keys: a tombstone outlives the task it names, harmlessly,
-- and a deletion that cascades must not fail on it. task_links_undo() sets
-- cairn.links_undo, so undoing a rule leaves no tombstone behind.
-- ---------------------------------------------------------------------------

create table if not exists task_link_tombstones (
  kind            text not null check (kind in ('parent', 'dependency', 'follows')),
  task_id         uuid not null,
  target_task_id  uuid not null,
  undone_at       timestamptz not null default now(),
  primary key (kind, task_id, target_task_id)
);
comment on table task_link_tombstones is
  'Task relations a person removed (CAIRN-463): the text rules never write them again.';

create or replace function task_links_undoing() returns boolean
language sql
stable
as $$
  select coalesce(current_setting('cairn.links_undo', true), '') = 'on'
$$;

-- Whoever reparents a task by hand owns that choice from then on.
create or replace function tasks_parent_rule_reset() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.parent_id is distinct from old.parent_id and new.parent_rule is not distinct from old.parent_rule then
    new.parent_rule := null;
    if old.parent_id is not null and not task_links_undoing() then
      insert into task_link_tombstones (kind, task_id, target_task_id)
      values ('parent', new.id, old.parent_id)
      on conflict do nothing;
    end if;
  end if;
  return new;
end
$$;

drop trigger if exists tasks_parent_rule_reset on tasks;
create trigger tasks_parent_rule_reset
  before update of parent_id on tasks
  for each row execute function tasks_parent_rule_reset();

create or replace function task_deps_tombstone() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not task_links_undoing()
     and exists (select 1 from tasks where id = old.blocked_id)
     and exists (select 1 from tasks where id = old.blocking_id) then
    insert into task_link_tombstones (kind, task_id, target_task_id)
    values ('dependency', old.blocked_id, old.blocking_id)
    on conflict do nothing;
  end if;
  return null;
end
$$;

drop trigger if exists task_deps_tombstone on task_deps;
create trigger task_deps_tombstone
  after delete on task_deps
  for each row execute function task_deps_tombstone();

create table if not exists task_links (
  task_id         uuid not null references tasks(id) on delete cascade,
  target_task_id  uuid not null references tasks(id) on delete cascade,
  rel             text not null check (rel in ('follows')),
  rule            text not null,
  created_at      timestamptz not null default now(),
  primary key (task_id, target_task_id, rel),
  constraint task_links_not_self check (task_id <> target_task_id)
);
create index if not exists task_links_target_idx on task_links (target_task_id);
comment on table task_links is
  'Relations between tasks that are neither containment (parent_id) nor ordering (task_deps): '
  '"follows" when a task says it follows up another than its parent. Every row names its rule.';

create or replace function task_links_tombstone() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not task_links_undoing()
     and exists (select 1 from tasks where id = old.task_id)
     and exists (select 1 from tasks where id = old.target_task_id) then
    insert into task_link_tombstones (kind, task_id, target_task_id)
    values ('follows', old.task_id, old.target_task_id)
    on conflict do nothing;
  end if;
  return null;
end
$$;

drop trigger if exists task_links_tombstone on task_links;
create trigger task_links_tombstone
  after delete on task_links
  for each row execute function task_links_tombstone();

-- ---------------------------------------------------------------------------
-- The phrase readers. Line by line, the title first: the first ref after a
-- phrase that resolves to a task wins. A line that speaks of a revert, a
-- duplicate or a breakage is not read at all: "reverts the part of X that
-- broke Y" is no parent.
-- ---------------------------------------------------------------------------

create or replace function task_phrase_lines(p_title text, p_description text)
returns table (ln bigint, line text)
language sql
immutable
as $$
  select 0::bigint, coalesce(p_title, '')
  union all
  select s.n, s.line from regexp_split_to_table(coalesce(p_description, ''), E'\n') with ordinality s(line, n)
$$;

create or replace function task_phrase_parent(p_title text, p_description text, p_self uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select x.id
    from (
      select l.ln, m.k, task_ref_id(upper(m.m[1]), m.m[2]::int) as id
        from task_phrase_lines(p_title, p_description) l
        cross join lateral regexp_matches(l.line, '\m(?:child\s+of|part\s+(?:[0-9a-z]{1,3}\s+)?of|piece\s+(?:[0-9a-z]{1,3}\s+)?of|follow[- ]?ups?\s+(?:to|of|from)(?:\s+(?:(?![A-Z][A-Z0-9]{1,9}-[0-9])[^.\n]){0,60}?)?|follow[- ]?ups?\s+(?:on|after)|(?:repair|recovery|fix|work|task|item|piece|step|sub-?task|follow[- ]?up|leftover)s?\s+(?:directly\s+)?under)[\s*_`"''(\[#:]*(?:the\s+|task\s+)?\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'gi') with ordinality m(m, k)
       where l.line ~* '(child|part|piece|follow|under)'
         and l.line !~* '\m(revert(s|ed|ing)?|roll(s|ed|ing)?\s+back|duplicates?\s+of|dup(e|licate)?\s+of|broke|breaks|broken\s+by|regress(ion|ed|es)?|caused\s+by)\M'
    ) x
   where x.id is not null and x.id is distinct from p_self
   order by x.ln, x.k
   limit 1
$$;

create or replace function task_phrase_blockers(p_title text, p_description text, p_self uuid)
returns table (blocking_id uuid)
language sql
stable
set search_path = public
as $$
  select distinct x.id
    from (
      select lower(trim(coalesce(m.m[1], ''))) as before, task_ref_id(upper(m.m[2]), m.m[3]::int) as id
        from task_phrase_lines(p_title, p_description) l
        cross join lateral regexp_matches(l.line,
               '(\m[a-z'']+\s+)?\m(?:blocked\s+by|depends\s+on)[\s*_`"''(\[#:]*(?:the\s+|task\s+)?\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'gi') m(m)
       where l.line ~* '(blocked|depends)'
    ) x
   where x.id is not null and x.id is distinct from p_self
     and x.before not in ('not', 'no', 'longer', 'never', 'nor', 'isn''t', 'wasn''t', 'aren''t', 'unless', 'without')
$$;

-- On create: a parent from the text when none was given, and its subject with
-- it, exactly as --parent does (task-create.ts); else a "follows".
create or replace function tasks_parent_from_phrase() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_target uuid;
begin
  if new.parent_id is not null
     or (coalesce(new.title, '') !~* '(child|part|piece|follow|under)' and coalesce(new.description, '') !~* '(child|part|piece|follow|under)') then
    return new;
  end if;
  v_target := task_phrase_parent(new.title, new.description, new.id);
  if v_target is not null then
    new.parent_id := v_target;
    new.parent_rule := 'parent-phrase';
    if new.subject_id is null then
      new.subject_id := (select subject_id from tasks where id = v_target);
    end if;
  end if;
  return new;
end
$$;

create or replace function tasks_follows_from_phrase() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_target uuid;
begin
  v_target := task_phrase_parent(new.title, new.description, new.id);
  if v_target is not null and v_target is distinct from new.parent_id then
    insert into task_links (task_id, target_task_id, rel, rule)
    values (new.id, v_target, 'follows', 'follows-phrase')
    on conflict do nothing;
  end if;
  return null;
end
$$;

drop trigger if exists tasks_parent_from_phrase on tasks;
create trigger tasks_parent_from_phrase
  before insert on tasks
  for each row execute function tasks_parent_from_phrase();

drop trigger if exists tasks_follows_from_phrase on tasks;
create trigger tasks_follows_from_phrase
  after insert on tasks
  for each row
  when (new.parent_id is not null and new.parent_rule is null
        and (new.title ~* '(child|part|piece|follow|under)' or new.description ~* '(child|part|piece|follow|under)'))
  execute function tasks_follows_from_phrase();

-- ---------------------------------------------------------------------------
-- Checkpoints are a mention source (source 'checkpoint'), and every task ref
-- is read the way the app reads it (task_ref_id, 100).
-- ---------------------------------------------------------------------------

alter table task_mentions drop constraint if exists task_mentions_source_check;
alter table task_mentions add constraint task_mentions_source_check
  check (source in ('note', 'comment', 'description', 'resolution', 'title', 'checkpoint')) not valid;
alter table task_mentions drop constraint if exists task_mentions_source_row;
alter table task_mentions add constraint task_mentions_source_row check (
  (source = 'note' and note_id is not null and comment_id is null) or
  (source = 'comment' and comment_id is not null and note_id is null) or
  (source in ('description', 'resolution', 'title', 'checkpoint') and note_id is null and comment_id is null)
) not valid;
alter table subject_mentions drop constraint if exists subject_mentions_source_check;
alter table subject_mentions add constraint subject_mentions_source_check
  check (source in ('note', 'comment', 'description', 'resolution', 'title', 'checkpoint')) not valid;
alter table subject_mentions drop constraint if exists subject_mentions_source_row;
alter table subject_mentions add constraint subject_mentions_source_row check (
  (source = 'note' and note_id is not null and comment_id is null) or
  (source = 'comment' and comment_id is not null and note_id is null) or
  (source in ('description', 'resolution', 'title', 'checkpoint') and note_id is null and comment_id is null)
) not valid;

create or replace function task_mentions_refresh(
  p_source text, p_source_task uuid, p_note uuid, p_comment uuid, p_text text, p_at timestamptz
) returns void
language plpgsql
set search_path = public
as $$
begin
  delete from task_mentions m
   where m.source = p_source
     and m.source_task_id = p_source_task
     and m.note_id is not distinct from p_note
     and m.comment_id is not distinct from p_comment;

  delete from subject_mentions m
   where m.source = p_source
     and m.source_task_id = p_source_task
     and m.note_id is not distinct from p_note
     and m.comment_id is not distinct from p_comment;

  if p_text is null or p_text !~ '[A-Z][A-Z0-9]{1,9}-[0-9]' then
    return;
  end if;

  insert into task_mentions
    (target_task_id, source_task_id, source, note_id, comment_id, ref_as_written, created_at)
  select distinct on (r.id)
         r.id, p_source_task, p_source, p_note, p_comment, r.written, coalesce(p_at, now())
    from (
      select task_ref_id(m[1], m[2]::int) as id, m[1] || '-' || m[2] as written
        from regexp_matches(p_text, '\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'g') as m
    ) r
   where r.id is not null and r.id <> p_source_task
   order by r.id, r.written
  on conflict do nothing;

  -- 075: Lab subjects.
  if p_text ~ '\mLAB-[0-9]' then
    insert into subject_mentions
      (target_subject_id, source_task_id, source, note_id, comment_id, ref_as_written, created_at)
    select distinct on (s.id)
           s.id, p_source_task, p_source, p_note, p_comment, 'LAB-' || r.number, coalesce(p_at, now())
      from (
        select m[1]::int as number
          from regexp_matches(p_text, '\mLAB-([0-9]{1,7})\M', 'g') as m
      ) r
      join subjects s on s.number = r.number
     order by s.id
    on conflict do nothing;
  end if;
end
$$;

-- The automatic checkpoint of a claim a session never worked names the work
-- that session did instead: other tasks, not this one's.
create or replace function task_checkpoint_text(p_summary text) returns text
language sql
immutable
as $$
  select case when p_summary like 'Still held, not progressed%' then null else p_summary end
$$;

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
  if tg_op = 'INSERT' or new.checkpoint_summary is distinct from old.checkpoint_summary then
    perform task_mentions_refresh('checkpoint', new.id, null, null, task_checkpoint_text(new.checkpoint_summary),
                                  coalesce(new.checkpoint_at, new.updated_at));
  end if;
  return null;
end
$$;

drop trigger if exists task_mentions_task on tasks;
create trigger task_mentions_task
  after insert or update of description, resolution, title, checkpoint_summary on tasks
  for each row execute function task_mentions_from_task();

-- ---------------------------------------------------------------------------
-- A session joined to the tasks its request and summary name.
-- ---------------------------------------------------------------------------

create table if not exists session_mentions (
  session_id      uuid not null references sessions(id) on delete cascade,
  task_id         uuid not null references tasks(id) on delete cascade,
  field           text not null check (field in ('request', 'completed')),
  rule            text not null default 'session-text-ref',
  ref_as_written  text not null,
  created_at      timestamptz not null default now(),
  written_at      timestamptz not null default now(),
  primary key (session_id, task_id, field)
);
create index if not exists session_mentions_task_idx on session_mentions (task_id);
create index if not exists session_mentions_written_idx on session_mentions (written_at);
-- Around reads a task's sessions backwards, through their task_refs.
create index if not exists sessions_task_refs_idx on sessions using gin (task_refs);
comment on table session_mentions is
  'Tasks a session''s request or completed summary names and its task_refs do not (CAIRN-463). '
  'Never read by the end-of-session checkpoint: naming a task is not working on it.';

-- A field naming more than 30 different refs is a sweep, and joins nothing.
create or replace function session_mentions_refresh(p_session uuid) returns void
language plpgsql
set search_path = public
as $$
begin
  delete from session_mentions where session_id = p_session;
  insert into session_mentions (session_id, task_id, field, ref_as_written, created_at)
  select p_session, x.id, x.field, x.written, x.at
    from (
      select r.field, r.written, task_ref_id(r.key, r.num) as id,
             count(*) over (partition by r.field) as named, s.at, s.refs
        from (
          select distinct f.field, m[1] as key, m[2]::int as num, m[1] || '-' || m[2] as written
            from sessions s
            cross join lateral (values ('request', s.request), ('completed', s.completed)) f(field, txt)
            cross join lateral regexp_matches(f.txt, '\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'g') m
           where s.id = p_session and f.txt ~ '[A-Z][A-Z0-9]{1,9}-[0-9]'
        ) r
        cross join (
          select coalesce(ended_at, updated_at) as at, coalesce(task_refs, '{}') as refs from sessions where id = p_session
        ) s
    ) x
   where x.id is not null and x.named <= 30
     and not (x.written = any(x.refs))
     and not exists (
       select 1 from tasks t join projects p on p.id = t.project_id
        where t.id = x.id and (p.key || '-' || t.number) = any(x.refs))
  on conflict do nothing;
end
$$;

create or replace function session_mentions_from_session() returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform session_mentions_refresh(new.id);
  return null;
end
$$;

drop trigger if exists session_mentions_sync on sessions;
create trigger session_mentions_sync
  after insert or update of request, completed, task_refs on sessions
  for each row execute function session_mentions_from_session();

-- ---------------------------------------------------------------------------
-- The backfill: what these rules make of everything already written, per
-- rule before and after, plus what it skipped. Run by hand after the deploy,
-- never by a migration (scripts/links-backfill.mjs, --dry-run first).
--
-- Row by row, oldest task first: each loop check is a new statement and sees
-- the parents and dependencies written before it, so two tasks naming each
-- other give one parent, not a loop. The guard triggers stand behind it.
-- A pair in task_link_tombstones is skipped: a rerun never redoes what a
-- person undid. Tasks keep their "last updated".
-- ---------------------------------------------------------------------------

create or replace function task_links_backfill()
returns table (source text, rule text, before bigint, after bigint)
language plpgsql
set search_path = public
as $$
declare
  v_before jsonb;
  r record;
  v_tomb bigint := 0;
  v_loop bigint := 0;
begin
  perform set_config('cairn.keep_updated_at', 'on', true);

  select coalesce(jsonb_object_agg(x.k, x.n), '{}'::jsonb) into v_before from (
    select 'tasks:parent-phrase' as k, count(*) as n from tasks where parent_rule = 'parent-phrase'
    union all select 'task_links:' || l.rule, count(*) from task_links l group by 1
    union all select 'task_deps:' || coalesce(d.rule, 'by hand'), count(*) from task_deps d group by 1
    union all select 'task_mentions:checkpoint', count(*) from task_mentions where task_mentions.source = 'checkpoint'
    union all select 'session_mentions:' || m.rule, count(*) from session_mentions m group by 1
  ) x;

  for r in
    select t2.id, task_phrase_parent(t2.title, t2.description, t2.id) as target
      from tasks t2
     where t2.parent_id is null
       and (t2.title ~* '(child|part|piece|follow|under)' or t2.description ~* '(child|part|piece|follow|under)')
     order by t2.created_at, t2.id
  loop
    continue when r.target is null;
    if exists (select 1 from task_link_tombstones b where b.kind = 'parent' and b.task_id = r.id and b.target_task_id = r.target) then
      v_tomb := v_tomb + 1;
      continue;
    end if;
    if task_is_descendant(r.target, r.id) then
      v_loop := v_loop + 1;
      continue;
    end if;
    begin
      update tasks set parent_id = r.target, parent_rule = 'parent-phrase' where id = r.id and parent_id is null;
    exception when check_violation then
      v_loop := v_loop + 1;
    end;
  end loop;

  for r in
    select t2.id, t2.parent_id, task_phrase_parent(t2.title, t2.description, t2.id) as target
      from tasks t2
     where t2.parent_id is not null and t2.parent_rule is null
       and (t2.title ~* '(child|part|piece|follow|under)' or t2.description ~* '(child|part|piece|follow|under)')
     order by t2.created_at, t2.id
  loop
    continue when r.target is null or r.target = r.parent_id;
    if exists (select 1 from task_link_tombstones b where b.kind = 'follows' and b.task_id = r.id and b.target_task_id = r.target) then
      v_tomb := v_tomb + 1;
      continue;
    end if;
    insert into task_links (task_id, target_task_id, rel, rule)
    values (r.id, r.target, 'follows', 'follows-phrase')
    on conflict do nothing;
  end loop;

  for r in
    select t2.id as blocked, b.blocking_id as blocking
      from tasks t2
      cross join lateral task_phrase_blockers(t2.title, t2.description, t2.id) b
     where t2.title ~* '(blocked|depends)' or t2.description ~* '(blocked|depends)'
     order by t2.created_at, t2.id, b.blocking_id
  loop
    continue when exists (select 1 from task_deps d where d.blocked_id = r.blocked and d.blocking_id = r.blocking);
    if exists (select 1 from task_link_tombstones b where b.kind = 'dependency' and b.task_id = r.blocked and b.target_task_id = r.blocking) then
      v_tomb := v_tomb + 1;
      continue;
    end if;
    if exists (
      with recursive waits(id) as (
        select r.blocking
        union
        select d.blocking_id from task_deps d join waits w on d.blocked_id = w.id
      )
      select 1 from waits where id = r.blocked
    ) then
      v_loop := v_loop + 1;
      continue;
    end if;
    begin
      insert into task_deps (blocked_id, blocking_id, rule) values (r.blocked, r.blocking, 'blocked-phrase');
    exception when check_violation then
      v_loop := v_loop + 1;
    end;
  end loop;

  perform task_mentions_refresh('checkpoint', t.id, null, null, task_checkpoint_text(t.checkpoint_summary),
                                coalesce(t.checkpoint_at, t.updated_at))
     from tasks t
    where t.checkpoint_summary ~ '[A-Z][A-Z0-9]{1,9}-[0-9]'
       or exists (select 1 from task_mentions m where m.source_task_id = t.id and m.source = 'checkpoint');

  perform session_mentions_refresh(s.id)
     from sessions s
    where s.request ~ '[A-Z][A-Z0-9]{1,9}-[0-9]' or s.completed ~ '[A-Z][A-Z0-9]{1,9}-[0-9]'
       or exists (select 1 from session_mentions m where m.session_id = s.id);

  return query
    with now_counts as (
      select 'tasks:parent-phrase' as k, count(*) as n from tasks where parent_rule = 'parent-phrase'
      union all select 'task_links:' || l.rule, count(*) from task_links l group by 1
      union all select 'task_deps:' || coalesce(d.rule, 'by hand'), count(*) from task_deps d group by 1
      union all select 'task_mentions:checkpoint', count(*) from task_mentions where task_mentions.source = 'checkpoint'
      union all select 'session_mentions:' || m.rule, count(*) from session_mentions m group by 1
    ),
    keys as (select k from now_counts union select jsonb_object_keys(v_before))
    select split_part(keys.k, ':', 1), split_part(keys.k, ':', 2),
           coalesce((v_before ->> keys.k)::bigint, 0), coalesce(c.n, 0)
      from keys left join now_counts c on c.k = keys.k
    union all select 'skipped', 'undone by a person', 0::bigint, v_tomb
    union all select 'skipped', 'would make a loop', 0::bigint, v_loop
     order by 1, 2;
end;
$$;

-- ---------------------------------------------------------------------------
-- The way back: every row these rules wrote, taken back by rule, with no
-- tombstone left behind. The triggers stay until dropped (see the CHANGELOG).
-- ---------------------------------------------------------------------------

create or replace function task_links_undo()
returns table (what text, removed bigint)
language plpgsql
set search_path = public
as $$
declare
  n bigint;
begin
  perform set_config('cairn.links_undo', 'on', true);
  perform set_config('cairn.keep_updated_at', 'on', true);
  update tasks set parent_id = null, parent_rule = null where parent_rule = 'parent-phrase';
  get diagnostics n = row_count; what := 'parent-phrase parents'; removed := n; return next;
  delete from task_deps where task_deps.rule = 'blocked-phrase';
  get diagnostics n = row_count; what := 'blocked-phrase dependencies'; removed := n; return next;
  delete from task_links where task_links.rule = 'follows-phrase';
  get diagnostics n = row_count; what := 'follows-phrase follow-ups'; removed := n; return next;
  delete from task_mentions where task_mentions.source = 'checkpoint';
  get diagnostics n = row_count; what := 'checkpoint mentions'; removed := n; return next;
  delete from session_mentions;
  get diagnostics n = row_count; what := 'session mentions'; removed := n; return next;
end;
$$;

revoke all on function task_links_backfill() from public;
revoke all on function task_links_undo() from public;
revoke all on function session_mentions_refresh(uuid) from public;
