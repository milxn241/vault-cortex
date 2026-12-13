/** The health store: one SQLite database beside the search index that keeps
 *  - the WHOOP records the sync fetched, one row per record;
 *  - named state values: the owner's consent, the sync's progress, alerts;
 *  - a fingerprint of each note the sync last wrote, so an unchanged day is
 *    not written again and an owner's edit is not overwritten without cause.
 *  Every stored value is sealed with the health encryption key, and note keys
 *  and fingerprints are keyed hashes; only record kinds and ids stay readable,
 *  as primary keys. A database sealed under another key is refused at open.
 *  The database lives outside the vault and never syncs. */

import { createHmac } from "node:crypto"
import Database from "better-sqlite3"
import type { ZodType } from "zod"
import type { Logger } from "../../logger.js"
import { openText, sealText } from "../../utils/aes-gcm-seal.js"
import { toRecordKey, toWhoopRecord, WHOOP_RECORD_KINDS, whoopRecordToId } from "./whoop-api.js"
import type { WhoopRecord, WhoopRecordKind } from "./whoop-api.js"

/** The named state values the health module keeps. */
export type HealthStateName =
  "consent" | "sync_progress" | "body_measurement" | "alerts" | "journal_import"

const RECORD_KINDS: ReadonlySet<string> = new Set(WHOOP_RECORD_KINDS)

const isRecordKind = (kind: string): kind is WhoopRecordKind => RECORD_KINDS.has(kind)

// Sealed under the key when the database is created. A later start with
// another key fails here, before any read fails mid-sync or any write mixes
// two keys in one file.
const KEY_CHECK_STATE = "key_check"
const KEY_CHECK_TEXT = "vault-cortex health store"

export type HealthStore = ReturnType<typeof createHealthStore>

export const createHealthStore = (params: { dbPath: string; key: Buffer }) => {
  const { key } = params
  const db = new Database(params.dbPath)
  db.pragma("journal_mode = WAL")
  db.exec(`
    CREATE TABLE IF NOT EXISTS whoop_records (
      kind TEXT NOT NULL,
      record_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (kind, record_id)
    );
    CREATE TABLE IF NOT EXISTS health_state (
      name TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS written_notes (
      note_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL
    );
  `)

  const getRecordStmt = db.prepare<[string, string], { payload: string }>(
    "SELECT payload FROM whoop_records WHERE kind = ? AND record_id = ?",
  )
  const upsertRecordStmt = db.prepare<[string, string, string], unknown>(
    "INSERT INTO whoop_records (kind, record_id, payload) VALUES (?, ?, ?) ON CONFLICT (kind, record_id) DO UPDATE SET payload = excluded.payload",
  )
  const listRecordsStmt = db.prepare<[], { kind: string; payload: string }>(
    "SELECT kind, payload FROM whoop_records",
  )
  const getStateStmt = db.prepare<[string], { value: string }>(
    "SELECT value FROM health_state WHERE name = ?",
  )
  const setStateStmt = db.prepare<[string, string], unknown>(
    "INSERT INTO health_state (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
  )
  const getFingerprintStmt = db.prepare<[string], { fingerprint: string }>(
    "SELECT fingerprint FROM written_notes WHERE note_key = ?",
  )
  const setFingerprintStmt = db.prepare<[string, string], unknown>(
    "INSERT INTO written_notes (note_key, fingerprint) VALUES (?, ?) ON CONFLICT (note_key) DO UPDATE SET fingerprint = excluded.fingerprint",
  )

  const assertKeyOpensStore = (): void => {
    const keyCheckRow = getStateStmt.get(KEY_CHECK_STATE)

    if (!keyCheckRow) {
      setStateStmt.run(KEY_CHECK_STATE, sealText(key, KEY_CHECK_TEXT))
      return
    }
    try {
      openText(key, keyCheckRow.value)
    } catch (error) {
      throw new Error(
        "the health encryption key does not open the stored health data: start with the key it was sealed with, or remove health.db and whoop-tokens.json to fetch the WHOOP data again",
        { cause: error },
      )
    }
  }

  try {
    assertKeyOpensStore()
  } catch (error) {
    // The caller never receives the store, so it cannot close the database.
    db.close()
    throw error
  }

  const fingerprintText = (text: string): string => {
    return createHmac("sha256", key).update(text, "utf8").digest("hex")
  }

  /** Stores each record that is new or differs from its stored copy, and
   *  returns the keys of those records. */
  const upsertRecords = (records: readonly WhoopRecord[]): string[] => {
    const changedRecordKeys: string[] = []
    const upsertAll = db.transaction(() => {
      for (const whoopRecord of records) {
        const recordId = whoopRecordToId(whoopRecord)
        const payloadText = JSON.stringify(whoopRecord.record)
        const stored = getRecordStmt.get(whoopRecord.kind, recordId)
        const isUnchanged = stored !== undefined && openText(key, stored.payload) === payloadText

        if (isUnchanged) continue
        upsertRecordStmt.run(whoopRecord.kind, recordId, sealText(key, payloadText))
        changedRecordKeys.push(toRecordKey(whoopRecord))
      }
    })
    upsertAll()
    return changedRecordKeys
  }

  /** Every stored record. A row that no longer matches its schema is skipped
   *  with a `warn`. */
  const listRecords = (logger: Logger): WhoopRecord[] => {
    const records: WhoopRecord[] = []
    let skippedRows = 0

    for (const row of listRecordsStmt.all()) {
      const whoopRecord = isRecordKind(row.kind)
        ? toWhoopRecord(row.kind, JSON.parse(openText(key, row.payload)))
        : null

      if (whoopRecord) records.push(whoopRecord)
      else skippedRows += 1
    }
    if (skippedRows > 0) logger.warn("health_store_rows_skipped", { skippedRows })
    return records
  }

  const readState = <T>(name: HealthStateName, schema: ZodType<T>): T | undefined => {
    const row = getStateStmt.get(name)

    if (!row) return undefined
    return schema.parse(JSON.parse(openText(key, row.value)))
  }

  const writeState = (name: HealthStateName, value: unknown): void => {
    setStateStmt.run(name, sealText(key, JSON.stringify(value)))
  }

  /** True when `renderedText` is what the sync last wrote for `noteKey`. */
  const isNoteCurrent = (noteKey: string, renderedText: string): boolean => {
    const stored = getFingerprintStmt.get(fingerprintText(noteKey))
    return stored?.fingerprint === fingerprintText(renderedText)
  }

  const recordWrittenNote = (noteKey: string, renderedText: string): void => {
    setFingerprintStmt.run(fingerprintText(noteKey), fingerprintText(renderedText))
  }

  const close = (): void => {
    db.close()
  }

  return {
    upsertRecords,
    listRecords,
    readState,
    writeState,
    isNoteCurrent,
    recordWrittenNote,
    close,
  }
}
