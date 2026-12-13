import { afterEach, describe, expect, it } from "vitest"
import { DateTime } from "luxon"
import { WhoopGrantRejectedError, whoopOAuth } from "../whoop-oauth.js"
import type { WhoopApp } from "../whoop-oauth.js"
import { startFakeWhoopServer } from "./helpers/fake-whoop-server.js"
import type { FakeWhoopServer } from "./helpers/fake-whoop-server.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const servers: FakeWhoopServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const startServer = async (): Promise<{ server: FakeWhoopServer; app: WhoopApp }> => {
  const server = await startFakeWhoopServer()
  servers.push(server)
  return {
    server,
    app: {
      baseUrl: server.baseUrl,
      clientId: "client-id",
      clientSecret: "client-secret",
      redirectUri: "https://vault.example.com/whoop/callback",
    },
  }
}

describe("buildAuthorizeUrl", () => {
  it("asks for every scope the sync reads, offline access and the state", () => {
    const authorizeUrl = whoopOAuth.buildAuthorizeUrl({
      app: {
        baseUrl: "https://api.prod.whoop.com",
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://vault.example.com/whoop/callback",
      },
      state: "state-1234567890",
    })

    expect(authorizeUrl).toBe(
      "https://api.prod.whoop.com/oauth/oauth2/auth?response_type=code&client_id=client-id&redirect_uri=https%3A%2F%2Fvault.example.com%2Fwhoop%2Fcallback&scope=read%3Arecovery+read%3Acycles+read%3Asleep+read%3Aworkout+read%3Aprofile+read%3Abody_measurement+offline&state=state-1234567890",
    )
  })
})

describe("exchangeCode", () => {
  it("posts the code with the client credentials in the form body", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()

    await whoopOAuth.exchangeCode({ app, code: "code-1" }, logger)

    expect(server.requests.map((request) => request.form)).toEqual([
      {
        grant_type: "authorization_code",
        code: "code-1",
        redirect_uri: "https://vault.example.com/whoop/callback",
        client_id: "client-id",
        client_secret: "client-secret",
      },
    ])
  })

  it("returns the issued pair with the expiry the lifetime gives", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    server.setTokenLifetimeSeconds(3600)
    const before = DateTime.now().plus({ seconds: 3600 })

    const grant = await whoopOAuth.exchangeCode({ app, code: "code-1" }, logger)
    const expiresAt = DateTime.fromISO(grant.expiresAt)

    expect({ ...grant, expiresAt: "checked below" }).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: "checked below",
      scope: "offline read:recovery",
    })
    expect(expiresAt >= before.minus({ seconds: 1 })).toBe(true)
    expect(expiresAt <= DateTime.now().plus({ seconds: 3600 })).toBe(true)
  })

  it("refuses a grant without a refresh token", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    server.omitNextRefreshToken()

    await expect(whoopOAuth.exchangeCode({ app, code: "code-1" }, logger)).rejects.toThrow(
      new Error("WHOOP issued no refresh token; the app must request the offline scope"),
    )
  })
})

describe("refreshGrant", () => {
  it("spends the refresh token and returns the rotated pair", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    const { refreshToken } = server.issueTokens()

    const grant = await whoopOAuth.refreshGrant({ app, refreshToken }, logger)

    expect([grant.accessToken, grant.refreshToken]).toEqual(["access-2", "refresh-2"])
    expect(server.requests.map((request) => request.form?.grant_type)).toEqual(["refresh_token"])
  })

  it("keeps the sent refresh token when the answer carries none", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    const { refreshToken } = server.issueTokens()
    server.omitNextRefreshToken()

    const grant = await whoopOAuth.refreshGrant({ app, refreshToken }, logger)

    expect(grant.refreshToken).toBe("refresh-1")
  })

  it("reports a spent refresh token as a rejected grant", async () => {
    const { server, app } = await startServer()
    const { logger, lines } = createRecordingLogger()
    server.issueTokens()

    const refresh = whoopOAuth.refreshGrant({ app, refreshToken: "refresh-spent" }, logger)

    await expect(refresh).rejects.toThrow(new WhoopGrantRejectedError("invalid_grant"))
    expect(lines.filter((line) => line.level === "warn")).toEqual([
      {
        level: "warn",
        message: "whoop_token_request_refused",
        data: { status: 400, oauthError: "invalid_grant" },
      },
    ])
  })

  it("names the status when a refusal carries no OAuth error", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    server.scriptNextAnswer("/oauth/oauth2/token", { status: 401 })

    await expect(
      whoopOAuth.refreshGrant({ app, refreshToken: "refresh-1" }, logger),
    ).rejects.toThrow(new WhoopGrantRejectedError("HTTP 401"))
  })

  it("reports a server error as a plain failure to retry later", async () => {
    const { server, app } = await startServer()
    const { logger } = createRecordingLogger()
    server.scriptNextAnswer("/oauth/oauth2/token", { status: 503, body: { error: "down" } })

    const refresh = whoopOAuth.refreshGrant({ app, refreshToken: "refresh-1" }, logger)

    await expect(refresh).rejects.toThrow(new Error("WHOOP token endpoint answered HTTP 503"))
    await expect(refresh).rejects.not.toBeInstanceOf(WhoopGrantRejectedError)
  })
})
