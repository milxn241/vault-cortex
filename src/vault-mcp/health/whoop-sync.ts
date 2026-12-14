/** The WHOOP sync, run on a timer and after each sign-in:
 *  1. fetches WHOOP's records of the last days, or the whole history until it
 *     has been imported once;
 *  2. stores them, sealed, in the health store;
 *  3. writes the day note of every day whose content changed since the sync
 *     last wrote it, WHOOP's values with the journal answers the owner
 *     uploaded, keeping the owner's text outside the `## Whoop` section;
 *  4. writes the weekly reports of the newest day's week and the week before
 *     the same way, so a week's report is complete once the next week begins
 *     and still follows WHOOP's rescoring of its last days.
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
import type { DailyNotesEnvSettings } from "../vault-operations/daily-notes.js"
import { resolveSafePath, vaultFs } from "../vault-operations/vault-filesystem.js"
import { shiftDate } from "./health-analysis.js"
import type { HealthGoals } from "./health-analysis.js"
import { healthContext } from "./health-context.js"
import { buildHealthDays } from "./health-days.js"
import type { HealthDay } from "./health-days.js"
import {
  dayNotePath,
  goalsNotePath,
  mergeWhoopSection,
  renderDayProperties,
  renderDaySection,
  WHOOP_WRITER,
} from "./health-notes.js"
import {
  consentSchema,
  EMPTY_SYNC_PROGRESS,
  journalStateSchema,
  syncProgressSchema,
} from "./health-state.js"
import type { BodyMeasurementState } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import { renderWeekProperties, renderWeekSection, weekNotePath } from "./health-week-notes.js"
import { summarizeWeek, toIsoWeek } from "./health-weeks.js"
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
const DAYS_PER_WEEK = 7

/** A note's path and the content the sync gives it: the properties it sets
 *  and its `## Whoop` section. */
type RenderedNote = Readonly<{
  path: string
  properties: Record<string, unknown>
  sectionLines: readonly string[]
}>

type GoalsRead = { status: "read"; goals: HealthGoals | null } | { status: "unreadable" }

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
  const goalsPath = goalsNotePath(healthFolder)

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
    const dailyNotePaths = await healthContext.resolveDailyNotePaths(
      { vaultPath, dates, dailyNotesEnvSettings: params.dailyNotesEnvSettings },
      logger,
    )
    return new Map(
      [...dailyNotePaths].map(([date, path]) => [date, path.slice(0, -MD_EXTENSION.length)]),
    )
  }

  /** Writes one note, unless the sync already wrote this content there.
   *  Returns null for a note left as it is. */
  const writeRenderedNote = async (
    note: RenderedNote,
    logger: Logger,
  ): Promise<WrittenNote | null> => {
    const { path, properties, sectionLines } = note
    const renderedText = JSON.stringify({ properties, sectionLines })

    // A note the owner deleted or edited stays that way until WHOOP's data
    // for it changes.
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

  const renderDayNotes = async (
    days: ReadonlyMap<string, HealthDay>,
    logger: Logger,
  ): Promise<RenderedNote[]> => {
    const dailyNoteTargets = await readDailyNoteTargets([...days.keys()], logger)
    const journalDays = store.readState("journal", journalStateSchema)?.days ?? {}

    return [...days.values()].map((day) => ({
      path: dayNotePath(healthFolder, day.date),
      properties: renderDayProperties(day),
      sectionLines: renderDaySection({
        day,
        dailyNoteTarget: dailyNoteTargets.get(day.date) ?? null,
        journalAnswers: journalDays[day.date] ?? null,
      }),
    }))
  }

  const readGoals = async (logger: Logger): Promise<GoalsRead> => {
    try {
      return {
        status: "read",
        goals: await healthContext.readGoals({ vaultPath, goalsPath }, logger),
      }
    } catch (error) {
      logger.warn("whoop_goals_unreadable", { path: goalsPath, error: describeError(error) })
      return { status: "unreadable" }
    }
  }

  /** The reports of the newest day's week and the week before. None while
   *  the goals note cannot be read, so a report never drops its goals for a
   *  single run. */
  const renderWeekNotes = async (
    days: readonly HealthDay[],
    logger: Logger,
  ): Promise<RenderedNote[]> => {
    const newestDate = days.at(-1)?.date

    if (!newestDate) return []

    const goalsRead = await readGoals(logger)

    if (goalsRead.status === "unreadable") return []

    const { goals } = goalsRead
    const weeks = [toIsoWeek(shiftDate(newestDate, -DAYS_PER_WEEK)), toIsoWeek(newestDate)]
    return weeks
      .map((week) => summarizeWeek({ days, week, goals }))
      .filter((summary) => summary !== null)
      .map((summary) => ({
        path: weekNotePath(healthFolder, summary.week.label),
        properties: renderWeekProperties(summary),
        sectionLines: renderWeekSection(summary, healthFolder),
      }))
  }

  const writeNotes = async (
    notes: readonly RenderedNote[],
    logger: Logger,
  ): Promise<NoteWrites> => {
    const writtenNotes: WrittenNote[] = []
    const failedPaths: string[] = []

    for (const note of notes) {
      if (failedPaths.length >= MAX_NOTE_FAILURES_PER_RUN) break

      try {
        const writtenNote = await writeRenderedNote(note, logger)

        if (writtenNote) writtenNotes.push(writtenNote)
      } catch (error) {
        failedPaths.push(note.path)
        logger.warn("whoop_note_not_written", { path: note.path, error: describeError(error) })
      }
    }
    return { writtenNotes, failedPaths }
  }

  /** Writes the day notes, then the weekly reports. */
  const writeSyncNotes = async (
    days: ReadonlyMap<string, HealthDay>,
    logger: Logger,
  ): Promise<NoteWrites> => {
    const dayNotes = await renderDayNotes(days, logger)
    const weekNotes = await renderWeekNotes([...days.values()], logger)
    return writeNotes([...dayNotes, ...weekNotes], logger)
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
    const noteWrites = params.readOnlyMode ? NO_NOTE_WRITES : await writeSyncNotes(days, logger)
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

  /** Runs the sync once the run in progress, if any, has finished, so the
   *  new run reads what was stored after that run began. Never rejects. */
  const queueRun = async (logger: Logger): Promise<void> => {
    // A run never rejects, so awaiting it only waits for it to end.
    await inFlightRun
    return run(logger)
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

  return { run, queueRun, startSchedule }
}
