/** The German text the health module writes for the owner:
 *  - The vault note of one WHOOP day: properties for searches and Bases
 *    views, and a `## Whoop` section the sync owns. Text the owner adds
 *    outside that section stays when the sync writes the day again.
 *  - Every property the sync writes is listed on every write, with null for a
 *    value the day lacks, so a merge removes a value that is gone.
 *  - The note's name ends in ` Whoop`, so its date never shares a name with
 *    the daily note and `[[2026-12-13]]` keeps opening the daily note.
 *  - The section lists the journal questions answered yes and counts the
 *    ones answered no, so a vault search for a question finds the days it
 *    was answered yes.
 *  - An alert reads as one sentence of deviations from the owner's own
 *    baseline. Alerts about body signals end with the advice to see a doctor
 *    when the values persist. */

import { DateTime } from "luxon"
import { parseHeadings } from "../obsidian-markdown/headings.js"
import { splitIntoLines } from "../obsidian-markdown/lines.js"
import { roundOrNull } from "./health-analysis.js"
import type { BodySignal, HealthAlert } from "./health-analysis.js"
import type { HealthDay, RecoveryMetrics, SleepMetrics, WorkoutSummary } from "./health-days.js"
import type { JournalAnswers } from "./whoop-journal.js"

const DAY_NOTE_TYPE = "whoop-tag"

const WHOOP_SECTION_HEADING = "Whoop"

/** The last line of the section, an Obsidian comment that reading view hides.
 *  Text below it is the owner's, even without a heading of its own. */
const WHOOP_SECTION_END =
  "%% Ende des Whoop-Abschnitts. Eigene Notizen darunter bleiben erhalten. %%"

/** The writer label of every note the sync writes. */
export const WHOOP_WRITER = "whoop"

// The food-energy conversion: 1 kcal = 4.184 kJ.
const KILOJOULES_PER_KILOCALORIE = 4.184

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000

/** WHOOP's sport names, as the app shows them in German. A name not listed
 *  is shown with its dashes as spaces. */
const SPORT_NAMES_DE: Readonly<Record<string, string>> = {
  running: "Laufen",
  cycling: "Radfahren",
  walking: "Gehen",
  hiking: "Wandern",
  swimming: "Schwimmen",
  weightlifting: "Krafttraining",
  "functional-fitness": "Functional Fitness",
  yoga: "Yoga",
  pilates: "Pilates",
  rowing: "Rudern",
  spin: "Spinning",
  hiit: "HIIT",
  boxing: "Boxen",
  soccer: "Fußball",
  tennis: "Tennis",
  basketball: "Basketball",
  climbing: "Klettern",
  stretching: "Dehnen",
  meditation: "Meditation",
  activity: "Aktivität",
  workout: "Workout",
}

export const dayNotePath = (healthFolder: string, date: string): string => {
  return `${healthFolder}/Whoop/${date.slice(0, 4)}/${date} Whoop.md`
}

/** The goals note, whose properties set the owner's health goals. */
export const goalsNotePath = (healthFolder: string): string => {
  return `${healthFolder}/Gesundheitsziele.md`
}

const toHours = (milliseconds: number): number | null => roundOrNull(milliseconds / MS_PER_HOUR, 1)

const toMinutes = (milliseconds: number): number => Math.round(milliseconds / MS_PER_MINUTE)

const toKilocalories = (kilojoule: number): number =>
  Math.round(kilojoule / KILOJOULES_PER_KILOCALORIE)

/** `HH:mm` of a local ISO time. */
export const toClockTime = (localIso: string): string => {
  return DateTime.fromISO(localIso, { setZone: true }).toFormat("HH:mm")
}

const GERMAN_NUMBER = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 })

/** A number as German text, with at most one decimal (`1.747`, `13,9`). */
export const formatNumber = (value: number): string => GERMAN_NUMBER.format(value)

/** `h:mm` of a whole number of minutes, zero or more. */
export const formatMinutes = (totalMinutes: number): string => {
  const minutes = String(totalMinutes % 60).padStart(2, "0")
  return `${Math.floor(totalMinutes / 60)}:${minutes}`
}

/** `h:mm` of a duration. */
const formatDuration = (milliseconds: number): string => formatMinutes(toMinutes(milliseconds))

export const toSportName = (sport: string): string => {
  const sportKey = sport.trim().toLowerCase()
  return SPORT_NAMES_DE[sportKey] ?? sportKey.replaceAll("-", " ")
}

