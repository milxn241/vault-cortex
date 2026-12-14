/** The WHOOP connection over real HTTP: a server booted with HEALTH_ENABLED
 *  serves the sign-in pages, takes WHOOP's answer from a local stand-in,
 *  writes the first day note from the sync the sign-in starts, imports the
 *  journal from an uploaded export into that note, and answers the health
 *  tools from the synced day. */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { DateTime } from "luxon"
import { z } from "zod"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { buildZipArchive } from "../../utils/__tests__/helpers/build-zip-archive.js"
import { startFakeWhoopServer } from "../../vault-mcp/health/__tests__/helpers/fake-whoop-server.js"
import type { FakeWhoopServer } from "../../vault-mcp/health/__tests__/helpers/fake-whoop-server.js"
import {
  buildJournalCsv,
  cycleStartingOn,
} from "../../vault-mcp/health/__tests__/helpers/journal-export.js"
import {
  buildCycle,
  buildRecovery,
} from "../../vault-mcp/health/__tests__/helpers/whoop-fixtures.js"
import {
  AUTH_TOKEN,
  EXPECTED_SECURITY_HEADERS,
  callTool,
  createTestClient,
  freePort,
  readSecurityHeaders,
  startServer,
  textContent,
  toolNames,
} from "./test-harness.js"

vi.setConfig({ testTimeout: 20_000 })

// 32 bytes of 0x02, base64-encoded: a fixture, never a real key.
const ENCRYPTION_KEY = Buffer.alloc(32, 2).toString("base64")

// The sync starts in the background after the sign-in and reads two
// collections pages; a loaded runner needs more than vi.waitFor's default.
const SYNC_WAIT = { timeout: 15_000, interval: 100 }

// Last night, 22:41 UTC, so the day note lands on today's UTC date.
const NIGHT_START = DateTime.now()
  .toUTC()
  .minus({ days: 1 })
  .set({ hour: 22, minute: 41, second: 0, millisecond: 0 })
const DAY_DATE = NIGHT_START.plus({ days: 1 }).toFormat("yyyy-MM-dd")
const DAY_NOTE_PATH = `08 - Gesundheit/Whoop/${DAY_DATE.slice(0, 4)}/${DAY_DATE} Whoop.md`

let whoop: FakeWhoopServer
let server: Awaited<ReturnType<typeof startServer>>
let baseUrl: string

