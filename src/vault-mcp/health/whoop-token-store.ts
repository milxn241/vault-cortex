/** The WHOOP tokens: one file outside the vault, sealed with the health
 *  encryption key and readable by its owner only.
 *  - WHOOP spends a refresh token on use, so refreshes run one at a time and
 *    each new token pair is saved before any caller gets it. Two refreshes at
 *    once would send the same refresh token twice, and the second would lose
 *    the connection.
 *  - A refused refresh marks the connection as needing a new sign-in instead
 *    of retrying a token that can no longer work. */

import { chmod } from "node:fs/promises"
import { DateTime } from "luxon"
import { toIsoTime } from "../../utils/iso-time.js"
import { z } from "zod"
import type { Logger } from "../../logger.js"
import { openText, sealText } from "../../utils/aes-gcm-seal.js"
import { describeError } from "../../utils/describe-error.js"
import { readFileOrNull } from "../../utils/fs.js"
import { atomicWriteFile } from "../vault-operations/vault-filesystem.js"
import { WhoopGrantRejectedError, whoopOAuth } from "./whoop-oauth.js"
import type { TokenGrant, WhoopApp } from "./whoop-oauth.js"

// Owner read and write only. The content is sealed as well, but a token file
// readable by every account on the host would still say who holds one.
const TOKEN_FILE_MODE = 0o600

// An access token this close to expiry is refreshed before use, so a request
// started just before expiry does not fail on the way.
const REFRESH_MARGIN_MINUTES = 5

const tokenFileSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("connected"),
    accessToken: z.string(),
    refreshToken: z.string(),
    expiresAt: z.string(),
    scope: z.string().nullable(),
    connectedAt: z.string(),
  }),
  z.object({
    status: z.literal("reconnect_needed"),
    connectedAt: z.string(),
    since: z.string(),
    reason: z.string(),
  }),
])

type TokenFile = z.infer<typeof tokenFileSchema>
type ConnectedTokens = Extract<TokenFile, { status: "connected" }>

export type WhoopConnectionStatus =
  | { state: "not_connected" }
  | { state: "connected"; connectedAt: string }
  | { state: "reconnect_needed"; connectedAt: string; since: string; reason: string }

/** No usable tokens: never connected, or the connection needs a new sign-in. */
export class WhoopNotConnectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "WhoopNotConnectedError"
  }
}

const nowIso = (): string => toIsoTime(DateTime.now().toUTC())

const expiresSoon = (tokens: ConnectedTokens): boolean => {
  const refreshFrom = DateTime.fromISO(tokens.expiresAt).minus({ minutes: REFRESH_MARGIN_MINUTES })
  return !refreshFrom.isValid || DateTime.now() >= refreshFrom
}

export type WhoopTokenStore = ReturnType<typeof createWhoopTokenStore>

