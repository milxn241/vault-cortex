/** Baselines, alerts, group comparisons and goal progress over WHOOP days.
 *  Every comparison is against the member's own values, never a population
 *  norm:
 *  - A baseline is the median of a metric over the 30 days before a date, and
 *    exists only once 14 of those days have a value.
 *  - A group comparison needs 5 days on each side; below that it reports the
 *    day counts and no difference.
 *  - An alert records how values deviate from the baseline. It names no
 *    condition and gives no diagnosis.
 *  Every function takes the days in date order and does no I/O. */

import { DateTime } from "luxon"
import { toIsoDate } from "../../utils/iso-time.js"
import type { HealthDay } from "./health-days.js"

export const HEALTH_METRICS = [
  "recovery",
  "hrv",
  "resting_heart_rate",
  "respiratory_rate",
  "skin_temp",
  "sleep_hours",
  "sleep_performance",
  "strain",
] as const

export type HealthMetric = (typeof HEALTH_METRICS)[number]

const MS_PER_HOUR = 3_600_000
const MINUTES_PER_DAY = 1440
const MINUTES_PER_HOUR = 60

const METRIC_READERS: Readonly<Record<HealthMetric, (day: HealthDay) => number | null>> = {
  recovery: (day) => day.recovery?.score ?? null,
  hrv: (day) => day.recovery?.hrvMs ?? null,
  resting_heart_rate: (day) => day.recovery?.restingHeartRate ?? null,
  respiratory_rate: (day) => day.sleep?.respiratoryRate ?? null,
  skin_temp: (day) => day.recovery?.skinTempCelsius ?? null,
  sleep_hours: (day) => (day.sleep ? day.sleep.asleepMs / MS_PER_HOUR : null),
  sleep_performance: (day) => day.sleep?.performancePercent ?? null,
  strain: (day) => day.strain?.score ?? null,
}

export const readMetric = (day: HealthDay, metric: HealthMetric): number | null => {
  return METRIC_READERS[metric](day)
}

/** Day X holds the night before X, so what happens on a day shows in the
 *  sleep and recovery of the next date, and in the strain of the same date. */
const factorLagDays = (metric: HealthMetric): number => (metric === "strain" ? 0 : 1)

export const roundTo = (value: number, digits: number): number => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** roundTo for a value that may be missing. */
export const roundOrNull = (value: number | null | undefined, digits: number): number | null => {
  return value === null || value === undefined ? null : roundTo(value, digits)
}

export const median = (values: readonly number[]): number | null => {
  const sorted = values.toSorted((a, b) => a - b)
  const upper = sorted.at(Math.floor(sorted.length / 2))

  if (upper === undefined) return null
  if (sorted.length % 2 === 1) return upper

  const lower = sorted.at(sorted.length / 2 - 1) ?? upper
  return (lower + upper) / 2
}

const toUtcDate = (date: string): DateTime => DateTime.fromISO(date, { zone: "utc" })

/** The ISO date `days` calendar days after `date` (before, when negative). */
export const shiftDate = (date: string, days: number): string => {
  return toIsoDate(toUtcDate(date).plus({ days }))
}

/** How many calendar dates run from `from` through `to`; zero or less when
 *  `from` is later. */
export const countDates = (from: string, to: string): number => {
  return Math.round(toUtcDate(to).diff(toUtcDate(from), "days").days) + 1
}

/** The calendar dates from `from` through `to`, in order; none when `from`
 *  is later. */
export const listDates = (from: string, to: string): string[] => {
  const dateCount = Math.max(0, countDates(from, to))
  return Array.from({ length: dateCount }, (_unused, offset) => shiftDate(from, offset))
}

const valuesBetween = (params: {
  days: readonly HealthDay[]
  metric: HealthMetric
  from: string
  to: string
}): number[] => {
  return params.days
    .filter((day) => day.date >= params.from && day.date <= params.to)
    .map((day) => readMetric(day, params.metric))
    .filter((value) => value !== null)
}

