-- ===========================================================================
-- 097: recall and erasure, as functions the API calls
--
-- memory_candidates is the full-text half of recall_memory: the two arms of
-- 055 (a row matching at least half the distinctive terms ranks as precise,
-- the OR arm catches the rest), length-normalised as in 064. The rest of the
-- score (scope, kind, recency, the superseded penalty, one hop of links) is
-- pure arithmetic and lives in src/lib/memory-rank.ts, where it is tested.
--
-- knowledge_erase is forgetting for real: `unlearn` deletes the row and
-- leaves its words in the reads, the returned slugs and the deletion event.
-- This removes the row, its revisions, links and proposals, the reads by its
-- slug, the slug from every search's returned list and any earlier deletion
-- event that carried its title. One transaction; the caller logs a body-free
-- event.
-- ===========================================================================

-- Fail fast rather than queue behind a long read with every later query queued
-- behind this one: on a timeout the migration rolls back; run it again.
set local lock_timeout = '3s';

create or replace function memory_candidates(
  p_terms  text[],
  p_kinds  text[],
  p_states text[],
  p_ids    uuid[],
  p_limit  integer
) returns table (
  id               uuid,
  slug             text,
  title            text,
  body             text,
  kind             text,
  state            text,
  source           text,
  rank             real,
  matched          integer,
  superseded       boolean,
  verified_at      timestamptz,
  created_at       timestamptz,
  updated_at       timestamptz,
  last_recalled_at timestamptz
)
language sql
stable
set search_path = public
as $$
  with terms as (
    select distinct t
      from unnest(coalesce(p_terms, '{}'::text[])) as raw(x)
      cross join lateral (select lower(regexp_replace(x, '[^[:alnum:]]', '', 'g')) as t) c
     where length(t) > 1
  ),
  q as (
    select case when count(*) = 0 then null
                else to_tsquery('english', string_agg(t, ' | ')) end as query,
           count(*)::int as n
      from terms
  )
  select k.id, k.slug, k.title, k.body, k.kind, k.state, k.source,
         case when q.query is null then 1::real
              else ts_rank(k.search_vector, q.query, 1 | 32) end,
         case when q.query is null then 0
              else (select count(*)::int from terms where k.search_vector @@ plainto_tsquery('english', terms.t)) end,
         k.superseded_by is not null,
         k.verified_at, k.created_at, k.updated_at, rs.last_recalled_at
    from knowledge k
    cross join q
    left join knowledge_recall_state rs on rs.knowledge_id = k.id
   where (q.query is null or k.search_vector @@ q.query)
     and (p_ids is null or k.id = any (p_ids))
     and (p_kinds is null or k.kind = any (p_kinds))
     and (p_states is null or k.state = any (p_states))
     and (k.expires_at is null or k.expires_at > now())
   order by 8 desc, k.updated_at desc
   limit greatest(1, least(coalesce(p_limit, 100), 500))
$$;

comment on function memory_candidates(text[], text[], text[], uuid[], integer) is
  'Full-text candidates for recall_memory: rank (ts_rank 1|32) and how many distinct terms each matched. Scoring is src/lib/memory-rank.ts.';

create or replace function knowledge_erase(p_id uuid) returns text
language plpgsql
set search_path = public
as $$
declare
  v_slug  text;
  v_title text;
begin
  select slug, title into v_slug, v_title from knowledge where id = p_id for update;
  if v_slug is null then return null; end if;

  delete from knowledge_revisions where knowledge_id = p_id;
  delete from knowledge_links where knowledge_id = p_id or target_knowledge_id = p_id;
  delete from memory_proposals where knowledge_id = p_id or other_id = p_id;
  delete from knowledge_reads where replace(lower(btrim(slug)), '_', '-') = v_slug;
  -- A search whose words name the entry (its slug, or every word of its
  -- title) is the entry's text too: the row goes, not only the slug.
  delete from search_events
   where position(v_slug in lower(coalesce(query, ''))) > 0
      -- A title's words only when there are three or more: a short one would sweep unrelated searches.
      or (coalesce(array_length(tsvector_to_array(to_tsvector('simple', v_title)), 1), 0) >= 3
          and to_tsvector('simple', coalesce(query, '')) @@ plainto_tsquery('simple', v_title));
  update search_events
     set returned_slugs = array_remove(returned_slugs, v_slug)
   where returned_slugs @> array[v_slug];
  -- Every event keyed by it, on a task or not, whichever end of a link it was.
  delete from task_activity_events
   where event <> 'knowledge_forgotten'
     and (data->>'slug' = v_slug or data->>'to' = v_slug or data->>'other' = v_slug);
  delete from knowledge where id = p_id;
  return v_slug;
end;
$$;

comment on function knowledge_erase(uuid) is
  'Erase one memory and every trace keyed by it (revisions, links, proposals, reads, returned slugs, earlier events naming it). Returns its slug, or null.';