const renderRecoveryProperties = (recovery: RecoveryMetrics | null): Record<string, unknown> => ({
  recovery: roundOrNull(recovery?.score, 0),
  hrv: roundOrNull(recovery?.hrvMs, 1),
  ruhepuls: roundOrNull(recovery?.restingHeartRate, 0),
  spo2: roundOrNull(recovery?.spo2Percent, 1),
  hauttemperatur: roundOrNull(recovery?.skinTempCelsius, 1),
  kalibrierung: recovery?.calibrating ? true : null,
})

const SLEEP_PROPERTY_KEYS = [
  "schlaf_stunden",
  "schlafbedarf_stunden",
  "schlaf_leistung",
  "schlaf_effizienz",
  "schlaf_konstanz",
  "tiefschlaf_minuten",
  "rem_minuten",
  "leichtschlaf_minuten",
  "wach_minuten",
  "stoerungen",
  "atemfrequenz",
  "einschlafen",
  "aufwachen",
] as const

const renderSleepProperties = (sleep: SleepMetrics | null): Record<string, unknown> => {
  if (!sleep) return Object.fromEntries(SLEEP_PROPERTY_KEYS.map((key) => [key, null]))

  const sleepProperties: Record<(typeof SLEEP_PROPERTY_KEYS)[number], unknown> = {
    schlaf_stunden: toHours(sleep.asleepMs),
    schlafbedarf_stunden: toHours(sleep.needMs),
    schlaf_leistung: roundOrNull(sleep.performancePercent, 0),
    schlaf_effizienz: roundOrNull(sleep.efficiencyPercent, 0),
    schlaf_konstanz: roundOrNull(sleep.consistencyPercent, 0),
    tiefschlaf_minuten: toMinutes(sleep.deepMs),
    rem_minuten: toMinutes(sleep.remMs),
    leichtschlaf_minuten: toMinutes(sleep.lightMs),
    wach_minuten: toMinutes(sleep.awakeMs),
    stoerungen: sleep.disturbances,
    atemfrequenz: roundOrNull(sleep.respiratoryRate, 1),
    einschlafen: toClockTime(sleep.start),
    aufwachen: toClockTime(sleep.end),
  }
  return sleepProperties
}

const renderStrainProperties = (day: HealthDay): Record<string, unknown> => {
  const { strain, workouts } = day
  const hasActivity = strain !== null || workouts.length > 0

  return {
    strain: roundOrNull(strain?.score, 1),
    kalorien: strain ? toKilocalories(strain.kilojoule) : null,
    puls_durchschnitt: roundOrNull(strain?.averageHeartRate, 0),
    puls_max: roundOrNull(strain?.maxHeartRate, 0),
    workouts: hasActivity ? workouts.length : null,
  }
}

/** The properties the sync writes on a day note, every key on every day. */
export const renderDayProperties = (day: HealthDay): Record<string, unknown> => ({
  type: DAY_NOTE_TYPE,
  datum: day.date,
  ...renderRecoveryProperties(day.recovery),
  ...renderSleepProperties(day.sleep),
  nickerchen_minuten: day.napAsleepMs > 0 ? toMinutes(day.napAsleepMs) : null,
  ...renderStrainProperties(day),
  updated_by: WHOOP_WRITER,
})

const joinParts = (parts: ReadonlyArray<string | null>): string => {
  return parts.filter((part) => part !== null).join(" · ")
}

const renderRecoveryLine = (day: HealthDay): string | null => {
  const { recovery } = day

  if (!recovery) return null

  const recoveryLine = joinParts([
    `Erholung: ${formatNumber(Math.round(recovery.score))} %`,
    `HRV ${formatNumber(recovery.hrvMs)} ms`,
    `Ruhepuls ${formatNumber(Math.round(recovery.restingHeartRate))}`,
    recovery.spo2Percent === null ? null : `SpO2 ${formatNumber(recovery.spo2Percent)} %`,
    recovery.skinTempCelsius === null ? null : `Haut ${formatNumber(recovery.skinTempCelsius)} °C`,
  ])
  const calibrationNote = recovery.calibrating ? " (Whoop lernt deine Werte noch)" : ""
  return `- ${recoveryLine}${calibrationNote}`
}