// Thirty days hold four weekly rhythms; fourteen values make a median that one
// unusual night cannot move far.
const BASELINE_WINDOW_DAYS = 30
const MIN_BASELINE_VALUES = 14

/** The median of `metric` over the 30 days before `date`, or null with fewer
 *  than 14 values there. */
export const computeBaseline = (params: {
  days: readonly HealthDay[]
  metric: HealthMetric
  date: string
}): number | null => {
  const values = valuesBetween({
    days: params.days,
    metric: params.metric,
    from: shiftDate(params.date, -BASELINE_WINDOW_DAYS),
    to: shiftDate(params.date, -1),
  })

  if (values.length < MIN_BASELINE_VALUES) return null
  return median(values)
}

// ── Alerts ──────────────────────────────────────────────────────

type BodySignalMetric = "resting_heart_rate" | "hrv" | "respiratory_rate" | "skin_temp"

export type BodySignal = Readonly<{ metric: BodySignalMetric; value: number; baseline: number }>

export type HealthAlert =
  | Readonly<{ kind: "body_strain"; since: string; date: string; signals: readonly BodySignal[] }>
  | Readonly<{ kind: "low_recovery"; since: string; date: string; recoveries: readonly number[] }>
  | Readonly<{
      kind: "sleep_deficit"
      since: string
      date: string
      poorNights: number
      nights: number
    }>
  | Readonly<{
      kind: "hrv_decline"
      since: string
      date: string
      recentMedian: number
      baseline: number
    }>

// A resting heart rate 5 bpm above the baseline is outside the usual
// night-to-night spread. It raises an alert only together with a second
// signal, so a single late meal or drink rarely does.
const RESTING_HR_RISE = 5
// The other signals, each against its own baseline: HRV 15 percent lower,
// one more breath a minute, half a degree warmer skin.
const HRV_DROP_RATIO = 0.85
const RESPIRATORY_RATE_RISE = 1
const SKIN_TEMP_RISE = 0.5

// WHOOP's red zone: recovery below 34 percent.
const LOW_RECOVERY_BELOW = 34
const LOW_RECOVERY_RUN_DAYS = 3

// WHOOP rates sleep performance below 70 percent as poor.
const POOR_SLEEP_BELOW = 70
const SLEEP_DEFICIT_WINDOW_DAYS = 4
const SLEEP_DEFICIT_MIN_NIGHTS = 3

// A week of HRV against the month before it; 15 percent lower is beyond the
// usual week-to-week drift.
const HRV_TREND_WINDOW_DAYS = 7
const MIN_HRV_TREND_VALUES = 5
const HRV_TREND_DROP_RATIO = 0.85

// Alerts describe the present: when the newest data is older than this (a
// strap left off, a failed sync), no alert is active.
const MAX_ALERT_DATA_AGE_DAYS = 2

const findDay = (days: readonly HealthDay[], date: string): HealthDay | undefined => {
  return days.find((day) => day.date === date)
}

/** The signal when `metric` on `day` is past its threshold, else null. */
const readBodySignal = (params: {
  days: readonly HealthDay[]
  day: HealthDay
  metric: BodySignalMetric
}): BodySignal | null => {
  const { days, day, metric } = params
  const value = readMetric(day, metric)
  const baseline = computeBaseline({ days, metric, date: day.date })

  if (value === null || baseline === null) return null

  const signal = { metric, value, baseline }

  switch (metric) {
    case "resting_heart_rate":
      return value >= baseline + RESTING_HR_RISE ? signal : null
    case "hrv":
      return value <= baseline * HRV_DROP_RATIO ? signal : null
    case "respiratory_rate":
      return value >= baseline + RESPIRATORY_RATE_RISE ? signal : null
    case "skin_temp":
      return value >= baseline + SKIN_TEMP_RISE ? signal : null
  }
}

/** The body signals of `date`: a raised resting heart rate and at least one
 *  of the others; null when the day does not show both. */
