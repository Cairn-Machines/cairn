-- ===========================================================================
-- 104: every company record an anchor, and sessions and tasks joined to them
-- (COS-2417)
--
-- Two stores with real links: Cairn OS keeps what the company knows, Croft
-- what code and systems know. Cairn OS writes one anchor per record it owns
-- (the organisation, a member, a client, a lead, a chantier, a subject) under
-- its own sync key, holding the cos:// address, the kind and the short ref
-- people type (P-12, L-3), never a title or a state: those are read live.
--
--   entities.kind      adds 'subject' (a Cairn OS subject); 'org' is a cos kind
--   entities.alias     the short ref, unique per ledger
--   session_anchors    a session joined to an anchor, and by which rule:
--                      explicit (CAIRN_ABOUT), cos-cli (a cairn-os command the
--                      session ran on that record), task, project
--   task_anchors       a task about a record (tasks.external_ref is unique,
--                      so it cannot carry one client on several tasks)
--   sessions.stub      a company session: times, agent, task refs and files,
--                      never its words, which stay in Cairn OS
--   sessions.schedule_key / schedule_runs
--                      one row per schedule per day for repeated sweeps
--
-- Install only: the task and project joins of sessions recorded before this
-- are written by hand after the deploy (scripts/anchors-backfill.mjs
-- --dry-run first), as 101 and 103 left theirs. Constant defaults, so adding
-- the columns rewrites no row; the checks are validated in 105.
-- ===========================================================================

set local lock_timeout = '3s';

alter table entities add column if not exists alias text;

alter table entities drop constraint if exists entities_kind_check;
alter table entities add constraint entities_kind_check
  check (kind in ('grouping', 'person', 'organisation', 'lead', 'project', 'system', 'subject')) not valid;

alter table entities drop constraint if exists entities_alias_shape;
alter table entities add constraint entities_alias_shape
  check (alias is null or (ref is not null and alias ~ '^[A-Z]{1,6}(-[0-9]{1,9})?$')) not valid;

-- The ledger is the URI's host: cos://<ledger>/<kind>/<id>.
create unique index if not exists entities_alias_unique
  on entities (split_part(ref, '/', 3), alias) where alias is not null;
create index if not exists entities_alias_idx on entities (alias) where alias is not null;

comment on column entities.alias is
  'The short ref people and agents type for the record (P-12, L-3, ORG), unique per ledger. Says nothing about the record.';

alter table sessions add column if not exists stub boolean not null default false;
alter table sessions add column if not exists schedule_key text;
alter table sessions add column if not exists schedule_runs text[] not null default '{}';

alter table sessions drop constraint if exists sessions_schedule_key_shape;
alter table sessions add constraint sessions_schedule_key_shape
  check (schedule_key is null or (length(schedule_key) <= 120 and schedule_key !~ '[[:space:]]')) not valid;

comment on column sessions.stub is
  'A company session (joined to a client, lead, member or subject): kept as times, agent, task refs and files; its words live in Cairn OS.';
comment on column sessions.schedule_key is
  'The schedule a scheduled run belongs to (a cron id, or a hash of its prompt): one row per owner, schedule and day.';

-- The row one owner's runs of a schedule share on a day. Its external id carries the owner
-- (schedule:<owner>:<key>:<day>) and the server alone writes it: a client cannot name another
-- owner's row. No row has a schedule key yet, so the build is immediate.
create unique index if not exists sessions_schedule_row_owner
  on sessions (owner_user_id, platform_source, external_id) where schedule_key is not null;

create table if not exists session_anchors (
  session_id uuid not null references sessions(id) on delete cascade,
  entity_id  uuid not null references entities(id) on delete cascade,
  rule       text not null check (rule in ('explicit', 'cos-cli', 'task', 'project')),
  created_at timestamptz not null default now(),
  primary key (session_id, entity_id, rule)
);
create index if not exists session_anchors_entity_idx on session_anchors (entity_id, session_id);

comment on table session_anchors is
  'A session joined to an anchor: explicit (CAIRN_ABOUT), cos-cli (a cairn-os command on the record), task (task_anchors), project (project_entities). Never from summary text.';

create table if not exists task_anchors (
  task_id      uuid not null references tasks(id) on delete cascade,
  entity_id    uuid not null references entities(id) on delete cascade,
  rule         text not null default 'explicit' check (rule in ('explicit', 'sync')),
  actor_type   text check (actor_type is null or actor_type in ('human', 'agent')),
  actor_id     text,
  created_at   timestamptz not null default now(),
  primary key (task_id, entity_id)
);
create index if not exists task_anchors_entity_idx on task_anchors (entity_id);

comment on table task_anchors is
  'A task about a record another system owns. Every session that works the task joins the anchor (rule task).';

-- ---------------------------------------------------------------------------
-- The derived joins, kept by trigger: a session's task and project rows are
-- recomputed from its task_refs and project_id, and a new task or project
-- binding reaches the sessions already recorded.
-- ---------------------------------------------------------------------------

