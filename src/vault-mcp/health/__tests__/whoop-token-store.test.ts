import { afterEach, describe, expect, it, onTestFinished } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DateTime } from "luxon"
import { createWhoopTokenStore, WhoopNotConnectedError } from "../whoop-token-store.js"
import { WhoopGrantRejectedError } from "../whoop-oauth.js"
import { startFakeWhoopServer } from "./helpers/fake-whoop-server.js"
import type { FakeWhoopServer } from "./helpers/fake-whoop-server.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const servers: FakeWhoopServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

const KEY = randomBytes(32)

const setUp = async (): Promise<{
  server: FakeWhoopServer
  filePath: string
  openStore: (key?: Buffer) => ReturnType<typeof createWhoopTokenStore>
}> => {
  const server = await startFakeWhoopServer()
  servers.push(server)
  const dir = await mkdtemp(join(tmpdir(), "whoop-tokens-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const filePath = join(dir, "whoop-tokens.json")
  const { logger } = createRecordingLogger()
  const openStore = (key: Buffer = KEY): ReturnType<typeof createWhoopTokenStore> =>
    createWhoopTokenStore({
      filePath,
      key,
      app: {
        baseUrl: server.baseUrl,
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://vault.example.com/whoop/callback",
      },
      logger,
    })
  return { server, filePath, openStore }
}

/** A grant as the code exchange returns it, for the pair the server holds. */
const grantFor = (
  issued: { accessToken: string; refreshToken: string },
  expiresInSeconds: number,
): { accessToken: string; refreshToken: string; expiresAt: string; scope: string } => ({
  ...issued,
  expiresAt: DateTime.now().plus({ seconds: expiresInSeconds }).toUTC().toISO() ?? "",
  scope: "offline",
})

const countTokenRequests = (server: FakeWhoopServer): number => {
  return server.requests.filter((request) => request.path === "/oauth/oauth2/token").length
}

describe("createWhoopTokenStore", () => {
  it("reports not_connected and refuses a token before any sign-in", async () => {
    const { openStore } = await setUp()
    const store = openStore()

    expect(await store.readStatus()).toEqual({ state: "not_connected" })
    await expect(store.getAccessToken()).rejects.toThrow(
      new WhoopNotConnectedError("WHOOP is not connected"),
    )
  })

  it("returns the saved access token while it is valid, without a refresh", async () => {
    const { server, openStore } = await setUp()
    const store = openStore()
    await store.saveGrant(grantFor(server.issueTokens(), 3600))

    expect(await store.getAccessToken()).toBe("access-1")
    expect(countTokenRequests(server)).toBe(0)
  })

  it("keeps the tokens sealed in an owner-only file", async () => {
    const { server, filePath, openStore } = await setUp()
    await openStore().saveGrant(grantFor(server.issueTokens(), 3600))

    const fileText = await readFile(filePath, "utf8")
    const fileMode = (await stat(filePath)).mode & 0o777

    expect(fileText.startsWith("v1.")).toBe(true)
    expect(fileText).not.toContain("refresh-1")
    expect(fileMode).toBe(0o600)
  })

  it("refreshes a token about to expire and saves the rotated pair", async () => {
    const { server, openStore } = await setUp()
    await openStore().saveGrant(grantFor(server.issueTokens(), 60))

    const accessToken = await openStore().getAccessToken()
    const reopened = openStore()

    expect(accessToken).toBe("access-2")
    expect(await reopened.getAccessToken()).toBe("access-2")
    expect(countTokenRequests(server)).toBe(1)
  })

  it("sends one refresh for callers that need a token at the same time", async () => {
    const { server, openStore } = await setUp()
    const store = openStore()
    await store.saveGrant(grantFor(server.issueTokens(), 60))

    const accessTokens = await Promise.all([
      store.getAccessToken(),
      store.getAccessToken(),
      store.getAccessToken(),
    ])

    expect(accessTokens).toEqual(["access-2", "access-2", "access-2"])
    expect(countTokenRequests(server)).toBe(1)
  })

  it("marks the connection for a new sign-in when the refresh is refused", async () => {
    const { server, openStore } = await setUp()
    const store = openStore()
    await store.saveGrant(grantFor({ accessToken: "access-old", refreshToken: "refresh-old" }, 60))
    server.issueTokens()

    await expect(store.getAccessToken()).rejects.toThrow(
      new WhoopGrantRejectedError("invalid_grant"),
    )
    const status = await openStore().readStatus()

    expect(status.state === "reconnect_needed" ? status.reason : status.state).toBe("invalid_grant")
    await expect(openStore().getAccessToken()).rejects.toThrow(
      new WhoopNotConnectedError("WHOOP needs a new sign-in: invalid_grant"),
    )
  })

  it("returns a token another caller refreshed since instead of refreshing again", async () => {
    const { server, openStore } = await setUp()
    const store = openStore()
    await store.saveGrant(grantFor(server.issueTokens(), 3600))
    const firstAccessToken = await store.getAccessToken()
    await store.refreshAfterRejection(firstAccessToken)

    const accessToken = await store.refreshAfterRejection(firstAccessToken)

    expect(accessToken).toBe("access-2")
    expect(countTokenRequests(server)).toBe(1)
  })

  it("reads a file sealed under another key as needing a new sign-in", async () => {
    const { server, openStore } = await setUp()
    await openStore().saveGrant(grantFor(server.issueTokens(), 3600))

    const status = await openStore(randomBytes(32)).readStatus()

    expect(status.state === "reconnect_needed" ? status.reason : status.state).toBe(
      "token file cannot be opened with the configured key",
    )
  })

  it("reads a damaged file as needing a new sign-in", async () => {
    const { filePath, openStore } = await setUp()
    await writeFile(filePath, "not sealed", "utf8")

    const status = await openStore().readStatus()

    expect(status.state).toBe("reconnect_needed")
  })

  it("is connected again after a new sign-in replaces a refused connection", async () => {
    const { server, openStore } = await setUp()
    const store = openStore()
    await store.saveGrant(grantFor({ accessToken: "access-old", refreshToken: "refresh-old" }, 60))
    await expect(store.getAccessToken()).rejects.toThrow(WhoopGrantRejectedError)

    await store.saveGrant(grantFor(server.issueTokens(), 3600))

    expect((await openStore().readStatus()).state).toBe("connected")
    expect(await store.getAccessToken()).toBe("access-1")
  })
})
