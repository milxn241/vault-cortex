import { describe, expect, it } from "vitest"
import { DateTime } from "luxon"
import { toIsoDate, toIsoTime } from "../iso-time.js"

describe("toIsoTime", () => {
  it("writes a valid time with its offset", () => {
    const dateTime = DateTime.fromISO("2026-12-13T07:12:00.000+01:00", { setZone: true })

    expect(toIsoTime(dateTime)).toBe("2026-12-13T07:12:00.000+01:00")
  })

  it("refuses an invalid time", () => {
    expect(() => toIsoTime(DateTime.fromISO("not a time"))).toThrow(
      new Error("time cannot be written as ISO 8601: unparsable"),
    )
  })
})

describe("toIsoDate", () => {
  it("writes the local date of a time", () => {
    const dateTime = DateTime.fromISO("2026-12-13T23:30:00.000-05:00", { setZone: true })

    expect(toIsoDate(dateTime)).toBe("2026-12-13")
  })

  it("refuses an invalid date", () => {
    expect(() => toIsoDate(DateTime.fromISO("2026-02-30"))).toThrow(
      new Error("date cannot be written as ISO 8601: unit out of range"),
    )
  })
})
