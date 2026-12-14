import { describe, expect, it } from "vitest"
import { gzipSync } from "node:zlib"
import { buildZipArchive } from "../../../utils/__tests__/helpers/build-zip-archive.js"
import { readJournalExport } from "../whoop-journal.js"
import {
  buildJournalCsv,
  cycleStartingOn,
  GERMAN_JOURNAL_HEADER,
  toCsvText,
} from "./helpers/journal-export.js"

const ENGLISH_HEADER =
  "Cycle start time,Cycle end time,Cycle timezone,Question text,Answered yes,Notes"
const CYCLES_HEADER = "Startzeit des Zyklus,Endzeit des Zyklus,Zeitzone des Zyklus,Recovery-Score %"

/** A cycle that starts in the evening, so its answers belong to the next date. */
const EVENING_CYCLE = ["2026-12-07 20:44:30", "2026-12-09 01:23:02", "UTC+01:00"]
/** A cycle that starts after midnight, so its answers keep its start date. */
const NIGHT_CYCLE = cycleStartingOn("2026-12-12")

describe("readJournalExport", () => {
  it("puts each answer on its cycle's date, evening starts on the next date", () => {
    const upload = buildJournalCsv([
      [...EVENING_CYCLE, "Koffein konsumiert?", "true", ""],
      [...EVENING_CYCLE, "Alkohol konsumiert?", "false", ""],
      [...NIGHT_CYCLE, "Koffein konsumiert?", "false", ""],
    ])

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: {
        "2026-12-08": { "Alkohol konsumiert?": false, "Koffein konsumiert?": true },
        "2026-12-12": { "Koffein konsumiert?": false },
      },
      skippedRows: 0,
    })
  })

  it("reads the English export's header", () => {
    const upload = Buffer.from(
      toCsvText(ENGLISH_HEADER, [[...NIGHT_CYCLE, "Consumed caffeine?", "true", ""]]),
      "utf8",
    )

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: { "2026-12-12": { "Consumed caffeine?": true } },
      skippedRows: 0,
    })
  })

  it("reads a CSV file that starts with a byte order mark", () => {
    const upload = Buffer.from(
      `\uFEFF${toCsvText(GERMAN_JOURNAL_HEADER, [[...NIGHT_CYCLE, "Gefrühstückt?", "true", ""]])}`,
      "utf8",
    )

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: { "2026-12-12": { "Gefrühstückt?": true } },
      skippedRows: 0,
    })
  })

  it("finds the journal among the archive's CSV files by its header", () => {
    const upload = buildZipArchive([
      {
        name: "physiologische_zyklen.csv",
        content: toCsvText(CYCLES_HEADER, [[...NIGHT_CYCLE, "71"]]),
      },
      { name: "liesmich.txt", content: GERMAN_JOURNAL_HEADER },
      {
        name: "logbuch_eintraege.csv",
        content: toCsvText(GERMAN_JOURNAL_HEADER, [
          [...NIGHT_CYCLE, "Genug Wasser getrunken?", "false", ""],
        ]),
      },
    ])

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: { "2026-12-12": { "Genug Wasser getrunken?": false } },
      skippedRows: 0,
    })
  })

  it("reads the archive still gzip-compressed, as WHOOP's download serves it", () => {
    const archive = buildZipArchive([
      {
        name: "logbuch_eintraege.csv",
        content: toCsvText(GERMAN_JOURNAL_HEADER, [
          [...NIGHT_CYCLE, "Zeit im Freien verbracht?", "true", ""],
        ]),
      },
    ])

    expect(readJournalExport(gzipSync(archive))).toEqual({
      status: "read",
      days: { "2026-12-12": { "Zeit im Freien verbracht?": true } },
      skippedRows: 0,
    })
  })

  it("counts a question answered twice for a date as yes when either answer is", () => {
    const upload = buildJournalCsv([
      [...NIGHT_CYCLE, "Koffein konsumiert?", "false", ""],
      [...NIGHT_CYCLE, "Koffein konsumiert?", "true", ""],
      [...NIGHT_CYCLE, "Alkohol konsumiert?", "false", ""],
      [...NIGHT_CYCLE, "Alkohol konsumiert?", "false", ""],
    ])

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: { "2026-12-12": { "Alkohol konsumiert?": false, "Koffein konsumiert?": true } },
      skippedRows: 0,
    })
  })

  it("orders the dates and each date's questions by code point, whatever the row order", () => {
    const upload = buildJournalCsv([
      [...cycleStartingOn("2026-12-12"), "Überstunden gemacht?", "false", ""],
      [...cycleStartingOn("2026-12-12"), "Spazieren gegangen?", "true", ""],
      [...cycleStartingOn("2026-12-12"), "Abends Tee getrunken?", "true", ""],
      [...cycleStartingOn("2026-12-03"), "Spazieren gegangen?", "false", ""],
    ])

    // JSON text keeps the key order, which toEqual ignores.
    expect(JSON.stringify(readJournalExport(upload))).toBe(
      JSON.stringify({
        status: "read",
        days: {
          "2026-12-03": { "Spazieren gegangen?": false },
          "2026-12-12": {
            "Abends Tee getrunken?": true,
            "Spazieren gegangen?": true,
            "Überstunden gemacht?": false,
          },
        },
        skippedRows: 0,
      }),
    )
  })

  it("keeps every question, those on medication, doctors, drugs and sex included", () => {
    const upload = buildJournalCsv([
      [...NIGHT_CYCLE, "Antibiotika eingenommen?", "true", ""],
      [...NIGHT_CYCLE, "Hausarzttermin gehabt?", "false", ""],
      [...NIGHT_CYCLE, "Cannabis konsumiert?", "false", ""],
      [...NIGHT_CYCLE, "Sex gehabt?", "true", ""],
    ])

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: {
        "2026-12-12": {
          "Antibiotika eingenommen?": true,
          "Cannabis konsumiert?": false,
          "Hausarzttermin gehabt?": false,
          "Sex gehabt?": true,
        },
      },
      skippedRows: 0,
    })
  })

  it("skips rows without a readable time, offset, question or answer and counts them", () => {
    const upload = buildJournalCsv([
      ["12.12.2026 03:18", "", "UTC+01:00", "Koffein konsumiert?", "true", ""],
      [NIGHT_CYCLE[0] ?? "", "", "CET", "Koffein konsumiert?", "true", ""],
      [...NIGHT_CYCLE, "", "true", ""],
      [...NIGHT_CYCLE, "Koffein konsumiert?", "vielleicht", ""],
      [""],
      [...NIGHT_CYCLE, "Alkohol konsumiert?", "TRUE", ""],
    ])

    expect(readJournalExport(upload)).toEqual({
      status: "read",
      days: { "2026-12-12": { "Alkohol konsumiert?": true } },
      skippedRows: 4,
    })
  })

  it("reports a CSV file whose header is not the journal's", () => {
    const upload = Buffer.from(toCsvText(CYCLES_HEADER, [[...NIGHT_CYCLE, "71"]]), "utf8")

    expect(readJournalExport(upload)).toEqual({ status: "no_journal" })
  })

  it("reports an archive that holds no journal", () => {
    const upload = buildZipArchive([
      {
        name: "physiologische_zyklen.csv",
        content: toCsvText(CYCLES_HEADER, [[...NIGHT_CYCLE, "71"]]),
      },
    ])

    expect(readJournalExport(upload)).toEqual({ status: "no_journal" })
  })

  it("reports a file that looks like an archive but cannot be unpacked", () => {
    const result = readJournalExport(Buffer.from("PK, aber kein Archiv", "utf8"))

    expect(result).toEqual({
      status: "unreadable_file",
      error: new Error("the file is not a ZIP archive"),
    })
  })

  it("reports a journal that holds no readable answer", () => {
    const headerOnly = buildJournalCsv([])
    const unreadableOnly = buildJournalCsv([
      [...NIGHT_CYCLE, "Koffein konsumiert?", "vielleicht", ""],
    ])

    expect([readJournalExport(headerOnly), readJournalExport(unreadableOnly)]).toEqual([
      { status: "no_answers" },
      { status: "no_answers" },
    ])
  })
})
