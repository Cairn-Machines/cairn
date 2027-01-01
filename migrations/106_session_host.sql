-- ===========================================================================
-- 106: which machine a session ran on
--
-- Two machines of one person share the agent name and often the cwd, so a
-- session did not say where it ran. The CLI already sends X-Cairn-Host on
-- every request; the sessions upsert now keeps it. Self-reported, null when
-- the client shares no location, and null for every row written before this.
--
-- Nullable with no default: no row is rewritten, no trigger fires, and the
-- previous release keeps writing while this is applied.
-- ===========================================================================

set local lock_timeout = '3s';

alter table sessions add column if not exists host text;

comment on column sessions.host is
  'The machine that recorded the session, from X-Cairn-Host. Self-reported: a diagnostic, never an authorization input.';
