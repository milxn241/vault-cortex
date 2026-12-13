import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import type { Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import express from "express"
import { createClientIpResolver } from "../../../auth.js"
import { createHealthStore } from "../health-store.js"
import { consentSchema } from "../health-state.js"
import { createWhoopRoutes } from "../whoop-routes.js"
import {
  renderConnectedPage,
  renderConnectFailedPage,
  renderConnectPage,
  renderPrivacyPage,
} from "../whoop-pages.js"
import { createWhoopTokenStore } from "../whoop-token-store.js"
import { startFakeWhoopServer } from "./helpers/fake-whoop-server.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

// The documented local-dev placeholder, allowlisted by the secret scanner.
const AUTH_TOKEN = "local-dev-token"

const CONSENT_TEXT =
  "Ich erlaube diesem Server, meine Whoop-Daten dauerhaft und verschlüsselt zu speichern und daraus Notizen in meinem Vault zu schreiben."

afterEach(() => {
  vi.useRealTimers()
})

const setUpRoutes = async () => {
  const whoop = await startFakeWhoopServer()
  onTestFinished(() => whoop.close())
  const dir = await mkdtemp(join(tmpdir(), "whoop-routes-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))

  const { logger, lines } = createRecordingLogger()
  const whoopApp = {
    baseUrl: whoop.baseUrl,
    clientId: "client-123",
    clientSecret: "test-secret",
    redirectUri: "https://vault.example.test/whoop/callback",
  }
  const key = randomBytes(32)
  const tokens = createWhoopTokenStore({
    filePath: join(dir, "tokens.json"),
    key,
    app: whoopApp,
    logger,
  })
  const store = createHealthStore({ dbPath: ":memory:", key })
  onTestFinished(() => store.close())
  const sync = { run: vi.fn(async () => {}) }

  const app = express()
  app.use(
    createWhoopRoutes({
      authToken: AUTH_TOKEN,
      app: whoopApp,
      healthFolder: "08 - Gesundheit",
      tokens,
      store,
      sync,
      resolveClientIp: createClientIpResolver({
        trustForwardedHops: 0,
        trustCdnClientIpHeader: false,
      }),
      logger,
    }),
  )
  const server: Server = await new Promise((resolveServer) => {
    const listening = app.listen(0, "127.0.0.1", () => resolveServer(listening))
  })
  onTestFinished(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())))
  const address = server.address()

  if (typeof address !== "object" || address === null) throw new Error("routes are not listening")
  const baseUrl = `http://127.0.0.1:${address.port}`

  const submitConnect = (fields: Record<string, string>): Promise<Response> => {
    return fetch(`${baseUrl}/whoop/connect`, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "manual",
    })
  }

  /** Submits the form and returns the state WHOOP is asked to send back. */
  const startSignIn = async (): Promise<string> => {
    const response = await submitConnect({ token: AUTH_TOKEN, consent: "yes" })
    const location = URL.parse(response.headers.get("location") ?? "")
    return location?.searchParams.get("state") ?? ""
  }

  const callBack = (query: Record<string, string>): Promise<Response> => {
    return fetch(`${baseUrl}/whoop/callback?${new URLSearchParams(query)}`, { redirect: "manual" })
  }

  return { baseUrl, whoop, tokens, store, sync, lines, submitConnect, startSignIn, callBack }
}

describe("GET /whoop/connect", () => {
  it("serves the connect form uncached", async () => {
    const routes = await setUpRoutes()

    const response = await fetch(`${routes.baseUrl}/whoop/connect`)

    expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"])
    expect(await response.text()).toBe(renderConnectPage())
  })
})

describe("POST /whoop/connect", () => {
  it("sends the owner to WHOOP's sign-in with a fresh state", async () => {
    const routes = await setUpRoutes()

    const response = await routes.submitConnect({ token: AUTH_TOKEN, consent: "yes" })

    const location = URL.parse(response.headers.get("location") ?? "")
    const state = location?.searchParams.get("state") ?? ""
    expect(response.status).toBe(303)
    expect(state).toMatch(/^[0-9a-f]{64}$/)
    expect(location?.toString()).toBe(
      `${routes.whoop.baseUrl}/oauth/oauth2/auth?response_type=code&client_id=client-123&redirect_uri=https%3A%2F%2Fvault.example.test%2Fwhoop%2Fcallback&scope=read%3Arecovery+read%3Acycles+read%3Asleep+read%3Aworkout+read%3Aprofile+read%3Abody_measurement+offline&state=${state}`,
    )
  })

  it("accepts a token that wrapped across lines when it was copied", async () => {
    const routes = await setUpRoutes()

    const response = await routes.submitConnect({ token: ` local-dev\n-token `, consent: "yes" })

    expect(response.status).toBe(303)
  })

  it("shows the form again for a wrong token", async () => {
    const routes = await setUpRoutes()

    const response = await routes.submitConnect({ token: "wrong-token", consent: "yes" })

    expect(response.status).toBe(401)
    expect(await response.text()).toBe(
      renderConnectPage({ error: "Der Server-Token stimmt nicht. Versuche es erneut." }),
    )
    expect(routes.lines.map((line) => line.message)).toEqual(["whoop_connect_bad_token"])
  })

  it("refuses a sign-in without the owner's permission", async () => {
    const routes = await setUpRoutes()

    const response = await routes.submitConnect({ token: AUTH_TOKEN })

    expect(response.status).toBe(400)
    expect(await response.text()).toBe(
      renderConnectPage({
        error: "Ohne deine Erlaubnis darf der Server keine Whoop-Daten speichern.",
      }),
    )
  })

  it("limits tries to five a minute", async () => {
    const routes = await setUpRoutes()

    const statuses: number[] = []
    for (const attempt of [1, 2, 3, 4, 5, 6]) {
      const response = await routes.submitConnect({ token: `wrong-${attempt}`, consent: "yes" })
      statuses.push(response.status)
    }

    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })
})

