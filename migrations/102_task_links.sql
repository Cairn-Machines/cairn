-- ===========================================================================
-- 102: tasks are joined the way their own text says (CAIRN-463, round 2)
--
-- An audit of the production store found tasks linked mostly by what is
-- written in them, and almost none of that drawn: 88% of COS tasks name
-- another task, yet the graph showed 15.5% of them standing alone. This
-- migration turns the unambiguous phrasings into the relation they state,
-- each under its own rule so a link always says where it came from:
--
--   parent-phrase   "Child of / Part of / Piece of / Follow-up to|of|from X",
--                   "under X": X becomes the parent when the task has none
--                   (tasks.parent_rule says so; any later reparenting by a
--                   person or an agent clears it). Cross-project parents were
--                   always allowed (017), so they are here too.
--   follows-phrase  the same phrase naming a task other than the parent the
--                   task already has: a "follows" row in task_links, never a
--                   second parent.
--   blocked-phrase  "blocked by X / depends on X" (not "not blocked by",
--                   not the loose "after X" / "once X"): a task_deps row.
--   checkpoint      a task ref written in a checkpoint becomes a mention,
--                   like one in a note (the automatic "still held, not
--                   progressed" checkpoint excepted: it names other work).
--   session-text-ref  a task named in a session's request or completed
--                   summary and not already among its task_refs: a
--                   session_mentions row. A summary naming more than 30
--                   tasks is a sweep and joins nothing.
--
-- The phrase rules run when a task is created (and in the backfill of 103);
-- editing a description later does not re-parent anything. Same-branch and
-- similar-title pairs are deliberately not rules: too many false positives.
-- ===========================================================================

set local lock_timeout = '3s';

alter table tasks add column if not exists parent_rule text;
comment on column tasks.parent_rule is
  'Set when the parent was read from the task''s own text (parent-phrase, CAIRN-463); null when somebody chose it.';
alter table task_deps add column if not exists rule text;
comment on column task_deps.rule is
  'Set when the dependency was read from the task''s own text (blocked-phrase, CAIRN-463); null when somebody added it.';

-- Whoever reparents a task by hand owns that choice from then on.
create or replace function tasks_parent_rule_reset() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.parent_id is distinct from old.parent_id and new.parent_rule is not distinct from old.parent_rule then
    new.parent_rule := null;
  end if;
  return new;
end
$$;

drop trigger if exists tasks_parent_rule_reset on tasks;
create trigger tasks_parent_rule_reset
  before update of parent_id on tasks
  for each row execute function tasks_parent_rule_reset();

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

-- ---------------------------------------------------------------------------
-- The phrase readers. The first resolving ref after a phrase wins, the title
-- before the description; a ref that resolves to no task (UTF-8, SHA-256) is
-- not a ref.
-- ---------------------------------------------------------------------------

create or replace function task_phrase_parent(p_title text, p_description text, p_self uuid)
returns uuid
language sql
stable
set search_path = public
as $$
  select tt.id
    from (
      select x.ord, m.n, m.m[1] as key, m.m[2]::int as number
        from (values (1, p_title), (2, p_description)) x(ord, txt)
        cross join lateral regexp_matches(x.txt, '\m(?:child\s+of|part\s+(?:[0-9a-z]{1,3}\s+)?of|piece\s+(?:[0-9a-z]{1,3}\s+)?of|follow[- ]?ups?\s+(?:to|of|from|on|after)(?:\s+(?:(?![A-Z][A-Z0-9]{1,9}-[0-9])[^.\n]){0,60}?)?|under)[\s*_`"''(\[#:]*(?:the\s+|task\s+)?\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'gi') with ordinality m(m, n)
       where x.txt ~* '(child|part|piece|follow|under)'
    ) r
    join lateral (
      select p.id from projects p where p.key = r.key
      union
      select f.project_id from project_former_keys f where f.key = r.key
    ) pr on true
    join tasks tt on tt.project_id = pr.id and tt.number = r.number
   where tt.id is distinct from p_self
   order by r.ord, r.n
   limit 1
$$;

create or replace function task_phrase_blockers(p_title text, p_description text, p_self uuid)
returns table (blocking_id uuid)
language sql
stable
set search_path = public
as $$
  select distinct tt.id
    from (
      select lower(trim(coalesce(m.m[1], ''))) as before, m.m[2] as key, m.m[3]::int as number
        from regexp_matches(coalesce(p_title, '') || E'\n' || coalesce(p_description, ''),
               '(\m[a-z'']+\s+)?\m(?:blocked\s+by|depends\s+on)[\s*_`"''(\[#:]*(?:the\s+|task\s+)?\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'gi') m(m)
    ) r
    join lateral (
      select p.id from projects p where p.key = r.key
      union
      select f.project_id from project_former_keys f where f.key = r.key
    ) pr on true
    join tasks tt on tt.project_id = pr.id and tt.number = r.number
   where tt.id is distinct from p_self
     and r.before not in ('not', 'no', 'longer', 'never', 'nor', 'isn''t', 'wasn''t', 'aren''t', 'unless', 'without')
$$;

-- On create: a parent from the text when none was given, else a "follows".
create or replace function tasks_parent_from_phrase() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_target uuid;
begin
  if new.parent_id is not null
     or (coalesce(new.title, '') !~* '(child|part|piece|follow|under)'
         and coalesce(new.description, '') !~* '(child|part|piece|follow|under)') then
    return new;
  end if;
  v_target := task_phrase_parent(new.title, new.description, new.id);
  if v_target is not null then
    new.parent_id := v_target;
    new.parent_rule := 'parent-phrase';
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
-- Checkpoints are a mention source (source 'checkpoint').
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
  primary key (session_id, task_id, field)
);
create index if not exists session_mentions_task_idx on session_mentions (task_id);
-- Around reads a task's sessions backwards, through their task_refs.
create index if not exists sessions_task_refs_idx on sessions using gin (task_refs);
comment on table session_mentions is
  'Tasks a session''s request or completed summary names and its task_refs do not (CAIRN-463). '
  'Never read by the end-of-session checkpoint: naming a task is not working on it.';

create or replace function session_mentions_refresh(p_session uuid) returns void
language plpgsql
set search_path = public
as $$
begin
  delete from session_mentions where session_id = p_session;
  insert into session_mentions (session_id, task_id, field, ref_as_written, created_at)
  select x.session_id, x.task_id, x.field, x.written, x.at
    from (
      select distinct on (t.id, f.field)
             s.id as session_id, t.id as task_id, f.field, r.m[1] || '-' || r.m[2] as written,
             coalesce(s.ended_at, s.updated_at) as at,
             count(*) over (partition by f.field) as named,
             (pk.key || '-' || t.number) = any(s.task_refs) or (r.m[1] || '-' || r.m[2]) = any(s.task_refs) as linked
        from sessions s
        cross join lateral (values ('request', s.request), ('completed', s.completed)) f(field, txt)
        cross join lateral regexp_matches(f.txt, '\m([A-Z][A-Z0-9]{1,9})-([0-9]{1,6})\M', 'g') r(m)
        join lateral (
          select p.id from projects p where p.key = r.m[1]
          union
          select fk.project_id from project_former_keys fk where fk.key = r.m[1]
        ) pr on true
        join tasks t on t.project_id = pr.id and t.number = r.m[2]::int
        join projects pk on pk.id = t.project_id
       where s.id = p_session and f.txt ~ '[A-Z][A-Z0-9]{1,9}-[0-9]'
       order by t.id, f.field
    ) x
   where not x.linked and x.named <= 30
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
-- The backfill, rerunnable: what 102's rules make of everything already
-- written, per rule before and after. 103 runs it once.
-- ---------------------------------------------------------------------------

create or replace function task_links_backfill()
returns table (source text, rule text, before bigint, after bigint)
language plpgsql
set search_path = public
as $$
declare
  v_before jsonb;
begin
  -- Not an edit anybody made: the tasks keep their "last updated".
  perform set_config('cairn.keep_updated_at', 'on', true);

  select coalesce(jsonb_object_agg(x.k, x.n), '{}'::jsonb) into v_before from (
    select 'tasks:parent-phrase' as k, count(*) as n from tasks where parent_rule = 'parent-phrase'
    union all select 'task_links:' || l.rule, count(*) from task_links l group by 1
    union all select 'task_deps:' || coalesce(d.rule, 'by hand'), count(*) from task_deps d group by 1
    union all select 'task_mentions:checkpoint', count(*) from task_mentions where task_mentions.source = 'checkpoint'
    union all select 'session_mentions:' || m.rule, count(*) from session_mentions m group by 1
  ) x;

  update tasks t
     set parent_id = c.target, parent_rule = 'parent-phrase'
    from (
      select t2.id, task_phrase_parent(t2.title, t2.description, t2.id) as target
        from tasks t2
       where t2.parent_id is null
         and (t2.title ~* '(child|part|piece|follow|under)' or t2.description ~* '(child|part|piece|follow|under)')
    ) c
   where t.id = c.id and c.target is not null and not task_is_descendant(c.target, t.id);

  insert into task_links (task_id, target_task_id, rel, rule)
  select c.id, c.target, 'follows', 'follows-phrase'
    from (
      select t2.id, t2.parent_id, task_phrase_parent(t2.title, t2.description, t2.id) as target
        from tasks t2
       where t2.parent_id is not null and t2.parent_rule is null
         and (t2.title ~* '(child|part|piece|follow|under)' or t2.description ~* '(child|part|piece|follow|under)')
    ) c
   where c.target is not null and c.target <> c.parent_id
  on conflict do nothing;

  insert into task_deps (blocked_id, blocking_id, rule)
  select t2.id, b.blocking_id, 'blocked-phrase'
    from tasks t2
    cross join lateral task_phrase_blockers(t2.title, t2.description, t2.id) b
   where (t2.title ~* '(blocked|depends)' or t2.description ~* '(blocked|depends)')
     and not exists (select 1 from task_deps d
                      where (d.blocked_id = t2.id and d.blocking_id = b.blocking_id)
                         or (d.blocked_id = b.blocking_id and d.blocking_id = t2.id))
     -- Never a loop: the blocker must not itself wait, however far down, on this task.
     and not exists (
       with recursive waits as (
         select d.blocking_id from task_deps d where d.blocked_id = b.blocking_id
         union
         select d.blocking_id from task_deps d join waits w on d.blocked_id = w.blocking_id
       )
       select 1 from waits where waits.blocking_id = t2.id)
  on conflict do nothing;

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
     order by 1, 2;
end;
$$;

revoke all on function task_links_backfill() from public;
revoke all on function session_mentions_refresh(uuid) from public;
