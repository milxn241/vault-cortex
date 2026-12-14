import { describe, expect, it, onTestFinished } from "vitest"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DateTime } from "luxon"
import { toIsoDate, toIsoTime } from "../../../utils/iso-time.js"
import { createHealthQueries } from "../health-queries.js"
import type { SyncProgress } from "../health-state.js"
import { createHealthStore } from "../health-store.js"
import type { WhoopRecord } from "../whoop-api.js"
import type { WhoopConnectionStatus } from "../whoop-token-store.js"
import { parseWhoopRecord } from "./helpers/parse-whoop-record.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"
import { buildCycle, buildRecovery, buildSleep, buildWorkout } from "./helpers/whoop-fixtures.js"

const JOURNAL_SETTINGS = { folder: "05 - Journal", format: "YYYY-MM-DD" }
const GOALS_PATH = "08 - Gesundheit/Gesundheitsziele.md"
const DECISIONS_PATH = "03 - Persönliches/Decisions.md"

const CONNECTED: WhoopConnectionStatus = {
  state: "connected",
  connectedAt: "2026-12-01T10:00:00.000Z",
}

const SYNCED: SyncProgress = {
  lastRunAt: "2026-12-13T08:00:00.000Z",
  lastSuccessAt: "2026-12-13T08:00:00.000Z",
  historyImportedAt: "2026-12-01T10:05:00.000Z",
  lastError: null,
}

/** One day's WHOOP values; every value left out takes the fixtures' default. */
type DaySpec = {
  date: string
  recovery?: number
  restingHeartRate?: number
  hrvMs?: number
  sleepPerformance?: number
  strain?: number
  workout?: boolean
}

const shiftIsoDate = (date: string, days: number): string => {
  return toIsoDate(DateTime.fromISO(date, { zone: "utc" }).plus({ days }))
}

const daysAgo = (days: number): string => toIsoDate(DateTime.now().minus({ days }))

/** A day's cycle, recovery and sleep, the night starting 23:00 the evening
 *  before, and a 45-minute run at 18:00 when the spec has a workout. */
const buildDayRecords = (spec: DaySpec, cycleId: number): WhoopRecord[] => {
  const nightStart = `${shiftIsoDate(spec.date, -1)}T23:00:00.000+01:00`
  const records = [
    parseWhoopRecord(
      "cycle",
      buildCycle({
        id: cycleId,
        start: nightStart,
        end: `${spec.date}T23:00:00.000+01:00`,
        strain: spec.strain,
      }),
    ),
    parseWhoopRecord(
      "recovery",
      buildRecovery({
        cycleId,
        score: spec.recovery,
        restingHeartRate: spec.restingHeartRate,
        hrvMs: spec.hrvMs,
      }),
    ),
    parseWhoopRecord(
      "sleep",
      buildSleep({
        id: `sleep-${cycleId}`,
        cycleId,
        start: nightStart,
        end: `${spec.date}T07:00:00.000+01:00`,
        performance: spec.sleepPerformance,
      }),
    ),
  ]

  if (!spec.workout) return records
  return [
    ...records,
    parseWhoopRecord(
      "workout",
      buildWorkout({
        id: `workout-${cycleId}`,
        start: `${spec.date}T18:00:00.000+01:00`,
        end: `${spec.date}T18:45:00.000+01:00`,
      }),
    ),
  ]
}

const toRecords = (days: readonly DaySpec[], firstCycleId = 1): WhoopRecord[] => {
  return days.flatMap((spec, index) => buildDayRecords(spec, firstCycleId + index))
}

/** Daily notes holding the given property lines, keyed by vault path. */
const journalNotes = (linesByDate: Record<string, string[]>): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(linesByDate).map(([date, lines]) => [
      `05 - Journal/${date}.md`,
      ["---", ...lines, "---", ""].join("\n"),
    ]),
  )
}