const renderSleepLines = (sleep: SleepMetrics | null): string[] => {
  if (!sleep) return []

  const sleepLine = joinParts([
    `Schlaf: ${formatDuration(sleep.asleepMs)} h von ${formatDuration(sleep.needMs)} h Bedarf`,
    `${toClockTime(sleep.start)}–${toClockTime(sleep.end)}`,
    sleep.performancePercent === null
      ? null
      : `Leistung ${formatNumber(Math.round(sleep.performancePercent))} %`,
    sleep.efficiencyPercent === null
      ? null
      : `Effizienz ${formatNumber(Math.round(sleep.efficiencyPercent))} %`,
    sleep.consistencyPercent === null
      ? null
      : `Konstanz ${formatNumber(Math.round(sleep.consistencyPercent))} %`,
    sleep.respiratoryRate === null ? null : `Atmung ${formatNumber(sleep.respiratoryRate)}/min`,
  ])
  const stagesLine = joinParts([
    `Tief ${formatDuration(sleep.deepMs)}`,
    `REM ${formatDuration(sleep.remMs)}`,
    `Leicht ${formatDuration(sleep.lightMs)}`,
    `Wach ${formatDuration(sleep.awakeMs)}`,
    `${sleep.disturbances} Störungen`,
  ])
  return [`- ${sleepLine}`, `- Schlafphasen: ${stagesLine}`]
}

const renderWorkoutLine = (workout: WorkoutSummary): string => {
  const workoutLine = joinParts([
    `${toSportName(workout.sport)} ${toClockTime(workout.start)}`,
    `${workout.durationMinutes} min`,
    workout.strain === null ? null : `Strain ${formatNumber(workout.strain)}`,
    workout.averageHeartRate === null
      ? null
      : `Puls Ø ${formatNumber(Math.round(workout.averageHeartRate))}`,
    workout.distanceMeter ? `${formatNumber(workout.distanceMeter / 1000)} km` : null,
  ])
  return `- Workout: ${workoutLine}`
}

/** The `## Whoop` section around `contentLines`, closed by the end comment
 *  that `mergeWhoopSection` looks for. */
export const toWhoopSection = (contentLines: readonly string[]): string[] => {
  return [`## ${WHOOP_SECTION_HEADING}`, "", ...contentLines, "", WHOOP_SECTION_END]
}

const GERMAN_COLLATOR = new Intl.Collator("de-DE")

/** A day's journal questions by answer, each list in German alphabetical
 *  order. */
export const splitJournalAnswers = (
  journalAnswers: JournalAnswers,
): { yes: string[]; no: string[] } => {
  const answers = Object.entries(journalAnswers)
  const questionsAnswered = (answer: boolean): string[] => {
    return answers
      .filter(([, answeredYes]) => answeredYes === answer)
      .map(([question]) => question)
      .toSorted(GERMAN_COLLATOR.compare)
  }
  return { yes: questionsAnswered(true), no: questionsAnswered(false) }
}

/** The journal's lines: the count of yes and no answers, then the questions
 *  answered yes. None for a day without answers. */
const renderJournalLines = (journalAnswers: JournalAnswers | null): string[] => {
  const { yes, no } = splitJournalAnswers(journalAnswers ?? {})

  if (yes.length === 0 && no.length === 0) return []

  const countLine = `- Logbuch: ${yes.length} × Ja · ${no.length} × Nein`
  const yesLine = yes.length > 0 ? [`- Logbuch mit Ja: ${yes.join(" · ")}`] : []
  return [countLine, ...yesLine]
}

/** The `## Whoop` section of a day note, as lines. `dailyNoteTarget` is the
 *  daily note's vault path without `.md`, or null when none can be named;
 *  `journalAnswers` are the day's journal answers, or null when it has none. */
export const renderDaySection = (params: {
  day: HealthDay
  dailyNoteTarget: string | null
  journalAnswers: JournalAnswers | null
}): string[] => {
  const { day, dailyNoteTarget } = params
  const { strain } = day
  const strainLine = strain
    ? `- ${joinParts([
        `Belastung: Strain ${formatNumber(strain.score)}`,
        `${formatNumber(toKilocalories(strain.kilojoule))} kcal`,
        `Puls Ø ${formatNumber(Math.round(strain.averageHeartRate))}`,
        `max ${formatNumber(Math.round(strain.maxHeartRate))}`,
      ])}`
    : null
  const napLine = day.napAsleepMs > 0 ? `- Nickerchen: ${formatDuration(day.napAsleepMs)} h` : null
  const dataLines = [
    renderRecoveryLine(day),
    ...renderSleepLines(day.sleep),
    napLine,
    strainLine,
    ...day.workouts.map(renderWorkoutLine),
    ...renderJournalLines(params.journalAnswers),
  ].filter((line) => line !== null)
  const dailyNoteLine = dailyNoteTarget
    ? ["", `Tagesnotiz: [[${dailyNoteTarget}|${day.date}]]`]
    : []

  return toWhoopSection([...dataLines, ...dailyNoteLine])
}

