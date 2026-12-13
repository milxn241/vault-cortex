/** The WHOOP API v2 records the server reads, as runtime schemas
 *  (https://developer.whoop.com/api). Each schema keeps only the fields the
 *  health module uses and drops the rest. A field WHOOP documents as optional,
 *  or that older devices leave out (SpO2, skin temperature), is nullish, and
 *  `score` is present only when `score_state` is `SCORED`. */

import { z } from "zod"

/** The score state of a scored record. Other states (`PENDING_SCORE`,
 *  `UNSCORABLE`, or one WHOOP adds later) carry no score. */
export const SCORED_STATE = "SCORED"

const cycleSchema = z.object({
  id: z.number().int(),
  start: z.string(),
  end: z.string().nullish(),
  timezone_offset: z.string(),
  score_state: z.string(),
  score: z
    .object({
      strain: z.number(),
      kilojoule: z.number(),
      average_heart_rate: z.number(),
      max_heart_rate: z.number(),
    })
    .nullish(),
})

const recoverySchema = z.object({
  cycle_id: z.number().int(),
  sleep_id: z.string().nullish(),
  score_state: z.string(),
  score: z
    .object({
      user_calibrating: z.boolean(),
      recovery_score: z.number(),
      resting_heart_rate: z.number(),
      hrv_rmssd_milli: z.number(),
      spo2_percentage: z.number().nullish(),
      skin_temp_celsius: z.number().nullish(),
    })
    .nullish(),
})

const sleepSchema = z.object({
  id: z.string(),
  cycle_id: z.number().int().nullish(),
  start: z.string(),
  end: z.string(),
  timezone_offset: z.string(),
  nap: z.boolean(),
  score_state: z.string(),
  score: z
    .object({
      stage_summary: z.object({
        total_in_bed_time_milli: z.number(),
        total_awake_time_milli: z.number(),
        total_no_data_time_milli: z.number(),
        total_light_sleep_time_milli: z.number(),
        total_slow_wave_sleep_time_milli: z.number(),
        total_rem_sleep_time_milli: z.number(),
        sleep_cycle_count: z.number(),
        disturbance_count: z.number(),
      }),
      sleep_needed: z.object({
        baseline_milli: z.number(),
        need_from_sleep_debt_milli: z.number(),
        need_from_recent_strain_milli: z.number(),
        need_from_recent_nap_milli: z.number(),
      }),
      respiratory_rate: z.number().nullish(),
      sleep_performance_percentage: z.number().nullish(),
      sleep_consistency_percentage: z.number().nullish(),
      sleep_efficiency_percentage: z.number().nullish(),
    })
    .nullish(),
})

const workoutSchema = z.object({
  id: z.string(),
  start: z.string(),
  end: z.string(),
  timezone_offset: z.string(),
  sport_name: z.string().nullish(),
  score_state: z.string(),
  score: z
    .object({
      strain: z.number(),
      average_heart_rate: z.number(),
      max_heart_rate: z.number(),
      kilojoule: z.number(),
      distance_meter: z.number().nullish(),
      zone_durations: z
        .object({
          zone_zero_milli: z.number().nullish(),
          zone_one_milli: z.number().nullish(),
          zone_two_milli: z.number().nullish(),
          zone_three_milli: z.number().nullish(),
          zone_four_milli: z.number().nullish(),
          zone_five_milli: z.number().nullish(),
        })
        .nullish(),
    })
    .nullish(),
})

export const bodyMeasurementSchema = z.object({
  height_meter: z.number().nullish(),
  weight_kilogram: z.number().nullish(),
  max_heart_rate: z.number().nullish(),
})

/** One page of a collection endpoint. Records are checked one by one, so one
 *  record WHOOP shapes differently does not drop the page. */
export const collectionPageSchema = z.object({
  records: z.array(z.unknown()),
  next_token: z.string().nullish(),
})

/** The token endpoint's answer to a code exchange or a refresh. */
export const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullish(),
  expires_in: z.number().positive(),
  scope: z.string().nullish(),
})

export type WhoopCycle = z.infer<typeof cycleSchema>
export type WhoopRecovery = z.infer<typeof recoverySchema>
export type WhoopSleep = z.infer<typeof sleepSchema>
export type WhoopWorkout = z.infer<typeof workoutSchema>
export type WhoopBodyMeasurement = z.infer<typeof bodyMeasurementSchema>

/** The record kinds the server fetches and stores, keyed as the store keys
 *  them. */
export type WhoopRecord =
  | { kind: "cycle"; record: WhoopCycle }
  | { kind: "recovery"; record: WhoopRecovery }
  | { kind: "sleep"; record: WhoopSleep }
  | { kind: "workout"; record: WhoopWorkout }

export type WhoopRecordKind = WhoopRecord["kind"]

export const WHOOP_RECORD_KINDS: readonly WhoopRecordKind[] = [
  "cycle",
  "recovery",
  "sleep",
  "workout",
]

/** A record's id within its kind. A recovery has no id of its own: WHOOP keys
 *  it by its cycle. */
export const whoopRecordToId = (whoopRecord: WhoopRecord): string => {
  switch (whoopRecord.kind) {
    case "cycle":
      return String(whoopRecord.record.id)
    case "recovery":
      return String(whoopRecord.record.cycle_id)
    case "sleep":
    case "workout":
      return whoopRecord.record.id
  }
}

/** A record's key across kinds: `kind:id`. */
export const toRecordKey = (whoopRecord: WhoopRecord): string => {
  return `${whoopRecord.kind}:${whoopRecordToId(whoopRecord)}`
}

/** Checks one collection record against its kind's schema. */
export const toWhoopRecord = (kind: WhoopRecordKind, rawRecord: unknown): WhoopRecord | null => {
  switch (kind) {
    case "cycle": {
      const parsed = cycleSchema.safeParse(rawRecord)
      return parsed.success ? { kind, record: parsed.data } : null
    }
    case "recovery": {
      const parsed = recoverySchema.safeParse(rawRecord)
      return parsed.success ? { kind, record: parsed.data } : null
    }
    case "sleep": {
      const parsed = sleepSchema.safeParse(rawRecord)
      return parsed.success ? { kind, record: parsed.data } : null
    }
    case "workout": {
      const parsed = workoutSchema.safeParse(rawRecord)
      return parsed.success ? { kind, record: parsed.data } : null
    }
  }
}
