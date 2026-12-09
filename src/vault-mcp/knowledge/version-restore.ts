/** vault_restore_version's use case: list the earlier versions the history
 *  store kept for a note, or put one back. Restoring keeps the note's current
 *  content as a new history entry first, so a restore is itself undoable. */

import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { Logger } from "../../logger.js"
import {
  atomicWriteFile,
  resolveSafePath,
  resolveVaultRelativePath,
} from "../vault-operations/vault-filesystem.js"
import { assertVisibleStoredPath } from "../vault-operations/stored-path.js"
import { withExclusiveFileLock } from "../../utils/file-write-lock.js"
import { readContentWithVersion } from "../safety/content-version.js"
import type { ClientIdentity } from "../safety/client-identity.js"
import type { SafetyServices } from "../safety/safety-services.js"
import type { HistoryEntry } from "../safety/safety-store.js"

type HistoryListing = {
  path: string
  current_version: string | null
  versions: Array<{
    history_id: number
    saved_at: string
    by: string
    tool: string
    version: string
    bytes: number
  }>
}

type RestoreResult = {
  path: string
  restored_history_id: number
  version: string
  previous_history_id?: number
}

const HISTORY_LIST_LIMIT = 20

const toListingEntry = (entry: HistoryEntry): HistoryListing["versions"][number] => ({
  history_id: entry.id,
  saved_at: entry.savedAt,
  by: entry.writer,
  tool: entry.tool,
  version: entry.version,
  bytes: entry.bytes,
})

const resolveNotePath = (vaultPath: string, path: string): string => {
  if (!path.endsWith(".md")) {
    throw new Error(`only notes can be restored here: "${path}" does not end in .md`)
  }
  return resolveVaultRelativePath({ vaultPath, notePath: path })
}

const listVersions = async (
  context: { vaultPath: string; safety: SafetyServices },
  params: { path: string },
): Promise<HistoryListing> => {
  const path = resolveNotePath(context.vaultPath, params.path)
  const current = await readContentWithVersion(resolveSafePath(context.vaultPath, path))
  return {
    path,
    current_version: current?.version ?? null,
    versions: context.safety.store.listSnapshots(path, HISTORY_LIST_LIMIT).map(toListingEntry),
  }
}

const restoreVersion = async (
  context: { vaultPath: string; safety: SafetyServices },
  params: { path: string; historyId: number; identity: ClientIdentity },
  logger: Logger,
): Promise<RestoreResult> => {
  const { store, guard } = context.safety
  const path = resolveNotePath(context.vaultPath, params.path)
  const snapshot = store.getSnapshot(params.historyId)

  if (!snapshot || snapshot.path !== path) {
    throw new Error(
      `history #${params.historyId} is not a version of "${path}"; list the versions first`,
    )
  }

  const fullPath = resolveSafePath(context.vaultPath, path)

  return withExclusiveFileLock(fullPath, async () => {
    await assertVisibleStoredPath({ vaultPath: context.vaultPath, fullPath })

    const current = await readContentWithVersion(fullPath)
    const previousHistoryId = current
      ? store.saveSnapshot({
          path,
          writer: params.identity.writer,
          tool: "vault_restore_version",
          version: current.version,
          content: current.content,
        })
      : undefined

    await mkdir(dirname(fullPath), { recursive: true })
    await atomicWriteFile(
      { filePath: fullPath, content: snapshot.content.toString("utf8") },
      logger,
    )

    const after = await readContentWithVersion(fullPath)
    const verified = after?.version === snapshot.version
    store.appendAudit({
      writer: params.identity.writer,
      clientName: params.identity.clientName,
      sessionKey: params.identity.sessionKey,
      tool: "vault_restore_version",
      paths: [path],
      outcome: "ok",
      beforeVersions: { [path]: current?.version ?? null },
      afterVersions: { [path]: after?.version ?? null },
      warnings: verified ? [] : ["verify failed: restored content differs from the kept version"],
      historyIds: previousHistoryId === undefined ? [] : [previousHistoryId],
      detail: `restored history #${params.historyId}`,
    })

    if (!after || !verified) {
      throw new Error(`restore of "${path}" could not be verified; read the note and check it`)
    }
    guard.recordSeen({ identity: params.identity, path, version: after.version })

    return {
      path,
      restored_history_id: params.historyId,
      version: after.version,
      ...(previousHistoryId === undefined ? {} : { previous_history_id: previousHistoryId }),
    }
  })
}

export const versionRestore = { listVersions, restoreVersion }