/** Puts the section into a note body, keeping the rest of the body as it is:
 *  - in place of an existing `## Whoop` section, which ends at its end
 *    comment, or without one at the next heading of level 1 or 2;
 *  - else at the top of the body. */
export const mergeWhoopSection = (
  existingBody: string | null,
  sectionLines: readonly string[],
): string => {
  if (existingBody === null || existingBody.trim() === "") return `${sectionLines.join("\n")}\n`

  const lines = splitIntoLines(existingBody)
  const headings = parseHeadings(lines)
  const sectionHeading = headings.find(
    (heading) => heading.level === 2 && heading.text === WHOOP_SECTION_HEADING,
  )

  if (!sectionHeading) {
    const firstContentLine = lines.findIndex((line) => line.trim() !== "")
    return [...sectionLines, "", ...lines.slice(firstContentLine)].join("\n")
  }

  const nextSectionHeading = headings.find(
    (heading) => heading.startLine > sectionHeading.startLine && heading.level <= 2,
  )
  const searchEndLine = nextSectionHeading?.startLine ?? lines.length
  const endCommentLine = lines.findIndex(
    (line, lineIndex) =>
      lineIndex > sectionHeading.startLine &&
      lineIndex < searchEndLine &&
      line.trim() === WHOOP_SECTION_END,
  )
  const firstLineAfter = endCommentLine === -1 ? searchEndLine : endCommentLine + 1
  const linesBefore = lines.slice(0, sectionHeading.startLine)
  const linesAfter = lines.slice(firstLineAfter)
  const ownerTextStart = linesAfter.findIndex((line) => line.trim() !== "")

  // The section sits one blank line above the owner's text, or ends the body
  // with a newline when nothing follows it.
  const tail = ownerTextStart === -1 ? [""] : ["", ...linesAfter.slice(ownerTextStart)]
  return [...linesBefore, ...sectionLines, ...tail].join("\n")
}

const MEDICAL_ADVICE = "Halten die Werte an oder fühlst du dich unwohl, lass das ärztlich abklären."

/** `13.12.` of an ISO date. */
const formatShortDate = (isoDate: string): string => {
  return DateTime.fromISO(isoDate).toFormat("dd.MM.")
}

/** `seit 11.12.` for a run of days, `am 13.12.` for a single day. */
const formatSpan = (since: string, date: string): string => {
  return since === date ? `am ${formatShortDate(date)}` : `seit ${formatShortDate(since)}`
}

const formatSignedPercent = (value: number, baseline: number): string => {
  const percent = Math.round((value / baseline - 1) * 100)
  return percent < 0 ? `−${Math.abs(percent)} %` : `+${percent} %`
}

const describeBodySignal = (signal: BodySignal): string => {
  const value = formatNumber(signal.value)
  const baseline = formatNumber(signal.baseline)

  switch (signal.metric) {
    case "resting_heart_rate":
      return `Ruhepuls ${value} statt üblich ${baseline}`
    case "hrv":
      return `HRV ${value} ms statt üblich ${baseline} ms`
    case "respiratory_rate":
      return `Atemfrequenz ${value}/min statt üblich ${baseline}/min`
    case "skin_temp":
      return `Hauttemperatur ${value} °C statt üblich ${baseline} °C`
  }
}

/** One sentence for the owner, naming deviations and never a condition. */
export const describeAlert = (alert: HealthAlert): string => {
  const span = formatSpan(alert.since, alert.date)

  switch (alert.kind) {
    case "body_strain":
      return `Körperwerte außerhalb deines Normalbereichs (${span}): ${alert.signals.map(describeBodySignal).join(", ")}. ${MEDICAL_ADVICE}`
    case "low_recovery":
      return `Erholung ${alert.recoveries.length} Tage in Folge im roten Bereich (${span}): ${alert.recoveries.map((recovery) => `${formatNumber(Math.round(recovery))} %`).join(", ")}. ${MEDICAL_ADVICE}`
    case "sleep_deficit":
      return `In ${alert.poorNights} der letzten ${alert.nights} Nächte zu wenig Schlaf (Schlafleistung unter 70 %, ${span}).`
    case "hrv_decline":
      return `HRV ${span} im Mittel ${formatNumber(alert.recentMedian)} ms statt üblich ${formatNumber(alert.baseline)} ms (${formatSignedPercent(alert.recentMedian, alert.baseline)}). ${MEDICAL_ADVICE}`
  }
}
