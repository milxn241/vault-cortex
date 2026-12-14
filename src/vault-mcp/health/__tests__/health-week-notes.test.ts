import { describe, expect, it } from "vitest"
import { renderWeekProperties, renderWeekSection, weekNotePath } from "../health-week-notes.js"
import type { WeekSummary } from "../health-weeks.js"
import { buildHealthDay } from "./helpers/health-day-fixtures.js"

const HEALTH_FOLDER = "08 - Gesundheit"

const SECTION_END = "%% Ende des Whoop-Abschnitts. Eigene Notizen darunter bleiben erhalten. %%"

/** Week 50 with Thursday 2026-12-10 missing. The summary is built by hand:
 *  its medians and baselines are picked to cover rounding, both signs and a
 *  missing value, not taken from the days. */
const COMPLETE_WEEK: WeekSummary = {
  week: { label: "2026-W50", start: "2026-12-07", end: "2026-12-13" },
  through: "2026-12-13",
  days: [
    buildHealthDay({
      date: "2026-12-07",
      recovery: 36,
      hrvMs: 47.1,
      restingHeartRate: 54,
      sleepHours: 3.2,
      bedtime: "02:38",
      strain: 10,
      workouts: 2,
    }),
    buildHealthDay({ date: "2026-12-08", recovery: 69, strain: 9.1 }),
    buildHealthDay({ date: "2026-12-09", sleepHours: 4.7, bedtime: "01:23" }),
    buildHealthDay({ date: "2026-12-11", recovery: 53 }),
    buildHealthDay({ date: "2026-12-12", recovery: 74, workouts: 1 }),
    buildHealthDay({ date: "2026-12-13", recovery: 70, sleepHours: 7, bedtime: "05:43" }),
  ],
  metrics: [
    { metric: "recovery", median: 69, baseline: 61 },
    { metric: "hrv", median: 51.53, baseline: 48 },
    { metric: "resting_heart_rate", median: 56, baseline: 56.4 },
    { metric: "respiratory_rate", median: 13.72, baseline: 13.5 },
    { metric: "skin_temp", median: 34.9, baseline: 35 },
    { metric: "sleep_hours", median: 7, baseline: 5.8 },
    { metric: "sleep_performance", median: 75, baseline: null },
    { metric: "strain", median: null, baseline: 9.8 },
  ],
  bedtimes: { nights: 3, median: "02:38", earliest: "01:23", latest: "05:43" },
  workouts: 3,
  alerts: [
    {
      alert: {
        kind: "sleep_deficit",
        since: "2026-12-09",
        date: "2026-12-12",
        poorNights: 3,
        nights: 4,
      },
      heldOnDays: 2,
    },
  ],
  goals: {
    sleepHours: { goal: 8, nights: 3, nightsReached: 0, median: 4.7 },
    bedtime: { goal: "23:30", nights: 3, nightsReached: 0, median: "02:38" },
    workouts: { goal: 3, count: 3 },
  },
}

/** Week 51 on its Tuesday, without sleep, workouts, alerts, baselines or
 *  goals. */
const RUNNING_WEEK: WeekSummary = {
  week: { label: "2026-W51", start: "2026-12-14", end: "2026-12-20" },
  through: "2026-12-15",
  days: [
    buildHealthDay({ date: "2026-12-14", recovery: 80 }),
    buildHealthDay({ date: "2026-12-15", recovery: 40 }),
  ],
  metrics: [
    { metric: "recovery", median: 60, baseline: null },
    { metric: "hrv", median: 50, baseline: null },
    { metric: "resting_heart_rate", median: 55, baseline: null },
    { metric: "respiratory_rate", median: null, baseline: null },
    { metric: "skin_temp", median: 33.5, baseline: null },
    { metric: "sleep_hours", median: null, baseline: null },
    { metric: "sleep_performance", median: null, baseline: null },
    { metric: "strain", median: null, baseline: null },
  ],
  bedtimes: null,
  workouts: 0,
  alerts: [],
  goals: null,
}

describe("weekNotePath", () => {
  it("names the note for its ISO week in the Wochen folder", () => {
    expect(weekNotePath(HEALTH_FOLDER, "2026-W50")).toBe("08 - Gesundheit/Wochen/2026-W50 Whoop.md")
  })
})

describe("renderWeekProperties", () => {
  it("writes the week's medians rounded as on a day note, with null for a missing one", () => {
    expect(renderWeekProperties(COMPLETE_WEEK)).toEqual({
      type: "whoop-woche",
      woche: "2026-W50",
      von: "2026-12-07",
      bis: "2026-12-13",
      tage_mit_daten: 6,
      recovery: 69,
      hrv: 51.5,
      ruhepuls: 56,
      atemfrequenz: 13.7,
      hauttemperatur: 34.9,
      schlaf_stunden: 7,
      schlaf_leistung: 75,
      strain: null,
      einschlafen: "02:38",
      workouts: 3,
      hinweise: 1,
      updated_by: "whoop",
    })
  })
})

