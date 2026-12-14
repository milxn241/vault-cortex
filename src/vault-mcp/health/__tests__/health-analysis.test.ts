import { describe, expect, it } from "vitest"
import {
  compareGroups,
  computeBaseline,
  countDates,
  findActiveAlerts,
  findAlertsOn,
  findGoalProgress,
  listDates,
  median,
  readMetric,
  summarizeBedtimes,
} from "../health-analysis.js"
import type { HealthDay } from "../health-days.js"
import { buildHealthDay, buildSteadyDays } from "./helpers/health-day-fixtures.js"

/** Thirty steady days, 2026-11-01 through 2026-11-30, so every date in
 *  December has a full baseline: resting heart rate 55, HRV 50, recovery 60,
 *  sleep performance 85. */
const NOVEMBER = buildSteadyDays("2026-11-01", 30)

describe("median", () => {
  it("takes the middle value of an odd count", () => {
    expect(median([7, 1, 5])).toBe(5)
  })

  it("takes the mean of the two middle values of an even count", () => {
    expect(median([4, 1, 9, 6])).toBe(5)
  })

  it("is null for no values", () => {
    expect(median([])).toBeNull()
  })
})

describe("listDates", () => {
  it("lists every date from the first through the last, across a month end", () => {
    expect(listDates("2026-11-29", "2026-12-02")).toEqual([
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
    ])
    expect(countDates("2026-11-29", "2026-12-02")).toBe(4)
  })

  it("lists nothing when the first date is later", () => {
    expect(listDates("2026-12-02", "2026-12-01")).toEqual([])
  })
})

describe("readMetric", () => {
  it("reads sleep hours from the time asleep", () => {
    const day = buildHealthDay({ date: "2026-12-01", sleepHours: 6.5 })

    expect(readMetric(day, "sleep_hours")).toBe(6.5)
  })

  it("is null for a metric the day lacks", () => {
    const day = buildHealthDay({ date: "2026-12-01", strain: 8 })

    expect(readMetric(day, "hrv")).toBeNull()
    expect(readMetric(day, "strain")).toBe(8)
  })
})

describe("computeBaseline", () => {
  it("takes the median of the 30 days before the date", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", hrvMs: 10 }),
      buildHealthDay({ date: "2026-12-02", hrvMs: 10 }),
    ]

    expect(computeBaseline({ days, metric: "hrv", date: "2026-12-01" })).toBe(50)
  })

  it("leaves out the date itself and the days before the window", () => {
    const days = [
      buildHealthDay({ date: "2026-10-31", hrvMs: 90 }),
      ...buildSteadyDays("2026-11-17", 14),
      buildHealthDay({ date: "2026-12-01", hrvMs: 90 }),
    ]

    expect(computeBaseline({ days, metric: "hrv", date: "2026-12-01" })).toBe(50)
  })

  it("is null with 13 values in the window", () => {
    const days = buildSteadyDays("2026-11-18", 13)

    expect(computeBaseline({ days, metric: "hrv", date: "2026-12-01" })).toBeNull()
  })

  it("exists from 14 values on", () => {
    const days = buildSteadyDays("2026-11-17", 14)

    expect(computeBaseline({ days, metric: "hrv", date: "2026-12-01" })).toBe(50)
  })
})

describe("findAlertsOn body strain", () => {
  it("raises an alert for a raised resting heart rate together with a low HRV", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", restingHeartRate: 60, hrvMs: 42.5 }),
    ]

    expect(findAlertsOn(days, "2026-12-01")).toEqual([
      {
        kind: "body_strain",
        since: "2026-12-01",
        date: "2026-12-01",
        signals: [
          { metric: "resting_heart_rate", value: 60, baseline: 55 },
          { metric: "hrv", value: 42.5, baseline: 50 },
        ],
      },
    ])
  })

  it("counts a raised respiratory rate and skin temperature as second signals", () => {
    const days = [
      ...buildSteadyDays("2026-11-01", 30).map((day) =>
        buildHealthDay({ date: day.date, respiratoryRate: 14, skinTempCelsius: 33.5 }),
      ),
      buildHealthDay({
        date: "2026-12-01",
        restingHeartRate: 61,
        respiratoryRate: 15,
        skinTempCelsius: 34,
      }),
    ]

    expect(findAlertsOn(days, "2026-12-01")).toEqual([
      {
        kind: "body_strain",
        since: "2026-12-01",
        date: "2026-12-01",
        signals: [
          { metric: "resting_heart_rate", value: 61, baseline: 55 },
          { metric: "respiratory_rate", value: 15, baseline: 14 },
          { metric: "skin_temp", value: 34, baseline: 33.5 },
        ],
      },
    ])
  })

  it("raises no alert for a raised resting heart rate alone", () => {
    const days = [...NOVEMBER, buildHealthDay({ date: "2026-12-01", restingHeartRate: 64 })]

    expect(findAlertsOn(days, "2026-12-01")).toEqual([])
  })

  it("raises no alert just under the thresholds", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", restingHeartRate: 59.9, hrvMs: 40 }),
    ]

    expect(findAlertsOn(days, "2026-12-01")).toEqual([])
  })

  it("dates the alert from the first day of a run", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", restingHeartRate: 62, hrvMs: 40 }),
      buildHealthDay({ date: "2026-12-02", restingHeartRate: 62, hrvMs: 40 }),
    ]

    expect(findAlertsOn(days, "2026-12-02").map((alert) => [alert.kind, alert.since])).toEqual([
      ["body_strain", "2026-12-01"],
    ])
  })
})

