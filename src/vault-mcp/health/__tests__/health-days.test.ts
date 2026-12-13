import { describe, expect, it } from "vitest"
import { buildHealthDays, toCycleDate } from "../health-days.js"
import type { HealthDay } from "../health-days.js"
import type { WhoopCycle } from "../whoop-api.js"
import { buildCycle, buildRecovery, buildSleep, buildWorkout } from "./helpers/whoop-fixtures.js"
import { parseWhoopRecord } from "./helpers/parse-whoop-record.js"

const cycleRecord = (raw: Record<string, unknown>): WhoopCycle => {
  const whoopRecord = parseWhoopRecord("cycle", raw)

  if (whoopRecord.kind !== "cycle") throw new Error("expected a cycle")
  return whoopRecord.record
}

/** One night and day as WHOOP records them: asleep 23:41, awake 07:12
 *  (UTC+1), a run at 07:30. */
const typicalDayRecords = [
  parseWhoopRecord(
    "cycle",
    buildCycle({ id: 1, start: "2026-12-12T22:41:00.000Z", end: "2026-12-13T22:30:00.000Z" }),
  ),
  parseWhoopRecord("recovery", buildRecovery({ cycleId: 1, sleepId: "s1" })),
  parseWhoopRecord(
    "sleep",
    buildSleep({
      id: "s1",
      cycleId: 1,
      start: "2026-12-12T22:41:00.000Z",
      end: "2026-12-13T06:12:00.000Z",
    }),
  ),
  parseWhoopRecord(
    "workout",
    buildWorkout({ id: "w1", start: "2026-12-13T06:30:00.000Z", end: "2026-12-13T07:15:00.000Z" }),
  ),
]

const TYPICAL_DAY: HealthDay = {
  date: "2026-12-13",
  recovery: {
    score: 67,
    restingHeartRate: 52,
    hrvMs: 54.23,
    spo2Percent: 96.5,
    skinTempCelsius: 33.42,
    calibrating: false,
  },
  sleep: {
    start: "2026-12-12T23:41:00.000+01:00",
    end: "2026-12-13T07:12:00.000+01:00",
    inBedMs: 28_800_000,
    awakeMs: 2_100_000,
    lightMs: 14_400_000,
    deepMs: 5_700_000,
    remMs: 6_600_000,
    asleepMs: 26_700_000,
    needMs: 29_160_000,
    disturbances: 8,
    sleepCycles: 4,
    performancePercent: 88,
    efficiencyPercent: 92.4,
    consistencyPercent: 76,
    respiratoryRate: 15.23,
  },
  napAsleepMs: 0,
  strain: { score: 12.4, kilojoule: 10_083, averageHeartRate: 68, maxHeartRate: 165 },
  workouts: [
    {
      sport: "running",
      start: "2026-12-13T07:30:00.000+01:00",
      durationMinutes: 45,
      strain: 9.1,
      averageHeartRate: 152,
      maxHeartRate: 181,
      kilojoule: 2100,
      distanceMeter: 8450,
    },
  ],
}

describe("toCycleDate", () => {
  it.each([
    {
      label: "a night begun before midnight",
      start: "2026-12-12T22:41:00.000Z",
      date: "2026-12-13",
    },
    {
      label: "a night begun after midnight",
      start: "2026-12-13T00:20:00.000Z",
      date: "2026-12-13",
    },
    { label: "an early night", start: "2026-12-12T19:30:00.000Z", date: "2026-12-13" },
  ])("puts $label on the morning's date", ({ start, date }) => {
    expect(toCycleDate(cycleRecord(buildCycle({ id: 1, start })))).toBe(date)
  })

  it("reads the start in the cycle's own offset", () => {
    const start = "2026-12-12T11:00:00.000Z"

    expect(toCycleDate(cycleRecord(buildCycle({ id: 1, start, offset: "+01:00" })))).toBe(
      "2026-12-13",
    )
    expect(toCycleDate(cycleRecord(buildCycle({ id: 1, start, offset: "-01:00" })))).toBe(
      "2026-12-12",
    )
  })

  it("reads a Z offset as UTC", () => {
    expect(
      toCycleDate(
        cycleRecord(buildCycle({ id: 1, start: "2026-12-12T11:59:00.000Z", offset: "Z" })),
      ),
    ).toBe("2026-12-12")
  })
})

