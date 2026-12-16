import { cosKindOf, parseMemoryUri, isUriError } from '@/schemas/memory'

/**
 * Where a person opens a Cairn OS record (COS-2417). Croft holds a record's
 * address and never its label; Cairn OS's console resolves the address
 * through the reader's own gates at `/app/ref?uri=…` and redirects, or
 * answers 404 when the reader may not see it. The Croft server never calls
 * Cairn OS: this only builds the link.
 *
 *   CAIRN_OS_ORIGIN    the console's origin, e.g. https://os.example.com
 *   CAIRN_OS_ORIGINS   per ledger, when there are several:
 *                      "acme=https://os.acme.test,beta=https://os.beta.test"
 */

const cleanOrigin = (raw: string | undefined): string | null => {
  const value = raw?.trim()
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

/** The console origin for one ledger, from the environment given (the process's by default). */
export const cairnOsOrigin = (ledger: string, env: Record<string, string | undefined> = process.env): string | null => {
  for (const pair of (env.CAIRN_OS_ORIGINS ?? '').split(',')) {
    const at = pair.indexOf('=')
    if (at > 0 && pair.slice(0, at).trim() === ledger) {
      const origin = cleanOrigin(pair.slice(at + 1))
      if (origin) return origin
    }
  }
  return cleanOrigin(env.CAIRN_OS_ORIGIN)
}

/** « Ouvrir dans Cairn OS »: the console link for a cos:// address, or null when none is configured. */
export const cairnOsRefUrl = (uri: string | null | undefined, env: Record<string, string | undefined> = process.env): string | null => {
  if (!uri || !cosKindOf(uri)) return null
  const parsed = parseMemoryUri(uri)
  if (isUriError(parsed) || !('ledger' in parsed)) return null
  const origin = cairnOsOrigin(parsed.ledger, env)
  return origin ? `${origin}/app/ref?uri=${encodeURIComponent(parsed.uri)}` : null
}

/** How an anchor reads without its record's label: its kind in words and its short ref ("chantier P-12"). */
const KIND_WORDS: Record<string, string> = {
  org: 'organisation',
  member: 'member',
  client: 'client',
  lead: 'lead',
  project: 'chantier',
  subject: 'subject',
}

export const anchorLabel = (anchor: { kind: string; ref: string | null; alias?: string | null; key: string }): string => {
  const cos = cosKindOf(anchor.ref)
  const word = cos ? (KIND_WORDS[cos] ?? cos) : anchor.kind
  if (anchor.alias) return `${word} ${anchor.alias}`
  return cos ? word : (anchor.ref ?? anchor.key)
}
