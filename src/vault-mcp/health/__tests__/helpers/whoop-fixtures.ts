/** WHOOP API v2 records in the shape the API returns them, scored unless a
 *  test says otherwise. Each builder takes only what a test varies. */

export const buildCycle = (params: {
  id: number
  start: string
  end?: string | null
  offset?: string
  strain?: number | undefined
}): Record<string, unknown> => ({
  id: params.id,
  start: params.start,
  end: params.end ?? null,
  timezone_offset: params.offset ?? "+01:00",
  score_state: "SCORED",
  score: {
    strain: params.strain ?? 12.4,
    kilojoule: 10_083,
    average_heart_rate: 68,
    max_heart_rate: 165,
  },
})

export const buildRecovery = (params: {
  cycleId: number
  sleepId?: string
  score?: number | undefined
  restingHeartRate?: number | undefined
  hrvMs?: number | undefined
  scoreState?: string
  calibrating?: boolean
}): Record<string, unknown> => ({
  cycle_id: params.cycleId,
  sleep_id: params.sleepId ?? `sleep-${params.cycleId}`,
  score_state: params.scoreState ?? "SCORED",
  score:
    params.scoreState && params.scoreState !== "SCORED"
      ? null
      : {
          user_calibrating: params.calibrating ?? false,
          recovery_score: params.score ?? 67,
          resting_heart_rate: params.restingHeartRate ?? 52,
          hrv_rmssd_milli: params.hrvMs ?? 54.23,
          spo2_percentage: 96.5,
          skin_temp_celsius: 33.42,
        },
})

const MINUTE_MS = 60_000

export const buildSleep = (params: {
  id: string
  cycleId: number | null
  start: string
  end: string
  offset?: string
  nap?: boolean
  lightMinutes?: number
  deepMinutes?: number
  remMinutes?: number
  inBedMinutes?: number
  performance?: number | undefined
}): Record<string, unknown> => ({
  id: params.id,
  cycle_id: params.cycleId,
  start: params.start,
  end: params.end,
  timezone_offset: params.offset ?? "+01:00",
  nap: params.nap ?? false,
  score_state: "SCORED",
  score: {
    stage_summary: {
      total_in_bed_time_milli: (params.inBedMinutes ?? 480) * MINUTE_MS,
      total_awake_time_milli: 35 * MINUTE_MS,
      total_no_data_time_milli: 0,
      total_light_sleep_time_milli: (params.lightMinutes ?? 240) * MINUTE_MS,
      total_slow_wave_sleep_time_milli: (params.deepMinutes ?? 95) * MINUTE_MS,
      total_rem_sleep_time_milli: (params.remMinutes ?? 110) * MINUTE_MS,
      sleep_cycle_count: 4,
      disturbance_count: 8,
    },
    sleep_needed: {
      baseline_milli: 450 * MINUTE_MS,
      need_from_sleep_debt_milli: 30 * MINUTE_MS,
      need_from_recent_strain_milli: 10 * MINUTE_MS,
      need_from_recent_nap_milli: -4 * MINUTE_MS,
    },
    respiratory_rate: 15.23,
    sleep_performance_percentage: params.performance ?? 88,
    sleep_consistency_percentage: 76,
    sleep_efficiency_percentage: 92.4,
  },
})

export const buildWorkout = (params: {
  id: string
  start: string
  end: string
  offset?: string
  sport?: string
  strain?: number
}): Record<string, unknown> => ({
  id: params.id,
  start: params.start,
  end: params.end,
  timezone_offset: params.offset ?? "+01:00",
  sport_name: params.sport ?? "running",
  score_state: "SCORED",
  score: {
    strain: params.strain ?? 9.1,
    average_heart_rate: 152,
    max_heart_rate: 181,
    kilojoule: 2100,
    distance_meter: 8450,
    zone_durations: null,
  },
})
