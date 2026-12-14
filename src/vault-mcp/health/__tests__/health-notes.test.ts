import { describe, expect, it } from "vitest"
import {
  dayNotePath,
  describeAlert,
  mergeWhoopSection,
  renderDayProperties,
  renderDaySection,
  toSportName,
} from "../health-notes.js"
import type { HealthDay } from "../health-days.js"

const END_COMMENT = "%% Ende des Whoop-Abschnitts. Eigene Notizen darunter bleiben erhalten. %%"

const DAY: HealthDay = {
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

const EMPTY_DAY: HealthDay = {
  date: "2026-12-14",
  recovery: null,
  sleep: null,
  napAsleepMs: 0,
  strain: null,
  workouts: [],
}

const DAY_SECTION = [
  "## Whoop",
  "",
  "- Erholung: 67 % · HRV 54,2 ms · Ruhepuls 52 · SpO2 96,5 % · Haut 33,4 °C",
  "- Schlaf: 7:25 h von 8:06 h Bedarf · 23:41–07:12 · Leistung 88 % · Effizienz 92 % · Konstanz 76 % · Atmung 15,2/min",
  "- Schlafphasen: Tief 1:35 · REM 1:50 · Leicht 4:00 · Wach 0:35 · 8 Störungen",
  "- Belastung: Strain 12,4 · 2.410 kcal · Puls Ø 68 · max 165",
  "- Workout: Laufen 07:30 · 45 min · Strain 9,1 · Puls Ø 152 · 8,5 km",
  "",
  "Tagesnotiz: [[05 - Journal/2026-12-13|2026-12-13]]",
  "",
  END_COMMENT,
]

describe("dayNotePath", () => {
  it("files a day under its year, named so it never shares the daily note's name", () => {
    expect(dayNotePath("08 - Gesundheit", "2026-12-13")).toBe(
      "08 - Gesundheit/Whoop/2026/2026-12-13 Whoop.md",
    )
  })
})

describe("renderDayProperties", () => {
  it("writes every value of a full day, rounded for reading", () => {
    expect(renderDayProperties(DAY)).toEqual({
      type: "whoop-tag",
      datum: "2026-12-13",
      recovery: 67,
      hrv: 54.2,
      ruhepuls: 52,
      spo2: 96.5,
      hauttemperatur: 33.4,
      kalibrierung: null,
      schlaf_stunden: 7.4,
      schlafbedarf_stunden: 8.1,
      schlaf_leistung: 88,
      schlaf_effizienz: 92,
      schlaf_konstanz: 76,
      tiefschlaf_minuten: 95,
      rem_minuten: 110,
      leichtschlaf_minuten: 240,
      wach_minuten: 35,
      stoerungen: 8,
      atemfrequenz: 15.2,
      einschlafen: "23:41",
      aufwachen: "07:12",
      nickerchen_minuten: null,
      strain: 12.4,
      kalorien: 2410,
      puls_durchschnitt: 68,
      puls_max: 165,
      workouts: 1,
      updated_by: "whoop",
    })
  })

  it("writes null for every value a day lacks, so a merge removes it", () => {
    const properties = renderDayProperties(EMPTY_DAY)
    const setKeys = Object.entries(properties)
      .filter(([, value]) => value !== null)
      .map(([key]) => key)

    expect(setKeys).toEqual(["type", "datum", "updated_by"])
    expect(Object.keys(properties)).toEqual(Object.keys(renderDayProperties(DAY)))
  })

  it("marks a day WHOOP is still calibrating", () => {
    const calibrating: HealthDay = {
      ...DAY,
      recovery: DAY.recovery ? { ...DAY.recovery, calibrating: true } : null,
    }

    expect(renderDayProperties(calibrating).kalibrierung).toBe(true)
  })
})

describe("renderDaySection", () => {
  it("lists recovery, sleep, strain and workouts in German, then links the daily note", () => {
    const section = renderDaySection({
      day: DAY,
      dailyNoteTarget: "05 - Journal/2026-12-13",
      journalAnswers: null,
    })

    expect(section).toEqual(DAY_SECTION)
  })

  it("leaves out the daily note link when none can be named", () => {
    const section = renderDaySection({ day: DAY, dailyNoteTarget: null, journalAnswers: null })

    expect(section).toEqual([...DAY_SECTION.slice(0, 7), "", END_COMMENT])
  })

  it("shows naps on their own line", () => {
    const section = renderDaySection({
      day: { ...EMPTY_DAY, napAsleepMs: 1_500_000 },
      dailyNoteTarget: null,
      journalAnswers: null,
    })

    expect(section).toEqual(["## Whoop", "", "- Nickerchen: 0:25 h", "", END_COMMENT])
  })

  it("counts the journal answers and lists the questions answered yes in German order", () => {
    const section = renderDaySection({
      day: EMPTY_DAY,
      dailyNoteTarget: "05 - Journal/2026-12-14",
      journalAnswers: {
        "Zeit im Freien verbracht?": true,
        "Alkohol getrunken?": false,
        "Über 10.000 Schritte gegangen?": true,
        "Koffein getrunken?": true,
      },
    })

    expect(section).toEqual([
      "## Whoop",
      "",
      "- Logbuch: 3 × Ja · 1 × Nein",
      "- Logbuch mit Ja: Koffein getrunken? · Über 10.000 Schritte gegangen? · Zeit im Freien verbracht?",
      "",
      "Tagesnotiz: [[05 - Journal/2026-12-14|2026-12-14]]",
      "",
      END_COMMENT,
    ])
  })

  it("shows only the count when every journal question was answered no", () => {
    const section = renderDaySection({
      day: EMPTY_DAY,
      dailyNoteTarget: null,
      journalAnswers: { "Alkohol getrunken?": false, "Koffein getrunken?": false },
    })

    expect(section).toEqual(["## Whoop", "", "- Logbuch: 0 × Ja · 2 × Nein", "", END_COMMENT])
  })

  it("writes no journal line for a day without answers", () => {
    const section = renderDaySection({ day: EMPTY_DAY, dailyNoteTarget: null, journalAnswers: {} })

    expect(section).toEqual(["## Whoop", "", "", END_COMMENT])
  })
})

describe("mergeWhoopSection", () => {
  const section = ["## Whoop", "", "- Erholung: 70 %", "", END_COMMENT]

  it("writes the section alone into a new note", () => {
    expect(mergeWhoopSection(null, section)).toBe(`${section.join("\n")}\n`)
  })

  it("replaces the old section and keeps the owner's text below its end comment", () => {
    const body = [
      "## Whoop",
      "",
      "- Erholung: 40 %",
      "",
      END_COMMENT,
      "Kopfschmerzen am Abend.",
      "",
    ].join("\n")

    expect(mergeWhoopSection(body, section)).toBe(
      [...section, "", "Kopfschmerzen am Abend.", ""].join("\n"),
    )
  })

  it("keeps the owner's sections after the Whoop section", () => {
    const body = [
      "## Whoop",
      "",
      "- alt",
      "",
      END_COMMENT,
      "",
      "## Notizen",
      "",
      "Gut geschlafen.",
      "",
    ].join("\n")

    expect(mergeWhoopSection(body, section)).toBe(
      [...section, "", "## Notizen", "", "Gut geschlafen.", ""].join("\n"),
    )
  })

  it("keeps text above the section", () => {
    const body = ["# 13. Dezember", "", "## Whoop", "", "- alt", "", END_COMMENT, ""].join("\n")

    expect(mergeWhoopSection(body, section)).toBe(["# 13. Dezember", "", ...section, ""].join("\n"))
  })

  it("ends a section whose end comment was removed at the next heading", () => {
    const body = ["## Whoop", "", "- alt", "", "## Notizen", "Text", ""].join("\n")

    expect(mergeWhoopSection(body, section)).toBe(
      [...section, "", "## Notizen", "Text", ""].join("\n"),
    )
  })

  it("puts the section on top of a note that has none", () => {
    const body = ["", "Eigene Zeile", ""].join("\n")

    expect(mergeWhoopSection(body, section)).toBe([...section, "", "Eigene Zeile", ""].join("\n"))
  })

  it("leaves a Whoop heading inside a code block alone", () => {
    const body = ["```", "## Whoop", "```", ""].join("\n")

    expect(mergeWhoopSection(body, section)).toBe(
      [...section, "", "```", "## Whoop", "```", ""].join("\n"),
    )
  })
})

describe("toSportName", () => {
  it.each([
    { label: "a listed sport", sport: "running", name: "Laufen" },
    {
      label: "a listed sport in other letter case",
      sport: "Functional-Fitness",
      name: "Functional Fitness",
    },
    { label: "an unlisted sport", sport: "ice-hockey", name: "ice hockey" },
  ])("names $label", ({ sport, name }) => {
    expect(toSportName(sport)).toBe(name)
  })
})

describe("describeAlert", () => {
  const MEDICAL_ADVICE =
    "Halten die Werte an oder fühlst du dich unwohl, lass das ärztlich abklären."

  it("names each body signal against its baseline, for a single day", () => {
    const text = describeAlert({
      kind: "body_strain",
      since: "2026-12-01",
      date: "2026-12-01",
      signals: [
        { metric: "resting_heart_rate", value: 60, baseline: 55 },
        { metric: "hrv", value: 42.5, baseline: 50 },
        { metric: "respiratory_rate", value: 15.2, baseline: 14 },
        { metric: "skin_temp", value: 34.1, baseline: 33.5 },
      ],
    })

    expect(text).toBe(
      `Körperwerte außerhalb deines Normalbereichs (am 01.12.): Ruhepuls 60 statt üblich 55, HRV 42,5 ms statt üblich 50 ms, Atemfrequenz 15,2/min statt üblich 14/min, Hauttemperatur 34,1 °C statt üblich 33,5 °C. ${MEDICAL_ADVICE}`,
    )
  })

  it("lists the recoveries of a low run since its first day", () => {
    const text = describeAlert({
      kind: "low_recovery",
      since: "2026-12-01",
      date: "2026-12-03",
      recoveries: [30, 25, 33],
    })

    expect(text).toBe(
      `Erholung 3 Tage in Folge im roten Bereich (seit 01.12.): 30 %, 25 %, 33 %. ${MEDICAL_ADVICE}`,
    )
  })

  it("counts the poor nights without medical advice", () => {
    const text = describeAlert({
      kind: "sleep_deficit",
      since: "2026-12-01",
      date: "2026-12-04",
      poorNights: 3,
      nights: 4,
    })

    expect(text).toBe(
      "In 3 der letzten 4 Nächte zu wenig Schlaf (Schlafleistung unter 70 %, seit 01.12.).",
    )
  })

  it("states the HRV decline in percent", () => {
    const text = describeAlert({
      kind: "hrv_decline",
      since: "2026-12-01",
      date: "2026-12-07",
      recentMedian: 42,
      baseline: 50,
    })

    expect(text).toBe(
      `HRV seit 01.12. im Mittel 42 ms statt üblich 50 ms (−16 %). ${MEDICAL_ADVICE}`,
    )
  })
})
