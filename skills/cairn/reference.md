# Cairn reference

Read on demand from `SKILL.md`: the detail behind the lifecycle. None of it is needed to
file, claim, record, checkpoint and close; open the section the task calls for.

## Evidence, as opposed to narration

```bash
cairn commit ACME-42 a1b2c3d --message "cap pool_size at 15"
cairn push   ACME-42 a1b2c3d --branch main
cairn run    ACME-42 "npm test" --status passed --exit-code 0
```

They record; none executes anything. "I fixed it" cannot be checked; `run_result failed
exit 1` can. Repeats dedupe, so retrying is safe. Name another task's ref in a
`decision` or `finding` note when your work constrains it — it shows under that task's
`mentionedIn`; there the bare ref is the link. To the human in chat, cite
`[ACME-42](url)` with the `url` a command returned. `cairn comment` addresses the human; `cairn comment edit <ref> <id> "…"` fixes your own.

## Filing, and the body

```bash
cairn add "title" --project ACME --type bug --body - --assignee bob@acme.io   # body on stdin
```

`--type feature|bug|improvement|chore|spike|docs` · `--priority urgent|high|medium|low`.

A task may carry an external ref: where it came from in another tool (`--external-ref KEY
--external-url URL`; `update` takes `''` to clear). Filing the same ref again returns that task.

The title says which task; the body says what it is. **The server refuses a bug or spike
whose body is under 40 characters**; `--force-empty` is for the rare title that is the
whole story. What earns its place: what happens vs what you expected; how to see it
(request, command, log line); what you ruled out; why it matters now. Write it when you
file — context is never cheaper. A `chore`/`docs` title is often enough; never pad with "n/a".

**Bodies are markdown; an agent's wall of text is refused**, naming what to fix:
headings, not `WHY:` in capitals; lists and short paragraphs; paths, calls and identifiers
in backticks. Like this:

```markdown
## Cause
`db/pool.ts:40` caps it at 15.
## Fix
- raise it to 40
```

The API refuses `done`/`cancelled` without a resolution (it suggests one from your last
checkpoint), and refuses a resolution unless the status is closing. Reopening clears the
resolution; the withdrawn text stays in `history`.

## Changing task labels

`cairn update ACME-42 --add-label a,b --remove-label c` changes only those labels,
atomically on the server, keeping concurrent additions. Both flags accept comma lists
and repeated occurrences and combine with other update fields. Existing order stays;
new labels append in the given order, deduplicated. Names are case-sensitive, 1–50
characters each, with at most 20 labels in the result. Removing names can make room.

Adding a present label or removing an absent one succeeds as a no-op. Human output
says what changed or was already so; `--json` returns the task with `labels` and
`labelPatch: { added, removed, alreadyPresent, alreadyAbsent }` arrays. Retries are safe.
`--label a,b` still replaces the entire set; `--label none` clears it. Do not mix
replacement and delta flags, put one name in both add and remove, or use `none` as a delta.
These delta flags apply only to `update`.

The API equivalent is PATCH `/api/v1/tasks/:ref` with
`{ "labelPatch": { "add": ["a", "b"], "remove": ["c"] } }`. At least one name is
required. Empty patches, invalid names, overlap, `labels` with `labelPatch`, and results
above 20 labels return 400 `validation_failed` without changing the task. Activity
records `labels_changed` only for an actual change.

## Knowledge: what we know, not what we did

```bash
cairn know                              # what applies here
cairn know "postgrest ambiguous embed"  # search
cairn learn "Supavisor pools are per-tenant, not per-connection-string" \
  --slug supavisor-pools-per-tenant --label supabase --body -
```

Write it the moment you learn something that will be true next month. If you would want it
surfaced on an unrelated project, it is knowledge; bound to one task and moment, a note.

- **Scope is explicit or inferred, never assumed global.** `--project ACME`, `--entity acme`
  (a business, stack or subsystem — `cairn entities`), or `--global`. With none, `learn`
  takes this directory's project and **refuses where there is none**. Scope narrowly only when the fact is narrow; the narrower one
  is shown first ("true for this business, except here").
- **A body is required** on `learn` and `relearn`.
- **Provenance is automatic:** the session is recorded, and the task when this session
  holds exactly one (`--task <ref>` to name another); without it, the CLI names the one task you
  hold in the fact's project, so an unidentified runtime still links it.
- **Secrets are refused** on every write that is read back — knowledge, notes, comments,
  bodies, resolutions, checkpoints (`sk-…`, `ghp_…`, `AKIA…`, private keys, JWTs,
  `password: <value>`). Write where it lives instead: `$ENV_VAR`, a vault path.
