/** Stores the WHOOP journal from the owner's upload of the app's data export:
 *  - nothing is stored before the owner has given consent on the connect
 *    page;
 *  - the answers of each date in the upload replace that date's stored
 *    answers, and dates the upload lacks keep theirs, so an older or partial
 *    export removes no answer;
 *  - when a date's answers changed, the sync runs in the background and
 *    writes them into the day notes, and the change log gets one line;
 *  - in read-only mode the answers are stored and no note or line is
 *    written. */

import { posix } from "node:path"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { toIsoDate, toIsoTime } from "../../utils/iso-time.js"
import { changeLog, formatChangeLogLine } from "../knowledge/change-log.js"
import type { ClientIdentity } from "../safety/client-identity.js"
import type { SafetyServices } from "../safety/safety-services.js"
import { WHOOP_WRITER } from "./health-notes.js"
import { consentSchema, journalStateSchema } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import { readJournalExport } from "./whoop-journal.js"
import type { JournalAnswers, JournalDays } from "./whoop-journal.js"
import type { WhoopSync } from "./whoop-sync.js"

/** The identity the import writes its change log line under. */
const JOURNAL_IMPORT_IDENTITY: ClientIdentity = {
  writer: WHOOP_WRITER,
  clientId: null,
  clientName: "whoop-journal-import",
  sessionKey: "whoop-journal-import",
}

/** The tool name on the change log line's history and audit rows. */
const IMPORT_TOOL = "whoop_journal_import"

export type JournalImportResult =
  | Readonly<{
      status: "imported"
      /** The dates the upload holds answers for. */
      days: number
      /** Of those, the dates whose stored answers the upload added or
       *  changed. */
      changedDays: number
      firstDate: string
      lastDate: string
      /** Rows without a readable cycle start, offset, question or answer. */
      skippedRows: number
      /** Whether a sync started to write the changed answers into the day
       *  notes; never in read-only mode. */
      updatesNotes: boolean
    }>
  | Readonly<{ status: "no_consent" }>
  | Readonly<{ status: "unreadable_file" }>
  | Readonly<{ status: "no_journal" }>
  | Readonly<{ status: "no_answers" }>

const haveSameAnswers = (stored: JournalAnswers | undefined, uploaded: JournalAnswers): boolean => {
  if (!stored) return false

  const storedQuestions = Object.keys(stored)
  return (
    storedQuestions.length === Object.keys(uploaded).length &&
    storedQuestions.every((question) => stored[question] === uploaded[question])
  )
}

export type JournalImport = ReturnType<typeof createJournalImport>

export const createJournalImport = (params: {
  vaultPath: string
  healthFolder: string
  readOnlyMode: boolean
  changeLogPath: string | null
  safety: SafetyServices
  store: Pick<HealthStore, "readState" | "writeState">
  sync: Pick<WhoopSync, "queueRun">
}) => {
  const { store } = params

  /** One change log line for the import; a failed write is logged and leaves
   *  the import as it is. */
  const recordImport = async (
    record: { changeLogPath: string; date: string; summary: string },
    logger: Logger,
  ): Promise<void> => {
    const line = formatChangeLogLine({
      date: record.date,
      writer: WHOOP_WRITER,
      actions: ["UPDATE"],
      paths: [posix.join(params.healthFolder, "Gesundheit.md")],
      summary: record.summary,
    })

    try {
      await changeLog.recordLine(
        { vaultPath: params.vaultPath, safety: params.safety, changeLogPath: record.changeLogPath },
        {
          line,
          identity: JOURNAL_IMPORT_IDENTITY,
          tool: IMPORT_TOOL,
          detail: "WHOOP journal import",
        },
        logger,
      )
    } catch (error) {
      logger.warn("whoop_change_log_not_written", { error: describeError(error) })
    }
  }

  const storeJournal = async (
    journalRead: Readonly<{ days: JournalDays; skippedRows: number }>,
    logger: Logger,
  ): Promise<JournalImportResult> => {
    const importedAt = DateTime.now()
    const storedDays = store.readState("journal", journalStateSchema)?.days ?? {}
    const uploadedDays = Object.entries(journalRead.days)
    const changedDates = uploadedDays
      .filter(([date, answers]) => !haveSameAnswers(storedDays[date], answers))
      .map(([date]) => date)
    const uploadedDates = uploadedDays.map(([date]) => date).toSorted()
    const firstDate = uploadedDates.at(0)
    const lastDate = uploadedDates.at(-1)

    // The reader reports a journal without answers as such, so a read one
    // holds at least one date.
    if (!firstDate || !lastDate) throw new Error("the journal holds no date")

    // Written even when no answer changed: the upload itself is what the
    // overview's import reminder waits for.
    store.writeState("journal", {
      importedAt: toIsoTime(importedAt.toUTC()),
      days: { ...storedDays, ...journalRead.days },
    })

    const writesNotes = changedDates.length > 0 && !params.readOnlyMode

    if (writesNotes && params.changeLogPath) {
      await recordImport(
        {
          changeLogPath: params.changeLogPath,
          date: toIsoDate(importedAt),
          summary: `Whoop-Logbuch importiert: ${uploadedDates.length} Tage von ${firstDate} bis ${lastDate}, davon ${changedDates.length} neu oder geändert`,
        },
        logger,
      )
    }
    // Queued after any run in progress, which may have written the day notes
    // before these answers were stored. Not awaited: the run fetches from
    // WHOOP first and logs its own outcome.
    if (writesNotes) void params.sync.queueRun(logger)

    logger.info("whoop_journal_imported", {
      days: uploadedDates.length,
      changedDays: changedDates.length,
      skippedRows: journalRead.skippedRows,
    })
    return {
      status: "imported",
      days: uploadedDates.length,
      changedDays: changedDates.length,
      firstDate,
      lastDate,
      skippedRows: journalRead.skippedRows,
      updatesNotes: writesNotes,
    }
  }

  const importUpload = async (upload: Buffer, logger: Logger): Promise<JournalImportResult> => {
    if (!store.readState("consent", consentSchema)) {
      logger.info("whoop_journal_import_refused", { reason: "no_consent" })
      return { status: "no_consent" }
    }

    const journalRead = readJournalExport(upload)

    switch (journalRead.status) {
      case "unreadable_file":
        logger.warn("whoop_journal_import_refused", {
          reason: journalRead.status,
          error: describeError(journalRead.error),
        })
        return { status: "unreadable_file" }
      case "no_journal":
        logger.info("whoop_journal_import_refused", { reason: journalRead.status })
        return { status: "no_journal" }
      case "no_answers":
        logger.info("whoop_journal_import_refused", { reason: journalRead.status })
        return { status: "no_answers" }
      case "read":
        return storeJournal(journalRead, logger)
    }
  }

  return { importUpload }
}
