/** The WHOOP sync, run on a timer and after each sign-in:
 *  1. fetches WHOOP's records of the last days, or the whole history until it
 *     has been imported once;
 *  2. stores them, sealed, in the health store;
 *  3. writes the day note of every day whose content changed since the sync
 *     last wrote it, keeping the owner's text outside the `## Whoop` section.
 *  - Nothing is fetched before the owner has given consent.
 *  - In read-only mode the records are stored and no note is written.
 *  - Each rewritten note keeps its earlier version in history, and each run
 *    that writes notes adds one audit row. */

import { posix } from "node:path"
import { DateTime, Duration } from "luxon"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { toIsoDate, toIsoTime } from "../../utils/iso-time.js"
import { changeLog, formatChangeLogLine } from "../knowledge/change-log.js"
import { splitNoteKeepingBlock } from "../obsidian-markdown/frontmatter.js"
import { readContentWithVersion } from "../safety/content-version.js"
import type { ClientIdentity } from "../safety/client-identity.js"
import type { SafetyServices } from "../safety/safety-services.js"
import { getDailyNotePath, readDailyNotesConfig } from "../vault-operations/daily-notes.js"
import type { DailyNotesEnvSettings } from "../vault-operations/daily-notes.js"
import { resolveSafePath, vaultFs } from "../vault-operations/vault-filesystem.js"
import { buildHealthDays } from "./health-days.js"
import type { HealthDay } from "./health-days.js"
import {
  dayNotePath,
  mergeWhoopSection,
  renderDayProperties,
  renderDaySection,
  WHOOP_WRITER,
} from "./health-notes.js"
import { consentSchema, EMPTY_SYNC_PROGRESS, syncProgressSchema } from "./health-state.js"
import type { BodyMeasurementState } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import { WHOOP_RECORD_KINDS } from "./whoop-api.js"
import type { WhoopBodyMeasurement, WhoopRecord } from "./whoop-api.js"
import type { CollectionWindow, WhoopClient } from "./whoop-client.js"
import type { WhoopTokenStore } from "./whoop-token-store.js"

/** The identity the sync writes under, in history, audit and the change log. */
const WHOOP_SYNC_IDENTITY: ClientIdentity = {
  writer: WHOOP_WRITER,
  clientId: null,
  clientName: "whoop-sync",
  sessionKey: "whoop-sync",
}

/** The tool name on the sync's history and audit rows. */
const SYNC_TOOL = "whoop_sync"

// WHOOP rescores sleep and recovery after the fact, when the member edits a
// sleep or the strap syncs late, so each run fetches the last four days again.
const RECENT_WINDOW_DAYS = 4

// A run stops writing notes after this many failures: one damaged note never
// blocks the other days, and a vault the server cannot write to fails a few
// times per run instead of once for every day of the history.
const MAX_NOTE_FAILURES_PER_RUN = 5

// The first run waits a little after startup, so the boot's index build gets
// the disk first.
const FIRST_RUN_DELAY = Duration.fromObject({ seconds: 30 })

const MD_EXTENSION = ".md"

type FetchResult =
  | { status: "fetched"; records: WhoopRecord[]; bodyMeasurement: WhoopBodyMeasurement }
  | { status: "failed"; message: string }

type WrittenNote = {
  path: string
  beforeVersion: string | null
  afterVersion: string | null
  historyId: number | null
}

type NoteWrites = { writtenNotes: WrittenNote[]; failedPaths: string[] }

const NO_NOTE_WRITES: NoteWrites = { writtenNotes: [], failedPaths: [] }

const toBodyMeasurementState = (
  measurement: WhoopBodyMeasurement,
  fetchedAt: string,
): BodyMeasurementState => ({
  heightMeter: measurement.height_meter ?? null,
  weightKilogram: measurement.weight_kilogram ?? null,
  maxHeartRate: measurement.max_heart_rate ?? null,
  fetchedAt,
})

export type WhoopSync = ReturnType<typeof createWhoopSync>