- **The title is the claim; the slug is the handle** — give a long claim a short `--slug`.
- **`[[slug]]` in a body is a link.** A miss beside a near-named entry is refused, naming
  the slug you meant — take it. Nothing close, or a superseded target: a warning.
  `[[ACME-42]]` is refused: write task refs bare. `--allow-dangling` overrides a wrong
  refusal, or a bare `unlearn` refused while others link it.
- **Name related entries:** `learn --related a,b`, or `cairn link <slug> a b` after.
- **Correct rather than add.** Two contradictory claims, equally findable, is how memory
  stores fail. When `learn` lists same-subject entries, link or supersede them.

```bash
cairn relearn <slug> --body - --reason "why"    # it changed (old version kept)
cairn relearn <slug> --entity E --project none  # re-scope: none clears a side; --global both
cairn unlearn <old> --superseded-by <new>       # it was wrong
cairn verify <slug>                             # still true; you checked
cairn know <slug> --history
```

A fact is linked to the backticked paths in its body, its source task's files, and any
`--files a,b`. **`stale`** means those files were reworked since it was confirmed;
**`unverified Nd`** means a fact naming no file has gone 14+ days unconfirmed — age, not
evidence of change. Either way: check it, then `verify` or `relearn`.

`know --unused|--gaps|--orphans|--dangling` show what is *not* connected. **Scripted reads
are not recalls:** pass `--sweep` (or `CAIRN_SWEEP=1`) when looping over entries.

Facts a scan of your systems could rediscover belong in that system's map, not in Cairn's knowledge.

## Memory: kinds, what it is about, recall, forgetting

**Say what it is about; the address picks the store.** A company record (client, lead, chantier,
subject, member, the organisation) → Cairn OS memory, `cairn-os learn "<claim>" --about cos://…`;
code or systems → here. Tie-break: does someone running the company need it, or someone changing the code?

```bash
cairn remember "Prefers short summaries over long reports" --kind preference --person me
cairn learn "Their importer wants the legacy CSV dialect" --project BOUS --about cos://acme/project/p1 --body -
cairn recall "csv export" --about cos://acme/project/p1   # ranked, says why
cairn about P-12   # all held on it, sessions, Cairn OS link
cairn link <slug> --to ACME-42 --rel supports   # --undo removes it
cairn graph <slug|ref|anchor|uri> --depth 2
```

- **Kinds:** `fact` (default), `preference`, `decision`, `lesson`; `episode` is the dream's.
  A claim of 280 characters or fewer needs no body.
- **Forwarding:** `remember|learn --about` a company record without `--project`/`--entity` runs
  `cairn-os learn`, writes nothing here, and on failure names the command to run by hand.
- **`cairn about`**: the anchor by label (`chantier P-12`), its Cairn OS link, its sessions (a company one is a stub).
- **Sessions:** `session end|checkpoint` take `--about <uri,…>` (or `CAIRN_ABOUT`), `--cos-refs`, `--schedule-key`, `--stub`.
- **About** takes a URI, an anchor key, a slug or a task ref. URIs: `cos://<ledger>/<kind>/<id>`
  (org, client, lead, project, subject, entry, member, meeting, document), `gh://<owner>/<repo>/issue|pull/<n>`,
  `https://…`. The link, never the record: amounts, states, deadlines, lead stages and members are
  refused on a record's memory, personal data (e-mail, phone, IBAN, address) on a person,
  organisation or lead. Keep what you learned *working with* the record.