describe("findAlertsOn low recovery", () => {
  it("raises an alert after three days in a row below 34 percent", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", recovery: 30 }),
      buildHealthDay({ date: "2026-12-02", recovery: 25 }),
      buildHealthDay({ date: "2026-12-03", recovery: 33 }),
    ]

    expect(findAlertsOn(days, "2026-12-03")).toEqual([
      { kind: "low_recovery", since: "2026-12-01", date: "2026-12-03", recoveries: [30, 25, 33] },
    ])
  })

  it("raises no alert after two days", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", recovery: 60 }),
      buildHealthDay({ date: "2026-12-02", recovery: 25 }),
      buildHealthDay({ date: "2026-12-03", recovery: 33 }),
    ]

    expect(findAlertsOn(days, "2026-12-03")).toEqual([])
  })

  it("raises no alert when a day without data breaks the run", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", recovery: 30 }),
      buildHealthDay({ date: "2026-12-03", recovery: 25 }),
      buildHealthDay({ date: "2026-12-04", recovery: 33 }),
    ]

    expect(findAlertsOn(days, "2026-12-04")).toEqual([])
  })
})

describe("findAlertsOn sleep deficit", () => {
  it("raises an alert for three poor nights out of four", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", sleepPerformance: 60 }),
      buildHealthDay({ date: "2026-12-02", sleepPerformance: 90 }),
      buildHealthDay({ date: "2026-12-03", sleepPerformance: 65 }),
      buildHealthDay({ date: "2026-12-04", sleepPerformance: 69 }),
    ]

    expect(findAlertsOn(days, "2026-12-04")).toEqual([
      { kind: "sleep_deficit", since: "2026-12-01", date: "2026-12-04", poorNights: 3, nights: 4 },
    ])
  })

  it("raises no alert for two poor nights out of four", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-01", sleepPerformance: 60 }),
      buildHealthDay({ date: "2026-12-02", sleepPerformance: 90 }),
      buildHealthDay({ date: "2026-12-03", sleepPerformance: 70 }),
      buildHealthDay({ date: "2026-12-04", sleepPerformance: 50 }),
    ]

    expect(findAlertsOn(days, "2026-12-04")).toEqual([])
  })
})

describe("findAlertsOn HRV decline", () => {
  const lowWeek = (count: number): HealthDay[] => {
    return buildSteadyDays("2026-12-01", 7)
      .slice(7 - count)
      .map((day) => buildHealthDay({ date: day.date, hrvMs: 42 }))
  }

  it("raises an alert when the week's median HRV is 15 percent under the month before", () => {
    const days = [...NOVEMBER, ...lowWeek(7)]

    expect(findAlertsOn(days, "2026-12-07")).toEqual([
      {
        kind: "hrv_decline",
        since: "2026-12-01",
        date: "2026-12-07",
        recentMedian: 42,
        baseline: 50,
      },
    ])
  })

  it("raises no alert with four HRV values in the week", () => {
    const days = [...NOVEMBER, ...lowWeek(4)]

    expect(findAlertsOn(days, "2026-12-07")).toEqual([])
  })
})

describe("findActiveAlerts", () => {
  const poorWeek = [
    ...NOVEMBER,
    buildHealthDay({ date: "2026-12-01", sleepPerformance: 60 }),
    buildHealthDay({ date: "2026-12-02", sleepPerformance: 60 }),
    buildHealthDay({ date: "2026-12-03", sleepPerformance: 60 }),
  ]

  it("returns the newest day's alerts while its data is at most two days old", () => {
    expect(findActiveAlerts(poorWeek, "2026-12-05").map((alert) => alert.kind)).toEqual([
      "sleep_deficit",
    ])
  })

  it("returns none once the newest data is older", () => {
    expect(findActiveAlerts(poorWeek, "2026-12-06")).toEqual([])
  })

  it("returns none without days", () => {
    expect(findActiveAlerts([], "2026-12-06")).toEqual([])
  })
})

