import { describe, expect, it, onTestFinished } from "vitest"
import { randomBytes } from "node:crypto"
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime } from "luxon"
import { runsAsRoot } from "../../../__tests__/runs-as-root.js"
import { loadSafetyConfig } from "../../config.js"
import { createSafetyServices } from "../../safety/safety-services.js"
import { createHealthStore } from "../health-store.js"
import { syncProgressSchema } from "../health-state.js"
import { createWhoopClient } from "../whoop-client.js"
import { createWhoopSync } from "../whoop-sync.js"
import type { WhoopConnectionStatus } from "../whoop-token-store.js"
import { startFakeWhoopServer } from "./helpers/fake-whoop-server.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"
import type { RecordedLogLine } from "./helpers/recording-logger.js"
import { buildCycle, buildRecovery, buildSleep } from "./helpers/whoop-fixtures.js"

const HEALTH_FOLDER = "08 - Gesundheit"

const CONNECTED: WhoopConnectionStatus = {
  state: "connected",
  connectedAt: "2026-12-01T10:00:00.000Z",
}

const NOW = DateTime.now().toUTC()

/** The start of the night `daysAgo` days back, 22:41 UTC. */
const nightStart = (daysAgo: number): DateTime => {
  return NOW.minus({ days: daysAgo }).set({ hour: 22, minute: 41, second: 0, millisecond: 0 })
}

/** The date a night belongs to: in UTC, a 22:41 start falls on the next day. */
const nightDate = (daysAgo: number): string =>
  nightStart(daysAgo).plus({ days: 1 }).toFormat("yyyy-MM-dd")

const toZuluIso = (dateTime: DateTime): string => dateTime.toFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'")

/** A night, its cycle and its recovery, in UTC so dates read plainly. */
const nightRecords = (params: { cycleId: number; daysAgo: number; recoveryScore?: number }) => ({
  cycle: buildCycle({
    id: params.cycleId,
    start: toZuluIso(nightStart(params.daysAgo)),
    offset: "Z",
  }),
  recovery: buildRecovery({ cycleId: params.cycleId, score: params.recoveryScore ?? 67 }),
})

const dayNotePath = (date: string): string =>
  `${HEALTH_FOLDER}/Whoop/${date.slice(0, 4)}/${date} Whoop.md`

/** The ISO week a date falls in, as `2026-W50`. */
const weekLabel = (date: string): string => {
  return DateTime.fromISO(date, { zone: "utc" }).toFormat("kkkk-'W'WW")
}

const weekNotePath = (date: string): string => `${HEALTH_FOLDER}/Wochen/${weekLabel(date)} Whoop.md`

/** A day note's name: the date and ` Whoop`. */
const DAY_NOTE_NAME_RE = /^\d{4}-\d{2}-\d{2} Whoop\.md$/

/** A weekly report's name: the ISO week and ` Whoop`. */
const WEEK_NOTE_NAME_RE = /^\d{4}-W\d{2} Whoop\.md$/

type SyncFixture = Awaited<ReturnType<typeof setUpSync>>