create or replace function session_anchors_derive(p_session uuid) returns void
language plpgsql
set search_path = public
as $$
begin
  delete from session_anchors where session_id = p_session and rule in ('task', 'project');
  insert into session_anchors (session_id, entity_id, rule)
  select distinct p_session, ta.entity_id, 'task'
    from sessions s
    cross join lateral unnest(s.task_refs) r(ref)
    join task_anchors ta on ta.task_id = task_ref_id(split_part(r.ref, '-', 1), split_part(r.ref, '-', 2)::int)
   where s.id = p_session and r.ref ~ '^[A-Z][A-Z0-9]{0,9}-[0-9]{1,6}$'
  on conflict do nothing;
  insert into session_anchors (session_id, entity_id, rule)
  select p_session, pe.entity_id, 'project'
    from sessions s
    join project_entities pe on pe.project_id = s.project_id
    join entities e on e.id = pe.entity_id and e.ref is not null
   where s.id = p_session
  on conflict do nothing;
end
$$;

create or replace function session_anchors_from_session() returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform session_anchors_derive(new.id);
  return null;
end
$$;

drop trigger if exists session_anchors_sync on sessions;
create trigger session_anchors_sync
  after insert or update of task_refs, project_id on sessions
  for each row execute function session_anchors_from_session();

-- Every ref a task has gone by: its project's key now, and any former key.
create or replace function task_refs_of(p_task uuid) returns text[]
language sql
stable
set search_path = public
as $$
  select array(
    select p.key || '-' || t.number from tasks t join projects p on p.id = t.project_id where t.id = p_task
    union
    select f.key || '-' || t.number from tasks t join project_former_keys f on f.project_id = t.project_id
     where t.id = p_task and t.created_at < f.retired_at)
$$;

create or replace function session_anchors_from_task_anchor() returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_session uuid;
begin
  if tg_op = 'INSERT' then
    insert into session_anchors (session_id, entity_id, rule)
    select s.id, new.entity_id, 'task' from sessions s where s.task_refs && task_refs_of(new.task_id)
    on conflict do nothing;
    return null;
  end if;
  for v_session in select s.id from sessions s where s.task_refs && task_refs_of(old.task_id) loop
    perform session_anchors_derive(v_session);
  end loop;
  return null;
end
$$;

drop trigger if exists session_anchors_task_sync on task_anchors;
create trigger session_anchors_task_sync
  after insert or delete on task_anchors
  for each row execute function session_anchors_from_task_anchor();

create or replace function session_anchors_from_project_entity() returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into session_anchors (session_id, entity_id, rule)
    select s.id, new.entity_id, 'project'
      from sessions s join entities e on e.id = new.entity_id and e.ref is not null
     where s.project_id = new.project_id
    on conflict do nothing;
    return null;
  end if;
  delete from session_anchors sa using sessions s
   where sa.entity_id = old.entity_id and sa.rule = 'project' and sa.session_id = s.id and s.project_id = old.project_id;
  return null;
end
$$;

drop trigger if exists session_anchors_project_sync on project_entities;
create trigger session_anchors_project_sync
  after insert or delete on project_entities
  for each row execute function session_anchors_from_project_entity();

-- ---------------------------------------------------------------------------
-- A stub keeps no words. 059's guard coalesced every prose field from the old
-- row, which would bring a company session's words back on its next post.
-- ---------------------------------------------------------------------------

create or replace function guard_session_no_reopen() returns trigger
language plpgsql as $$
begin
  if old.ended_at is not null and new.ended_at is null then
    raise exception 'Session already ended; cannot checkpoint.' using errcode = 'PZ001';
  end if;

  new.stub := old.stub or new.stub;
  if new.stub then
    new.request := null;
    new.learned := null;
    new.completed := null;
    new.next_steps := null;
  else
    new.request := coalesce(new.request, old.request);
    new.learned := coalesce(new.learned, old.learned);
    new.completed := coalesce(new.completed, old.completed);
    new.next_steps := coalesce(new.next_steps, old.next_steps);
  end if;
  new.project_id := coalesce(new.project_id, old.project_id);
  new.cwd := coalesce(new.cwd, old.cwd);
  new.started_at := coalesce(new.started_at, old.started_at);
  new.files := case when new.files = '[]'::jsonb then old.files else new.files end;
  new.task_refs := case when new.task_refs = '{}'::text[] then old.task_refs else new.task_refs end;
  new.tool_calls := coalesce(new.tool_calls, old.tool_calls);
  new.scheduled := old.scheduled or new.scheduled;
  new.memory_source := coalesce(new.memory_source, old.memory_source);
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- Merging one record into another (a client merged, a lead moved): every
-- link, scope, binding and join moves to the survivor, then the old anchor
-- goes. Pairs the survivor already has are kept once.
-- ---------------------------------------------------------------------------

