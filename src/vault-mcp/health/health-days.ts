/** Turns WHOOP records into calendar days. Day X holds the night before X
 *  (sleep and recovery) and the strain of X, as the WHOOP app shows them.
 *  - A cycle starts when the member falls asleep. It belongs to the local
 *    date 12 hours after its start, in the cycle's own UTC offset, so a night
 *    begun before or after midnight lands on the morning's date.
 *  - Sleeps and recoveries belong to their cycle's day. A sleep whose cycle
 *    is unknown belongs to the local date it ends on.
 *  - A workout belongs to the day of the cycle it started in, else to the
 *    local date it started on.
 *  - When two cycles land on one date, the earlier one gives the day its
 *    recovery and strain, and every other sleep that day counts as a nap. */

import { DateTime } from "luxon"
import { SCORED_STATE } from "./whoop-api.js"
import type {
  WhoopCycle,
  WhoopRecord,
  WhoopRecovery,
  WhoopSleep,
  WhoopWorkout,
} from "./whoop-api.js"

export type RecoveryMetrics = Readonly<{
  score: number
  restingHeartRate: number
  hrvMs: number
  spo2Percent: number | null
  skinTempCelsius: number | null
  /** WHOOP is still learning the member's baseline (the first days of wear). */
  calibrating: boolean
}>

export type SleepMetrics = Readonly<{
  /** Local ISO times, in the sleep's own UTC offset. */
  start: string
  end: string
  inBedMs: number
  awakeMs: number
  lightMs: number
  deepMs: number
  remMs: number
  /** Light, deep and REM sleep together. */
  asleepMs: number
  /** WHOOP's sleep need for the night: baseline plus debt, strain and nap
   *  adjustments. */
  needMs: number
  disturbances: number
  sleepCycles: number
  performancePercent: number | null
  efficiencyPercent: number | null
  consistencyPercent: number | null
  respiratoryRate: number | null
}>

type StrainMetrics = Readonly<{
  score: number
  kilojoule: number
  averageHeartRate: number
  maxHeartRate: number
}>

export type WorkoutSummary = Readonly<{
  sport: string
  /** Local ISO time, in the workout's own UTC offset. */
  start: string
  durationMinutes: number
  strain: number | null
  averageHeartRate: number | null
  maxHeartRate: number | null
  kilojoule: number | null
  distanceMeter: number | null
}>

export type HealthDay = Readonly<{
  date: string
  recovery: RecoveryMetrics | null
  sleep: SleepMetrics | null
  /** Sleep outside the main sleep: naps, and any second sleep that day. */
  napAsleepMs: number
  strain: StrainMetrics | null
  workouts: readonly WorkoutSummary[]
}>

/** Matches WHOOP's `timezone_offset`: `Z`, or a sign with hours and minutes. */
const UTC_OFFSET_RE = /^[+-]\d{2}:\d{2}$/

/** The Luxon zone of a WHOOP offset; an offset of another shape reads as UTC. */
const toZoneName = (timezoneOffset: string): string => {
  return UTC_OFFSET_RE.test(timezoneOffset) ? `UTC${timezoneOffset}` : "UTC"
}

const toLocalDateTime = (isoTime: string, timezoneOffset: string): DateTime => {
  return DateTime.fromISO(isoTime, { zone: toZoneName(timezoneOffset) })
}

const toLocalIso = (isoTime: string, timezoneOffset: string): string => {
  return toLocalDateTime(isoTime, timezoneOffset).toISO() ?? isoTime
}

/** The local date of a time, or null when the time cannot be read. */
const toLocalDate = (isoTime: string, timezoneOffset: string): string | null => {
  return toLocalDateTime(isoTime, timezoneOffset).toISODate()
}

// A cycle starts at sleep onset; half a day later is the middle of the
// waking day the cycle covers, whichever side of midnight the night began.
const CYCLE_DAY_SHIFT_HOURS = 12

/** The date of the cycle that starts at `localStart`, a time in the cycle's
 *  own UTC offset; null for an invalid time. */
export const toCycleDateFromStart = (localStart: DateTime): string | null => {
  return localStart.plus({ hours: CYCLE_DAY_SHIFT_HOURS }).toISODate()
}

