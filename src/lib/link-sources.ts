/**
 * Every source of links, one row each (CAIRN-463).
 *
 * A rule that turns written text into a link lives in SQL (migration 100) and
 * is named here once, with the kind the map draws it as and the words Vitals
 * uses for it. A new source is a new row in the migration and a new row here;
 * nothing else has to learn its name.
 */
export const LINK_KINDS = ['link', 'dream', 'reference', 'guess', 'anchor', 'mention', 'learned', 'work'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

/** What each kind means, for the legend and the hover card. */
export const KIND_LABEL: Record<LinkKind, string> = {
  link: 'linked by a person or an agent',
  dream: 'linked by the nightly dream',
  reference: '[[reference]] between entries',
  guess: 'a reference read as its nearest name',
  anchor: 'tied to a client or a system',
  mention: 'names a task or a subject',
  learned: 'learned on this task or session',
  work: 'task to task: parent, blocks, names',
}

export type LinkSource = {
  /**
   * `knowledge_links.rule` (or its origin when it has no rule), `task:<source>` for a task_mentions row,
   * or the rule of a task_links, task_deps, tasks.parent_rule or session_mentions row.
   */
  id: string
  kind: LinkKind
  label: string
  /** Who made it: kept by a trigger from the text, a person or an agent, or the nightly dream. */
  by: 'text' | 'author' | 'dream'
}

export const LINK_SOURCES: readonly LinkSource[] = [
  { id: 'wiki', kind: 'reference', label: '[[reference]] in an entry', by: 'text' },
  { id: 'wiki-guess', kind: 'guess', label: 'reference read as its nearest name', by: 'text' },
  { id: 'task-ref', kind: 'mention', label: 'task named in an entry', by: 'text' },
  { id: 'subject-ref', kind: 'mention', label: 'subject named in an entry', by: 'text' },
  { id: 'anchor-uri', kind: 'anchor', label: 'client or system named in an entry', by: 'text' },
  { id: 'note-mention', kind: 'mention', label: "entry named in a task's notes", by: 'text' },
  // Rows written before 100 carry no rule: the body mirror of 096.
  { id: 'body', kind: 'mention', label: 'named in an entry (before rules)', by: 'text' },
  { id: 'explicit', kind: 'link', label: 'linked by a person or an agent', by: 'author' },
  { id: 'dream', kind: 'dream', label: 'linked by the nightly dream', by: 'dream' },
  { id: 'task:description', kind: 'work', label: "task named in a task's description", by: 'text' },
  { id: 'task:resolution', kind: 'work', label: "task named in a task's resolution", by: 'text' },
  { id: 'task:note', kind: 'work', label: "task named in a task's note", by: 'text' },
  { id: 'task:comment', kind: 'work', label: "task named in a task's comment", by: 'text' },
  { id: 'task:title', kind: 'work', label: "task named in a task's title", by: 'text' },
  // 102: tasks joined the way their own text says (CAIRN-463, round 2).
  { id: 'task:checkpoint', kind: 'work', label: "task named in a task's checkpoint", by: 'text' },
  { id: 'parent-phrase', kind: 'work', label: '"part of / child of / follow-up to" read as the parent', by: 'text' },
  { id: 'follows-phrase', kind: 'work', label: '"follow-up to" a task other than the parent', by: 'text' },
  { id: 'blocked-phrase', kind: 'work', label: '"blocked by / depends on" read as a dependency', by: 'text' },
  { id: 'session-text-ref', kind: 'work', label: "task named in a session's request or summary", by: 'text' },
]

const BY_ID = new Map(LINK_SOURCES.map((s) => [s.id, s]))

/** The source of a stored row, or a plain one named after its id when the registry has not met it yet. */
export const linkSource = (id: string): LinkSource =>
  BY_ID.get(id) ?? { id, kind: id.startsWith('task:') ? 'work' : 'link', label: id, by: 'text' }
