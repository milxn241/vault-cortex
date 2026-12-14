import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSafetyConfig } from "../../config.js"
import { createSafetyServices } from "../../safety/safety-services.js"
import { createHealthStore } from "../health-store.js"
import { journalStateSchema } from "../health-state.js"
import { createJournalImport } from "../journal-import.js"
import { buildJournalCsv, cycleStartingOn } from "./helpers/journal-export.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const HEALTH_FOLDER = "08 - Gesundheit"
const CHANGE_LOG_PATH = "07 - System/Änderungsprotokoll.md"
const CHANGE_LOG_START =
  "# Änderungsprotokoll\n\n- 2026-12-01 · claude · UPDATE · [[Ziele]] · Ziel ergänzt\n"

const IMPORT_TIME = "2026-12-14T06:30:00.000Z"

afterEach(() => {
  vi.useRealTimers()
})

const setUpImport = async (
  options: { readOnlyMode?: boolean; changeLogPath?: string; consentGiven?: boolean } = {},
) => {
  const vaultPath = await mkdtemp(join(tmpdir(), "journal-import-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))

  const { logger, lines } = createRecordingLogger()
  const store = createHealthStore({ dbPath: ":memory:", key: randomBytes(32) })
  onTestFinished(() => store.close())
  // A logger of their own, so `lines` holds the import's lines alone.
  const safety = createSafetyServices({
    config: loadSafetyConfig({}),
    dbPath: ":memory:",
    vaultPath,
    memoryDir: "About Me",
    logger: createRecordingLogger().logger,
  })
  onTestFinished(() => safety.store.close())

  if (options.consentGiven ?? true) {
    store.writeState("consent", { text: "Ich erlaube es.", givenAt: "2026-12-01T10:00:00.000Z" })
  }

  const sync = { queueRun: vi.fn(async () => {}) }
  const journalImport = createJournalImport({
    vaultPath,
    healthFolder: HEALTH_FOLDER,
    readOnlyMode: options.readOnlyMode ?? false,
    changeLogPath: options.changeLogPath ?? null,
    safety,
    store,
    sync,
  })
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date(IMPORT_TIME))
  return { vaultPath, store, sync, journalImport, logger, lines }
}

type ImportFixture = Awaited<ReturnType<typeof setUpImport>>

const writeChangeLog = async (fixture: ImportFixture): Promise<void> => {
  await mkdir(join(fixture.vaultPath, "07 - System"), { recursive: true })
  await writeFile(join(fixture.vaultPath, CHANGE_LOG_PATH), CHANGE_LOG_START)
}

const readChangeLog = (fixture: ImportFixture): Promise<string> => {
  return readFile(join(fixture.vaultPath, CHANGE_LOG_PATH), "utf8")
}

const TWO_DAYS = buildJournalCsv([
  [...cycleStartingOn("2026-12-10"), "Koffein getrunken?", "true", ""],
  [...cycleStartingOn("2026-12-10"), "Alkohol getrunken?", "false", ""],
  [...cycleStartingOn("2026-12-11"), "Koffein getrunken?", "false", ""],
])

describe("createJournalImport.importUpload", () => {
  it("stores each date's answers and starts the sync to write the day notes", async () => {
    const fixture = await setUpImport()

    const result = await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(result).toEqual({
      status: "imported",
      days: 2,
      changedDays: 2,
      firstDate: "2026-12-10",
      lastDate: "2026-12-11",
      skippedRows: 0,
      updatesNotes: true,
    })
    expect(fixture.store.readState("journal", journalStateSchema)).toEqual({
      importedAt: IMPORT_TIME,
      days: {
        "2026-12-10": { "Alkohol getrunken?": false, "Koffein getrunken?": true },
        "2026-12-11": { "Koffein getrunken?": false },
      },
    })
    expect(fixture.sync.queueRun).toHaveBeenCalledTimes(1)
    expect(fixture.sync.queueRun).toHaveBeenCalledWith(fixture.logger)
  })

  it("replaces the answers of the dates it holds and keeps the other dates' answers", async () => {
    const fixture = await setUpImport()
    fixture.store.writeState("journal", {
      importedAt: "2026-11-01T06:00:00.000Z",
      days: {
        "2026-10-01": { "Gefrühstückt?": true },
        "2026-12-10": { "Koffein getrunken?": false },
      },
    })

    const result = await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(fixture.store.readState("journal", journalStateSchema)).toEqual({
      importedAt: IMPORT_TIME,
      days: {
        "2026-10-01": { "Gefrühstückt?": true },
        "2026-12-10": { "Alkohol getrunken?": false, "Koffein getrunken?": true },
        "2026-12-11": { "Koffein getrunken?": false },
      },
    })
    expect(result).toEqual({
      status: "imported",
      days: 2,
      changedDays: 2,
      firstDate: "2026-12-10",
      lastDate: "2026-12-11",
      skippedRows: 0,
      updatesNotes: true,
    })
  })

  it("starts no sync when an upload changes no date's answers, but notes the upload", async () => {
    const fixture = await setUpImport({ changeLogPath: CHANGE_LOG_PATH })
    await writeChangeLog(fixture)
    await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)
    vi.setSystemTime(new Date("2026-12-20T06:30:00.000Z"))

    const result = await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(result).toEqual({
      status: "imported",
      days: 2,
      changedDays: 0,
      firstDate: "2026-12-10",
      lastDate: "2026-12-11",
      skippedRows: 0,
      updatesNotes: false,
    })
    expect(fixture.sync.queueRun).toHaveBeenCalledTimes(1)
    expect(fixture.store.readState("journal", journalStateSchema)?.importedAt).toBe(
      "2026-12-20T06:30:00.000Z",
    )
    expect(
      (await readChangeLog(fixture)).split("\n").filter((line) => line.startsWith("- ")),
    ).toEqual([
      "- 2026-12-14 · whoop · UPDATE · [[Gesundheit]] · Whoop-Logbuch importiert: 2 Tage von 2026-12-10 bis 2026-12-11, davon 2 neu oder geändert",
      "- 2026-12-01 · claude · UPDATE · [[Ziele]] · Ziel ergänzt",
    ])
  })

  it("adds one change log line for an upload that changes answers", async () => {
    const fixture = await setUpImport({ changeLogPath: CHANGE_LOG_PATH })
    await writeChangeLog(fixture)

    await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(await readChangeLog(fixture)).toBe(
      [
        "# Änderungsprotokoll",
        "",
        "- 2026-12-14 · whoop · UPDATE · [[Gesundheit]] · Whoop-Logbuch importiert: 2 Tage von 2026-12-10 bis 2026-12-11, davon 2 neu oder geändert",
        "- 2026-12-01 · claude · UPDATE · [[Ziele]] · Ziel ergänzt",
        "",
      ].join("\n"),
    )
  })

  it("stores the answers but starts no sync and writes no change log line in read-only mode", async () => {
    const fixture = await setUpImport({ readOnlyMode: true, changeLogPath: CHANGE_LOG_PATH })
    await writeChangeLog(fixture)

    const result = await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(result).toEqual({
      status: "imported",
      days: 2,
      changedDays: 2,
      firstDate: "2026-12-10",
      lastDate: "2026-12-11",
      skippedRows: 0,
      updatesNotes: false,
    })
    expect(fixture.store.readState("journal", journalStateSchema)).toEqual({
      importedAt: IMPORT_TIME,
      days: {
        "2026-12-10": { "Alkohol getrunken?": false, "Koffein getrunken?": true },
        "2026-12-11": { "Koffein getrunken?": false },
      },
    })
    expect(fixture.sync.queueRun).not.toHaveBeenCalled()
    expect(await readChangeLog(fixture)).toBe(CHANGE_LOG_START)
  })

  it("logs counts only, never a question or an answer", async () => {
    const fixture = await setUpImport()

    await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(fixture.lines).toEqual([
      {
        level: "info",
        message: "whoop_journal_imported",
        data: { days: 2, changedDays: 2, skippedRows: 0 },
      },
    ])
  })

  it("stores nothing before the owner has given consent", async () => {
    const fixture = await setUpImport({ consentGiven: false })

    const result = await fixture.journalImport.importUpload(TWO_DAYS, fixture.logger)

    expect(result).toEqual({ status: "no_consent" })
    expect(fixture.store.readState("journal", journalStateSchema)).toBeUndefined()
    expect(fixture.sync.queueRun).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: "a file that cannot be unpacked",
      upload: Buffer.from("PK, aber kein Archiv", "utf8"),
      status: "unreadable_file",
    },
    {
      label: "a file without the journal",
      upload: Buffer.from("Datum,Schritte\n2026-12-10,9000\n", "utf8"),
      status: "no_journal",
    },
    {
      label: "a journal without answers",
      upload: buildJournalCsv([]),
      status: "no_answers",
    },
  ])("stores nothing for $label", async ({ upload, status }) => {
    const fixture = await setUpImport()

    const result = await fixture.journalImport.importUpload(upload, fixture.logger)

    expect(result).toEqual({ status })
    expect(fixture.store.readState("journal", journalStateSchema)).toBeUndefined()
    expect(fixture.sync.queueRun).not.toHaveBeenCalled()
  })
})
