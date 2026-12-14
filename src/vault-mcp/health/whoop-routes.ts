/** The WHOOP routes, open without the MCP bearer token like the OAuth
 *  routes:
 *  - `GET /whoop/connect` shows the form; `POST` checks the server token and
 *    the owner's permission, then sends the browser to WHOOP's sign-in;
 *  - `GET /whoop/callback` takes WHOOP's answer, stores the permission and
 *    the tokens, and starts the first sync in the background;
 *  - `GET /whoop/import` shows the journal upload form; `POST` checks the
 *    server token, then imports the journal from the uploaded export;
 *  - `GET /privacy` shows the privacy page WHOOP's app registration names. */

import { randomBytes } from "node:crypto"
import express, { Router } from "express"
import type { NextFunction, Request, Response } from "express"
import { ipKeyGenerator, rateLimit } from "express-rate-limit"
import { DateTime, Duration } from "luxon"
import { matchesPastedServerToken, type ClientIpResolver } from "../../auth.js"
import { BODY_TOO_LARGE_ERROR_TYPE } from "../../http-error-middleware.js"
import type { Logger } from "../../logger.js"
import { isHttpClientError } from "../../utils/is-http-client-error.js"
import { describeError } from "../../utils/describe-error.js"
import { toIsoTime } from "../../utils/iso-time.js"
import type { Consent } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import type { JournalImport, JournalImportResult } from "./journal-import.js"
import { whoopOAuth, WhoopGrantRejectedError } from "./whoop-oauth.js"
import type { TokenGrant, WhoopApp } from "./whoop-oauth.js"
import {
  renderConnectedPage,
  renderConnectFailedPage,
  renderConnectPage,
  renderImportedPage,
  renderImportPage,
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

// 5 tries per minute per client IP and form, as on the OAuth consent form:
// enough for typing mistakes, far too few to guess the server token.
const TOKEN_ATTEMPTS_PER_MINUTE = 5

// A year and a half of daily journal answers takes under a megabyte in the
// export; ten megabytes leave room for many years and stop a far larger
// body before it is read.
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

type OpenSignIn = { expiresAt: DateTime; consentGivenAt: string }

type CodeExchange = { status: "granted"; grant: TokenGrant } | { status: "failed"; reason: string }

/** The import form's fields, null for a field the request lacks, or the
 *  error of a multipart body that does not parse. */
type UploadFormRead =
  | Readonly<{ status: "read"; token: string | null; upload: Buffer | null }>
  | Readonly<{ status: "unreadable"; error: unknown }>

/** What the import page says for each refused import, with its status. */
const IMPORT_REFUSALS: Readonly<
  Record<Exclude<JournalImportResult["status"], "imported">, { status: number; error: string }>
> = {
  no_consent: {
    status: 403,
    error:
      "Der Server darf noch keine Whoop-Daten speichern. Verbinde zuerst Whoop unter /whoop/connect und erlaube dort die Speicherung.",
  },
  unreadable_file: {
    status: 400,
    error:
      "Die Datei ließ sich nicht entpacken. Lade die ZIP-Datei aus der Whoop-Mail unverändert hoch.",
  },
  no_journal: {
    status: 400,
    error: "In der Datei steht kein Whoop-Logbuch. Lade den vollständigen Whoop-Export hoch.",
  },
  no_answers: {
    status: 400,
    error: "Das Logbuch in der Datei enthält keine Antworten, die der Server übernimmt.",
  },
}

/** The fields of a multipart form body, parsed by the platform's own
 *  `Response.formData`. A request without a multipart body has no fields. */
const readUploadForm = async (
  body: unknown,
  contentType: string | undefined,
): Promise<UploadFormRead> => {
  if (!Buffer.isBuffer(body) || !contentType) return { status: "read", token: null, upload: null }

  try {
    const formData = await new Response(new Uint8Array(body), {
      headers: { "content-type": contentType },
    }).formData()
    const token = formData.get("token")
    const file = formData.get("export")
    const upload = file instanceof File ? Buffer.from(await file.arrayBuffer()) : null
    return {
      status: "read",
      token: typeof token === "string" ? token : null,
      upload: upload && upload.length > 0 ? upload : null,
    }
  } catch (error) {
    // Only a hand-made request sends a multipart body that does not parse.
    // Returned, not logged: the route logs it with the request's context.
    return { status: "unreadable", error }
  }
}

export const createWhoopRoutes = (params: {
  authToken: string
  app: WhoopApp
  healthFolder: string
  tokens: Pick<WhoopTokenStore, "saveGrant">
  store: Pick<HealthStore, "writeState">
  sync: Pick<WhoopSync, "run">
  journalImport: Pick<JournalImport, "importUpload">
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

  /** Limits a form's token guesses. It runs before the form parser, so a
   *  refused try needs no parsing; each form keeps its own count. */
  const createTokenLimiter = (limiter: {
    logMessage: string
    renderRefusal: (error: string) => string
  }) => {
    return rateLimit({
      windowMs: Duration.fromObject({ minutes: 1 }).toMillis(),
      limit: TOKEN_ATTEMPTS_PER_MINUTE,
      standardHeaders: true,
      legacyHeaders: false,
      // ipKeyGenerator keys an IPv6 address by its /56, so one host cannot
      // rotate through its addresses for a fresh budget.
      keyGenerator: (req: Request) => ipKeyGenerator(resolveClientIp(req)),
      handler: (req: Request, res: Response) => {
        routeLogger.warn(limiter.logMessage, { clientIp: resolveClientIp(req) })
        sendPage(res, 429, limiter.renderRefusal("Zu viele Versuche. Warte eine Minute."))
      },
    })
  }

  const connectLimiter = createTokenLimiter({
    logMessage: "whoop_connect_rate_limited",
    renderRefusal: (error) => renderConnectPage({ error }),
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

  router.get("/whoop/import", (_req: Request, res: Response) => {
    sendPage(res, 200, renderImportPage())
  })

  const importLimiter = createTokenLimiter({
    logMessage: "whoop_import_rate_limited",
    renderRefusal: (error) => renderImportPage({ error }),
  })

  const importUpload = async (
    upload: Buffer,
    logger: Logger,
  ): Promise<JournalImportResult | null> => {
    try {
      return await params.journalImport.importUpload(upload, logger)
    } catch (error) {
      logger.error("whoop_import_failed", { error: describeError(error) })
      return null
    }
  }

  router.post(
    "/whoop/import",
    importLimiter,
    express.raw({ type: "multipart/form-data", limit: MAX_UPLOAD_BYTES }),
    async (req: Request, res: Response) => {
      const importLogger = routeLogger.child({ clientIp: resolveClientIp(req) })
      const form = await readUploadForm(req.body, req.get("content-type"))

      if (form.status === "unreadable") {
        importLogger.warn("whoop_import_unreadable_form", { error: describeError(form.error) })
        sendPage(
          res,
          400,
          renderImportPage({
            error:
              "Der Server konnte das Formular nicht lesen. Lade die Seite neu und versuche es erneut.",
          }),
        )
        return
      }

      const hasValidToken =
        form.token !== null && matchesPastedServerToken(form.token, params.authToken)

      if (!hasValidToken) {
        importLogger.warn("whoop_import_bad_token")
        sendPage(
          res,
          401,
          renderImportPage({ error: "Der Server-Token stimmt nicht. Versuche es erneut." }),
        )
        return
      }
      // The file field is required in the form, so only a hand-made request
      // arrives without a file.
      if (!form.upload) {
        importLogger.warn("whoop_import_without_file")
        sendPage(res, 400, renderImportPage({ error: "Wähle die Export-Datei aus." }))
        return
      }

      const result = await importUpload(form.upload, importLogger)

      if (!result) {
        sendPage(
          res,
          500,
          renderImportPage({
            error:
              "Der Server konnte das Logbuch nicht speichern. Die Server-Logs nennen den Grund.",
          }),
        )
        return
      }
      if (result.status === "imported") {
        sendPage(res, 200, renderImportedPage(result))
        return
      }

      const refusal = IMPORT_REFUSALS[result.status]
      sendPage(res, refusal.status, renderImportPage({ error: refusal.error }))
    },
  )

  // The upload parser refuses a body over the limit before the handler
  // runs; the owner gets the form back with the reason, and any other error
  // goes on to the server's error handler.
  router.use("/whoop/import", (error: unknown, req: Request, res: Response, next: NextFunction) => {
    const isUploadTooLarge =
      isHttpClientError(error) && "type" in error && error.type === BODY_TOO_LARGE_ERROR_TYPE

    if (!isUploadTooLarge) {
      next(error)
      return
    }
    routeLogger.warn("whoop_import_too_large", { clientIp: resolveClientIp(req) })
    sendPage(
      res,
      413,
      renderImportPage({
        error: "Die Datei ist größer als 10 MB. Lade nur die ZIP-Datei aus der Whoop-Mail hoch.",
      }),
    )
  })

  router.get("/privacy", (_req: Request, res: Response) => {
    sendPage(res, 200, renderPrivacyPage())
  })

  return router
}