export const toCycleDate = (cycle: WhoopCycle): string | null => {
  return toCycleDateFromStart(toLocalDateTime(cycle.start, cycle.timezone_offset))
}

const toMillis = (isoTime: string): number => DateTime.fromISO(isoTime).toMillis()

/** A cycle's span in epoch milliseconds; an open cycle runs until now. */
type CycleSpan = { cycleId: number; startMs: number; endMs: number; date: string }

const toCycleSpan = (cycle: WhoopCycle, date: string): CycleSpan => ({
  cycleId: cycle.id,
  startMs: toMillis(cycle.start),
  endMs: cycle.end ? toMillis(cycle.end) : DateTime.now().toMillis(),
  date,
})

const toRecoveryMetrics = (record: WhoopRecovery): RecoveryMetrics | null => {
  const { score } = record

  if (record.score_state !== SCORED_STATE || !score) return null
  return {
    score: score.recovery_score,
    restingHeartRate: score.resting_heart_rate,
    hrvMs: score.hrv_rmssd_milli,
    spo2Percent: score.spo2_percentage ?? null,
    skinTempCelsius: score.skin_temp_celsius ?? null,
    calibrating: score.user_calibrating,
  }
}

const toSleepMetrics = (sleep: WhoopSleep): SleepMetrics | null => {
  const { score } = sleep

  if (sleep.score_state !== SCORED_STATE || !score) return null

  const stages = score.stage_summary
  const need = score.sleep_needed
  const asleepMs =
    stages.total_light_sleep_time_milli +
    stages.total_slow_wave_sleep_time_milli +
    stages.total_rem_sleep_time_milli

  return {
    start: toLocalIso(sleep.start, sleep.timezone_offset),
    end: toLocalIso(sleep.end, sleep.timezone_offset),
    inBedMs: stages.total_in_bed_time_milli,
    awakeMs: stages.total_awake_time_milli,
    lightMs: stages.total_light_sleep_time_milli,
    deepMs: stages.total_slow_wave_sleep_time_milli,
    remMs: stages.total_rem_sleep_time_milli,
    asleepMs,
    needMs:
      need.baseline_milli +
      need.need_from_sleep_debt_milli +
      need.need_from_recent_strain_milli +
      need.need_from_recent_nap_milli,
    disturbances: stages.disturbance_count,
    sleepCycles: stages.sleep_cycle_count,
    performancePercent: score.sleep_performance_percentage ?? null,
    efficiencyPercent: score.sleep_efficiency_percentage ?? null,
    consistencyPercent: score.sleep_consistency_percentage ?? null,
    respiratoryRate: score.respiratory_rate ?? null,
  }
}

const toStrainMetrics = (cycle: WhoopCycle): StrainMetrics | null => {
  const { score } = cycle

  if (cycle.score_state !== SCORED_STATE || !score) return null
  return {
    score: score.strain,
    kilojoule: score.kilojoule,
    averageHeartRate: score.average_heart_rate,
    maxHeartRate: score.max_heart_rate,
  }
}

const toWorkoutSummary = (workout: WhoopWorkout): WorkoutSummary => {
  const scored = workout.score_state === SCORED_STATE ? workout.score : null
  const durationMinutes = Math.round((toMillis(workout.end) - toMillis(workout.start)) / 60_000)

  return {
    sport: workout.sport_name?.trim() || "workout",
    start: toLocalIso(workout.start, workout.timezone_offset),
    durationMinutes,
    strain: scored?.strain ?? null,
    averageHeartRate: scored?.average_heart_rate ?? null,
    maxHeartRate: scored?.max_heart_rate ?? null,
    kilojoule: scored?.kilojoule ?? null,
    distanceMeter: scored?.distance_meter ?? null,
  }
}

/** The records that belong to one date, before they are summed up. */
type DayRecords = {
  cycles: WhoopCycle[]
  recoveriesByCycle: Map<number, WhoopRecovery>
  sleeps: WhoopSleep[]
  workouts: WhoopWorkout[]
}