const setUpQueries = async (
  options: {
    days?: readonly DaySpec[]
    notes?: Record<string, string>
    connection?: WhoopConnectionStatus
    syncProgress?: SyncProgress
    decisionsPath?: string | null
  } = {},
) => {
  const vaultPath = await mkdtemp(join(tmpdir(), "health-queries-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))

  for (const [path, content] of Object.entries(options.notes ?? {})) {
    const fullPath = join(vaultPath, path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content)
  }

  const store = createHealthStore({ dbPath: ":memory:", key: randomBytes(32) })
  onTestFinished(() => store.close())
  store.upsertRecords(toRecords(options.days ?? []))
  store.writeState("sync_progress", options.syncProgress ?? SYNCED)

  const queries = createHealthQueries({
    store,
    tokens: { readStatus: async () => options.connection ?? CONNECTED },
    vaultPath,
    healthFolder: "08 - Gesundheit",
    decisionsPath: options.decisionsPath === undefined ? DECISIONS_PATH : options.decisionsPath,
    dailyNotesEnvSettings: JOURNAL_SETTINGS,
  })
  const { logger, lines } = createRecordingLogger()
  return { store, queries, logger, lines }
}

/** The WHOOP values of a day built from the fixtures' defaults. */
const DEFAULT_WHOOP_VALUES = {
  recovery: 67,
  hrv: 54.2,
  resting_heart_rate: 52,
  respiratory_rate: 15.2,
  skin_temp: 33.4,
  sleep_hours: 7.4,
  sleep_performance: 88,
  strain: 12.4,
  sleep_need_hours: 8.1,
  bedtime: "23:00",
  wake_time: "07:00",
}

describe("getOverview", () => {
  it("reports a server that never connected and holds no days", async () => {
    const { queries, logger } = await setUpQueries({
      connection: { state: "not_connected" },
      syncProgress: {
        lastRunAt: null,
        lastSuccessAt: null,
        historyImportedAt: null,
        lastError: null,
      },
    })

    const overview = await queries.getOverview(logger)

    expect(overview).toEqual({ connection: "not_connected", days_on_record: 0, alerts: [] })
  })

  it("reports a connection that needs a new sign-in and the last sync error", async () => {
    const { queries, logger } = await setUpQueries({
      connection: {
        state: "reconnect_needed",
        connectedAt: "2026-12-01T10:00:00.000Z",
        since: "2026-12-12T08:00:00.000Z",
        reason: "WHOOP lehnte die Erneuerung ab",
      },
      syncProgress: {
        ...SYNCED,
        lastError: { at: "2026-12-13T10:00:00.000Z", message: "WHOOP antwortete mit 401" },
      },
    })

    const overview = await queries.getOverview(logger)

    expect(overview).toEqual({
      connection: "reconnect_needed",
      reconnect_reason: "WHOOP lehnte die Erneuerung ab",
      last_sync: "2026-12-13T08:00:00.000Z",
      sync_error: "WHOOP antwortete mit 401",
      days_on_record: 0,
      alerts: [],
    })
  })

  it("compares the newest day with its baselines and adds alerts, goals and body", async () => {
    // Twenty steady days, then three nights of poor sleep ending today.
    const steadyDays = Array.from({ length: 20 }, (_unused, index) => ({
      date: daysAgo(22 - index),
      recovery: 60,
      restingHeartRate: 55,
      hrvMs: 50,
      sleepPerformance: 85,
      strain: 10,
    }))
    const poorNights = [2, 1, 0].map((days) => ({
      date: daysAgo(days),
      recovery: 60,
      restingHeartRate: 55,
      hrvMs: 50,
      sleepPerformance: 60,
      strain: 10,
    }))
    const { store, queries, logger } = await setUpQueries({
      days: [...steadyDays, ...poorNights],
      notes: {
        [GOALS_PATH]: "---\nziel_schlaf_stunden: 8\nziel_workouts_pro_woche: 3\n---\n",
      },
    })
    store.writeState("body_measurement", {
      heightMeter: 1.83,
      weightKilogram: 78.46,
      maxHeartRate: 196,
      fetchedAt: "2026-12-13T08:00:00.000Z",
    })
    const firstPoorNight = DateTime.now().minus({ days: 2 }).toFormat("dd.MM.")

    const overview = await queries.getOverview(logger)

    expect(overview).toEqual({
      connection: "connected",
      last_sync: "2026-12-13T08:00:00.000Z",
      days_on_record: 23,
      first_date: daysAgo(22),
      newest_date: daysAgo(0),
      newest: {
        recovery: { value: 60, baseline: 60, difference: 0 },
        hrv: { value: 50, baseline: 50, difference: 0 },
        resting_heart_rate: { value: 55, baseline: 55, difference: 0 },
        respiratory_rate: { value: 15.2, baseline: 15.2, difference: 0 },
        skin_temp: { value: 33.4, baseline: 33.4, difference: 0 },
        sleep_hours: { value: 7.4, baseline: 7.4, difference: 0 },
        sleep_performance: { value: 60, baseline: 85, difference: -25 },
        strain: { value: 10, baseline: 10, difference: 0 },
      },
      alerts: [
        {
          kind: "sleep_deficit",
          since: daysAgo(2),
          date: daysAgo(0),
          message: `In 3 der letzten 4 Nächte zu wenig Schlaf (Schlafleistung unter 70 %, seit ${firstPoorNight}).`,
        },
      ],
      goals: {
        from: daysAgo(6),
        to: daysAgo(0),
        sleep_hours: { goal: 8, nights: 7, nights_reached: 0, median: 7.4 },
        workouts_per_week: { goal: 3, this_week: 0, last_7_days: 0 },
      },
      body: { height_m: 1.83, weight_kg: 78.5, max_heart_rate: 196 },
    })
  })

  it("leaves the baselines out below 14 days of values", async () => {
    const { queries, logger } = await setUpQueries({
      days: [{ date: daysAgo(1) }, { date: daysAgo(0), recovery: 40 }],
    })

    const overview = await queries.getOverview(logger)

    expect(overview.newest?.recovery).toEqual({ value: 40 })
  })

  it.each([
    { label: "asks for a new upload 31 days after the last", uploadedDaysAgo: 31, importDue: true },
    { label: "asks for none 29 days after the last upload", uploadedDaysAgo: 29, importDue: false },
  ])("summarizes the journal and $label", async ({ uploadedDaysAgo, importDue }) => {
    const { store, queries, logger } = await setUpQueries({
      connection: { state: "not_connected" },
      syncProgress: {
        lastRunAt: null,
        lastSuccessAt: null,
        historyImportedAt: null,
        lastError: null,
      },
    })
    const importedAt = toIsoTime(DateTime.now().toUTC().minus({ days: uploadedDaysAgo }))
    store.writeState("journal", {
      importedAt,
      days: {
        "2026-11-02": { "Koffein getrunken?": true },
        "2026-11-01": { "Koffein getrunken?": false },
      },
    })

    const overview = await queries.getOverview(logger)

    expect(overview).toEqual({
      connection: "not_connected",
      days_on_record: 0,
      alerts: [],
      journal: {
        imported_at: importedAt,
        days: 2,
        first_date: "2026-11-01",
        newest_date: "2026-11-02",
        ...(importDue && { import_due: true }),
      },
    })
  })
})

describe("getDays", () => {
  it("lists every date of the range with its WHOOP values, daily note and decisions", async () => {
    const { queries, logger } = await setUpQueries({
      days: [{ date: "2026-12-12", workout: true }, { date: "2026-12-13" }],
      notes: {
        ...journalNotes({
          "2026-12-12": ["type: tagesnotiz", "stress: 4", "koffein_spaet: true"],
          "2026-12-13": ["type: tagesnotiz"],
        }),
        [DECISIONS_PATH]: [
          "## 2026-12-12 – Wohnung in Leipzig nehmen",
          "## 2026-12-12 – Laufschuhe kaufen",
          "## 2026-12-10 – Kein Kaffee nach 14 Uhr",
          "",
        ].join("\n"),
      },
    })

    const result = await queries.getDays({ from: "2026-12-11", to: "2026-12-13" }, logger)

    expect(result).toEqual({
      from: "2026-12-11",
      to: "2026-12-13",
      days: [
        { date: "2026-12-11" },
        {
          date: "2026-12-12",
          whoop: {
            ...DEFAULT_WHOOP_VALUES,
            workouts: [{ sport: "Laufen", start: "18:00", minutes: 45, strain: 9.1 }],
          },
          daily_note: "05 - Journal/2026-12-12.md",
          context: { stress: 4, koffein_spaet: true },
          decisions: ["Wohnung in Leipzig nehmen", "Laufschuhe kaufen"],
        },
        {
          date: "2026-12-13",
          whoop: DEFAULT_WHOOP_VALUES,
          daily_note: "05 - Journal/2026-12-13.md",
        },
      ],
    })
  })

  it("reads no decisions while the decisions note is switched off", async () => {
    const { queries, logger } = await setUpQueries({
      notes: { [DECISIONS_PATH]: "## 2026-12-12 – Wohnung in Leipzig nehmen\n" },
      decisionsPath: null,
    })

    const result = await queries.getDays({ from: "2026-12-12", to: "2026-12-12" }, logger)

    expect(result.days).toEqual([{ date: "2026-12-12" }])
  })

  it("defaults to the 7 days ending today", async () => {
    const { queries, logger } = await setUpQueries()

    const result = await queries.getDays({ from: undefined, to: undefined }, logger)

    expect(result.days.map((day) => day.date)).toEqual([6, 5, 4, 3, 2, 1, 0].map(daysAgo))
  })

  it("reads 62 days in one call", async () => {
    const { queries, logger } = await setUpQueries()

    const result = await queries.getDays({ from: "2026-10-13", to: "2026-12-13" }, logger)

    expect([result.days.length, result.days.at(0)?.date]).toEqual([62, "2026-10-13"])
  })

  it("rebuilds the days after a newer sync", async () => {
    const { store, queries, logger } = await setUpQueries({ days: [{ date: "2026-12-12" }] })
    await queries.getDays({ from: "2026-12-13", to: "2026-12-13" }, logger)

    store.upsertRecords(toRecords([{ date: "2026-12-13", recovery: 81 }], 100))
    store.writeState("sync_progress", { ...SYNCED, lastSuccessAt: "2026-12-13T10:00:00.000Z" })
    const result = await queries.getDays({ from: "2026-12-13", to: "2026-12-13" }, logger)

    expect(result.days.map((day) => day.whoop?.recovery)).toEqual([81])
  })

  it.each([
    {
      label: "a date in another format",
      range: { from: "2026-12-1", to: undefined },
      message: 'invalid date "2026-12-1" — use YYYY-MM-DD format (e.g. "2026-05-13")',
    },
    {
      label: "a date the calendar lacks",
      range: { from: "2026-02-30", to: "2026-03-02" },
      message: '"2026-02-30" is not a calendar date. Pass a real date in YYYY-MM-DD format.',
    },
    {
      label: "from after to",
      range: { from: "2026-12-13", to: "2026-12-12" },
      message: "from (2026-12-13) is after to (2026-12-12)",
    },
    {
      label: "a range over 62 days",
      range: { from: "2026-10-01", to: "2026-12-13" },
      message: "the range holds 74 days; one call reads at most 62",
    },
  ])("refuses $label", async ({ range, message }) => {
    const { queries, logger } = await setUpQueries()

    await expect(queries.getDays(range, logger)).rejects.toThrow(new Error(message))
  })

  it("adds each date's journal answers, yes and no in German order", async () => {
    const { store, queries, logger } = await setUpQueries({ days: [{ date: "2026-12-13" }] })
    store.writeState("journal", {
      importedAt: "2026-12-14T06:00:00.000Z",
      days: {
        "2026-12-12": { "Zeit im Freien verbracht?": false, "Über 10.000 Schritte?": false },
        "2026-12-13": {
          "Zeit im Freien verbracht?": true,
          "Koffein getrunken?": true,
          "Alkohol getrunken?": false,
        },
      },
    })

    const result = await queries.getDays({ from: "2026-12-11", to: "2026-12-13" }, logger)

    expect(result.days).toEqual([
      { date: "2026-12-11" },
      {
        date: "2026-12-12",
        journal: { yes: [], no: ["Über 10.000 Schritte?", "Zeit im Freien verbracht?"] },
      },
      {
        date: "2026-12-13",
        whoop: DEFAULT_WHOOP_VALUES,
        journal: {
          yes: ["Koffein getrunken?", "Zeit im Freien verbracht?"],
          no: ["Alkohol getrunken?"],
        },
      },
    ])
  })
})

describe("findPatterns", () => {
  type NovemberDates = {
    lowDates?: readonly string[]
    middleDates?: readonly string[]
    workoutDates?: readonly string[]
  }

  const findNovemberHrv = (dates: NovemberDates, date: string): number => {
    if (dates.lowDates?.includes(date)) return 40
    if (dates.middleDates?.includes(date)) return 45
    return 50
  }

  /** WHOOP days 2026-11-01 through 2026-11-20: HRV 40 on `lowDates`, 45 on
   *  `middleDates`, 50 on every other date; a workout on `workoutDates`. */
  const buildNovemberDays = (dates: NovemberDates): DaySpec[] => {
    return Array.from({ length: 20 }, (_unused, index) => {
      const date = shiftIsoDate("2026-11-01", index)
      return {
        date,
        hrvMs: findNovemberHrv(dates, date),
        workout: dates.workoutDates?.includes(date) ?? false,
      }
    })
  }

  /** Daily notes 2026-10-31 through 2026-11-19: `lines` on the given dates and
   *  `otherLines` on the rest. */
  const buildOctoberToNovemberNotes = (params: {
    dates: readonly string[]
    lines: string[]
    otherLines: string[]
  }): Record<string, string> => {
    const linesByDate = Object.fromEntries(
      Array.from({ length: 20 }, (_unused, index) => {
        const date = shiftIsoDate("2026-10-31", index)
        return [date, params.dates.includes(date) ? params.lines : params.otherLines]
      }),
    )
    return journalNotes(linesByDate)
  }

  // A factor on these evenings shows on the next dates' values.
  const FACTOR_EVENINGS = [
    "2026-10-31",
    "2026-11-03",
    "2026-11-06",
    "2026-11-09",
    "2026-11-12",
    "2026-11-15",
  ]
  const NEXT_MORNINGS = [
    "2026-11-01",
    "2026-11-04",
    "2026-11-07",
    "2026-11-10",
    "2026-11-13",
    "2026-11-16",
  ]
  const NOVEMBER = { from: "2026-11-01", to: "2026-11-20" }

  it("ranks the factors by their strongest effect", async () => {
    // Workouts the day before the 45 dates; alcohol the evening before the 40 dates.
    const { queries, logger } = await setUpQueries({
      days: buildNovemberDays({
        lowDates: NEXT_MORNINGS,
        middleDates: [
          "2026-11-03",
          "2026-11-06",
          "2026-11-09",
          "2026-11-12",
          "2026-11-15",
          "2026-11-18",
        ],
        workoutDates: [
          "2026-11-02",
          "2026-11-05",
          "2026-11-08",
          "2026-11-11",
          "2026-11-14",
          "2026-11-17",
        ],
      }),
      notes: buildOctoberToNovemberNotes({
        dates: FACTOR_EVENINGS,
        lines: ["alkohol: true"],
        otherLines: ["stress: 2"],
      }),
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: undefined },
      logger,
    )

    expect(result).toEqual({
      from: "2026-11-01",
      to: "2026-11-20",
      metrics: ["hrv"],
      patterns: [
        {
          factor: "alkohol",
          comparisons: [
            {
              metric: "hrv",
              with: { days: 6, median: 40 },
              without: { days: 14, median: 50 },
              difference: -10,
            },
          ],
        },
        {
          factor: "training",
          comparisons: [
            {
              metric: "hrv",
              with: { days: 6, median: 45 },
              without: { days: 13, median: 50 },
              difference: -5,
            },
          ],
        },
      ],
    })
  })

  it("splits a 1-to-5 scale at 4 and leaves other numbers out", async () => {
    const { queries, logger } = await setUpQueries({
      days: buildNovemberDays({ lowDates: NEXT_MORNINGS }),
      notes: buildOctoberToNovemberNotes({
        dates: FACTOR_EVENINGS,
        lines: ["stress: 5", "schritte: 4000"],
        otherLines: ["stress: 2", "schritte: 9000"],
      }),
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: undefined },
      logger,
    )

    expect(result.patterns).toEqual([
      {
        factor: "stress ≥ 4",
        comparisons: [
          {
            metric: "hrv",
            with: { days: 6, median: 40 },
            without: { days: 14, median: 50 },
            difference: -10,
          },
        ],
      },
    ])
  })

  it("forms one factor per item of a list property", async () => {
    const { queries, logger } = await setUpQueries({
      days: buildNovemberDays({ lowDates: NEXT_MORNINGS }),
      notes: buildOctoberToNovemberNotes({
        dates: FACTOR_EVENINGS,
        lines: ["ereignisse: [Prüfung, Umzug]"],
        otherLines: ["ereignisse: [Umzug]"],
      }),
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: "ereignisse" },
      logger,
    )

    expect(result.patterns).toEqual([
      {
        factor: "ereignisse: Prüfung",
        comparisons: [
          {
            metric: "hrv",
            with: { days: 6, median: 40 },
            without: { days: 14, median: 50 },
            difference: -10,
          },
        ],
      },
    ])
  })

  it("counts a decision day from the first decision on", async () => {
    // The 40 dates follow the decision days; the 45 dates come before the
    // first decision and so count on neither side.
    const { queries, logger } = await setUpQueries({
      days: buildNovemberDays({
        lowDates: ["2026-11-07", "2026-11-10", "2026-11-13", "2026-11-16", "2026-11-19"],
        middleDates: ["2026-11-01", "2026-11-02", "2026-11-03"],
      }),
      notes: {
        [DECISIONS_PATH]: ["2026-11-18", "2026-11-15", "2026-11-12", "2026-11-09", "2026-11-06"]
          .map((date) => `## ${date} – Entscheidung vom ${date}`)
          .join("\n"),
      },
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: "Entsch" },
      logger,
    )

    expect(result.patterns).toEqual([
      {
        factor: "entscheidung",
        comparisons: [
          {
            metric: "hrv",
            with: { days: 5, median: 40 },
            without: { days: 9, median: 50 },
            difference: -10,
          },
        ],
      },
    ])
  })

  it("forms one factor per journal question, unknown on dates it was not answered", async () => {
    // Answered yes on the factor evenings and no on the others, except
    // 2026-11-18, so the morning after it counts on neither side.
    const answeredDates = Array.from({ length: 20 }, (_unused, index) => {
      return shiftIsoDate("2026-10-31", index)
    }).filter((date) => date !== "2026-11-18")
    const { store, queries, logger } = await setUpQueries({
      days: buildNovemberDays({ lowDates: NEXT_MORNINGS, workoutDates: NEXT_MORNINGS }),
    })
    store.writeState("journal", {
      importedAt: "2026-11-21T06:00:00.000Z",
      days: Object.fromEntries(
        answeredDates.map((date) => [
          date,
          { "Alkohol getrunken?": FACTOR_EVENINGS.includes(date) },
        ]),
      ),
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: "Logbuch" },
      logger,
    )

    expect(result).toEqual({
      from: "2026-11-01",
      to: "2026-11-20",
      metrics: ["hrv"],
      patterns: [
        {
          factor: "logbuch: Alkohol getrunken?",
          comparisons: [
            {
              metric: "hrv",
              with: { days: 6, median: 40 },
              without: { days: 13, median: 50 },
              difference: -10,
            },
          ],
        },
      ],
    })
  })

  it("lists the factors with too few days to compare", async () => {
    const { queries, logger } = await setUpQueries({
      days: buildNovemberDays({}),
      notes: journalNotes({
        "2026-11-02": ["alkohol: true", "themen: [Umzug]"],
        "2026-11-05": ["alkohol: true"],
        "2026-11-08": ["alkohol: false", "themen: [Arbeit]"],
      }),
    })

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: "hrv", factor: undefined },
      logger,
    )

    expect(result).toEqual({
      from: "2026-11-01",
      to: "2026-11-20",
      metrics: ["hrv"],
      patterns: [],
      too_little_data: [{ factor: "alkohol", with_days: 2, without_days: 1 }],
    })
  })

  it("compares the default metrics when none is given", async () => {
    const { queries, logger } = await setUpQueries()

    const result = await queries.findPatterns(
      { ...NOVEMBER, metric: undefined, factor: undefined },
      logger,
    )

    expect(result.metrics).toEqual([
      "recovery",
      "hrv",
      "resting_heart_rate",
      "sleep_hours",
      "sleep_performance",
    ])
  })

  it("refuses a range over 730 days", async () => {
    const { queries, logger } = await setUpQueries()

    await expect(
      queries.findPatterns(
        { from: "2024-12-13", to: "2026-12-13", metric: undefined, factor: undefined },
        logger,
      ),
    ).rejects.toThrow(new Error("the range holds 731 days; one call reads at most 730"))
  })
})

describe("listActiveAlerts", () => {
  it("lists the alerts of data at most two days old", async () => {
    const lowDays = [4, 3, 2].map((days) => ({ date: daysAgo(days), recovery: 20 }))
    const { queries, logger } = await setUpQueries({ days: lowDays })
    const firstLowDay = DateTime.now().minus({ days: 4 }).toFormat("dd.MM.")

    expect(queries.listActiveAlerts(logger)).toEqual([
      {
        kind: "low_recovery",
        since: daysAgo(4),
        date: daysAgo(2),
        message: `Erholung 3 Tage in Folge im roten Bereich (seit ${firstLowDay}): 20 %, 20 %, 20 %. Halten die Werte an oder fühlst du dich unwohl, lass das ärztlich abklären.`,
      },
    ])
  })

  it("lists none once the newest data is three days old", async () => {
    const lowDays = [5, 4, 3].map((days) => ({ date: daysAgo(days), recovery: 20 }))
    const { queries, logger } = await setUpQueries({ days: lowDays })

    expect(queries.listActiveAlerts(logger)).toEqual([])
  })
})