export const createWhoopSync = (params: {
  vaultPath: string
  healthFolder: string
  readOnlyMode: boolean
  dailyNotesEnvSettings: DailyNotesEnvSettings
  changeLogPath: string | null
  client: WhoopClient
  tokens: Pick<WhoopTokenStore, "readStatus">
  store: HealthStore
  safety: SafetyServices
}) => {
  const { vaultPath, healthFolder, client, store, safety } = params

  // The run in progress, which a caller starting one meanwhile joins, so the
  // timer and a sign-in never fetch or write at the same time.
  let inFlightRun: Promise<void> | null = null

  const fetchFromWhoop = async (window: CollectionWindow, logger: Logger): Promise<FetchResult> => {
    try {
      const records: WhoopRecord[] = []

      // One kind after another, so a run never sends WHOOP parallel requests.
      for (const kind of WHOOP_RECORD_KINDS) {
        records.push(...(await client.listCollection(kind, window, logger)))
      }

      const bodyMeasurement = await client.getBodyMeasurement(logger)
      return { status: "fetched", records, bodyMeasurement }
    } catch (error) {
      logger.error("whoop_sync_fetch_failed", { error: describeError(error) })
      return { status: "failed", message: describeError(error) }
    }
  }

  /** The vault path, without `.md`, of each date's daily note; empty when the
   *  daily note format cannot name files. */
  const readDailyNoteTargets = async (
    dates: readonly string[],
    logger: Logger,
  ): Promise<ReadonlyMap<string, string>> => {
    const config = await readDailyNotesConfig(
      { vaultPath, envSettings: params.dailyNotesEnvSettings },
      logger,
    )

    try {
      const targets = await Promise.all(
        dates.map(async (date) => {
          const dailyNotePath = await getDailyNotePath(
            { vaultPath, date, settings: { source: "resolved", config } },
            logger,
          )
          return [date, dailyNotePath.slice(0, -MD_EXTENSION.length)] as const
        }),
      )
      return new Map(targets)
    } catch (error) {
      logger.warn("whoop_daily_note_links_skipped", { error: describeError(error) })
      return new Map()
    }
  }

  /** Writes one day's note, unless the sync already wrote this content there.
   *  Returns null for a note left as it is. */
  const writeDayNote = async (
    day: HealthDay,
    dailyNoteTarget: string | null,
    logger: Logger,
  ): Promise<WrittenNote | null> => {
    const path = dayNotePath(healthFolder, day.date)
    const properties = renderDayProperties(day)
    const sectionLines = renderDaySection(day, dailyNoteTarget)
    const renderedText = JSON.stringify({ properties, sectionLines })

    // A note the owner deleted or edited stays that way until WHOOP's data
    // for the day changes.
    if (store.isNoteCurrent(path, renderedText)) return null

    const fullPath = resolveSafePath(vaultPath, path)
    const before = await readContentWithVersion(fullPath)
    const existingBody = before ? splitNoteKeepingBlock(before.content.toString("utf8")).body : null
    const historyId = before
      ? safety.store.saveSnapshot({
          path,
          writer: WHOOP_WRITER,
          tool: SYNC_TOOL,
          version: before.version,
          content: before.content,
        })
      : null

    await vaultFs.writeNote(
      {
        vaultPath,
        path,
        body: mergeWhoopSection(existingBody, sectionLines),
        properties,
        overwrite: true,
      },
      logger,
    )
    store.recordWrittenNote(path, renderedText)

    const after = await readContentWithVersion(fullPath)
    return {
      path,
      beforeVersion: before?.version ?? null,
      afterVersion: after?.version ?? null,
      historyId,
    }
  }

  const writeDayNotes = async (
    days: ReadonlyMap<string, HealthDay>,
    logger: Logger,
  ): Promise<NoteWrites> => {
    const dailyNoteTargets = await readDailyNoteTargets([...days.keys()], logger)
    const writtenNotes: WrittenNote[] = []
    const failedPaths: string[] = []

    for (const day of days.values()) {
      if (failedPaths.length >= MAX_NOTE_FAILURES_PER_RUN) break

      try {
        const writtenNote = await writeDayNote(day, dailyNoteTargets.get(day.date) ?? null, logger)

        if (writtenNote) writtenNotes.push(writtenNote)
      } catch (error) {
        const path = dayNotePath(healthFolder, day.date)
        failedPaths.push(path)
        logger.warn("whoop_day_note_not_written", { path, error: describeError(error) })
      }
    }
    return { writtenNotes, failedPaths }
  }

  const auditNoteWrites = (noteWrites: NoteWrites, detail: string): void => {
    const { writtenNotes, failedPaths } = noteWrites

    safety.store.appendAudit({
      writer: WHOOP_SYNC_IDENTITY.writer,
      clientName: WHOOP_SYNC_IDENTITY.clientName,
      sessionKey: WHOOP_SYNC_IDENTITY.sessionKey,
      tool: SYNC_TOOL,
      paths: writtenNotes.map((writtenNote) => writtenNote.path),
      outcome: "ok",
      beforeVersions: Object.fromEntries(
        writtenNotes.map((writtenNote) => [writtenNote.path, writtenNote.beforeVersion]),
      ),
      afterVersions: Object.fromEntries(
        writtenNotes.map((writtenNote) => [writtenNote.path, writtenNote.afterVersion]),
      ),
      warnings: failedPaths.map((path) => `not written: ${path}`),
      historyIds: writtenNotes
        .map((writtenNote) => writtenNote.historyId)
        .filter((historyId) => historyId !== null),
      detail,
    })
  }

  /** One change log line for the history import; a failed write is logged and
   *  leaves the import as it is. */
  const recordHistoryImport = async (
    params: { changeLogPath: string; date: string; dates: readonly string[] },
    logger: Logger,
  ): Promise<void> => {
    const { dates } = params
    const line = formatChangeLogLine({
      date: params.date,
      writer: WHOOP_WRITER,
      actions: ["CREATE"],
      paths: [posix.join(healthFolder, "Gesundheit.md")],
      summary: `Whoop-Verlauf importiert: ${dates.length} Tage von ${dates.at(0)} bis ${dates.at(-1)}`,
    })

    try {
      await changeLog.recordLine(
        { vaultPath, safety, changeLogPath: params.changeLogPath },
        { line, identity: WHOOP_SYNC_IDENTITY, tool: SYNC_TOOL, detail: "WHOOP history import" },
        logger,
      )
    } catch (error) {
      logger.warn("whoop_change_log_not_written", { error: describeError(error) })
    }
  }

  const runOnce = async (logger: Logger): Promise<void> => {
    if (!store.readState("consent", consentSchema)) {
      logger.info("whoop_sync_skipped", { reason: "no_consent" })
      return
    }

    const connection = await params.tokens.readStatus()

    if (connection.state !== "connected") {
      logger.info("whoop_sync_skipped", { reason: connection.state })
      return
    }

    const progress = store.readState("sync_progress", syncProgressSchema) ?? EMPTY_SYNC_PROGRESS
    const startedAt = DateTime.now()
    const runAt = toIsoTime(startedAt.toUTC())
    const importsHistory = progress.historyImportedAt === null
    const window: CollectionWindow = importsHistory
      ? {}
      : { start: toIsoTime(startedAt.toUTC().minus({ days: RECENT_WINDOW_DAYS })) }
    const fetchResult = await fetchFromWhoop(window, logger)

    if (fetchResult.status === "failed") {
      store.writeState("sync_progress", {
        ...progress,
        lastRunAt: runAt,
        lastError: { at: runAt, message: fetchResult.message },
      })
      return
    }

    const changedRecordKeys = store.upsertRecords(fetchResult.records)
    store.writeState("body_measurement", toBodyMeasurementState(fetchResult.bodyMeasurement, runAt))

    const days = buildHealthDays(store.listRecords(logger))
    const noteWrites = params.readOnlyMode ? NO_NOTE_WRITES : await writeDayNotes(days, logger)
    const hasWrittenNotes = noteWrites.writtenNotes.length > 0

    if (hasWrittenNotes) {
      auditNoteWrites(noteWrites, importsHistory ? "WHOOP history import" : "WHOOP sync")
    }
    if (importsHistory && hasWrittenNotes && params.changeLogPath) {
      await recordHistoryImport(
        {
          changeLogPath: params.changeLogPath,
          date: toIsoDate(startedAt),
          dates: [...days.keys()],
        },
        logger,
      )
    }

    store.writeState("sync_progress", {
      lastRunAt: runAt,
      lastSuccessAt: runAt,
      historyImportedAt: importsHistory ? runAt : progress.historyImportedAt,
      lastError: null,
    })
    logger.info("whoop_sync_finished", {
      importsHistory,
      fetchedRecords: fetchResult.records.length,
      changedRecords: changedRecordKeys.length,
      days: days.size,
      writtenNotes: noteWrites.writtenNotes.length,
      failedNotes: noteWrites.failedPaths.length,
    })
  }

  /** Runs the sync, or joins the run in progress. Never rejects: a failed run
   *  is logged, and a failed fetch is kept in the sync progress. */
  const run = (logger: Logger): Promise<void> => {
    const guardedRun = async (): Promise<void> => {
      try {
        await runOnce(logger)
      } catch (error) {
        logger.error("whoop_sync_failed", { error: describeError(error) })
      }
    }

    // .finally frees the slot once the run settles, so the next call starts
    // a new run.
    inFlightRun ??= guardedRun().finally(() => {
      inFlightRun = null
    })
    return inFlightRun
  }

  /** Runs the sync shortly after startup and then every `interval`, as a
   *  timeout chain, so a slow run never overlaps the next. The timers are
   *  unref'd and never hold the process open. */
  const startSchedule = (interval: Duration, logger: Logger): void => {
    const runAndReschedule = async (): Promise<void> => {
      try {
        await run(logger)
      } finally {
        setTimeout(() => void runAndReschedule(), interval.toMillis()).unref()
      }
    }
    setTimeout(() => void runAndReschedule(), FIRST_RUN_DELAY.toMillis()).unref()
  }

  return { run, startSchedule }
}
