-- ===========================================================================
-- 094: memory for more than tasks (CAIRN memory layer, 0.27.0)
--
-- One store, grown rather than doubled: `knowledge` keeps its versions,
-- supersession, verification, files, recall telemetry, graph page and search
-- arm, and gains what a memory needs beyond "what is true":
--
--   kind      fact | preference | decision | lesson | episode
--   state     active | proposed | archived (a dream proposes, someone accepts)
--   source    which system wrote it, when that is not this workspace's own
--             agents: `cairn-os` entries are never injected into a session
--   expires_at
--
-- `entities` become anchors: a grouping, a person, an organisation, a lead, a
-- project or a system, optionally pointing at a record another system owns by
-- URI. Reference, never copy: an anchor holds the URI, never the record.
--
-- Constant defaults, so adding the columns rewrites no row; the checks are
-- added NOT VALID here and validated in 095, in their own transaction.
-- ===========================================================================

-- Fail fast rather than queue behind a long read with every later query queued
-- behind this one: on a timeout the migration rolls back; run it again.
set local lock_timeout = '3s';

alter table knowledge add column if not exists kind text not null default 'fact';
alter table knowledge add column if not exists state text not null default 'active';
alter table knowledge add column if not exists source text;
alter table knowledge add column if not exists expires_at timestamptz;

alter table knowledge drop constraint if exists knowledge_kind_check;
alter table knowledge add constraint knowledge_kind_check
  check (kind in ('fact', 'preference', 'decision', 'lesson', 'episode')) not valid;

alter table knowledge drop constraint if exists knowledge_state_check;
alter table knowledge add constraint knowledge_state_check
  check (state in ('active', 'proposed', 'archived')) not valid;

alter table knowledge drop constraint if exists knowledge_source_shape;
alter table knowledge add constraint knowledge_source_shape
  check (source is null or source ~ '^[a-z][a-z0-9-]{1,30}$') not valid;

create index if not exists knowledge_kind_active_idx
  on knowledge (kind, updated_at desc) where state = 'active';
create index if not exists knowledge_state_idx
  on knowledge (state) where state <> 'active';

comment on column knowledge.kind is
  'What the memory is: fact (learn), preference, decision, lesson, or a generated episode (a day).';
comment on column knowledge.state is
  'active, proposed (written by the nightly dream, waiting for someone to accept it) or archived.';
comment on column knowledge.source is
  'The system that wrote it when that is not this workspace: cairn-os entries are recalled on request only, never injected by context.';

-- ---------------------------------------------------------------------------
-- Anchors.
-- ---------------------------------------------------------------------------

alter table entities add column if not exists kind text not null default 'grouping';
alter table entities add column if not exists ref text;
alter table entities add column if not exists user_id uuid references app_users(id) on delete cascade;

alter table entities drop constraint if exists entities_kind_check;
alter table entities add constraint entities_kind_check
  check (kind in ('grouping', 'person', 'organisation', 'lead', 'project', 'system')) not valid;

alter table entities drop constraint if exists entities_ref_shape;
alter table entities add constraint entities_ref_shape
  check (ref is null or (ref ~ '^[a-z][a-z0-9+.-]{1,15}://[^[:space:]]+$' and length(ref) <= 420)) not valid;

create unique index if not exists entities_ref_unique on entities (ref) where ref is not null;

comment on column entities.ref is
  'The record this anchor stands for, when another system owns it (cos://, quarry://, croft://, gh://, https://). Only the URI is kept.';

-- ---------------------------------------------------------------------------
-- Two narrower scopes, as link rows like the others: none means not scoped so.
-- Relevance, not secrecy: the workspace is shared (047) and everyone reads them.
-- ---------------------------------------------------------------------------

create table if not exists knowledge_people (
  knowledge_id uuid not null references knowledge(id) on delete cascade,
  user_id      uuid not null references app_users(id) on delete cascade,
  created_at   timestamptz not null default now(),
  primary key (knowledge_id, user_id)
);
create index if not exists knowledge_people_user_idx on knowledge_people (user_id);

create table if not exists knowledge_agents (
  knowledge_id uuid not null references knowledge(id) on delete cascade,
  agent_name   text not null check (agent_name ~ '^[a-z0-9][a-z0-9_.-]{0,39}$'),
  created_at   timestamptz not null default now(),
  primary key (knowledge_id, agent_name)
);
create index if not exists knowledge_agents_agent_idx on knowledge_agents (agent_name);

