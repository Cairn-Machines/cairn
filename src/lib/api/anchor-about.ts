import { anchorSessions, type AnchorSessions } from './anchors'
import { aboutTarget, type AboutResult } from './memory'
import { CAIRN_OS_SOURCE, memorySourceOf } from './memory-access'
import type { Actor } from './auth'
import { anchorLabel, cairnOsRefUrl } from '@/lib/cairn-os-link'
import { pool } from '@/lib/db/client'

export type AnchorAbout = Omit<AboutResult, 'anchor'> & {
  anchor: (NonNullable<AboutResult['anchor']> & { label: string }) | null
  /** « Ouvrir dans Cairn OS »: the console resolves the address through the reader's own gates. */
  openIn: string | null
  sessions: AnchorSessions
  mayResolveRecords: boolean
}

/**
 * What Croft holds on a record (COS-2417): its memories, tasks and subjects,
 * and the sessions joined to its anchor (a stub's words are in Cairn OS). No
 * label: the anchor reads as its kind and short ref, and the record itself is
 * one link away.
 */
export const anchorAbout = async (actor: Actor, raw: string): Promise<AnchorAbout> => {
  const about = await aboutTarget(raw)
  const uri = about.anchor?.ref ?? (raw.includes('://') ? about.target : null)
  let sessions: AnchorSessions = { count: 0, stubs: 0, results: [] }
  if (about.anchor) {
    const { rows } = about.anchor.ref
      ? await pool().query<{ id: string }>('select id from entities where ref = $1', [about.anchor.ref])
      : await pool().query<{ id: string }>('select id from entities where key = $1 order by created_at limit 1', [about.anchor.key])
    if (rows[0]) sessions = await anchorSessions(rows[0].id)
  }
  return {
    ...about,
    anchor: about.anchor ? { ...about.anchor, label: anchorLabel(about.anchor) } : null,
    openIn: cairnOsRefUrl(uri),
    sessions,
    mayResolveRecords: memorySourceOf(actor) === CAIRN_OS_SOURCE,
  }
}
