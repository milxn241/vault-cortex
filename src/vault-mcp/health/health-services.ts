/** The health module's services, built once per server process while
 *  HEALTH_ENABLED is on: the health store, the WHOOP token store and sync,
 *  the journal import, the sign-in and import routes, and the queries the
 *  health tools answer from. Their
 *  files sit beside the search index, outside the vault, so they outlive the
 *  container on the same volume and never sync. */

import type { Router } from "express"
import type { ClientIpResolver } from "../../auth.js"
import type { Logger } from "../../logger.js"
import type { HealthConfig } from "../config.js"
import type { SafetyServices } from "../safety/safety-services.js"
import type { DailyNotesEnvSettings } from "../vault-operations/daily-notes.js"
import { createHealthQueries } from "./health-queries.js"
import type { HealthQueries } from "./health-queries.js"
import { createHealthStore } from "./health-store.js"
import type { HealthStore } from "./health-store.js"
import { createJournalImport } from "./journal-import.js"
import { createWhoopClient } from "./whoop-client.js"
import { createWhoopRoutes } from "./whoop-routes.js"
import { createWhoopSync } from "./whoop-sync.js"
import type { WhoopSync } from "./whoop-sync.js"
import { createWhoopTokenStore } from "./whoop-token-store.js"
import type { WhoopTokenStore } from "./whoop-token-store.js"

export type HealthServices = Readonly<{
  config: HealthConfig
  store: HealthStore
  tokens: WhoopTokenStore
  sync: WhoopSync
  routes: Router
  queries: HealthQueries
}>

/** The health services, or undefined while HEALTH_ENABLED is off (no
 *  config). */
export const createHealthServices = (params: {
  config: HealthConfig | null
  dataDir: string
  vaultPath: string
  serverUrl: URL
  authToken: string
  readOnlyMode: boolean
  dailyNotesEnvSettings: DailyNotesEnvSettings
  changeLogPath: string | null
  safety: SafetyServices
  resolveClientIp: ClientIpResolver
  logger: Logger
}): HealthServices | undefined => {
  const { config, logger } = params

  if (!config) return undefined

  const whoopApp = {
    baseUrl: config.whoopBaseUrl,
    clientId: config.whoopClientId,
    clientSecret: config.whoopClientSecret,
    redirectUri: new URL("/whoop/callback", params.serverUrl).toString(),
  }
  const store = createHealthStore({
    dbPath: `${params.dataDir}/health.db`,
    key: config.encryptionKey,
  })
  const tokens = createWhoopTokenStore({
    filePath: `${params.dataDir}/whoop-tokens.json`,
    key: config.encryptionKey,
    app: whoopApp,
    logger,
  })
  const client = createWhoopClient({ baseUrl: config.whoopBaseUrl, tokens })
  const sync = createWhoopSync({
    vaultPath: params.vaultPath,
    healthFolder: config.healthFolder,
    readOnlyMode: params.readOnlyMode,
    dailyNotesEnvSettings: params.dailyNotesEnvSettings,
    changeLogPath: params.changeLogPath,
    client,
    tokens,
    store,
    safety: params.safety,
  })
  const journalImport = createJournalImport({
    vaultPath: params.vaultPath,
    healthFolder: config.healthFolder,
    readOnlyMode: params.readOnlyMode,
    changeLogPath: params.changeLogPath,
    safety: params.safety,
    store,
    sync,
  })
  const routes = createWhoopRoutes({
    authToken: params.authToken,
    app: whoopApp,
    healthFolder: config.healthFolder,
    tokens,
    store,
    sync,
    journalImport,
    resolveClientIp: params.resolveClientIp,
    logger,
  })
  const queries = createHealthQueries({
    store,
    tokens,
    vaultPath: params.vaultPath,
    healthFolder: config.healthFolder,
    decisionsPath: config.decisionsPath,
    dailyNotesEnvSettings: params.dailyNotesEnvSettings,
  })
  logger.info("health module ready", {
    healthFolder: config.healthFolder,
    syncIntervalMinutes: config.syncIntervalMinutes,
  })
  return { config, store, tokens, sync, routes, queries }
}