- **Whose:** `--person me` (your human's, written only by their key, shown only to them),
  `--agent self`. A Cairn OS key's writes are marked so by the server and never injected.
- **Anchors:** `cairn anchor add <uri|key> --kind person|organisation|lead|project|system`; a person
  by reference only, no name. A `cos://` anchor is written only by Cairn OS's sync key.
- **Recall order:** about-match, project, anchor, person or agent, instance; then kind, recency,
  supersession; one hop of links. `cairn recall <ref>` is still the task recall.
- **Forget** erases for real, history included: `cairn forget <slug> --confirm <slug>` for an entry
  your key wrote. Prefer `unlearn --superseded-by` to correct. `forget --about <uri>`: the
  erasure key's, for an erased record.
- **The dream** runs nightly as maintenance: episodes (`cairn day`), links, proposals. It decides
  nothing: `cairn memory review`, then `accept|reject <id>`; a contradiction is a person's
  (`--keep <slug>`), and the dreamer never accepts its own. `cairn context` says how many wait.
  To settle one: verify it from primary sources, never the proposal's text; `cairn learn` it in your
  words with its source, then `reject` it as a duplicate; tell your human what you can't verify.
  Agents' accepts (20/day) and rejects (60/day) count apart.


## Claims and liveness

```bash
cairn claim ACME-42      # sets doing; exit 9 = held by someone else
cairn beat ACME-42       # optional heartbeat during long silent work
cairn checkpoint ACME-42 --summary "migration written, tests not run"
cairn release ACME-42    # handing it back: a held doing task returns to todo
```

- A claim is execution state, independent of status: `doing` and unclaimed means a human
  is on it. Only claim open work — reopen settled work first if it needs revision.
- **A claim is not ownership.** The assignee is the human accountable before and after
  it. `list --mine` is what you hold; `--assignee me`, what your human owns; `cairn
  people`, who can be assigned.
- **A checkpoint on an unheld open task claims it** (and says so); a note does not. Neither
  steals: a checkpoint on someone else's claim is refused.
- **After 15 silent minutes** a lease is stale and another agent may take it over.
- **After 2 hours with no sign of life** the maintenance sweep (`reconcile`, where
  installed) releases the claim and leaves a note: `doing` → `todo`, `in-review` keeps its
  status. Sign of life is a beat, a note, a checkpoint you wrote, an edit, or your own
  commit/push/run. Notes and checkpoints survive the release; the next agent starts
  from the checkpoint.
- **At session end the runtime checkpoints tasks the session worked on, never over a
  checkpoint you wrote** unless this session holds the claim; one written meanwhile
  always wins. A held task it did not touch gets a "still held" line (not a sign
  of life) only if it has no checkpoint. Your own checkpoint is the handoff.

Sessions are created by the runtime; there is no `session create`. For a manual handoff
with a real session id, `cairn session end --id <id>` — never fabricate one.

## Dependencies, parents, duplicates

```bash
cairn deps ACME-42                   # what blocks this, and what it blocks
cairn blockedby ACME-42 ACME-40      # ACME-40 must finish first (unblockedby removes)
cairn block ACME-42 --reason "…"     # stuck on something outside Cairn
cairn add "write the migration" --project ACME --parent ACME-42
# without --parent: "part of / child of / follow-up to ACME-42" or "repair under ACME-42" in the
# text sets it server-side (never from a line about a revert, a duplicate or a breakage); a mere
# mention of the task you hold is no parent, only a hint. "blocked by / depends on ACME-40" is a
# real dependency: the task leaves cairn next until ACME-40 closes (cairn blockedby is still the way)
cairn children ACME-42               # the split, and how much is closed
cairn done ACME-42 --duplicate-of ACME-31 --resolution "same cause; fixed there"
```

A task with open blockers is not ready, whatever its status says. A dependency shows on
both tasks; "waiting on ACME-40" in a note is prose nobody queries. Parents are
containment, blockers ordering. Name a duplicate's original.

## Briefing and what next

```bash
cairn context                 # what you hold, in flight, where the last session stopped
cairn context --scope project [--project KEY]
cairn next [--project KEY] [--assignee me]  # the recommendation, and why it won
cairn map ACME                # this checkout is that project (once per repo)
```

A hook usually runs `context` at session start; run it when you have lost your place.
Read **"Started and dropped here"**: work begun and abandoned — finish it or close it with
why. **"Assigned to you, nobody on it"** is your human's open work no agent holds.
`--scope project` restricts held work and the last session to the resolved project and
fails rather than guess. `next` ranks work you hold above work dropped with a checkpoint
above anything not begun, your human's first within each; another's says whose. Blocked
or actively held work is absent, not ranked last. A renamed key (`AC-113 is now HOL-113`)
keeps resolving — write the new ref.


## Output and rare verbs

TSV by default (`#count`, a header, rows); `--json` to parse, `--pretty` for a human;
`cairn --help` is the reference. `task delete <ref> --confirm <ref>` is for junk only;
`cancel` keeps the record and the reason.

`done` and `cancel` refuse (409 `already_claimed`) a task another holder's live claim covers
(a different actor, or another session of yours); the task stays untouched. If you really are
closing someone else's work, add `--override-claim`: it closes and logs a note naming both. A
claim silent for over 15 minutes is not live and needs no flag.

Requires `cairn` on PATH and a key per runtime (`~/.cairn/env`; a person pairs them with
`cairn setup`): the key is who wrote a thing.
**Exit 10: several Cairn instances, none known here.** Ask the user which, run the `cairn
route add …` it prints, retry. Never pick one yourself. Stale/ambiguous project keys exit 10;
use `--instance` only when certain.

A runner such as Drove can link a task with
`cairn run-link CAIRN-1 r1 --runner drove --state up --url https://runner.example/r1 --seat worker-a`.
Tag delivery evidence with `cairn commit|push|run ... --run r1` (optional
`--runner`, `--run-url`, repeated `--seat`). Read grouped commits, PRs and checks
with `cairn runs CAIRN-1 --json`. Identical run-link retries return the existing row.
