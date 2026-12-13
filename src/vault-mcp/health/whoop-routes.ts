/** The WHOOP sign-in routes, open without the MCP bearer token like the OAuth
 *  routes:
 *  - `GET /whoop/connect` shows the form; `POST` checks the server token and
 *    the owner's permission, then sends the browser to WHOOP's sign-in;
 *  - `GET /whoop/callback` takes WHOOP's answer, stores the permission and
 *    the tokens, and starts the first sync in the background;
 *  - `GET /privacy` shows the privacy page WHOOP's app registration names. */

import { randomBytes } from "node:crypto"
import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { DateTime, Duration } from "luxon"
import { matchesPastedServerToken, type ClientIpResolver } from "../../auth.js"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { toIsoTime } from "../../utils/iso-time.js"
import type { Consent } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import { whoopOAuth, WhoopGrantRejectedError } from "./whoop-oauth.js"
import type { TokenGrant, WhoopApp } from "./whoop-oauth.js"
import {
  renderConnectedPage,
  renderConnectFailedPage,
  renderConnectPage,
  renderPrivacyPage,
  WHOOP_CONSENT_TEXT,
} from "./whoop-pages.js"
import type { WhoopSync } from "./whoop-sync.js"
import type { WhoopTokenStore } from "./whoop-token-store.js"

// WHOOP's sign-in takes a minute or two; a sign-in left longer starts over.
const SIGN_IN_LIFETIME = Duration.fromObject({ minutes: 10 })

// Only the owner, who knows the server token, can open a sign-in, so a few
// open at once is plenty; the oldest gives way to a new one.
const MAX_OPEN_SIGN_INS = 10

// The state value's randomness, which ties WHOOP's answer to a sign-in this
// server opened (RFC 6749 §10.12).
const STATE_BYTES = 32

// 5 tries per minute per client IP, as on the OAuth consent form: enough for
// typing mistakes, far too few to guess the server token.
const CONNECT_ATTEMPTS_PER_MINUTE = 5

type OpenSignIn = { expiresAt: DateTime; consentGivenAt: string }

type CodeExchange = { status: "granted"; grant: TokenGrant } | { status: "failed"; reason: string }

