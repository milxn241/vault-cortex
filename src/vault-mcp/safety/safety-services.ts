/** The safety layer's services, built once per server process and shared by
 *  every MCP session: sessions come and go, but history, audit and plans
 *  outlive them. */

import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"
import type { SafetyConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { resolveClientIdentity } from "./client-identity.js"
import type { ClientIdentity, ClientNameLookup } from "./client-identity.js"
import { createReadLedger } from "./read-ledger.js"
import { createSafetyStore } from "./safety-store.js"
import type { SafetyStore } from "./safety-store.js"
import { createWriteGuard } from "./write-guard.js"
import type { WriteGuard } from "./write-guard.js"

export type SafetyServices = Readonly<{
  config: SafetyConfig
  store: SafetyStore
  guard: WriteGuard
  resolveIdentity: (extra: {
    authInfo?: AuthInfo | undefined
    sessionId?: string | undefined
  }) => Promise<ClientIdentity>
}>

export const createSafetyServices = (params: {
  config: SafetyConfig
  dbPath: string
  vaultPath: string
  memoryDir: string
  lookupClientName?: ClientNameLookup | undefined
  logger: Logger
}): SafetyServices => {
  const store = createSafetyStore({ dbPath: params.dbPath, logger: params.logger })
  store.purgeExpired(params.config.historyRetentionDays)

  const ledger = createReadLedger()
  const guard = createWriteGuard({
    config: params.config,
    vaultPath: params.vaultPath,
    memoryDir: params.memoryDir,
    store,
    ledger,
  })

  const resolveIdentity: SafetyServices["resolveIdentity"] = (extra) => {
    return resolveClientIdentity({
      authInfo: extra.authInfo,
      sessionId: extra.sessionId,
      lookupClientName: params.lookupClientName,
    })
  }

  return { config: params.config, store, guard, resolveIdentity }
}