describe("compareGroups", () => {
  /** HRV on 2026-12-02 through 2026-12-13: 40 on the first `lowDays` dates,
   *  50 after them. */
  const buildHrvDays = (lowDays: number): HealthDay[] => {
    return buildSteadyDays("2026-12-02", 12).map((day, index) =>
      buildHealthDay({ date: day.date, hrvMs: index < lowDays ? 40 : 50 }),
    )
  }

  it("compares the metric on the date after the factor's days with the other dates", () => {
    const factorDates = new Set([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-05",
      "2026-12-06",
    ])

    const comparison = compareGroups({
      days: buildHrvDays(6),
      metric: "hrv",
      factorOn: (date) => factorDates.has(date),
    })

    expect(comparison).toEqual({
      metric: "hrv",
      withFactor: { days: 6, median: 40 },
      withoutFactor: { days: 6, median: 50 },
      difference: -10,
    })
  })

  it("compares strain on the factor's own date", () => {
    const days = buildSteadyDays("2026-12-01", 10).map((day, index) =>
      buildHealthDay({ date: day.date, strain: index < 5 ? 14 : 8 }),
    )
    const factorDates = new Set(days.slice(0, 5).map((day) => day.date))

    const comparison = compareGroups({
      days,
      metric: "strain",
      factorOn: (date) => factorDates.has(date),
    })

    expect(comparison.difference).toBe(6)
  })

  it("reports the day counts but no difference below five days on a side", () => {
    const factorDates = new Set(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"])

    const comparison = compareGroups({
      days: buildHrvDays(4),
      metric: "hrv",
      factorOn: (date) => factorDates.has(date),
    })

    expect(comparison).toEqual({
      metric: "hrv",
      withFactor: { days: 4, median: 40 },
      withoutFactor: { days: 8, median: 50 },
      difference: null,
    })
  })

  it("counts a date whose factor is unknown on neither side", () => {
    const comparison = compareGroups({
      days: buildHrvDays(6),
      metric: "hrv",
      factorOn: (date) => (date < "2026-12-04" ? true : null),
    })

    expect(comparison.withFactor.days).toBe(3)
    expect(comparison.withoutFactor.days).toBe(0)
  })
})

describe("findGoalProgress", () => {
  /** 2026-12-03 (Thursday) through 2026-12-09 (Wednesday); the newest day's
   *  ISO week starts on Monday 2026-12-07. */
  const WEEK: HealthDay[] = [
    buildHealthDay({ date: "2026-12-03", sleepHours: 6, bedtime: "23:00" }),
    buildHealthDay({ date: "2026-12-04", sleepHours: 7.5, bedtime: "00:15", workouts: 1 }),
    buildHealthDay({ date: "2026-12-05", sleepHours: 8, bedtime: "23:30" }),
    buildHealthDay({ date: "2026-12-06", sleepHours: 7, bedtime: "01:00" }),
    buildHealthDay({ date: "2026-12-07", sleepHours: 6.5, bedtime: "22:45", workouts: 1 }),
    buildHealthDay({ date: "2026-12-08", sleepHours: 8, bedtime: "23:20" }),
    buildHealthDay({ date: "2026-12-09", sleepHours: 7.2, bedtime: "00:40", workouts: 1 }),
  ]

  it("measures each goal over the seven dates ending at the newest day", () => {
    const progress = findGoalProgress(WEEK, {
      sleepHours: 7.5,
      bedtime: "23:30",
      workoutsPerWeek: 3,
    })

    expect(progress).toEqual({
      from: "2026-12-03",
      to: "2026-12-09",
      sleepHours: { goal: 7.5, nights: 7, nightsReached: 3, median: 7.2 },
      bedtime: { goal: "23:30", nights: 7, nightsReached: 4, median: "23:30" },
      workouts: { goal: 3, thisWeek: 2, lastSevenDays: 3 },
    })
  })

  it("leaves out the goals that are not set", () => {
    const progress = findGoalProgress(WEEK, {
      sleepHours: null,
      bedtime: null,
      workoutsPerWeek: 2,
    })

    expect(progress).toEqual({
      from: "2026-12-03",
      to: "2026-12-09",
      sleepHours: null,
      bedtime: null,
      workouts: { goal: 2, thisWeek: 2, lastSevenDays: 3 },
    })
  })

  it("is null without days", () => {
    expect(findGoalProgress([], { sleepHours: 8, bedtime: null, workoutsPerWeek: null })).toBeNull()
  })
})

describe("summarizeBedtimes", () => {
  it("takes the median, earliest and latest start, with a start after midnight as later", () => {
    const days = [
      buildHealthDay({ date: "2026-12-07", bedtime: "23:30" }),
      buildHealthDay({ date: "2026-12-08", bedtime: "01:15" }),
      buildHealthDay({ date: "2026-12-09", bedtime: "22:45" }),
    ]

    expect(summarizeBedtimes(days)).toEqual({
      nights: 3,
      median: "23:30",
      earliest: "22:45",
      latest: "01:15",
    })
  })

  it("counts only the days with a sleep", () => {
    const days = [
      buildHealthDay({ date: "2026-12-07", bedtime: "23:00" }),
      buildHealthDay({ date: "2026-12-08", recovery: 70 }),
    ]

    expect(summarizeBedtimes(days)).toEqual({
      nights: 1,
      median: "23:00",
      earliest: "23:00",
      latest: "23:00",
    })
  })

  it("is null when no day has a sleep", () => {
    expect(summarizeBedtimes([buildHealthDay({ date: "2026-12-07", recovery: 70 })])).toBeNull()
  })
})
