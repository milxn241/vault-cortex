/** Reads the WHOOP journal out of the data export the WHOOP app sends by mail,
 *  since WHOOP's API does not serve the journal:
 *  - The upload is the export's ZIP archive, still gzip-compressed or not, or
 *    the journal's CSV file alone.
 *  - The journal is found by its header row, in German or English, because
 *    the export names its files in the app's language.
 *  - An answer belongs to the date of its cycle, by the rule the WHOOP days
 *    follow. A question answered more than once for a date counts as yes when
 *    any of its answers says yes.
 *  - Every question is kept. The notes column is not read.
 *  The module does no I/O; an unpacking error is returned for the caller to
 *  log. */

import { gunzipSync } from "node:zlib"
import { DateTime } from "luxon"
import { compareByUtf8Bytes } from "../../utils/compare-utf8-bytes.js"
import { parseCsvRows } from "../../utils/csv.js"
import { decodeUtf8OrNull } from "../../utils/decode-text-buffer.js"
import { listZipEntries } from "../../utils/zip-archive.js"
import { toCycleDateFromStart } from "./health-days.js"

/** Each question answered on a date and whether the answer was yes. */
export type JournalAnswers = Readonly<Record<string, boolean>>

/** The answers of each date, by ISO date. */
export type JournalDays = Readonly<Record<string, JournalAnswers>>

export type JournalRead =
  | Readonly<{
      status: "read"
      days: JournalDays
      /** Rows without a readable cycle start, offset, question or answer. */
      skippedRows: number
    }>
  | Readonly<{ status: "unreadable_file"; error: unknown }>
  | Readonly<{ status: "no_journal" }>
  | Readonly<{ status: "no_answers" }>

// A year of daily answers takes under a megabyte; fifty megabytes hold
// decades and keep a damaged or hostile file from filling memory unpacked.
const MAX_UNPACKED_BYTES = 50 * 1024 * 1024

// gzip data starts with 1f 8b (RFC 1952), a ZIP archive with "PK".
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b])
const ZIP_MAGIC = Buffer.from("PK", "latin1")

const BYTE_ORDER_MARK = "\uFEFF"

/** The journal's columns as the export names them, per app language. */
const JOURNAL_HEADERS = [
  {
    cycleStart: "Startzeit des Zyklus",
    timezone: "Zeitzone des Zyklus",
    question: "Fragetext",
    answeredYes: "Beantwortet mit Ja",
  },
  {
    cycleStart: "Cycle start time",
    timezone: "Cycle timezone",
    question: "Question text",
    answeredYes: "Answered yes",
  },
] as const

type JournalColumn = keyof (typeof JOURNAL_HEADERS)[number]

type ColumnIndexes = Readonly<Record<JournalColumn, number>>

type JournalTable = Readonly<{ columns: ColumnIndexes; rows: readonly string[][] }>

type TableSearch =
  | { status: "found"; table: JournalTable }
  | { status: "not_found" }
  | { status: "unreadable"; error: unknown }

type JournalRow = Readonly<{ date: string; question: string; answeredYes: boolean }>

/** The export's cycle start: wall-clock time in the cycle's own offset. */
const CYCLE_START_FORMAT = "yyyy-MM-dd HH:mm:ss"

/** The cycle's offset as the export writes it, `UTC+01:00`. */
const CYCLE_TIMEZONE_RE = /^UTC[+-]\d{2}:\d{2}$/

const ANSWER_VALUES: ReadonlyMap<string, boolean> = new Map([
  ["true", true],
  ["false", false],
])

const startsWithMagic = (bytes: Buffer, magic: Buffer): boolean => {
  return bytes.subarray(0, magic.length).equals(magic)
}

const findColumnIndexes = (headerRow: readonly string[]): ColumnIndexes | null => {
  const columnNames = headerRow.map((name) => name.trim())

  for (const header of JOURNAL_HEADERS) {
    const columns: ColumnIndexes = {
      cycleStart: columnNames.indexOf(header.cycleStart),
      timezone: columnNames.indexOf(header.timezone),
      question: columnNames.indexOf(header.question),
      answeredYes: columnNames.indexOf(header.answeredYes),
    }

    if (Object.values(columns).every((columnIndex) => columnIndex >= 0)) return columns
  }
  return null
}