describe("renderWeekSection", () => {
  it("renders a finished week against its baseline, with alerts, goals and a row per date", () => {
    expect(renderWeekSection(COMPLETE_WEEK, HEALTH_FOLDER)).toEqual([
      "## Whoop",
      "",
      "Woche 50 · Mo 07.12. bis So 13.12.2026",
      "Keine Whoop-Daten: Do 10.12.",
      "",
      "| Wert | Woche | Normalwert | Unterschied |",
      "| --- | --- | --- | --- |",
      "| Erholung | 69 % | 61 % | +8 |",
      "| HRV | 51,5 ms | 48 ms | +3,5 |",
      "| Ruhepuls | 56 | 56 | ±0 |",
      "| Atemfrequenz | 13,7/min | 13,5/min | +0,2 |",
      "| Hauttemperatur | 34,9 °C | 35 °C | −0,1 |",
      "| Schlaf | 7:00 h | 5:48 h | +1:12 |",
      "| Schlafleistung | 75 % | – | – |",
      "| Strain | – | 9,8 | – |",
      "",
      "Woche: Median der Tage dieser Woche. Normalwert: Median der 30 Tage vor der Woche.",
      "",
      "- Einschlafen: im Median 02:38, frühestens 01:23, spätestens 05:43",
      "- Workouts: 3 (Laufen 3×)",
      "- Hinweis an 2 Tagen: In 3 der letzten 4 Nächte zu wenig Schlaf (Schlafleistung unter 70 %, seit 09.12.).",
      "",
      "### Ziele",
      "",
      "- Schlaf ab 8 h: in 0 von 3 Nächten, im Median 4:42 h",
      "- Einschlafen bis 23:30: in 0 von 3 Nächten, im Median 02:38",
      "- Workouts pro Woche: 3 von 3",
      "",
      "### Tage",
      "",
      "| Tag | Erholung | HRV | Ruhepuls | Schlaf | Einschlafen | Strain | Workouts |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-07 Whoop\\|Mo 07.12.]] | 36 % | 47,1 ms | 54 | 3:12 h | 02:38 | 10 | Laufen 2× |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-08 Whoop\\|Di 08.12.]] | 69 % | 50 ms | 55 | – | – | 9,1 | – |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-09 Whoop\\|Mi 09.12.]] | – | – | – | 4:42 h | 01:23 | – | – |",
      "| Do 10.12. | – | – | – | – | – | – | – |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-11 Whoop\\|Fr 11.12.]] | 53 % | 50 ms | 55 | – | – | – | – |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-12 Whoop\\|Sa 12.12.]] | 74 % | 50 ms | 55 | – | – | – | Laufen |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-13 Whoop\\|So 13.12.]] | 70 % | 50 ms | 55 | 7:00 h | 05:43 | – | – |",
      "",
      SECTION_END,
    ])
  })

  it("renders a running week up to its newest date, and points to the goals note without goals", () => {
    expect(renderWeekSection(RUNNING_WEEK, HEALTH_FOLDER)).toEqual([
      "## Whoop",
      "",
      "Woche 51 · Mo 14.12. bis So 20.12.2026 · laufende Woche, Stand Di 15.12.",
      "",
      "| Wert | Woche | Normalwert | Unterschied |",
      "| --- | --- | --- | --- |",
      "| Erholung | 60 % | – | – |",
      "| HRV | 50 ms | – | – |",
      "| Ruhepuls | 55 | – | – |",
      "| Atemfrequenz | – | – | – |",
      "| Hauttemperatur | 33,5 °C | – | – |",
      "| Schlaf | – | – | – |",
      "| Schlafleistung | – | – | – |",
      "| Strain | – | – | – |",
      "",
      "Woche: Median der Tage dieser Woche. Normalwert: Median der 30 Tage vor der Woche.",
      "",
      "- Workouts: keine",
      "- Hinweise: keine",
      "",
      "### Ziele",
      "",
      "Noch keine messbaren Ziele in [[08 - Gesundheit/Gesundheitsziele|Gesundheitsziele]].",
      "",
      "### Tage",
      "",
      "| Tag | Erholung | HRV | Ruhepuls | Schlaf | Einschlafen | Strain | Workouts |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-14 Whoop\\|Mo 14.12.]] | 80 % | 50 ms | 55 | – | – | – | – |",
      "| [[08 - Gesundheit/Whoop/2026/2026-12-15 Whoop\\|Di 15.12.]] | 40 % | 50 ms | 55 | – | – | – | – |",
      "",
      SECTION_END,
    ])
  })

  it("dates a week that ends in the new year with the Sunday's year", () => {
    const weekAcrossNewYear: WeekSummary = {
      ...RUNNING_WEEK,
      week: { label: "2026-W53", start: "2026-12-28", end: "2027-01-03" },
      through: "2027-01-03",
      days: [buildHealthDay({ date: "2026-12-28", recovery: 80 })],
    }

    expect(renderWeekSection(weekAcrossNewYear, HEALTH_FOLDER).at(2)).toBe(
      "Woche 53 · Mo 28.12. bis So 03.01.2027",
    )
  })
})