create or replace function anchor_merge(p_from uuid, p_to uuid) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_links int;
  v_scopes int;
  v_projects int;
  v_sessions int;
  v_tasks int;
begin
  if p_from = p_to then
    raise exception 'An anchor cannot be merged into itself.' using errcode = 'check_violation';
  end if;
  insert into knowledge_links (knowledge_id, rel, target_entity_id, reason, origin, actor_type, actor_id, actor_key_id, created_at)
  select knowledge_id, rel, p_to, reason, origin, actor_type, actor_id, actor_key_id, created_at
    from knowledge_links where target_entity_id = p_from
  on conflict do nothing;
  get diagnostics v_links = row_count;
  delete from knowledge_links where target_entity_id = p_from;

  insert into knowledge_entities (knowledge_id, entity_id, created_at)
  select knowledge_id, p_to, created_at from knowledge_entities where entity_id = p_from
  on conflict do nothing;
  get diagnostics v_scopes = row_count;

  insert into project_entities (project_id, entity_id, created_at)
  select project_id, p_to, created_at from project_entities where entity_id = p_from
  on conflict do nothing;
  get diagnostics v_projects = row_count;

  insert into session_anchors (session_id, entity_id, rule, created_at)
  select session_id, p_to, rule, created_at from session_anchors where entity_id = p_from
  on conflict do nothing;
  get diagnostics v_sessions = row_count;

  insert into task_anchors (task_id, entity_id, rule, actor_type, actor_id, created_at)
  select task_id, p_to, rule, actor_type, actor_id, created_at from task_anchors where entity_id = p_from
  on conflict do nothing;
  get diagnostics v_tasks = row_count;

  delete from entities where id = p_from;
  return jsonb_build_object('links', v_links, 'scopes', v_scopes, 'projects', v_projects, 'sessions', v_sessions, 'tasks', v_tasks);
end
$$;

-- The past's task and project joins, by hand after the deploy
-- (scripts/anchors-backfill.mjs, --dry-run first): before and after per rule.
create or replace function session_anchors_backfill()
returns table (rule text, before bigint, after bigint)
language plpgsql
set search_path = public
as $$
declare
  v_before jsonb;
  v_session uuid;
begin
  select coalesce(jsonb_object_agg(x.rule, x.n), '{}') into v_before
    from (select sa.rule, count(*) as n from session_anchors sa group by sa.rule) x;
  for v_session in
    select distinct s.id from sessions s
     where (s.project_id is not null and exists (
              select 1 from project_entities pe join entities e on e.id = pe.entity_id
               where pe.project_id = s.project_id and e.ref is not null))
        or (cardinality(s.task_refs) > 0 and exists (select 1 from task_anchors))
  loop
    perform session_anchors_derive(v_session);
  end loop;
  return query
    select r.rule, coalesce((v_before ->> r.rule)::bigint, 0),
           (select count(*) from session_anchors sa where sa.rule = r.rule)
      from unnest(array['explicit', 'cos-cli', 'task', 'project']) r(rule);
end
$$;

revoke all on function session_anchors_derive(uuid) from public;
revoke all on function task_refs_of(uuid) from public;
revoke all on function anchor_merge(uuid, uuid) from public;
revoke all on function session_anchors_backfill() from public;

-- ---------------------------------------------------------------------------
-- The merge event, rebuilt from 094's list. NOT VALID; 105 validates.
-- ---------------------------------------------------------------------------

alter table task_activity_events
  drop constraint if exists task_activity_events_event_check;

alter table task_activity_events
  add constraint task_activity_events_event_check
  check (event in (
    'created', 'status_changed', 'priority_changed', 'type_changed',
    'renamed', 'labels_changed', 'due_date_changed', 'body_edited',
    'assignee_changed',
    'resolved', 'resolution_revised', 'resolution_withdrawn',
    'marked_duplicate', 'duplicate_cleared',
    'claimed', 'released', 'blocked', 'unblocked',
    'git_commit', 'git_push', 'run_result', 'run_link',
    'checkpointed', 'auto_checkpointed', 'attachment_added', 'attachment_removed',
    'dependency_added', 'dependency_removed',
    'project_created', 'project_renamed', 'project_key_changed',
    'project_archived', 'project_restored', 'project_deleted',
    'project_described',
    'task_deleted', 'knowledge_deleted',
    'subject_created', 'subject_stage_changed', 'subject_archived', 'subject_restored',
    'subject_deleted', 'handed_off', 'handoff_taken_back',
    'subject_promoted',
    'comment_edited',
    'knowledge_linked', 'knowledge_forgotten', 'knowledge_proposed',
    'knowledge_accepted', 'knowledge_rejected', 'anchor_created',
    'memory_forgotten_about', 'memory_dreamed',
    'anchor_merged'
  )) not valid;