const setUpSync = async (
  options: {
    readOnlyMode?: boolean
    changeLogPath?: string
    connection?: WhoopConnectionStatus
    consentGiven?: boolean
  } = {},
) => {
  const vaultPath = await mkdtemp(join(tmpdir(), "whoop-sync-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))

  const server = await startFakeWhoopServer()
  onTestFinished(() => server.close())
  const { accessToken } = server.issueTokens()
  const client = createWhoopClient({
    baseUrl: server.baseUrl,
    tokens: {
      getAccessToken: async () => accessToken,
      refreshAfterRejection: async () => accessToken,
    },
  })

  const { logger, lines } = createRecordingLogger()
  const store = createHealthStore({ dbPath: ":memory:", key: randomBytes(32) })
  onTestFinished(() => store.close())
  const safety = createSafetyServices({
    config: loadSafetyConfig({}),
    dbPath: ":memory:",
    vaultPath,
    memoryDir: "About Me",
    logger,
  })
  onTestFinished(() => safety.store.close())

  if (options.consentGiven ?? true) {
    store.writeState("consent", { text: "Ich erlaube es.", givenAt: "2026-12-01T10:00:00.000Z" })
  }

  const sync = createWhoopSync({
    vaultPath,
    healthFolder: HEALTH_FOLDER,
    readOnlyMode: options.readOnlyMode ?? false,
    dailyNotesEnvSettings: { folder: "05 - Journal", format: "YYYY-MM-DD" },
    changeLogPath: options.changeLogPath ?? null,
    client,
    tokens: { readStatus: async () => options.connection ?? CONNECTED },
    store,
    safety,
  })
  return { vaultPath, server, store, safety, sync, logger, lines }
}

/** Serves two nights: one a month back, one last night. */
const serveTwoNights = (fixture: SyncFixture): void => {
  const oldNight = nightRecords({ cycleId: 1, daysAgo: 30 })
  const lastNight = nightRecords({ cycleId: 2, daysAgo: 1 })

  fixture.server.setCollection("/v2/cycle", [oldNight.cycle, lastNight.cycle])
  fixture.server.setCollection("/v2/recovery", [oldNight.recovery, lastNight.recovery])
}

const readVaultNote = (fixture: SyncFixture, path: string): Promise<string> => {
  return readFile(join(fixture.vaultPath, path), "utf8")
}

const listNoteNames = async (fixture: SyncFixture, nameRe: RegExp): Promise<string[]> => {
  const entries = await readdir(fixture.vaultPath, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && nameRe.test(entry.name))
    .map((entry) => entry.name)
    .toSorted()
}

/** The names of the day notes in the vault, in date order. */
const listDayNotes = (fixture: SyncFixture): Promise<string[]> => {
  return listNoteNames(fixture, DAY_NOTE_NAME_RE)
}

/** The names of the weekly reports in the vault, in week order. */
const listWeekNotes = (fixture: SyncFixture): Promise<string[]> => {
  return listNoteNames(fixture, WEEK_NOTE_NAME_RE)
}

const writeGoalsNote = async (fixture: SyncFixture, content: string): Promise<void> => {
  await mkdir(join(fixture.vaultPath, HEALTH_FOLDER), { recursive: true })
  await writeFile(join(fixture.vaultPath, HEALTH_FOLDER, "Gesundheitsziele.md"), content)
}

const requestedQueries = (fixture: SyncFixture, path: string): Array<Record<string, string>> => {
  return fixture.server.requests
    .filter((request) => request.path === `/developer${path}`)
    .map((request) => request.query)
}

const findLogLines = (lines: readonly RecordedLogLine[], message: string): RecordedLogLine[] => {
  return lines.filter((line) => line.message === message)
}

const lastSyncSummary = (
  lines: readonly RecordedLogLine[],
): Record<string, unknown> | undefined => {
  return findLogLines(lines, "whoop_sync_finished").at(-1)?.data
}

describe("createWhoopSync.run", () => {
  it("imports the whole history on the first run and writes one note per day", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)

    await fixture.sync.run(fixture.logger)

    expect(requestedQueries(fixture, "/v2/cycle")).toEqual([{ limit: "25" }])
    expect(await listDayNotes(fixture)).toEqual([
      `${nightDate(30)} Whoop.md`,
      `${nightDate(1)} Whoop.md`,
    ])
    // Two day notes and the report of last night's week.
    expect(lastSyncSummary(fixture.lines)).toEqual({
      importsHistory: true,
      fetchedRecords: 4,
      changedRecords: 4,
      days: 2,
      writtenNotes: 3,
      failedNotes: 0,
    })
  })

  it("writes a day's values as properties and a German section linking the daily note", async () => {
    const fixture = await setUpSync()
    const lastNight = nightRecords({ cycleId: 2, daysAgo: 1 })
    fixture.server.setCollection("/v2/cycle", [lastNight.cycle])
    fixture.server.setCollection("/v2/recovery", [lastNight.recovery])

    await fixture.sync.run(fixture.logger)

    const date = nightDate(1)
    expect(await readVaultNote(fixture, dayNotePath(date))).toBe(
      [
        "---",
        "type: whoop-tag",
        `datum: ${date}`,
        "recovery: 67",
        "hrv: 54.2",
        "ruhepuls: 52",
        "spo2: 96.5",
        "hauttemperatur: 33.4",
        "strain: 12.4",
        "kalorien: 2410",
        "puls_durchschnitt: 68",
        "puls_max: 165",
        "workouts: 0",
        "updated_by: whoop",
        "---",
        "## Whoop",
        "",
        "- Erholung: 67 % · HRV 54,2 ms · Ruhepuls 52 · SpO2 96,5 % · Haut 33,4 °C",
        "- Belastung: Strain 12,4 · 2.410 kcal · Puls Ø 68 · max 165",
        "",
        `Tagesnotiz: [[05 - Journal/${date}|${date}]]`,
        "",
        "%% Ende des Whoop-Abschnitts. Eigene Notizen darunter bleiben erhalten. %%",
        "",
      ].join("\n"),
    )
  })

  it("fetches only the last four days once the history is imported", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    await fixture.sync.run(fixture.logger)

    const secondRunStartedAt = DateTime.now().toUTC()
    await fixture.sync.run(fixture.logger)
    const secondRunEndedAt = DateTime.now().toUTC()

    const [, secondRunQuery] = requestedQueries(fixture, "/v2/cycle")
    const windowStart = DateTime.fromISO(secondRunQuery?.start ?? "")
    expect(windowStart >= secondRunStartedAt.minus({ days: 4 })).toBe(true)
    expect(windowStart <= secondRunEndedAt.minus({ days: 4 })).toBe(true)
    expect(lastSyncSummary(fixture.lines)?.fetchedRecords).toBe(2)
  })

  it("leaves the notes of unchanged days alone", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    await fixture.sync.run(fixture.logger)

    await fixture.sync.run(fixture.logger)

    expect(lastSyncSummary(fixture.lines)).toEqual({
      importsHistory: false,
      fetchedRecords: 2,
      changedRecords: 0,
      days: 2,
      writtenNotes: 0,
      failedNotes: 0,
    })
    expect(fixture.safety.store.listAudit(10)).toHaveLength(1)
  })

  it("rewrites a rescored day, keeping the owner's text and the earlier version", async () => {
    const fixture = await setUpSync()
    const lastNight = nightRecords({ cycleId: 2, daysAgo: 1 })
    fixture.server.setCollection("/v2/cycle", [lastNight.cycle])
    fixture.server.setCollection("/v2/recovery", [lastNight.recovery])
    await fixture.sync.run(fixture.logger)
    const path = dayNotePath(nightDate(1))
    await appendFile(join(fixture.vaultPath, path), "Kopfschmerzen am Abend.\n")
    const textBeforeRescore = await readVaultNote(fixture, path)

    const rescored = nightRecords({ cycleId: 2, daysAgo: 1, recoveryScore: 41 })
    fixture.server.setCollection("/v2/recovery", [rescored.recovery])
    await fixture.sync.run(fixture.logger)

    const rewrittenText = await readVaultNote(fixture, path)
    expect(rewrittenText).toBe(
      textBeforeRescore
        .replace("recovery: 67", "recovery: 41")
        .replace("Erholung: 67 %", "Erholung: 41 %")
        .replace("%%\nKopfschmerzen", "%%\n\nKopfschmerzen"),
    )
    const [snapshot] = fixture.safety.store.listSnapshots(path, 10)
    expect(fixture.safety.store.getSnapshot(snapshot?.id ?? -1)?.content.toString("utf8")).toBe(
      textBeforeRescore,
    )
  })

  it("audits a run that writes notes under the whoop writer", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)

    await fixture.sync.run(fixture.logger)

    const [auditEntry] = fixture.safety.store.listAudit(10)
    expect({
      writer: auditEntry?.writer,
      clientName: auditEntry?.clientName,
      tool: auditEntry?.tool,
      paths: auditEntry?.paths,
      outcome: auditEntry?.outcome,
      detail: auditEntry?.detail,
    }).toEqual({
      writer: "whoop",
      clientName: "whoop-sync",
      tool: "whoop_sync",
      paths: [dayNotePath(nightDate(30)), dayNotePath(nightDate(1)), weekNotePath(nightDate(1))],
      outcome: "ok",
      detail: "WHOOP history import",
    })
  })

  it("adds one change log line for the history import", async () => {
    const changeLogPath = "07 - System/Änderungsprotokoll.md"
    const fixture = await setUpSync({ changeLogPath })
    serveTwoNights(fixture)
    await mkdir(join(fixture.vaultPath, "07 - System"), { recursive: true })
    await writeFile(
      join(fixture.vaultPath, changeLogPath),
      "# Änderungsprotokoll\n\n- 2026-12-01 · claude · UPDATE · [[Ziele]] · Ziel ergänzt\n",
    )

    await fixture.sync.run(fixture.logger)
    await fixture.sync.run(fixture.logger)

    expect(await readVaultNote(fixture, changeLogPath)).toBe(
      [
        "# Änderungsprotokoll",
        "",
        `- ${NOW.toLocal().toISODate()} · whoop · CREATE · [[Gesundheit]] · Whoop-Verlauf importiert: 2 Tage von ${nightDate(30)} bis ${nightDate(1)}`,
        "- 2026-12-01 · claude · UPDATE · [[Ziele]] · Ziel ergänzt",
        "",
      ].join("\n"),
    )
  })

  it("stores the records but writes no note in read-only mode", async () => {
    const fixture = await setUpSync({ readOnlyMode: true })
    serveTwoNights(fixture)

    await fixture.sync.run(fixture.logger)

    expect(await listDayNotes(fixture)).toEqual([])
    expect(await listWeekNotes(fixture)).toEqual([])
    expect(fixture.store.listRecords(fixture.logger)).toHaveLength(4)
    expect(
      fixture.store.readState("sync_progress", syncProgressSchema)?.historyImportedAt,
    ).not.toBeNull()
  })

  it("fetches nothing before the owner has given consent", async () => {
    const fixture = await setUpSync({ consentGiven: false })
    serveTwoNights(fixture)

    await fixture.sync.run(fixture.logger)

    expect(fixture.server.requests).toEqual([])
    expect(findLogLines(fixture.lines, "whoop_sync_skipped").map((line) => line.data)).toEqual([
      { reason: "no_consent" },
    ])
  })

  it("fetches nothing while WHOOP needs a new sign-in", async () => {
    const fixture = await setUpSync({
      connection: {
        state: "reconnect_needed",
        connectedAt: "2026-12-01T10:00:00.000Z",
        since: "2026-12-10T10:00:00.000Z",
        reason: "invalid_grant",
      },
    })
    serveTwoNights(fixture)

    await fixture.sync.run(fixture.logger)

    expect(fixture.server.requests).toEqual([])
    expect(findLogLines(fixture.lines, "whoop_sync_skipped").map((line) => line.data)).toEqual([
      { reason: "reconnect_needed" },
    ])
  })

  it("keeps a failed fetch in the sync progress and writes nothing", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    fixture.server.scriptNextAnswer("/v2/recovery", { status: 500 })

    await fixture.sync.run(fixture.logger)

    const progress = fixture.store.readState("sync_progress", syncProgressSchema)
    expect([
      progress?.historyImportedAt,
      progress?.lastSuccessAt,
      progress?.lastError?.message,
    ]).toEqual([null, null, "[WhoopApiError]: WHOOP API /v2/recovery answered HTTP 500"])
    expect(await listDayNotes(fixture)).toEqual([])
    expect(fixture.store.listRecords(fixture.logger)).toEqual([])
  })

  it("writes the other days when one day's note cannot be written", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    const blockedPath = dayNotePath(nightDate(30))
    await mkdir(join(fixture.vaultPath, blockedPath), { recursive: true })

    await fixture.sync.run(fixture.logger)

    expect(await readVaultNote(fixture, dayNotePath(nightDate(1)))).toContain("## Whoop")
    expect(findLogLines(fixture.lines, "whoop_note_not_written").map((line) => line.data)).toEqual([
      {
        path: blockedPath,
        error: `[Error]: cannot write note "${blockedPath}": that path is not a file`,
      },
    ])
  })

  it("stops writing notes after five failures in one run", async () => {
    const fixture = await setUpSync()
    const nights = [1, 2, 3, 4, 5, 6, 7].map((daysAgo) =>
      nightRecords({ cycleId: daysAgo, daysAgo }),
    )
    fixture.server.setCollection(
      "/v2/cycle",
      nights.map((night) => night.cycle),
    )
    fixture.server.setCollection(
      "/v2/recovery",
      nights.map((night) => night.recovery),
    )
    for (const daysAgo of [1, 2, 3, 4, 5, 6, 7]) {
      await mkdir(join(fixture.vaultPath, dayNotePath(nightDate(daysAgo))), { recursive: true })
    }

    await fixture.sync.run(fixture.logger)

    expect(findLogLines(fixture.lines, "whoop_note_not_written")).toHaveLength(5)
    expect(lastSyncSummary(fixture.lines)?.failedNotes).toBe(5)
  })

  it("lets a second caller join the run in progress", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)

    await Promise.all([fixture.sync.run(fixture.logger), fixture.sync.run(fixture.logger)])

    expect(requestedQueries(fixture, "/v2/cycle")).toHaveLength(1)
    expect(findLogLines(fixture.lines, "whoop_sync_finished")).toHaveLength(1)
  })

  it("writes the weekly reports of the newest day's week and the week before, and no older one", async () => {
    const fixture = await setUpSync()
    const nights = [1, 8, 30].map((daysAgo) => nightRecords({ cycleId: daysAgo, daysAgo }))
    fixture.server.setCollection(
      "/v2/cycle",
      nights.map((night) => night.cycle),
    )
    fixture.server.setCollection(
      "/v2/recovery",
      nights.map((night) => night.recovery),
    )

    await fixture.sync.run(fixture.logger)

    expect(await listWeekNotes(fixture)).toEqual([
      `${weekLabel(nightDate(8))} Whoop.md`,
      `${weekLabel(nightDate(1))} Whoop.md`,
    ])
    expect(await readVaultNote(fixture, weekNotePath(nightDate(1)))).toContain(
      `type: whoop-woche\nwoche: ${weekLabel(nightDate(1))}\n`,
    )
  })

  it("measures the weekly report against the goals note", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    await writeGoalsNote(fixture, "---\nziel_workouts_pro_woche: 3\n---\n# Gesundheitsziele\n")

    await fixture.sync.run(fixture.logger)

    expect(await readVaultNote(fixture, weekNotePath(nightDate(1)))).toContain(
      "### Ziele\n\n- Workouts pro Woche: 0 von 3\n",
    )
  })

  it.skipIf(runsAsRoot)(
    "writes the day notes but no weekly report while the goals note cannot be read",
    async () => {
      const fixture = await setUpSync()
      serveTwoNights(fixture)
      const goalsPath = `${HEALTH_FOLDER}/Gesundheitsziele.md`
      await writeGoalsNote(fixture, "---\nziel_workouts_pro_woche: 3\n---\n")
      // No read permission: the read fails with EACCES, not as a missing note.
      await chmod(join(fixture.vaultPath, goalsPath), 0o000)

      await fixture.sync.run(fixture.logger)

      expect(await listDayNotes(fixture)).toEqual([
        `${nightDate(30)} Whoop.md`,
        `${nightDate(1)} Whoop.md`,
      ])
      expect(await listWeekNotes(fixture)).toEqual([])
      expect(
        findLogLines(fixture.lines, "whoop_goals_unreadable").map((line) => line.data?.["path"]),
      ).toEqual([goalsPath])
    },
  )

  it("writes a note for a day whose sleep has no cycle yet", async () => {
    const fixture = await setUpSync()
    fixture.server.setCollection("/v2/activity/sleep", [
      buildSleep({
        id: "orphan",
        cycleId: null,
        start: toZuluIso(nightStart(1)),
        end: toZuluIso(nightStart(1).plus({ hours: 8 })),
        offset: "Z",
      }),
    ])

    await fixture.sync.run(fixture.logger)

    expect(await listDayNotes(fixture)).toEqual([`${nightDate(1)} Whoop.md`])
  })
  it("starts a queued run after the run in progress, where a second run call joins it", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)

    await Promise.all([fixture.sync.run(fixture.logger), fixture.sync.run(fixture.logger)])
    const runsAfterJoin = findLogLines(fixture.lines, "whoop_sync_finished").length
    await Promise.all([fixture.sync.run(fixture.logger), fixture.sync.queueRun(fixture.logger)])

    expect([runsAfterJoin, findLogLines(fixture.lines, "whoop_sync_finished").length]).toEqual([
      1, 3,
    ])
  })

  it("writes the journal answers stored for a day into its section", async () => {
    const fixture = await setUpSync()
    const lastNight = nightRecords({ cycleId: 2, daysAgo: 1 })
    fixture.server.setCollection("/v2/cycle", [lastNight.cycle])
    fixture.server.setCollection("/v2/recovery", [lastNight.recovery])
    const date = nightDate(1)
    fixture.store.writeState("journal", {
      importedAt: "2026-12-14T06:00:00.000Z",
      days: { [date]: { "Koffein getrunken?": true, "Alkohol getrunken?": false } },
    })

    await fixture.sync.run(fixture.logger)

    expect(await readVaultNote(fixture, dayNotePath(date))).toBe(
      [
        "---",
        "type: whoop-tag",
        `datum: ${date}`,
        "recovery: 67",
        "hrv: 54.2",
        "ruhepuls: 52",
        "spo2: 96.5",
        "hauttemperatur: 33.4",
        "strain: 12.4",
        "kalorien: 2410",
        "puls_durchschnitt: 68",
        "puls_max: 165",
        "workouts: 0",
        "updated_by: whoop",
        "---",
        "## Whoop",
        "",
        "- Erholung: 67 % · HRV 54,2 ms · Ruhepuls 52 · SpO2 96,5 % · Haut 33,4 °C",
        "- Belastung: Strain 12,4 · 2.410 kcal · Puls Ø 68 · max 165",
        "- Logbuch: 1 × Ja · 1 × Nein",
        "- Logbuch mit Ja: Koffein getrunken?",
        "",
        `Tagesnotiz: [[05 - Journal/${date}|${date}]]`,
        "",
        "%% Ende des Whoop-Abschnitts. Eigene Notizen darunter bleiben erhalten. %%",
        "",
      ].join("\n"),
    )
  })

  it("rewrites a day note whose journal answers changed after it was written", async () => {
    const fixture = await setUpSync()
    serveTwoNights(fixture)
    await fixture.sync.run(fixture.logger)
    const date = nightDate(1)
    const textBeforeImport = await readVaultNote(fixture, dayNotePath(date))

    fixture.store.writeState("journal", {
      importedAt: "2026-12-14T06:00:00.000Z",
      days: { [date]: { "Koffein getrunken?": true } },
    })
    await fixture.sync.run(fixture.logger)

    expect(await readVaultNote(fixture, dayNotePath(date))).toBe(
      textBeforeImport.replace(
        "max 165\n",
        "max 165\n- Logbuch: 1 × Ja · 0 × Nein\n- Logbuch mit Ja: Koffein getrunken?\n",
      ),
    )
    expect(lastSyncSummary(fixture.lines)?.writtenNotes).toBe(1)
  })
})
