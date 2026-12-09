/** Read ledger: which version of which path each session has seen. The write
 *  guard consults it to enforce READ-BEFORE-WRITE and to detect a note that
 *  changed after the session read it. In memory only: a restart forgets every
 *  read, so the next write asks the client to read again. */

import { DateTime } from "luxon"

type LedgerEntry = { version: string; seenAt: string }

// One busy session reads a few hundred notes at most; the cap bounds memory
// against a client that walks the whole vault in one session.
const MAX_PATHS_PER_SESSION = 2000

// Bounds memory across many conversations: the least recently active
// session's reads drop first, so a resumed conversation reads again.
const MAX_SESSIONS = 500

export type ReadLedger = ReturnType<typeof createReadLedger>

export const createReadLedger = () => {
  // Map insertion order is recency order: every touch deletes and re-inserts,
  // so the first key is always the least recently used.
  const sessions = new Map<string, Map<string, LedgerEntry>>()

  const sessionEntries = (sessionKey: string): Map<string, LedgerEntry> => {
    const existing = sessions.get(sessionKey)

    if (existing) {
      sessions.delete(sessionKey)
      sessions.set(sessionKey, existing)
      return existing
    }
    const created = new Map<string, LedgerEntry>()
    sessions.set(sessionKey, created)

    const oldestKey = sessions.keys().next().value

    if (sessions.size > MAX_SESSIONS && oldestKey !== undefined) {
      sessions.delete(oldestKey)
    }
    return created
  }

  const recordSeen = (params: { sessionKey: string; path: string; version: string }): void => {
    const entries = sessionEntries(params.sessionKey)
    entries.delete(params.path)
    entries.set(params.path, {
      version: params.version,
      seenAt: DateTime.now().toUTC().toISO({ suppressMilliseconds: true }) ?? "unknown",
    })

    const oldestPath = entries.keys().next().value

    if (entries.size > MAX_PATHS_PER_SESSION && oldestPath !== undefined) {
      entries.delete(oldestPath)
    }
  }

  const forget = (params: { sessionKey: string; path: string }): void => {
    sessions.get(params.sessionKey)?.delete(params.path)
  }

  const lastSeen = (params: { sessionKey: string; path: string }): LedgerEntry | undefined => {
    return sessions.get(params.sessionKey)?.get(params.path)
  }

  return { recordSeen, forget, lastSeen }
}
