/** WHOOP's OAuth 2.0 endpoints: the address a person signs in at, and the
 *  token endpoint for the code exchange and for refreshes
 *  (https://developer.whoop.com/docs/developing/oauth). The client secret
 *  travels in the form body (`client_secret_post`), and a refresh replaces the
 *  refresh token, so the caller must keep the new one. */

import { DateTime } from "luxon"
import { z } from "zod"
import { toIsoTime } from "../../utils/iso-time.js"
import type { Logger } from "../../logger.js"
import { tokenResponseSchema } from "./whoop-api.js"

const AUTHORIZE_PATH = "/oauth/oauth2/auth"
const TOKEN_PATH = "/oauth/oauth2/token"

/** Every scope the health module reads, plus `offline` for a refresh token. */
const WHOOP_SCOPES = [
  "read:recovery",
  "read:cycles",
  "read:sleep",
  "read:workout",
  "read:profile",
  "read:body_measurement",
  "offline",
] as const

// A token request that hangs longer than this is abandoned, so a stalled
// connection cannot hold the refresh that every API call waits for.
const TOKEN_REQUEST_TIMEOUT_MS = 30_000

/** The registered WHOOP app and the address WHOOP sends the person back to. */
export type WhoopApp = Readonly<{
  baseUrl: string
  clientId: string
  clientSecret: string
  redirectUri: string
}>

export type TokenGrant = Readonly<{
  accessToken: string
  refreshToken: string
  /** ISO time the access token stops working. */
  expiresAt: string
  scope: string | null
}>

/** The token endpoint refused the grant itself (a spent or revoked refresh
 *  token, a wrong client secret). Sending it again cannot succeed, so the
 *  person has to connect again. */
export class WhoopGrantRejectedError extends Error {
  readonly oauthError: string

  constructor(oauthError: string) {
    super(`WHOOP refused the token request: ${oauthError}`)
    this.name = "WhoopGrantRejectedError"
    this.oauthError = oauthError
  }
}

const buildAuthorizeUrl = (params: { app: WhoopApp; state: string }): string => {
  const authorizeUrl = new URL(AUTHORIZE_PATH, params.app.baseUrl)
  authorizeUrl.searchParams.set("response_type", "code")
  authorizeUrl.searchParams.set("client_id", params.app.clientId)
  authorizeUrl.searchParams.set("redirect_uri", params.app.redirectUri)
  authorizeUrl.searchParams.set("scope", WHOOP_SCOPES.join(" "))
  authorizeUrl.searchParams.set("state", params.state)
  return authorizeUrl.href
}

/** The body of an OAuth refusal (RFC 6749 §5.2). */
const oauthErrorBodySchema = z.object({ error: z.string() })

/** The OAuth `error` code of a refusal, or the HTTP status when the body
 *  names none. */
const readOAuthErrorCode = async (response: Response): Promise<string> => {
  const bodyText = await response.text()
  const statusCode = `HTTP ${response.status}`

  try {
    const parsedBody = oauthErrorBodySchema.safeParse(JSON.parse(bodyText))
    return parsedBody.success ? parsedBody.data.error : statusCode
  } catch (error) {
    // A body that is not JSON names no code; the caller logs the refusal.
    if (error instanceof SyntaxError) return statusCode
    throw error
  }
}

/** A token answer before the grant-specific refresh-token rule applies. */
type IssuedTokens = Omit<TokenGrant, "refreshToken"> & { refreshToken: string | null }

const requestTokens = async (
  params: { app: WhoopApp; form: Record<string, string> },
  logger: Logger,
): Promise<IssuedTokens> => {
  const { app, form } = params
  const response = await fetch(new URL(TOKEN_PATH, app.baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      ...form,
      client_id: app.clientId,
      client_secret: app.clientSecret,
    }),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  })

  // A 400 or 401 answers the grant or the client credentials, which a retry
  // sends unchanged; a 5xx or a timeout is worth trying again later.
  if (response.status === 400 || response.status === 401) {
    const oauthError = await readOAuthErrorCode(response)
    logger.warn("whoop_token_request_refused", { status: response.status, oauthError })
    throw new WhoopGrantRejectedError(oauthError)
  }
  if (!response.ok) {
    throw new Error(`WHOOP token endpoint answered HTTP ${response.status}`)
  }

  const tokenResponse = tokenResponseSchema.parse(await response.json())
  const expiresAt = toIsoTime(DateTime.now().toUTC().plus({ seconds: tokenResponse.expires_in }))

  logger.info("whoop_tokens_issued", {
    grantType: form.grant_type,
    expiresInSeconds: tokenResponse.expires_in,
    scope: tokenResponse.scope ?? null,
  })
  return {
    accessToken: tokenResponse.access_token,
    refreshToken: tokenResponse.refresh_token ?? null,
    expiresAt,
    scope: tokenResponse.scope ?? null,
  }
}

const exchangeCode = async (
  params: { app: WhoopApp; code: string },
  logger: Logger,
): Promise<TokenGrant> => {
  const issued = await requestTokens(
    {
      app: params.app,
      form: {
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: params.app.redirectUri,
      },
    },
    logger,
  )

  // Without a refresh token the access token runs out within the hour and the
  // sync stops, so a grant that lacks one is refused here.
  if (!issued.refreshToken) {
    throw new Error("WHOOP issued no refresh token; the app must request the offline scope")
  }
  return { ...issued, refreshToken: issued.refreshToken }
}

const refreshGrant = async (
  params: { app: WhoopApp; refreshToken: string },
  logger: Logger,
): Promise<TokenGrant> => {
  const issued = await requestTokens(
    {
      app: params.app,
      form: { grant_type: "refresh_token", refresh_token: params.refreshToken, scope: "offline" },
    },
    logger,
  )

  // WHOOP rotates the refresh token on every refresh. Should an answer carry
  // none, the one just sent stays the one to use.
  return { ...issued, refreshToken: issued.refreshToken ?? params.refreshToken }
}

export const whoopOAuth = { buildAuthorizeUrl, exchangeCode, refreshGrant }
