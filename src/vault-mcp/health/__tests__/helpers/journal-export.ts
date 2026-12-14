/** WHOOP journal exports for tests, laid out as the app's German export
 *  writes its journal file. The questions are made up. */

export const GERMAN_JOURNAL_HEADER =
  "Startzeit des Zyklus,Endzeit des Zyklus,Zeitzone des Zyklus,Fragetext,Beantwortet mit Ja,Anmerkungen"

/** The start, end and offset columns of a cycle that starts after midnight
 *  on `date`, so its answers keep that date. */
export const cycleStartingOn = (date: string): string[] => [
  `${date} 03:18:40`,
  `${date} 23:41:02`,
  "UTC+01:00",
]

/** CSV text of a header and rows, one record per line. */
export const toCsvText = (header: string, rows: readonly (readonly string[])[]): string => {
  return [header, ...rows.map((row) => row.join(","))].join("\n") + "\n"
}

/** The journal file of a German export holding `rows`. */
export const buildJournalCsv = (rows: readonly (readonly string[])[]): Buffer => {
  return Buffer.from(toCsvText(GERMAN_JOURNAL_HEADER, rows), "utf8")
}