beforeAll(async () => {
  whoop = await startFakeWhoopServer()
  whoop.setCollection("/v2/cycle", [
    buildCycle({ id: 1, start: NIGHT_START.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"), offset: "Z" }),
  ])
  whoop.setCollection("/v2/recovery", [buildRecovery({ cycleId: 1, score: 58 })])

  server = await startServer(await freePort(), {
    HEALTH_ENABLED: "true",
    WHOOP_CLIENT_ID: "client-123",
    WHOOP_CLIENT_SECRET: "test-secret",
    HEALTH_ENCRYPTION_KEY: ENCRYPTION_KEY,
    WHOOP_BASE_URL: whoop.baseUrl,
  })
  baseUrl = `http://127.0.0.1:${server.port}`
})

afterAll(async () => {
  await server.cleanup()
  await whoop.close()
})

describe("WHOOP connection over HTTP", () => {
  it("serves the privacy page without a sign-in, with the security headers", async () => {
    const response = await fetch(`${baseUrl}/privacy`)

    expect(response.status).toBe(200)
    expect(readSecurityHeaders(response)).toEqual(EXPECTED_SECURITY_HEADERS)
  })

  it("connects WHOOP and writes the first day note", async () => {
    const connectResponse = await fetch(`${baseUrl}/whoop/connect`, {
      method: "POST",
      body: new URLSearchParams({ token: AUTH_TOKEN, consent: "yes" }),
      redirect: "manual",
    })
    const authorizeUrl = URL.parse(connectResponse.headers.get("location") ?? "")
    expect(connectResponse.status).toBe(303)
    expect(authorizeUrl?.searchParams.get("redirect_uri")).toBe(`${baseUrl}/whoop/callback`)

    const callbackQuery = new URLSearchParams({
      code: "code-1",
      state: authorizeUrl?.searchParams.get("state") ?? "",
    })
    const callbackResponse = await fetch(`${baseUrl}/whoop/callback?${callbackQuery}`)
    expect(callbackResponse.status).toBe(200)

    const dayNote = await vi.waitFor(
      () => readFile(join(server.vaultPath, DAY_NOTE_PATH), "utf8"),
      SYNC_WAIT,
    )
    expect(dayNote).toContain("recovery: 58\n")
    expect(dayNote).toContain("- Erholung: 58 %")
  })

  it("keeps the WHOOP tokens and data sealed outside the vault", async () => {
    const dataFiles = await readdir(server.dataDir)
    const tokenFileText = await readFile(join(server.dataDir, "whoop-tokens.json"), "utf8")

    expect(dataFiles).toEqual(expect.arrayContaining(["health.db", "whoop-tokens.json"]))
    expect(tokenFileText).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/)
    expect(tokenFileText).not.toContain("access-")
  })

  it("imports the journal from an uploaded export into the day note", async () => {
    // Gzip around the archive, as WHOOP's download link serves the export.
    const exportFile = gzipSync(
      buildZipArchive([
        {
          name: "logbuch_eintraege.csv",
          content: buildJournalCsv([
            [...cycleStartingOn(DAY_DATE), "Koffein getrunken?", "true", ""],
            [...cycleStartingOn(DAY_DATE), "Alkohol getrunken?", "false", ""],
          ]),
        },
      ]),
    )
    const form = new FormData()
    form.set("token", AUTH_TOKEN)
    form.set("export", new Blob([new Uint8Array(exportFile)]), "my_whoop_data.zip")

    const response = await fetch(`${baseUrl}/whoop/import`, { method: "POST", body: form })

    expect(response.status).toBe(200)
    const dayNote = await vi.waitFor(async () => {
      const noteText = await readFile(join(server.vaultPath, DAY_NOTE_PATH), "utf8")

      if (!noteText.includes("- Logbuch")) throw new Error("the day note has no journal yet")
      return noteText
    }, SYNC_WAIT)
    expect(dayNote).toContain(
      "- Logbuch: 1 × Ja · 1 × Nein\n- Logbuch mit Ja: Koffein getrunken?\n",
    )
  })
})

describe("health tools over MCP", () => {
  // The WHOOP values the synced day carries: the fixture recovery and cycle.
  const SYNCED_WHOOP_VALUES = {
    recovery: 58,
    hrv: 54.2,
    resting_heart_rate: 52,
    skin_temp: 33.4,
    strain: 12.4,
  }

  const overviewSchema = z.object({
    connection: z.string(),
    days_on_record: z.number(),
    newest_date: z.string(),
    alerts: z.array(z.unknown()),
  })

  let client: Client

  beforeAll(async () => {
    // The day comes from the sync that the connect test above starts, and
    // its journal from the import test, so these tests run after them.
    await vi.waitFor(() => readFile(join(server.vaultPath, DAY_NOTE_PATH), "utf8"), SYNC_WAIT)
    client = await createTestClient(server.port)
  }, 20_000)

  afterAll(async () => {
    await client.close()
  })

  it("lists the health tools", async () => {
    const names = await toolNames(client)

    expect(names.filter((name) => name.startsWith("health_"))).toEqual([
      "health_days",
      "health_overview",
      "health_patterns",
    ])
  })

  it("health_overview reports the synced day", async () => {
    const result = await callTool({ client, name: "health_overview" })
    const overview = overviewSchema.parse(JSON.parse(textContent(result)))

    expect(overview).toEqual({
      connection: "connected",
      days_on_record: 1,
      newest_date: DAY_DATE,
      alerts: [],
    })
  })

  it("health_days returns the synced day's values and journal answers", async () => {
    const result = await callTool({
      client,
      name: "health_days",
      args: { from: DAY_DATE, to: DAY_DATE },
    })

    expect(JSON.parse(textContent(result))).toEqual({
      from: DAY_DATE,
      to: DAY_DATE,
      days: [
        {
          date: DAY_DATE,
          whoop: SYNCED_WHOOP_VALUES,
          journal: { yes: ["Koffein getrunken?"], no: ["Alkohol getrunken?"] },
        },
      ],
    })
  })

  it("health_patterns finds no pattern in one day", async () => {
    const result = await callTool({
      client,
      name: "health_patterns",
      args: { from: DAY_DATE, to: DAY_DATE },
    })

    expect(JSON.parse(textContent(result))).toEqual({
      from: DAY_DATE,
      to: DAY_DATE,
      metrics: ["recovery", "hrv", "resting_heart_rate", "sleep_hours", "sleep_performance"],
      patterns: [],
    })
  })
})