describe("buildHealthDays", () => {
  it("sums a night and its day into one day", () => {
    const days = buildHealthDays(typicalDayRecords)

    expect([...days.values()]).toEqual([TYPICAL_DAY])
  })

  it("puts a workout after midnight on the day of the cycle it started in", () => {
    const records = [
      parseWhoopRecord(
        "cycle",
        buildCycle({ id: 1, start: "2026-12-12T22:41:00.000Z", end: "2026-12-14T00:10:00.000Z" }),
      ),
      parseWhoopRecord(
        "workout",
        buildWorkout({
          id: "late",
          start: "2026-12-13T23:20:00.000Z",
          end: "2026-12-13T23:50:00.000Z",
        }),
      ),
    ]

    const days = buildHealthDays(records)

    expect([...days.keys()]).toEqual(["2026-12-13"])
    expect(days.get("2026-12-13")?.workouts.map((workout) => workout.start)).toEqual([
      "2026-12-14T00:20:00.000+01:00",
    ])
  })

  it("puts a workout outside every cycle on its local start date", () => {
    const records = [
      parseWhoopRecord(
        "workout",
        buildWorkout({
          id: "alone",
          start: "2026-12-13T23:20:00.000Z",
          end: "2026-12-13T23:50:00.000Z",
        }),
      ),
    ]

    const days = buildHealthDays(records)

    expect([...days.keys()]).toEqual(["2026-12-14"])
    expect(days.get("2026-12-14")?.workouts.map((workout) => workout.start)).toEqual([
      "2026-12-14T00:20:00.000+01:00",
    ])
  })

  it("puts a sleep of an unknown cycle on the local date it ends on", () => {
    const records = [
      parseWhoopRecord(
        "sleep",
        buildSleep({
          id: "orphan",
          cycleId: null,
          start: "2026-12-12T22:41:00.000Z",
          end: "2026-12-13T06:12:00.000Z",
        }),
      ),
    ]

    const days = buildHealthDays(records)

    expect([...days.keys()]).toEqual(["2026-12-13"])
    expect(days.get("2026-12-13")?.sleep?.end).toBe("2026-12-13T07:12:00.000+01:00")
  })

  it("leaves out a recovery whose cycle is unknown", () => {
    const records = [
      parseWhoopRecord("cycle", buildCycle({ id: 1, start: "2026-12-12T22:41:00.000Z" })),
      parseWhoopRecord("recovery", buildRecovery({ cycleId: 99 })),
    ]

    const days = buildHealthDays(records)

    expect([...days.keys()]).toEqual(["2026-12-13"])
    expect(days.get("2026-12-13")?.recovery).toBeNull()
  })

  it("takes the longest sleep as the main sleep and counts naps apart", () => {
    const records = [
      ...typicalDayRecords,
      parseWhoopRecord(
        "sleep",
        buildSleep({
          id: "nap",
          cycleId: 1,
          nap: true,
          start: "2026-12-13T13:00:00.000Z",
          end: "2026-12-13T13:30:00.000Z",
          inBedMinutes: 30,
          lightMinutes: 15,
          deepMinutes: 5,
          remMinutes: 5,
        }),
      ),
    ]

    const day = buildHealthDays(records).get("2026-12-13")

    expect([day?.sleep?.end, day?.napAsleepMs]).toEqual([
      "2026-12-13T07:12:00.000+01:00",
      1_500_000,
    ])
  })

  it("leaves the recovery out while WHOOP has not scored it yet", () => {
    const records = [
      parseWhoopRecord("cycle", buildCycle({ id: 1, start: "2026-12-12T22:41:00.000Z" })),
      parseWhoopRecord("recovery", buildRecovery({ cycleId: 1, scoreState: "PENDING_SCORE" })),
    ]

    const day = buildHealthDays(records).get("2026-12-13")

    expect(day?.recovery).toBeNull()
    expect(day?.strain?.score).toBe(12.4)
  })

  it("takes recovery and strain from the earlier of two cycles on one date", () => {
    const records = [
      parseWhoopRecord(
        "cycle",
        buildCycle({
          id: 1,
          start: "2026-12-12T22:41:00.000Z",
          end: "2026-12-13T09:00:00.000Z",
          strain: 4,
        }),
      ),
      parseWhoopRecord(
        "cycle",
        buildCycle({
          id: 2,
          start: "2026-12-13T09:00:00.000Z",
          end: "2026-12-13T22:00:00.000Z",
          strain: 15,
        }),
      ),
      parseWhoopRecord("recovery", buildRecovery({ cycleId: 1, score: 40 })),
      parseWhoopRecord("recovery", buildRecovery({ cycleId: 2, score: 90 })),
    ]

    const day = buildHealthDays(records).get("2026-12-13")

    expect([day?.recovery?.score, day?.strain?.score]).toEqual([40, 4])
  })

  it("orders the days by date", () => {
    const records = [
      parseWhoopRecord("cycle", buildCycle({ id: 2, start: "2026-12-13T22:41:00.000Z" })),
      parseWhoopRecord("cycle", buildCycle({ id: 1, start: "2026-12-12T22:41:00.000Z" })),
    ]

    expect([...buildHealthDays(records).keys()]).toEqual(["2026-12-13", "2026-12-14"])
  })
})