describe("GET /whoop/callback", () => {
  it("saves the tokens and the permission, then starts the first sync", async () => {
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()

    const response = await routes.callBack({ code: "code-1", state })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe(renderConnectedPage({ healthFolder: "08 - Gesundheit" }))
    expect((await routes.tokens.readStatus()).state).toBe("connected")
    expect(routes.store.readState("consent", consentSchema)?.text).toBe(CONSENT_TEXT)
    expect(routes.sync.run).toHaveBeenCalledTimes(1)
    expect(routes.whoop.requests.map((request) => request.form?.code)).toEqual(["code-1"])
  })

  it("records when the permission was given on the form", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-13T09:00:00.000Z"))
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()
    vi.setSystemTime(new Date("2026-12-13T09:02:00.000Z"))

    await routes.callBack({ code: "code-1", state })

    expect(routes.store.readState("consent", consentSchema)).toEqual({
      text: CONSENT_TEXT,
      givenAt: "2026-12-13T09:00:00.000Z",
    })
  })

  it("refuses an answer for a sign-in this server never opened", async () => {
    const routes = await setUpRoutes()

    const response = await routes.callBack({ code: "code-1", state: "f".repeat(64) })

    expect(response.status).toBe(400)
    expect(await response.text()).toBe(
      renderConnectFailedPage({ reason: "Diese Anmeldung ist abgelaufen oder unbekannt." }),
    )
    expect(routes.whoop.requests).toEqual([])
  })

  it("accepts each state only once", async () => {
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()
    await routes.callBack({ code: "code-1", state })

    const response = await routes.callBack({ code: "code-2", state })

    expect(response.status).toBe(400)
    expect(routes.whoop.requests.map((request) => request.form?.code)).toEqual(["code-1"])
  })

  it("refuses an answer that arrives after ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-13T09:00:00.000Z"))
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()
    vi.setSystemTime(new Date("2026-12-13T09:10:01.000Z"))

    const response = await routes.callBack({ code: "code-1", state })

    expect(response.status).toBe(400)
    expect(routes.whoop.requests).toEqual([])
  })

  it("stores nothing when the owner declined at WHOOP", async () => {
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()

    const response = await routes.callBack({ error: "access_denied", state })

    expect(response.status).toBe(400)
    expect(await response.text()).toBe(
      renderConnectFailedPage({
        reason: "Whoop hat keinen Zugriff erteilt, deshalb kann der Server keine Daten lesen.",
      }),
    )
    expect(routes.store.readState("consent", consentSchema)).toBeUndefined()
    expect((await routes.tokens.readStatus()).state).toBe("not_connected")
  })

  it("tells the owner to start over when WHOOP refuses the code", async () => {
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()
    routes.whoop.scriptNextAnswer("/oauth/oauth2/token", {
      status: 400,
      body: { error: "invalid_grant" },
    })

    const response = await routes.callBack({ code: "code-1", state })

    expect(response.status).toBe(502)
    expect(await response.text()).toBe(
      renderConnectFailedPage({ reason: "Whoop hat die Anmeldung abgelehnt. Starte sie neu." }),
    )
    expect((await routes.tokens.readStatus()).state).toBe("not_connected")
    expect(routes.sync.run).not.toHaveBeenCalled()
  })

  it("tells the owner to try later when WHOOP's token endpoint fails", async () => {
    const routes = await setUpRoutes()
    const state = await routes.startSignIn()
    routes.whoop.scriptNextAnswer("/oauth/oauth2/token", { status: 503 })

    const response = await routes.callBack({ code: "code-1", state })

    expect(response.status).toBe(502)
    expect(await response.text()).toBe(
      renderConnectFailedPage({
        reason: "Whoop war nicht erreichbar. Versuche es in ein paar Minuten erneut.",
      }),
    )
    expect(
      routes.lines.filter((line) => line.level === "error").map((line) => line.message),
    ).toEqual(["whoop_code_exchange_failed"])
  })
})

describe("GET /privacy", () => {
  it("serves the privacy page uncached", async () => {
    const routes = await setUpRoutes()

    const response = await fetch(`${routes.baseUrl}/privacy`)

    expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"])
    expect(await response.text()).toBe(renderPrivacyPage())
  })
})
