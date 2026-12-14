import { describe, expect, it } from "vitest"
import { summarizeWeek, toIsoWeek } from "../health-weeks.js"
import { buildHealthDay, buildSteadyDays } from "./helpers/health-day-fixtures.js"

/** Thirty steady days, 2026-11-01 through 2026-11-30, so the week from
 *  Monday 2026-12-07 has a full baseline: recovery 60, HRV 50, resting heart
 *  rate 55, skin 33.5 °C, breathing 14, sleep 7.5 hours at 85 percent,
 *  strain 10. */
const NOVEMBER = buildSteadyDays("2026-11-01", 30)

/** Monday 2026-12-07 through Sunday 2026-12-13. */
const WEEK_50 = { label: "2026-W50", start: "2026-12-07", end: "2026-12-13" }

describe("toIsoWeek", () => {
  it("names a date's ISO week with its Monday and Sunday", () => {
    expect(toIsoWeek("2026-12-10")).toEqual(WEEK_50)
  })

  it("puts a Sunday in the week it ends", () => {
    expect(toIsoWeek("2026-12-13")).toEqual(WEEK_50)
  })

  it("counts the first days of January to the last week of the year before", () => {
    expect(toIsoWeek("2027-01-03")).toEqual({
      label: "2026-W53",
      start: "2026-12-28",
      end: "2027-01-03",
    })
  })
})

describe("summarizeWeek", () => {
  it("is null for a week without data", () => {
    expect(summarizeWeek({ days: NOVEMBER, week: WEEK_50, goals: null })).toBeNull()
  })

  it("takes each metric's median over the week against the 30 days before its Monday", () => {
    const weekDays = [
      buildHealthDay({ date: "2026-12-07", recovery: 30 }),
      buildHealthDay({ date: "2026-12-08", recovery: 70 }),
      buildHealthDay({ date: "2026-12-09", recovery: 80 }),
    ]

    const summary = summarizeWeek({ days: [...NOVEMBER, ...weekDays], week: WEEK_50, goals: null })

    expect(summary?.metrics).toEqual([
      { metric: "recovery", median: 70, baseline: 60 },
      { metric: "hrv", median: 50, baseline: 50 },
      { metric: "resting_heart_rate", median: 55, baseline: 55 },
      { metric: "respiratory_rate", median: null, baseline: 14 },
      { metric: "skin_temp", median: 33.5, baseline: 33.5 },
      { metric: "sleep_hours", median: null, baseline: 7.5 },
      { metric: "sleep_performance", median: null, baseline: 85 },
      { metric: "strain", median: null, baseline: 10 },
    ])
    expect(summary?.days.map((day) => day.date)).toEqual(["2026-12-07", "2026-12-08", "2026-12-09"])
  })

  it("reaches the newest day while the week runs", () => {
    const days = [...NOVEMBER, buildHealthDay({ date: "2026-12-09", recovery: 70 })]

    expect(summarizeWeek({ days, week: WEEK_50, goals: null })?.through).toBe("2026-12-09")
  })

  it("reaches the Sunday once a later day has data", () => {
    const days = [
      ...NOVEMBER,
      buildHealthDay({ date: "2026-12-09", recovery: 70 }),
      buildHealthDay({ date: "2026-12-15", recovery: 70 }),
    ]

    expect(summarizeWeek({ days, week: WEEK_50, goals: null })?.through).toBe("2026-12-13")
  })

  it("lists each kind of alert once, as of the last day it held on, with its day count", () => {
    const weekDays = [
      buildHealthDay({ date: "2026-12-07", recovery: 20 }),
      buildHealthDay({ date: "2026-12-08", recovery: 20 }),
      buildHealthDay({ date: "2026-12-09", recovery: 20 }),
      buildHealthDay({ date: "2026-12-10", recovery: 25 }),
      buildHealthDay({ date: "2026-12-11", recovery: 70 }),
    ]

    const summary = summarizeWeek({ days: [...NOVEMBER, ...weekDays], week: WEEK_50, goals: null })

    expect(summary?.alerts).toEqual([
      {
        alert: {
          kind: "low_recovery",
          since: "2026-12-07",
          date: "2026-12-10",
          recoveries: [20, 20, 20, 25],
        },
        heldOnDays: 2,
      },
    ])
  })

  it("measures the goals over the week's nights and workouts", () => {
    const weekDays = [
      buildHealthDay({ date: "2026-12-07", sleepHours: 8.5, bedtime: "22:30", workouts: 1 }),
      buildHealthDay({ date: "2026-12-08", sleepHours: 7, bedtime: "00:30" }),
      buildHealthDay({ date: "2026-12-09", sleepHours: 9, bedtime: "23:00", workouts: 2 }),
    ]
    // A day of the week before, which no week goal counts.
    const dayBefore = buildHealthDay({ date: "2026-12-06", sleepHours: 9, workouts: 1 })

    const summary = summarizeWeek({
      days: [dayBefore, ...weekDays],
      week: WEEK_50,
      goals: { sleepHours: 8, bedtime: "23:00", workoutsPerWeek: 4 },
    })

    expect({
      goals: summary?.goals,
      bedtimes: summary?.bedtimes,
      workouts: summary?.workouts,
    }).toEqual({
      goals: {
        sleepHours: { goal: 8, nights: 3, nightsReached: 2, median: 8.5 },
        bedtime: { goal: "23:00", nights: 3, nightsReached: 2, median: "23:00" },
        workouts: { goal: 4, count: 3 },
      },
      bedtimes: { nights: 3, median: "23:00", earliest: "22:30", latest: "00:30" },
      workouts: 3,
    })
  })

  it("has no goal progress without goals", () => {
    const days = [buildHealthDay({ date: "2026-12-07", sleepHours: 8 })]

    expect(summarizeWeek({ days, week: WEEK_50, goals: null })?.goals).toBeNull()
  })
})
