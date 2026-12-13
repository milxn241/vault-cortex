import { describe, expect, it, onTestFinished } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { z } from "zod"
import { createHealthStore } from "../health-store.js"
import { buildCycle, buildRecovery } from "./helpers/whoop-fixtures.js"
import { parseWhoopRecord } from "./helpers/parse-whoop-record.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const KEY = randomBytes(32)

const { logger } = createRecordingLogger()

const openStore = async (): Promise<{
  store: ReturnType<typeof createHealthStore>
  dir: string
  reopen: (key?: Buffer) => ReturnType<typeof createHealthStore>
}> => {
  const dir = await mkdtemp(join(tmpdir(), "health-store-"))
  const dbPath = join(dir, "health.db")
  const opened: Array<ReturnType<typeof createHealthStore>> = []
  const reopen = (key: Buffer = KEY): ReturnType<typeof createHealthStore> => {
    const store = createHealthStore({ dbPath, key })
    opened.push(store)
    return store
  }
  onTestFinished(async () => {
    for (const store of opened) store.close()
    await rm(dir, { recursive: true, force: true })
  })
  return { store: reopen(), dir, reopen }
}

const CYCLE = parseWhoopRecord("cycle", buildCycle({ id: 7, start: "2026-12-12T22:41:00.000Z" }))
const RECOVERY = parseWhoopRecord("recovery", buildRecovery({ cycleId: 7 }))

describe("createHealthStore.upsertRecords", () => {
  it("returns the keys of records it had not stored", async () => {
    const { store } = await openStore()

    expect(store.upsertRecords([CYCLE, RECOVERY])).toEqual(["cycle:7", "recovery:7"])
  })

  it("returns nothing for records stored unchanged", async () => {
    const { store } = await openStore()
    store.upsertRecords([CYCLE, RECOVERY])

    expect(store.upsertRecords([CYCLE, RECOVERY])).toEqual([])
  })

  it("stores a changed record and returns its key", async () => {
    const { store } = await openStore()
    store.upsertRecords([RECOVERY])
    const rescored = parseWhoopRecord("recovery", buildRecovery({ cycleId: 7, score: 71 }))

    expect(store.upsertRecords([rescored])).toEqual(["recovery:7"])
    expect(store.listRecords(logger)).toEqual([rescored])
  })
})

describe("createHealthStore.listRecords", () => {
  it("returns the stored records after a reopen", async () => {
    const { store, reopen } = await openStore()
    store.upsertRecords([CYCLE, RECOVERY])

    expect(reopen().listRecords(logger)).toEqual([CYCLE, RECOVERY])
  })

  it("keeps the health values sealed in the database files", async () => {
    const { store, dir } = await openStore()
    store.upsertRecords([RECOVERY])
    store.writeState("consent", { text: "Ich erlaube die Speicherung", givenAt: "2026-12-13" })

    const fileNames = await readdir(dir)
    const fileContents = await Promise.all(
      fileNames.map((fileName) => readFile(join(dir, fileName), "latin1")),
    )

    expect(fileContents.some((content) => content.includes("recovery_score"))).toBe(false)
    expect(fileContents.some((content) => content.includes("Speicherung"))).toBe(false)
  })

  it("refuses to open a database sealed under another key", async () => {
    const { store, reopen } = await openStore()
    store.upsertRecords([CYCLE])
    store.close()

    expect(() => reopen(randomBytes(32))).toThrow(
      new Error(
        "the health encryption key does not open the stored health data: start with the key it was sealed with, or remove health.db and whoop-tokens.json to fetch the WHOOP data again",
      ),
    )
  })
})

describe("createHealthStore state values", () => {
  const consentSchema = z.object({ text: z.string(), givenAt: z.string() })

  it("reads back a written value", async () => {
    const { store } = await openStore()
    store.writeState("consent", { text: "Ja", givenAt: "2026-12-13T10:00:00Z" })

    expect(store.readState("consent", consentSchema)).toEqual({
      text: "Ja",
      givenAt: "2026-12-13T10:00:00Z",
    })
  })

  it("reads an unwritten value as undefined", async () => {
    const { store } = await openStore()

    expect(store.readState("consent", consentSchema)).toBeUndefined()
  })

  it("replaces a value written again", async () => {
    const { store } = await openStore()
    store.writeState("consent", { text: "alt", givenAt: "1" })
    store.writeState("consent", { text: "neu", givenAt: "2" })

    expect(store.readState("consent", consentSchema)?.text).toBe("neu")
  })
})

describe("createHealthStore written notes", () => {
  it("knows a note is current only for the text it last recorded", async () => {
    const { store } = await openStore()
    store.recordWrittenNote("Gesundheit/2026-12-13 Whoop.md", "text A")

    expect(store.isNoteCurrent("Gesundheit/2026-12-13 Whoop.md", "text A")).toBe(true)
    expect(store.isNoteCurrent("Gesundheit/2026-12-13 Whoop.md", "text B")).toBe(false)
    expect(store.isNoteCurrent("Gesundheit/2026-12-14 Whoop.md", "text A")).toBe(false)
  })

  it("keeps note keys out of the database files", async () => {
    const { store, dir } = await openStore()
    store.recordWrittenNote("Gesundheit/2026-12-13 Whoop.md", "text A")
    store.close()

    const fileNames = await readdir(dir)
    const fileContents = await Promise.all(
      fileNames.map((fileName) => readFile(join(dir, fileName), "latin1")),
    )

    expect(fileContents.some((content) => content.includes("2026-12-13"))).toBe(false)
  })
})