const findBodySignals = (days: readonly HealthDay[], date: string): BodySignal[] | null => {
  const day = findDay(days, date)

  if (!day) return null

  const restingHeartRate = readBodySignal({ days, day, metric: "resting_heart_rate" })

  if (!restingHeartRate) return null

  const otherSignals = (["hrv", "respiratory_rate", "skin_temp"] as const)
    .map((metric) => readBodySignal({ days, day, metric }))
    .filter((signal) => signal !== null)

  if (otherSignals.length === 0) return null
  return [restingHeartRate, ...otherSignals]
}

/** The first date of the run of consecutive dates, ending at `date`, on
 *  which `holdsOn` is true. */
const findRunStart = (date: string, holdsOn: (date: string) => boolean): string => {
  let runStart = date

  // Walks back one date at a time while the condition still holds.
  while (holdsOn(shiftDate(runStart, -1))) {
    runStart = shiftDate(runStart, -1)
  }
  return runStart
}

const findBodyStrainAlert = (days: readonly HealthDay[], date: string): HealthAlert | null => {
  const signals = findBodySignals(days, date)

  if (!signals) return null

  const since = findRunStart(date, (runDate) => findBodySignals(days, runDate) !== null)
  return { kind: "body_strain", since, date, signals }
}

const findLowRecoveryAlert = (days: readonly HealthDay[], date: string): HealthAlert | null => {
  const isLowOn = (runDate: string): boolean => {
    const recovery = findDay(days, runDate)?.recovery?.score
    return recovery !== undefined && recovery < LOW_RECOVERY_BELOW
  }

  if (!isLowOn(date)) return null

  const since = findRunStart(date, isLowOn)
  const runDates = listDates(since, date)

  if (runDates.length < LOW_RECOVERY_RUN_DAYS) return null

  const recoveries = runDates
    .map((runDate) => findDay(days, runDate)?.recovery?.score)
    .filter((recovery) => recovery !== undefined)
  return { kind: "low_recovery", since, date, recoveries }
}

const findSleepDeficitAlert = (days: readonly HealthDay[], date: string): HealthAlert | null => {
  const windowDates = listDates(shiftDate(date, 1 - SLEEP_DEFICIT_WINDOW_DAYS), date)
  const poorDates = windowDates.filter((windowDate) => {
    const performance = findDay(days, windowDate)?.sleep?.performancePercent ?? null
    return performance !== null && performance < POOR_SLEEP_BELOW
  })
  const [since] = poorDates

  if (!since || poorDates.length < SLEEP_DEFICIT_MIN_NIGHTS) return null
  return {
    kind: "sleep_deficit",
    since,
    date,
    poorNights: poorDates.length,
    nights: windowDates.length,
  }
}

const findHrvDeclineAlert = (days: readonly HealthDay[], date: string): HealthAlert | null => {
  const since = shiftDate(date, 1 - HRV_TREND_WINDOW_DAYS)
  const recentValues = valuesBetween({ days, metric: "hrv", from: since, to: date })
  const recentMedian = median(recentValues)
  const baseline = computeBaseline({ days, metric: "hrv", date: since })

  if (recentMedian === null || baseline === null) return null
  if (recentValues.length < MIN_HRV_TREND_VALUES) return null
  if (recentMedian > baseline * HRV_TREND_DROP_RATIO) return null
  return { kind: "hrv_decline", since, date, recentMedian, baseline }
}

/** The alerts that hold on `date`, judged on the days up to it. */
export const findAlertsOn = (days: readonly HealthDay[], date: string): HealthAlert[] => {
  const daysUpToDate = days.filter((day) => day.date <= date)

  return [
    findBodyStrainAlert(daysUpToDate, date),
    findLowRecoveryAlert(daysUpToDate, date),
    findSleepDeficitAlert(daysUpToDate, date),
    findHrvDeclineAlert(daysUpToDate, date),
  ].filter((alert) => alert !== null)
}

/** The alerts on the newest day, or none when that day is more than two days
 *  before `today`. */
export const findActiveAlerts = (days: readonly HealthDay[], today: string): HealthAlert[] => {
  const newestDate = days.at(-1)?.date

  if (!newestDate || newestDate < shiftDate(today, -MAX_ALERT_DATA_AGE_DAYS)) return []
  return findAlertsOn(days, newestDate)
}

