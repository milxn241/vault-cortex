/** Sums WHOOP days up by ISO week, Monday to Sunday, for the weekly report:
 *  - each metric's median over the week's days, against the baseline before
 *    the week: the median of the 30 days before its Monday;
 *  - when the owner fell asleep, how many workouts there were, and the
 *    alerts that held on a day of the week;
 *  - progress toward the owner's goals over the week's nights.
 *  Every function takes the days in date order and does no I/O. */

import { DateTime } from "luxon"
import { toIsoDate } from "../../utils/iso-time.js"
import {
  computeBaseline,
  countWorkouts,
  findAlertsOn,
  findNightGoalProgress,
  HEALTH_METRICS,
  median,
  readMetric,
  summarizeBedtimes,
} from "./health-analysis.js"
import type {
  BedtimeSummary,
  GoalProgress,
  HealthAlert,
  HealthGoals,
  HealthMetric,
} from "./health-analysis.js"
import type { HealthDay } from "./health-days.js"

export type IsoWeek = Readonly<{
  /** `2026-W50`: the ISO week-numbering year and the week number. */
  label: string
  /** The Monday. */
  start: string
  /** The Sunday. */
  end: string
}>

export type WeekMetric = Readonly<{
  metric: HealthMetric
  /** The median over the week's days; null when none has the value. */
  median: number | null
  /** The median of the 30 days before the Monday; null below 14 values. */
  baseline: number | null
}>

/** One kind of alert in the week: the alert of the last day it held on. */
export type WeekAlert = Readonly<{ alert: HealthAlert; heldOnDays: number }>

export type WeekGoalProgress = Pick<GoalProgress, "sleepHours" | "bedtime"> &
  Readonly<{ workouts: Readonly<{ goal: number; count: number }> | null }>

export type WeekSummary = Readonly<{
  week: IsoWeek
  /** The last date the summary covers: the Sunday, or the newest day while
   *  the week runs. */
  through: string
  /** The week's days with WHOOP data, in date order. */
  days: readonly HealthDay[]
  metrics: readonly WeekMetric[]
  bedtimes: BedtimeSummary | null
  workouts: number
  alerts: readonly WeekAlert[]
  goals: WeekGoalProgress | null
}>

/** The ISO week, Monday to Sunday, that `date` falls in. */
export const toIsoWeek = (date: string): IsoWeek => {
  const monday = DateTime.fromISO(date, { zone: "utc" }).startOf("week")

  return {
    label: monday.toFormat("kkkk-'W'WW"),
    start: toIsoDate(monday),
    end: toIsoDate(monday.plus({ days: 6 })),
  }
}

const summarizeMetric = (params: {
  days: readonly HealthDay[]
  weekDays: readonly HealthDay[]
  week: IsoWeek
  metric: HealthMetric
}): WeekMetric => {
  const { metric } = params
  const weekValues = params.weekDays
    .map((day) => readMetric(day, metric))
    .filter((value) => value !== null)

  return {
    metric,
    median: median(weekValues),
    baseline: computeBaseline({ days: params.days, metric, date: params.week.start }),
  }
}

/** Each kind of alert that held on a day of the week, with the number of
 *  those days. A kind counts once: the start of a sleep-deficit or HRV alert
 *  moves along with its window, so the same stretch would repeat. */
const findWeekAlerts = (
  days: readonly HealthDay[],
  weekDays: readonly HealthDay[],
): WeekAlert[] => {
  const weekAlertsByKind = new Map<HealthAlert["kind"], WeekAlert>()

  // Day by day in date order, so each kind ends with its latest alert.
  for (const day of weekDays) {
    for (const alert of findAlertsOn(days, day.date)) {
      const heldOnDays = (weekAlertsByKind.get(alert.kind)?.heldOnDays ?? 0) + 1
      weekAlertsByKind.set(alert.kind, { alert, heldOnDays })
    }
  }
  return [...weekAlertsByKind.values()]
}

const findWeekGoalProgress = (
  weekDays: readonly HealthDay[],
  goals: HealthGoals,
): WeekGoalProgress => ({
  ...findNightGoalProgress(weekDays, goals),
  workouts:
    goals.workoutsPerWeek === null
      ? null
      : { goal: goals.workoutsPerWeek, count: countWorkouts(weekDays) },
})

/** The summary of `week` over `days`, or null when none of its days has
 *  data. */
export const summarizeWeek = (params: {
  days: readonly HealthDay[]
  week: IsoWeek
  goals: HealthGoals | null
}): WeekSummary | null => {
  const { days, week, goals } = params
  const weekDays = days.filter((day) => day.date >= week.start && day.date <= week.end)
  const newestDate = days.at(-1)?.date

  if (weekDays.length === 0 || !newestDate) return null

  return {
    week,
    through: newestDate < week.end ? newestDate : week.end,
    days: weekDays,
    metrics: HEALTH_METRICS.map((metric) => summarizeMetric({ days, weekDays, week, metric })),
    bedtimes: summarizeBedtimes(weekDays),
    workouts: countWorkouts(weekDays),
    alerts: findWeekAlerts(days, weekDays),
    goals: goals ? findWeekGoalProgress(weekDays, goals) : null,
  }
}