/** The journal table in a CSV file, or null when the file is not UTF-8 text
 *  or its header is not the journal's. */
const toJournalTable = (bytes: Buffer): JournalTable | null => {
  const text = decodeUtf8OrNull(bytes)

  if (text === null) return null

  const csvText = text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text
  const [headerRow, ...rows] = parseCsvRows(csvText)
  const columns = headerRow ? findColumnIndexes(headerRow) : null
  return columns ? { columns, rows } : null
}

/** The first CSV entry of the archive whose header is the journal's. */
const findJournalInArchive = (archive: Buffer): JournalTable | null => {
  const csvEntries = listZipEntries(archive).filter(
    (entry) =>
      entry.name.toLowerCase().endsWith(".csv") && entry.uncompressedBytes <= MAX_UNPACKED_BYTES,
  )

  for (const entry of csvEntries) {
    const table = toJournalTable(entry.read())

    if (table) return table
  }
  return null
}

const findJournalTable = (upload: Buffer): TableSearch => {
  try {
    const unpacked = startsWithMagic(upload, GZIP_MAGIC)
      ? gunzipSync(upload, { maxOutputLength: MAX_UNPACKED_BYTES })
      : upload
    const table = startsWithMagic(unpacked, ZIP_MAGIC)
      ? findJournalInArchive(unpacked)
      : toJournalTable(unpacked)
    return table ? { status: "found", table } : { status: "not_found" }
  } catch (error) {
    // Returned, not logged: this module has no logger, and the caller logs
    // the error with the upload's outcome.
    return { status: "unreadable", error }
  }
}

const isBlankRow = (row: readonly string[]): boolean => row.every((cell) => cell.trim() === "")

const readRow = (row: readonly string[], columns: ColumnIndexes): JournalRow | null => {
  const cycleStart = row[columns.cycleStart]?.trim() ?? ""
  const timezone = row[columns.timezone]?.trim() ?? ""
  const question = row[columns.question]?.trim() ?? ""
  const answeredYes = ANSWER_VALUES.get(row[columns.answeredYes]?.trim().toLowerCase() ?? "")

  if (!question || answeredYes === undefined || !CYCLE_TIMEZONE_RE.test(timezone)) return null

  const localStart = DateTime.fromFormat(cycleStart, CYCLE_START_FORMAT, { zone: timezone })
  const date = toCycleDateFromStart(localStart)
  return date ? { date, question, answeredYes } : null
}

/** The map as a record in code point order of its keys, so the same journal
 *  always serializes the same way. */
const toKeyOrderedRecord = <Value>(
  valuesByKey: ReadonlyMap<string, Value>,
): Readonly<Record<string, Value>> => {
  const orderedEntries = [...valuesByKey].toSorted(([keyA], [keyB]) =>
    compareByUtf8Bytes(keyA, keyB),
  )
  return Object.fromEntries(orderedEntries)
}

/** The answers by date, dates and questions in code point order. */
const groupAnswersByDate = (rows: readonly JournalRow[]): JournalDays => {
  const answersByDate = new Map<string, Map<string, boolean>>()

  for (const row of rows) {
    const answers = answersByDate.get(row.date) ?? new Map<string, boolean>()
    answers.set(row.question, (answers.get(row.question) ?? false) || row.answeredYes)
    answersByDate.set(row.date, answers)
  }

  const answerRecordsByDate = new Map(
    [...answersByDate].map(([date, answers]) => [date, toKeyOrderedRecord(answers)] as const),
  )
  return toKeyOrderedRecord(answerRecordsByDate)
}

export const readJournalExport = (upload: Buffer): JournalRead => {
  const search = findJournalTable(upload)

  if (search.status === "unreadable") return { status: "unreadable_file", error: search.error }
  if (search.status === "not_found") return { status: "no_journal" }

  const { columns, rows } = search.table
  const contentRows = rows.filter((row) => !isBlankRow(row))
  const readRows = contentRows.map((row) => readRow(row, columns)).filter((row) => row !== null)

  if (readRows.length === 0) return { status: "no_answers" }
  return {
    status: "read",
    days: groupAnswersByDate(readRows),
    skippedRows: contentRows.length - readRows.length,
  }
}
