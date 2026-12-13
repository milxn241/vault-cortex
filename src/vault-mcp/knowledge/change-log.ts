/** The change log an applied knowledge plan records itself in: one line per
 *  plan, newest first, so the record of who changed what never rests on the
 *  agent remembering to write it. */

import { posix } from "node:path"
import type { Logger } from "../../logger.js"
import { findBodyStartLine } from "../obsidian-markdown/frontmatter.js"
import { splitIntoLines } from "../obsidian-markdown/lines.js"
import { resolveSafePath } from "../vault-operations/vault-filesystem.js"
import { vaultPatcher } from "../vault-operations/vault-patcher.js"
import { readContentWithVersion } from "../safety/content-version.js"
import type { ClientIdentity } from "../safety/client-identity.js"
import type { SafetyServices } from "../safety/safety-services.js"

/** Matches a change log entry line: `- YYYY-MM-DD · …`. */
const ENTRY_LINE_RE = /^- \d{4}-\d{2}-\d{2} · /

/** One change log line: `- date · writer · ACTIONS · [[notes]] · summary`. */
export const formatChangeLogLine = (params: {
  date: string
  writer: string
  actions: readonly string[]
  paths: readonly string[]
  summary: string
}): string => {
  const actions = [...new Set(params.actions)].join("/")
  const links = params.paths.map((path) => `[[${posix.basename(path, ".md")}]]`).join(", ")
  const summary = params.summary.replace(/\s+/g, " ").trim()
  return `- ${params.date} · ${params.writer} · ${actions} · ${links} · ${summary}`
}

/** The first entry line of the log's body, or undefined when it has none. */
const findFirstEntryLine = (noteText: string): string | undefined => {
  const lines = splitIntoLines(noteText)
  return lines.slice(findBodyStartLine(noteText)).find((line) => ENTRY_LINE_RE.test(line))
}

type ChangeLogRecord = { path: string; line: string; version: string | null }

/** Adds the line above the newest entry, or at the end when the log has no
 *  entry yet. The log keeps its earlier version in history and the write is
 *  audited under `tool` like any other. Returns null when the log note does
 *  not exist. */
const recordLine = async (
  context: { vaultPath: string; safety: SafetyServices; changeLogPath: string },
  params: { line: string; identity: ClientIdentity; tool: string; detail: string },
  logger: Logger,
): Promise<ChangeLogRecord | null> => {
  const { vaultPath, safety, changeLogPath } = context
  const fullPath = resolveSafePath(vaultPath, changeLogPath)
  const before = await readContentWithVersion(fullPath)

  if (!before) return null

  const historyId = safety.store.saveSnapshot({
    path: changeLogPath,
    writer: params.identity.writer,
    tool: params.tool,
    version: before.version,
    content: before.content,
  })
  const newestEntry = findFirstEntryLine(before.content.toString("utf8"))

  if (newestEntry) {
    await vaultPatcher.insertAtAnchor(
      {
        vaultPath,
        path: changeLogPath,
        anchor: newestEntry,
        position: "before",
        content: params.line,
        firstMatch: true,
      },
      logger,
    )
  } else {
    await vaultPatcher.patchNote(
      { vaultPath, path: changeLogPath, operation: "append", content: params.line },
      logger,
    )
  }

  const after = await readContentWithVersion(fullPath)

  if (after) {
    safety.guard.recordSeen({
      identity: params.identity,
      path: changeLogPath,
      version: after.version,
    })
  }
  safety.store.appendAudit({
    writer: params.identity.writer,
    clientName: params.identity.clientName,
    sessionKey: params.identity.sessionKey,
    tool: params.tool,
    paths: [changeLogPath],
    outcome: "ok",
    beforeVersions: { [changeLogPath]: before.version },
    afterVersions: { [changeLogPath]: after?.version ?? null },
    warnings: [],
    historyIds: [historyId],
    detail: params.detail,
  })
  return { path: changeLogPath, line: params.line, version: after?.version ?? null }
}

/** Records an applied knowledge plan's line. */
const recordPlan = (
  context: { vaultPath: string; safety: SafetyServices; changeLogPath: string },
  params: { line: string; identity: ClientIdentity; planId: string },
  logger: Logger,
): Promise<ChangeLogRecord | null> => {
  return recordLine(
    context,
    {
      line: params.line,
      identity: params.identity,
      tool: "vault_update_knowledge_apply",
      detail: `plan ${params.planId}: change log line`,
    },
    logger,
  )
}

export const changeLog = { recordPlan, recordLine }