export const createWhoopRoutes = (params: {
  authToken: string
  app: WhoopApp
  healthFolder: string
  tokens: Pick<WhoopTokenStore, "saveGrant">
  store: Pick<HealthStore, "writeState">
  sync: Pick<WhoopSync, "run">
  resolveClientIp: ClientIpResolver
  logger: Logger
}): Router => {
  const { resolveClientIp } = params
  const routeLogger = params.logger.child({ component: "whoop-routes" })
  const router = Router()
  const openSignIns = new Map<string, OpenSignIn>()

  const openSignIn = (state: string, consentGivenAt: string): void => {
    const now = DateTime.now()

    for (const [openState, signIn] of openSignIns) {
      if (signIn.expiresAt <= now) openSignIns.delete(openState)
    }

    const [oldestState] = openSignIns.keys()

    if (openSignIns.size >= MAX_OPEN_SIGN_INS && oldestState) openSignIns.delete(oldestState)
    openSignIns.set(state, { expiresAt: now.plus(SIGN_IN_LIFETIME), consentGivenAt })
  }

  /** The open sign-in a state names, removed so each state works once. */
  const takeOpenSignIn = (state: unknown): OpenSignIn | undefined => {
    if (typeof state !== "string") return undefined

    const signIn = openSignIns.get(state)
    openSignIns.delete(state)

    if (!signIn || signIn.expiresAt <= DateTime.now()) return undefined
    return signIn
  }

  const exchangeCode = async (code: string, logger: Logger): Promise<CodeExchange> => {
    try {
      const grant = await whoopOAuth.exchangeCode({ app: params.app, code }, logger)
      return { status: "granted", grant }
    } catch (error) {
      if (error instanceof WhoopGrantRejectedError) {
        logger.info("whoop_connect_refused", { oauthError: error.oauthError })
        return { status: "failed", reason: "Whoop hat die Anmeldung abgelehnt. Starte sie neu." }
      }
      logger.error("whoop_code_exchange_failed", { error: describeError(error) })
      return {
        status: "failed",
        reason: "Whoop war nicht erreichbar. Versuche es in ein paar Minuten erneut.",
      }
    }
  }

  const sendPage = (res: Response, status: number, html: string): void => {
    res.status(status).type("html").send(html)
  }

  // No answer may be cached: the form takes the server token, and WHOOP's
  // answer carries a one-time code. Mounted ahead of the form parser, so a
  // parser error's answer carries it too.
  router.use(["/whoop", "/privacy"], (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "no-store")
    next()
  })

  router.get("/whoop/connect", (_req: Request, res: Response) => {
    sendPage(res, 200, renderConnectPage())
  })

  // Token guesses are limited before the form parser, so a refused try needs
  // no parsing.
  const connectLimiter = rateLimit({
    windowMs: Duration.fromObject({ minutes: 1 }).toMillis(),
    limit: CONNECT_ATTEMPTS_PER_MINUTE,
    standardHeaders: true,
    legacyHeaders: false,
    // ipKeyGenerator keys an IPv6 address by its /56, so one host cannot
    // rotate through its addresses for a fresh budget.
    keyGenerator: (req: Request) => ipKeyGenerator(resolveClientIp(req)),
    handler: (req: Request, res: Response) => {
      routeLogger.warn("whoop_connect_rate_limited", { clientIp: resolveClientIp(req) })
      sendPage(res, 429, renderConnectPage({ error: "Zu viele Versuche. Warte eine Minute." }))
    },
  })

  router.post(
    "/whoop/connect",
    connectLimiter,
    express.urlencoded({ extended: false }),
    (req: Request, res: Response) => {
      const formFields: Record<string, unknown> = req.body ?? {}
      const { token, consent } = formFields
      const clientIp = resolveClientIp(req)
      const hasValidToken =
        typeof token === "string" && matchesPastedServerToken(token, params.authToken)

      if (!hasValidToken) {
        routeLogger.warn("whoop_connect_bad_token", { clientIp })
        sendPage(
          res,
          401,
          renderConnectPage({ error: "Der Server-Token stimmt nicht. Versuche es erneut." }),
        )
        return
      }
      // The checkbox is required in the form, so only a hand-made request
      // arrives without it.
      if (consent !== "yes") {
        routeLogger.warn("whoop_connect_without_consent", { clientIp })
        sendPage(
          res,
          400,
          renderConnectPage({
            error: "Ohne deine Erlaubnis darf der Server keine Whoop-Daten speichern.",
          }),
        )
        return
      }

      const state = randomBytes(STATE_BYTES).toString("hex")
      openSignIn(state, toIsoTime(DateTime.now().toUTC()))
      routeLogger.info("whoop_connect_started", { clientIp })
      res.redirect(303, whoopOAuth.buildAuthorizeUrl({ app: params.app, state }))
    },
  )

  router.get("/whoop/callback", async (req: Request, res: Response) => {
    const { state, code, error: oauthError } = req.query
    const clientIp = resolveClientIp(req)
    const callbackLogger = routeLogger.child({ clientIp })
    const signIn = takeOpenSignIn(state)

    if (!signIn) {
      callbackLogger.warn("whoop_callback_unknown_state")
      sendPage(
        res,
        400,
        renderConnectFailedPage({ reason: "Diese Anmeldung ist abgelaufen oder unbekannt." }),
      )
      return
    }
    if (typeof code !== "string" || !code) {
      callbackLogger.info("whoop_callback_without_code", { oauthError })
      sendPage(
        res,
        400,
        renderConnectFailedPage({
          reason: "Whoop hat keinen Zugriff erteilt, deshalb kann der Server keine Daten lesen.",
        }),
      )
      return
    }

    const consentRecord: Consent = { text: WHOOP_CONSENT_TEXT, givenAt: signIn.consentGivenAt }
    params.store.writeState("consent", consentRecord)

    const codeExchange = await exchangeCode(code, callbackLogger)

    if (codeExchange.status === "failed") {
      sendPage(res, 502, renderConnectFailedPage({ reason: codeExchange.reason }))
      return
    }

    try {
      await params.tokens.saveGrant(codeExchange.grant)
    } catch (error) {
      callbackLogger.error("whoop_tokens_not_saved", { error: describeError(error) })
      sendPage(
        res,
        500,
        renderConnectFailedPage({
          reason:
            "Der Server konnte die Anmeldung nicht speichern. Die Server-Logs nennen den Grund.",
        }),
      )
      return
    }

    // Not awaited: the history import takes minutes, and the run logs its own
    // outcome.
    void params.sync.run(params.logger)
    sendPage(res, 200, renderConnectedPage({ healthFolder: params.healthFolder }))
  })

  router.get("/privacy", (_req: Request, res: Response) => {
    sendPage(res, 200, renderPrivacyPage())
  })

  return router
}