-- ---------------------------------------------------------------------------
-- One typed link table. Nullable foreign keys plus one check (059's pattern),
-- so a cascade stays a real cascade. A URI target is the way out of Croft.
-- ---------------------------------------------------------------------------

create table if not exists knowledge_links (
  id                 uuid primary key default gen_random_uuid(),
  knowledge_id       uuid not null references knowledge(id) on delete cascade,
  rel                text not null
                     check (rel in ('about', 'relates', 'supports', 'contradicts', 'derived_from', 'supersedes', 'follows')),
  target_knowledge_id uuid references knowledge(id) on delete cascade,
  target_task_id     uuid references tasks(id) on delete cascade,
  target_subject_id  uuid references subjects(id) on delete cascade,
  target_entity_id   uuid references entities(id) on delete cascade,
  target_session_id  uuid references sessions(id) on delete cascade,
  target_uri         text check (target_uri is null or (target_uri ~ '^[a-z][a-z0-9+.-]{1,15}://[^[:space:]]+$' and length(target_uri) <= 420)),
  reason             text check (reason is null or length(reason) <= 500),
  origin             text not null default 'explicit' check (origin in ('body', 'explicit', 'dream')),
  actor_type         text check (actor_type is null or actor_type in ('human', 'agent')),
  actor_id           text,
  created_at         timestamptz not null default now(),
  constraint knowledge_links_one_target check (num_nonnulls(
    target_knowledge_id, target_task_id, target_subject_id, target_entity_id, target_session_id, target_uri) = 1),
  constraint knowledge_links_not_self check (target_knowledge_id is null or target_knowledge_id <> knowledge_id)
);

create unique index if not exists knowledge_links_unique on knowledge_links (
  knowledge_id, rel,
  coalesce(target_knowledge_id::text, target_task_id::text, target_subject_id::text,
           target_entity_id::text, target_session_id::text, target_uri));
create index if not exists knowledge_links_knowledge_idx on knowledge_links (target_knowledge_id) where target_knowledge_id is not null;
create index if not exists knowledge_links_task_idx on knowledge_links (target_task_id) where target_task_id is not null;
create index if not exists knowledge_links_subject_idx on knowledge_links (target_subject_id) where target_subject_id is not null;
create index if not exists knowledge_links_entity_idx on knowledge_links (target_entity_id) where target_entity_id is not null;
create index if not exists knowledge_links_session_idx on knowledge_links (target_session_id) where target_session_id is not null;
create index if not exists knowledge_links_uri_idx on knowledge_links (target_uri) where target_uri is not null;

comment on table knowledge_links is
  'Typed edges from a memory to another memory, a task, a subject, an anchor, a session or a URI. origin=body rows are kept by trigger from [[slug]] and bare task refs in the body.';

-- ---------------------------------------------------------------------------
-- What the nightly dream proposes and somebody settles. Contradictions are a
-- person's to settle; the rest an agent may accept within a nightly cap, and
-- never the agent that proposed it.
-- ---------------------------------------------------------------------------

create table if not exists memory_proposals (
  id              uuid primary key default gen_random_uuid(),
  op              text not null check (op in ('promote', 'supersede', 'archive', 'contradiction')),
  knowledge_id    uuid not null references knowledge(id) on delete cascade,
  other_id        uuid references knowledge(id) on delete cascade,
  reason          text check (reason is null or length(reason) <= 500),
  proposed_by     text not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null default now() + interval '30 days',
  decision        text check (decision is null or decision in ('accepted', 'rejected', 'expired')),
  decided_at      timestamptz,
  decided_by      text,
  decided_by_type text check (decided_by_type is null or decided_by_type in ('human', 'agent')),
  constraint memory_proposals_pair check ((op in ('supersede', 'contradiction')) = (other_id is not null))
);

create unique index if not exists memory_proposals_open_unique
  on memory_proposals (op, knowledge_id, coalesce(other_id::text, '')) where decision is null;
create index if not exists memory_proposals_decided_idx on memory_proposals (decided_at desc) where decided_at is not null;

-- One row per dream that applied, so a night is applied once and its caps can be read.
create table if not exists memory_dreams (
  day        date not null,
  stamp      text not null,
  actor_id   text not null,
  summary    jsonb not null default '{}'::jsonb,
  applied_at timestamptz not null default now(),
  primary key (day)
);

-- ---------------------------------------------------------------------------
-- The new activity events, rebuilt from 087's list. NOT VALID; 095 validates.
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
    'memory_forgotten_about', 'memory_dreamed'
  )) not valid;
