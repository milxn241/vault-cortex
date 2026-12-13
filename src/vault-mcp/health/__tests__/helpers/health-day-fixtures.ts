/** HealthDay values for analysis tests. A day carries recovery when any
 *  recovery value is given, and sleep when any sleep value is given; every
 *  other value takes a steady default, so a test states only what it varies. */

import { DateTime } from "luxon"
import type { HealthDay, WorkoutSummary } from "../../health-days.js"

const MS_PER_HOUR = 3_600_000

const STEADY = {
  recovery: 60,
  restingHeartRate: 55,
  hrvMs: 50,
  skinTempCelsius: 33.5,
  respiratoryRate: 14,
  sleepHours: 7.5,
  sleepPerformance: 85,
  strain: 10,
} as const

export type HealthDayValues = {
  date: string
  recovery?: number
  restingHeartRate?: number
  hrvMs?: number
  skinTempCelsius?: number
  respiratoryRate?: number
  sleepHours?: number
  sleepPerformance?: number
  /** Local `HH:mm` the main sleep started, the evening before or after midnight. */
  bedtime?: string
  strain?: number
  workouts?: number
}

const dayBefore = (date: string): string => {
  return DateTime.fromISO(date, { zone: "utc" }).minus({ days: 1 }).toISODate() ?? date
}

/** The local ISO start of a sleep at `bedtime`: on the evening before `date`
 *  from noon on, else after midnight on `date`. */
const toSleepStart = (date: string, bedtime: string): string => {
  const isEvening = Number(bedtime.slice(0, 2)) >= 12
  const startDate = isEvening ? dayBefore(date) : date
  return `${startDate}T${bedtime}:00.000+01:00`
}

const buildWorkouts = (date: string, count: number): WorkoutSummary[] => {
  return Array.from({ length: count }, () => ({
    sport: "running",
    start: `${date}T18:00:00.000+01:00`,
    durationMinutes: 45,
    strain: 9,
    averageHeartRate: 150,
    maxHeartRate: 180,
    kilojoule: 2000,
    distanceMeter: 8000,
  }))
}

export const buildHealthDay = (values: HealthDayValues): HealthDay => {
  const hasRecovery = [
    values.recovery,
    values.restingHeartRate,
    values.hrvMs,
    values.skinTempCelsius,
  ].some((value) => value !== undefined)
  const hasSleep = [
    values.sleepHours,
    values.sleepPerformance,
    values.respiratoryRate,
    values.bedtime,
  ].some((value) => value !== undefined)
  const asleepMs = (values.sleepHours ?? STEADY.sleepHours) * MS_PER_HOUR

  return {
    date: values.date,
    recovery: hasRecovery
      ? {
          score: values.recovery ?? STEADY.recovery,
          restingHeartRate: values.restingHeartRate ?? STEADY.restingHeartRate,
          hrvMs: values.hrvMs ?? STEADY.hrvMs,
          spo2Percent: 96,
          skinTempCelsius: values.skinTempCelsius ?? STEADY.skinTempCelsius,
          calibrating: false,
        }
      : null,
    sleep: hasSleep
      ? {
          start: toSleepStart(values.date, values.bedtime ?? "23:30"),
          end: `${values.date}T07:30:00.000+01:00`,
          inBedMs: asleepMs + MS_PER_HOUR / 2,
          awakeMs: MS_PER_HOUR / 2,
          lightMs: asleepMs / 2,
          deepMs: asleepMs / 4,
          remMs: asleepMs / 4,
          asleepMs,
          needMs: 8 * MS_PER_HOUR,
          disturbances: 6,
          sleepCycles: 4,
          performancePercent: values.sleepPerformance ?? STEADY.sleepPerformance,
          efficiencyPercent: 92,
          consistencyPercent: 80,
          respiratoryRate: values.respiratoryRate ?? STEADY.respiratoryRate,
        }
      : null,
    napAsleepMs: 0,
    strain:
      values.strain === undefined
        ? null
        : { score: values.strain, kilojoule: 9000, averageHeartRate: 65, maxHeartRate: 160 },
    workouts: buildWorkouts(values.date, values.workouts ?? 0),
  }
}

/** `count` consecutive days from `from` with every steady value. */
export const buildSteadyDays = (from: string, count: number): HealthDay[] => {
  return Array.from({ length: count }, (_unused, offset) => {
    const date = DateTime.fromISO(from, { zone: "utc" }).plus({ days: offset }).toISODate() ?? from
    return buildHealthDay({
      date,
      recovery: STEADY.recovery,
      sleepHours: STEADY.sleepHours,
      strain: STEADY.strain,
    })
  })
}
