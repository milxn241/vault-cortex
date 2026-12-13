import { afterEach, describe, expect, it } from "vitest"
import { createWhoopClient, WhoopApiError } from "../whoop-client.js"
import { startFakeWhoopServer } from "./helpers/fake-whoop-server.js"
import type { FakeWhoopServer } from "./helpers/fake-whoop-server.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const servers: FakeWhoopServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

/** A scored cycle starting at `start`. */
const cycleAt = (id: number, start: string): Record<string, unknown> => ({
  id,
  start,
  end: null,
  timezone_offset: "+01:00",
  score_state: "SCORED",
  score: { strain: 10, kilojoule: 8000, average_heart_rate: 60, max_heart_rate: 150 },
})

/** A client whose token source always returns the server's current pair,
 *  and refreshes through the server's token endpoint on a refusal. */
const setUp = async (): Promise<{
  server: FakeWhoopServer
  client: ReturnType<typeof createWhoopClient>
  refreshes: string[]
}> => {
  const server = await startFakeWhoopServer()
  servers.push(server)
  const issued = server.issueTokens()
  const refreshes: string[] = []

  // The token the client holds; replaced when it asks for a fresh one.
  let currentAccessToken = issued.accessToken
  const client = createWhoopClient({
    baseUrl: server.baseUrl,
    tokens: {
      getAccessToken: async () => currentAccessToken,
      refreshAfterRejection: async (rejected) => {
        refreshes.push(rejected)
        currentAccessToken = server.issueTokens().accessToken
        return currentAccessToken
      },
    },
  })
  return { server, client, refreshes }
}

const apiRequests = (server: FakeWhoopServer): Array<Record<string, string>> => {
  return server.requests
    .filter((request) => request.path.startsWith("/developer/"))
    .map((request) => request.query)
}