const emptyDayRecords = (): DayRecords => ({
  cycles: [],
  recoveriesByCycle: new Map(),
  sleeps: [],
  workouts: [],
})

const summarizeDay = (date: string, dayRecords: DayRecords): HealthDay => {
  const [primaryCycle] = dayRecords.cycles.toSorted((a, b) => toMillis(a.start) - toMillis(b.start))
  const primaryRecovery = primaryCycle
    ? dayRecords.recoveriesByCycle.get(primaryCycle.id)
    : undefined
  const scoredSleeps = dayRecords.sleeps
    .map((sleep) => ({ sleep, metrics: toSleepMetrics(sleep) }))
    .filter((entry) => entry.metrics !== null)
  const mainSleep = scoredSleeps
    .filter((entry) => !entry.sleep.nap)
    .toSorted((a, b) => (b.metrics?.inBedMs ?? 0) - (a.metrics?.inBedMs ?? 0))
    .at(0)
  const napAsleepMs = scoredSleeps
    .filter((entry) => entry !== mainSleep)
    .map((entry) => entry.metrics?.asleepMs ?? 0)
    .reduce((total, asleepMs) => total + asleepMs, 0)
  const workouts = dayRecords.workouts
    .toSorted((a, b) => toMillis(a.start) - toMillis(b.start))
    .map(toWorkoutSummary)

  return {
    date,
    recovery: primaryRecovery ? toRecoveryMetrics(primaryRecovery) : null,
    sleep: mainSleep?.metrics ?? null,
    napAsleepMs,
    strain: primaryCycle ? toStrainMetrics(primaryCycle) : null,
    workouts,
  }
}

/** Places every record on its date and sums each date up, in date order. A
 *  record that cannot be placed (a recovery of an unknown cycle, an
 *  unreadable time) is left out. */
export const buildHealthDays = (
  records: readonly WhoopRecord[],
): ReadonlyMap<string, HealthDay> => {
  const recordsByDate = new Map<string, DayRecords>()
  const cycleDates = new Map<number, string>()
  const cycleSpans: CycleSpan[] = []

  const findDayRecords = (date: string | null | undefined): DayRecords | null => {
    if (!date) return null

    const dayRecords = recordsByDate.get(date) ?? emptyDayRecords()
    recordsByDate.set(date, dayRecords)
    return dayRecords
  }

  // Cycles first: the other kinds are placed through their cycle.
  for (const whoopRecord of records) {
    if (whoopRecord.kind !== "cycle") continue

    const date = toCycleDate(whoopRecord.record)
    const dayRecords = findDayRecords(date)

    if (!dayRecords || !date) continue
    dayRecords.cycles.push(whoopRecord.record)
    cycleDates.set(whoopRecord.record.id, date)
    cycleSpans.push(toCycleSpan(whoopRecord.record, date))
  }

  for (const whoopRecord of records) {
    switch (whoopRecord.kind) {
      case "cycle":
        break
      case "recovery": {
        const { record: recovery } = whoopRecord
        const dayRecords = findDayRecords(cycleDates.get(recovery.cycle_id))
        dayRecords?.recoveriesByCycle.set(recovery.cycle_id, recovery)
        break
      }
      case "sleep": {
        const { record: sleep } = whoopRecord
        const cycleDate = sleep.cycle_id ? cycleDates.get(sleep.cycle_id) : undefined
        const dayRecords = findDayRecords(
          cycleDate ?? toLocalDate(sleep.end, sleep.timezone_offset),
        )
        dayRecords?.sleeps.push(sleep)
        break
      }
      case "workout": {
        const { record: workout } = whoopRecord
        const startMs = toMillis(workout.start)
        const containingCycle = cycleSpans.find(
          (span) => span.startMs <= startMs && startMs < span.endMs,
        )
        const date = containingCycle?.date ?? toLocalDate(workout.start, workout.timezone_offset)
        findDayRecords(date)?.workouts.push(workout)
        break
      }
    }
  }

  const datesInOrder = [...recordsByDate.keys()].toSorted()
  return new Map(
    datesInOrder.map((date) => [
      date,
      summarizeDay(date, recordsByDate.get(date) ?? emptyDayRecords()),
    ]),
  )
}