// ── Group comparisons ───────────────────────────────────────────

// Below five days on either side, one unusual day can decide the difference.
const MIN_GROUP_DAYS = 5

/** The thresholds a caller's text may state. */
export const ANALYSIS_LIMITS = {
  baselineWindowDays: BASELINE_WINDOW_DAYS,
  minBaselineValues: MIN_BASELINE_VALUES,
  maxAlertDataAgeDays: MAX_ALERT_DATA_AGE_DAYS,
  minGroupDays: MIN_GROUP_DAYS,
} as const

type GroupSummary = Readonly<{ days: number; median: number | null }>

export type GroupComparison = Readonly<{
  metric: HealthMetric
  withFactor: GroupSummary
  withoutFactor: GroupSummary
  /** Median with the factor minus median without; null below five days on
   *  either side. */
  difference: number | null
}>

const summarizeGroup = (values: readonly number[]): GroupSummary => ({
  days: values.length,
  median: median(values),
})

/** Compares `metric` after the days a factor held with the metric after the
 *  days it did not. `factorOn` says whether the factor held on a date, or
 *  null when that is unknown; such dates count on neither side. */
export const compareGroups = (params: {
  days: readonly HealthDay[]
  metric: HealthMetric
  factorOn: (date: string) => boolean | null
}): GroupComparison => {
  const { days, metric, factorOn } = params
  const lagDays = factorLagDays(metric)
  const withValues: number[] = []
  const withoutValues: number[] = []

  for (const day of days) {
    const value = readMetric(day, metric)
    const factorHeld = factorOn(shiftDate(day.date, -lagDays))

    if (value === null || factorHeld === null) continue
    if (factorHeld) withValues.push(value)
    else withoutValues.push(value)
  }

  const withFactor = summarizeGroup(withValues)
  const withoutFactor = summarizeGroup(withoutValues)
  const hasEnoughDays =
    withValues.length >= MIN_GROUP_DAYS && withoutValues.length >= MIN_GROUP_DAYS
  const difference =
    hasEnoughDays && withFactor.median !== null && withoutFactor.median !== null
      ? withFactor.median - withoutFactor.median
      : null

  return { metric, withFactor, withoutFactor, difference }
}

// ── Goals ───────────────────────────────────────────────────────

export type HealthGoals = Readonly<{
  sleepHours: number | null
  /** `HH:mm`, local time. */
  bedtime: string | null
  workoutsPerWeek: number | null
}>

export type GoalProgress = Readonly<{
  /** The seven dates ending at the newest day. */
  from: string
  to: string
  sleepHours: Readonly<{
    goal: number
    nights: number
    nightsReached: number
    median: number | null
  }> | null
  bedtime: Readonly<{
    goal: string
    nights: number
    nightsReached: number
    median: string | null
  }> | null
  workouts: Readonly<{ goal: number; thisWeek: number; lastSevenDays: number }> | null
}>

const GOAL_WINDOW_DAYS = 7

// Bedtimes are compared as minutes after noon, so 01:30 counts as later than
// 23:30 instead of earlier.
const NOON_MINUTES = 720

const toMinutesAfterNoon = (hour: number, minute: number): number => {
  const minutes = hour * MINUTES_PER_HOUR + minute - NOON_MINUTES
  return minutes < 0 ? minutes + MINUTES_PER_DAY : minutes
}

/** Minutes after noon of a `HH:mm` text, or null when it is not one. */
const clockTimeToMinutesAfterNoon = (clockTime: string): number | null => {
  const parsed = DateTime.fromFormat(clockTime, "H:mm")

  if (!parsed.isValid) return null
  return toMinutesAfterNoon(parsed.hour, parsed.minute)
}

const sleepStartMinutesAfterNoon = (day: HealthDay): number | null => {
  if (!day.sleep) return null

  const start = DateTime.fromISO(day.sleep.start, { setZone: true })
  return toMinutesAfterNoon(start.hour, start.minute)
}