describe("createWhoopClient.listCollection", () => {
  it("reads every page with the same window and returns all records", async () => {
    const { server, client } = await setUp()
    const cycles = Array.from({ length: 30 }, (_, index) =>
      cycleAt(index + 1, `2026-11-${String(index + 1).padStart(2, "0")}T22:00:00.000Z`),
    )
    server.setCollection("/v2/cycle", cycles)
    const { logger } = createRecordingLogger()

    const records = await client.listCollection(
      "cycle",
      { start: "2026-11-01T00:00:00.000Z" },
      logger,
    )

    expect(records.map((whoopRecord) => whoopRecord.record)).toHaveLength(30)
    expect(apiRequests(server)).toEqual([
      { limit: "25", start: "2026-11-01T00:00:00.000Z" },
      { limit: "25", start: "2026-11-01T00:00:00.000Z", nextToken: "25" },
    ])
  })

  it("returns the records newest first, as WHOOP pages them", async () => {
    const { server, client } = await setUp()
    server.setCollection("/v2/cycle", [
      cycleAt(1, "2026-12-01T22:00:00.000Z"),
      cycleAt(2, "2026-12-02T22:00:00.000Z"),
    ])
    const { logger } = createRecordingLogger()

    const records = await client.listCollection("cycle", {}, logger)

    expect(records).toEqual([
      { kind: "cycle", record: cycleAt(2, "2026-12-02T22:00:00.000Z") },
      { kind: "cycle", record: cycleAt(1, "2026-12-01T22:00:00.000Z") },
    ])
  })

  it("refreshes once after a refused token and sends the request again", async () => {
    const { server, client, refreshes } = await setUp()
    server.setCollection("/v2/cycle", [cycleAt(1, "2026-12-01T22:00:00.000Z")])
    server.issueTokens()
    const { logger } = createRecordingLogger()

    const records = await client.listCollection("cycle", {}, logger)

    expect(refreshes).toEqual(["access-1"])
    expect(records.map((whoopRecord) => whoopRecord.kind)).toEqual(["cycle"])
  })

  it("gives up when the refreshed token is refused too", async () => {
    const { server, client } = await setUp()
    server.scriptNextAnswer("/v2/cycle", { status: 401 })
    server.scriptNextAnswer("/v2/cycle", { status: 401 })
    const { logger } = createRecordingLogger()

    await expect(client.listCollection("cycle", {}, logger)).rejects.toThrow(
      new WhoopApiError({ path: "/v2/cycle", status: 401 }),
    )
  })

  it("waits as a 429 asks and then reads the page", async () => {
    const { server, client } = await setUp()
    server.setCollection("/v2/cycle", [cycleAt(1, "2026-12-01T22:00:00.000Z")])
    server.scriptNextAnswer("/v2/cycle", { status: 429, headers: { "Retry-After": "0" } })
    const { logger, lines } = createRecordingLogger()

    const records = await client.listCollection("cycle", {}, logger)

    expect(records.map((whoopRecord) => whoopRecord.kind)).toEqual(["cycle"])
    expect(lines.filter((line) => line.level === "warn")).toEqual([
      { level: "warn", message: "whoop_rate_limited", data: { path: "/v2/cycle", waitSeconds: 0 } },
    ])
  })

  it("reads the wait from X-RateLimit-Reset when Retry-After is missing", async () => {
    const { server, client } = await setUp()
    server.scriptNextAnswer("/v2/cycle", { status: 429, headers: { "X-RateLimit-Reset": "0" } })
    const { logger, lines } = createRecordingLogger()

    await client.listCollection("cycle", {}, logger)

    expect(lines.find((line) => line.message === "whoop_rate_limited")?.data).toEqual({
      path: "/v2/cycle",
      waitSeconds: 0,
    })
  })

  it("throws the status of an answer it cannot use", async () => {
    const { server, client } = await setUp()
    server.scriptNextAnswer("/v2/activity/sleep", { status: 500, body: { error: "boom" } })
    const { logger } = createRecordingLogger()

    await expect(client.listCollection("sleep", {}, logger)).rejects.toThrow(
      new WhoopApiError({ path: "/v2/activity/sleep", status: 500 }),
    )
  })

  it("skips a record that does not match its schema and keeps the rest", async () => {
    const { server, client } = await setUp()
    server.setCollection("/v2/cycle", [
      cycleAt(1, "2026-12-01T22:00:00.000Z"),
      { id: "not-a-number", start: "2026-12-02T22:00:00.000Z" },
    ])
    const { logger, lines } = createRecordingLogger()

    const records = await client.listCollection("cycle", {}, logger)

    expect(records).toEqual([{ kind: "cycle", record: cycleAt(1, "2026-12-01T22:00:00.000Z") }])
    expect(lines.filter((line) => line.level === "warn")).toEqual([
      {
        level: "warn",
        message: "whoop_records_skipped",
        data: { kind: "cycle", skippedRecords: 1 },
      },
    ])
  })

  it("drops fields the health module does not use", async () => {
    const { server, client } = await setUp()
    server.setCollection("/v2/cycle", [
      { ...cycleAt(1, "2026-12-01T22:00:00.000Z"), user_id: 42, created_at: "x" },
    ])
    const { logger } = createRecordingLogger()

    const records = await client.listCollection("cycle", {}, logger)

    expect(records).toEqual([{ kind: "cycle", record: cycleAt(1, "2026-12-01T22:00:00.000Z") }])
  })
})

describe("createWhoopClient.getBodyMeasurement", () => {
  it("reads the member's body measurement", async () => {
    const { server, client } = await setUp()
    server.setBodyMeasurement({ height_meter: 1.84, weight_kilogram: 79.5, max_heart_rate: 192 })
    const { logger } = createRecordingLogger()

    expect(await client.getBodyMeasurement(logger)).toEqual({
      height_meter: 1.84,
      weight_kilogram: 79.5,
      max_heart_rate: 192,
    })
  })
})
