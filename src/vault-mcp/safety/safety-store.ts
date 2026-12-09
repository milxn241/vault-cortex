/** Safety store: one SQLite database beside the search index that keeps
 *  - history: the content of a note or file before each server-side write,
 *    so any write (a delete included) can be restored;
 *  - audit: one row per guarded tool call (who, what, which versions, outcome);
 *  - plans: knowledge-update plans between propose and apply.
 *  It lives outside the vault, so it never syncs and never shows in Obsidian. */

import Database from "better-sqlite3"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"

export type HistoryEntry = Readonly<{
  id: number
  path: string
  savedAt: string
  writer: string
  tool: string
  version: string
  bytes: number
}>

export type AuditEntry = Readonly<{
  at: string
  writer: string
  clientName: string | null
  sessionKey: string
  tool: string
  paths: readonly string[]
  outcome: "ok" | "error" | "blocked"
  beforeVersions: Readonly<Record<string, string | null>>
  afterVersions: Readonly<Record<string, string | null>>
  warnings: readonly string[]
  historyIds: readonly number[]
  detail?: string | undefined
}>

export type StoredPlan = Readonly<{
  id: string
  createdAt: string
  expiresAt: string
  writer: string
  clientId: string | null
  status: "proposed" | "applied" | "conflict" | "failed"
  body: string
}>

const nowIso = (): string => {
  const iso = DateTime.now().toUTC().toISO({ suppressMilliseconds: true })

  if (!iso) throw new Error("current time cannot be formatted")
  return iso
}

type HistoryRow = {
  id: number
  path: string
  saved_at: string
  writer: string
  tool: string
  version: string
  bytes: number
}

const toHistoryEntry = (row: HistoryRow): HistoryEntry => ({
  id: row.id,
  path: row.path,
  savedAt: row.saved_at,
  writer: row.writer,
  tool: row.tool,
  version: row.version,
  bytes: row.bytes,
})

export type SafetyStore = ReturnType<typeof createSafetyStore>

export const createSafetyStore = (params: { dbPath: string; logger: Logger }) => {
  const db = new Database(params.dbPath)
  db.pragma("journal_mode = WAL")
  db.exec(`
    CREATE TABLE IF NOT EXISTS history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      writer TEXT NOT NULL,
      tool TEXT NOT NULL,
      version TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      content BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_path ON history(path, id);
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      writer TEXT NOT NULL,
      tool TEXT NOT NULL,
      outcome TEXT NOT NULL,
      entry TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      writer TEXT NOT NULL,
      client_id TEXT,
      status TEXT NOT NULL,
      body TEXT NOT NULL
    );
  `)

  const insertHistoryStmt = db.prepare<
    [string, string, string, string, string, number, Buffer],
    unknown
  >(
    "INSERT INTO history (path, saved_at, writer, tool, version, bytes, content) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const listHistoryStmt = db.prepare<[string, number], HistoryRow>(
    "SELECT id, path, saved_at, writer, tool, version, bytes FROM history WHERE path = ? ORDER BY id DESC LIMIT ?",
  )
  const getHistoryStmt = db.prepare<[number], HistoryRow & { content: Buffer }>(
    "SELECT id, path, saved_at, writer, tool, version, bytes, content FROM history WHERE id = ?",
  )
  const purgeHistoryStmt = db.prepare<[string], unknown>("DELETE FROM history WHERE saved_at < ?")
  const insertAuditStmt = db.prepare<[string, string, string, string, string], unknown>(
    "INSERT INTO audit (at, writer, tool, outcome, entry) VALUES (?, ?, ?, ?, ?)",
  )
  const listAuditStmt = db.prepare<[number], { entry: string }>(
    "SELECT entry FROM audit ORDER BY id DESC LIMIT ?",
  )
  const purgeAuditStmt = db.prepare<[string], unknown>("DELETE FROM audit WHERE at < ?")
  const insertPlanStmt = db.prepare<
    [string, string, string, string, string | null, string, string],
    unknown
  >(
    "INSERT INTO plans (id, created_at, expires_at, writer, client_id, status, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
  const getPlanStmt = db.prepare<
    [string],
    {
      id: string
      created_at: string
      expires_at: string
      writer: string
      client_id: string | null
      status: StoredPlan["status"]
      body: string
    }
  >("SELECT id, created_at, expires_at, writer, client_id, status, body FROM plans WHERE id = ?")
  const setPlanStatusStmt = db.prepare<[string, string], unknown>(
    "UPDATE plans SET status = ? WHERE id = ?",
  )
  const purgePlansStmt = db.prepare<[string], unknown>("DELETE FROM plans WHERE expires_at < ?")

  const saveSnapshot = (snapshot: {
    path: string
    writer: string
    tool: string
    version: string
    content: Buffer
  }): number => {
    const result = insertHistoryStmt.run(
      snapshot.path,
      nowIso(),
      snapshot.writer,
      snapshot.tool,
      snapshot.version,
      snapshot.content.byteLength,
      snapshot.content,
    )
    return Number(result.lastInsertRowid)
  }

  const listSnapshots = (path: string, limit: number): HistoryEntry[] => {
    return listHistoryStmt.all(path, limit).map(toHistoryEntry)
  }

  const getSnapshot = (id: number): (HistoryEntry & { content: Buffer }) | undefined => {
    const row = getHistoryStmt.get(id)

    if (!row) return undefined
    return { ...toHistoryEntry(row), content: row.content }
  }

  const appendAudit = (entry: Omit<AuditEntry, "at">): AuditEntry => {
    const stamped: AuditEntry = { at: nowIso(), ...entry }
    insertAuditStmt.run(
      stamped.at,
      stamped.writer,
      stamped.tool,
      stamped.outcome,
      JSON.stringify(stamped),
    )
    params.logger.info("audit", {
      writer: stamped.writer,
      tool: stamped.tool,
      outcome: stamped.outcome,
      paths: stamped.paths,
    })
    return stamped
  }

  const listAudit = (limit: number): AuditEntry[] => {
    return listAuditStmt.all(limit).map((row): AuditEntry => JSON.parse(row.entry))
  }

  const savePlan = (plan: StoredPlan): void => {
    insertPlanStmt.run(
      plan.id,
      plan.createdAt,
      plan.expiresAt,
      plan.writer,
      plan.clientId,
      plan.status,
      plan.body,
    )
  }

  const getPlan = (id: string): StoredPlan | undefined => {
    const row = getPlanStmt.get(id)

    if (!row) return undefined
    return {
      id: row.id,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      writer: row.writer,
      clientId: row.client_id,
      status: row.status,
      body: row.body,
    }
  }

  const setPlanStatus = (id: string, status: StoredPlan["status"]): void => {
    setPlanStatusStmt.run(status, id)
  }

  /** Drops history and audit rows older than the retention window, and every
   *  expired plan. */
  const purgeExpired = (retentionDays: number): void => {
    const cutoff = DateTime.now().toUTC().minus({ days: retentionDays }).toISO() ?? nowIso()
    const historyResult = purgeHistoryStmt.run(cutoff)
    const auditResult = purgeAuditStmt.run(cutoff)
    const planResult = purgePlansStmt.run(nowIso())
    params.logger.info("safety_store_purged", {
      historyRows: historyResult.changes,
      auditRows: auditResult.changes,
      plans: planResult.changes,
    })
  }

  const close = (): void => {
    db.close()
  }

  return {
    saveSnapshot,
    listSnapshots,
    getSnapshot,
    appendAudit,
    listAudit,
    savePlan,
    getPlan,
    setPlanStatus,
    purgeExpired,
    close,
  }
}