export const createWhoopTokenStore = (params: {
  filePath: string
  key: Buffer
  app: WhoopApp
  logger: Logger
}) => {
  const { filePath, key, app, logger } = params

  // The file as last read or written; undefined until the first read. The
  // file is only ever changed through this store, so the copy stays current.
  let cachedTokenFile: TokenFile | null | undefined

  // The refresh in flight, shared by every caller that needs one meanwhile.
  let inFlightRefresh: Promise<ConnectedTokens> | undefined

  /** A file that cannot be opened (another key, damaged) reads as a
   *  connection that needs a new sign-in, which overwrites the file. */
  const readTokenFile = async (): Promise<TokenFile | null> => {
    const sealed = await readFileOrNull(filePath)

    if (sealed === null) return null
    try {
      return tokenFileSchema.parse(JSON.parse(openText(key, sealed)))
    } catch (error) {
      logger.error("whoop_token_file_unreadable", { error: describeError(error) })
      return {
        status: "reconnect_needed",
        connectedAt: nowIso(),
        since: nowIso(),
        reason: "token file cannot be opened with the configured key",
      }
    }
  }

  const loadTokenFile = async (): Promise<TokenFile | null> => {
    if (cachedTokenFile === undefined) cachedTokenFile = await readTokenFile()
    return cachedTokenFile
  }

  const writeTokenFile = async (tokenFile: TokenFile): Promise<void> => {
    // Cached first, so a failed write still leaves the running process with
    // the newest tokens.
    cachedTokenFile = tokenFile
    await atomicWriteFile({ filePath, content: sealText(key, JSON.stringify(tokenFile)) }, logger)
    await chmod(filePath, TOKEN_FILE_MODE)
  }

  const saveGrant = async (grant: TokenGrant): Promise<void> => {
    await writeTokenFile({ status: "connected", ...grant, connectedAt: nowIso() })
    logger.info("whoop_connected", { scope: grant.scope })
  }

  const requireConnected = async (): Promise<ConnectedTokens> => {
    const tokenFile = await loadTokenFile()

    if (!tokenFile) throw new WhoopNotConnectedError("WHOOP is not connected")
    if (tokenFile.status === "reconnect_needed") {
      throw new WhoopNotConnectedError(`WHOOP needs a new sign-in: ${tokenFile.reason}`)
    }
    return tokenFile
  }

  /** Spends the refresh token. A refusal is final for that token, so the
   *  file then says the connection needs a new sign-in. */
  const requestRefreshedGrant = async (current: ConnectedTokens): Promise<TokenGrant> => {
    try {
      return await whoopOAuth.refreshGrant({ app, refreshToken: current.refreshToken }, logger)
    } catch (error) {
      if (error instanceof WhoopGrantRejectedError) {
        await writeTokenFile({
          status: "reconnect_needed",
          connectedAt: current.connectedAt,
          since: nowIso(),
          reason: error.oauthError,
        })
        logger.error("whoop_reconnect_needed", { oauthError: error.oauthError })
      }
      throw error
    }
  }

  const performRefresh = async (): Promise<ConnectedTokens> => {
    const current = await requireConnected()
    const grant = await requestRefreshedGrant(current)
    const refreshed: ConnectedTokens = {
      status: "connected",
      ...grant,
      connectedAt: current.connectedAt,
    }

    await writeTokenFile(refreshed)
    return refreshed
  }

  const refreshOnce = (): Promise<ConnectedTokens> => {
    if (!inFlightRefresh) {
      // .finally clears the slot whether the refresh succeeded or failed, so
      // the next caller starts a new one.
      inFlightRefresh = performRefresh().finally(() => {
        inFlightRefresh = undefined
      })
    }
    return inFlightRefresh
  }

  /** A usable access token, refreshed first when it is about to expire. */
  const getAccessToken = async (): Promise<string> => {
    const current = await requireConnected()

    if (expiresSoon(current)) return (await refreshOnce()).accessToken
    return current.accessToken
  }

  /** A new access token after WHOOP refused `rejectedAccessToken`. When
   *  another caller has refreshed since, its token is returned instead of
   *  spending the refresh token again. */
  const refreshAfterRejection = async (rejectedAccessToken: string): Promise<string> => {
    const current = await requireConnected()

    if (current.accessToken !== rejectedAccessToken) return current.accessToken
    return (await refreshOnce()).accessToken
  }

  const readStatus = async (): Promise<WhoopConnectionStatus> => {
    const tokenFile = await loadTokenFile()

    if (!tokenFile) return { state: "not_connected" }

    switch (tokenFile.status) {
      case "connected":
        return { state: "connected", connectedAt: tokenFile.connectedAt }
      case "reconnect_needed":
        return {
          state: "reconnect_needed",
          connectedAt: tokenFile.connectedAt,
          since: tokenFile.since,
          reason: tokenFile.reason,
        }
    }
  }

  return { saveGrant, getAccessToken, refreshAfterRejection, readStatus }
}