const minutesAfterNoonToClockTime = (minutesAfterNoon: number): string => {
  const minutesOfDay = Math.round(minutesAfterNoon + NOON_MINUTES) % MINUTES_PER_DAY
  const hours = String(Math.floor(minutesOfDay / MINUTES_PER_HOUR)).padStart(2, "0")
  const minutes = String(minutesOfDay % MINUTES_PER_HOUR).padStart(2, "0")
  return `${hours}:${minutes}`
}

export type BedtimeSummary = Readonly<{
  nights: number
  /** `HH:mm`, local time. */
  median: string
  earliest: string
  latest: string
}>

/** When the main sleep of `days` started: the median, the earliest and the
 *  latest, with 01:30 later than 23:30. Null when no day has a sleep. */
export const summarizeBedtimes = (days: readonly HealthDay[]): BedtimeSummary | null => {
  const starts = days.map(sleepStartMinutesAfterNoon).filter((value) => value !== null)
  const medianStart = median(starts)

  if (medianStart === null) return null
  return {
    nights: starts.length,
    median: minutesAfterNoonToClockTime(medianStart),
    earliest: minutesAfterNoonToClockTime(Math.min(...starts)),
    latest: minutesAfterNoonToClockTime(Math.max(...starts)),
  }
}

const findSleepHoursProgress = (
  windowDays: readonly HealthDay[],
  goal: number,
): GoalProgress["sleepHours"] => {
  const hours = windowDays
    .map((day) => readMetric(day, "sleep_hours"))
    .filter((value) => value !== null)

  return {
    goal,
    nights: hours.length,
    nightsReached: hours.filter((value) => value >= goal).length,
    median: median(hours),
  }
}

const findBedtimeProgress = (
  windowDays: readonly HealthDay[],
  goal: string,
): GoalProgress["bedtime"] => {
  const goalMinutes = clockTimeToMinutesAfterNoon(goal)

  if (goalMinutes === null) return null

  const starts = windowDays.map(sleepStartMinutesAfterNoon).filter((value) => value !== null)
  const medianStart = median(starts)

  return {
    goal,
    nights: starts.length,
    nightsReached: starts.filter((start) => start <= goalMinutes).length,
    median: medianStart === null ? null : minutesAfterNoonToClockTime(medianStart),
  }
}

export const countWorkouts = (days: readonly HealthDay[]): number => {
  return days.map((day) => day.workouts.length).reduce((total, count) => total + count, 0)
}

/** Progress toward the sleep and bedtime goals over the nights of
 *  `windowDays`; null for a goal that is not set. */
export const findNightGoalProgress = (
  windowDays: readonly HealthDay[],
  goals: HealthGoals,
): Pick<GoalProgress, "sleepHours" | "bedtime"> => ({
  sleepHours:
    goals.sleepHours === null ? null : findSleepHoursProgress(windowDays, goals.sleepHours),
  bedtime: goals.bedtime === null ? null : findBedtimeProgress(windowDays, goals.bedtime),
})

/** Progress toward each set goal over the seven dates ending at the newest
 *  day; workouts also count over the newest day's ISO week. */
export const findGoalProgress = (
  days: readonly HealthDay[],
  goals: HealthGoals,
): GoalProgress | null => {
  const newestDate = days.at(-1)?.date

  if (!newestDate) return null

  const from = shiftDate(newestDate, 1 - GOAL_WINDOW_DAYS)
  const windowDays = days.filter((day) => day.date >= from)
  const weekStart = toIsoDate(toUtcDate(newestDate).startOf("week"))
  const weekDays = days.filter((day) => day.date >= weekStart)

  return {
    from,
    to: newestDate,
    ...findNightGoalProgress(windowDays, goals),
    workouts:
      goals.workoutsPerWeek === null
        ? null
        : {
            goal: goals.workoutsPerWeek,
            thisWeek: countWorkouts(weekDays),
            lastSevenDays: countWorkouts(windowDays),
          },
  }
}
