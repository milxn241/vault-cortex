/** The weekly report the sync writes for the owner, in German, one note per
 *  ISO week:
 *  - The name ends in ` Whoop` (`2026-W50 Whoop`), so it never shares a name
 *    with the weekly review `2026-W50` that embeds it.
 *  - The properties hold the week's medians for Bases views across weeks,
 *    every key on every write, with null for a value the week lacks.
 *  - The `## Whoop` section is the sync's, as on a day note: the week against
 *    the baseline before it, bedtimes, workouts, alerts, goal progress and a
 *    row per day. */

import { DateTime } from "luxon"
import type { WeekdayNumbers } from "luxon"
import { listDates, readMetric, roundOrNull, roundTo } from "./health-analysis.js"
import type { BedtimeSummary, HealthMetric } from "./health-analysis.js"
import type { HealthDay, WorkoutSummary } from "./health-days.js"
import {
  dayNotePath,
  describeAlert,
  formatMinutes,
  formatNumber,
  goalsNotePath,
  toClockTime,
  toSportName,
  toWhoopSection,
  WHOOP_WRITER,
} from "./health-notes.js"
import type { WeekAlert, WeekGoalProgress, WeekMetric, WeekSummary } from "./health-weeks.js"

const WEEK_NOTE_TYPE = "whoop-woche"

const MD_EXTENSION = ".md"
const MINUTES_PER_HOUR = 60

/** The cell text of a value the week or day lacks. */
const NO_VALUE = "–"
const MINUS_SIGN = "−"

const WEEKDAY_NAMES: Readonly<Record<WeekdayNumbers, string>> = {
  1: "Mo",
  2: "Di",
  3: "Mi",
  4: "Do",
  5: "Fr",
  6: "Sa",
  7: "So",
}

/** How the tables show a metric: whole numbers, tenths, or hours as `h:mm`. */
type ValueShape = "whole" | "tenths" | "hours"

type MetricFormat = Readonly<{ label: string; shape: ValueShape; unit: string }>

const METRIC_FORMATS: Readonly<Record<HealthMetric, MetricFormat>> = {
  recovery: { label: "Erholung", shape: "whole", unit: " %" },
  hrv: { label: "HRV", shape: "tenths", unit: " ms" },
  resting_heart_rate: { label: "Ruhepuls", shape: "whole", unit: "" },
  respiratory_rate: { label: "Atemfrequenz", shape: "tenths", unit: "/min" },
  skin_temp: { label: "Hauttemperatur", shape: "tenths", unit: " °C" },
  sleep_hours: { label: "Schlaf", shape: "hours", unit: " h" },
  sleep_performance: { label: "Schlafleistung", shape: "whole", unit: " %" },
  strain: { label: "Strain", shape: "tenths", unit: "" },
}

const DAY_TABLE_HEADER = [
  "Tag",
  "Erholung",
  "HRV",
  "Ruhepuls",
  "Schlaf",
  "Einschlafen",
  "Strain",
  "Workouts",
] as const

export const weekNotePath = (healthFolder: string, weekLabel: string): string => {
  return `${healthFolder}/Wochen/${weekLabel} Whoop.md`
}

/** A note's vault path as a link target, which leaves out `.md`. */
const toLinkTarget = (notePath: string): string => notePath.slice(0, -MD_EXTENSION.length)

/** `Mo 07.12.` of an ISO date. */
const formatDayLabel = (date: string): string => {
  const day = DateTime.fromISO(date, { zone: "utc" })

  if (!day.isValid) throw new Error(`not an ISO date: ${date}`)
  return `${WEEKDAY_NAMES[day.weekday]} ${day.toFormat("dd.MM.")}`
}

const medianOf = (metrics: readonly WeekMetric[], metric: HealthMetric): number | null => {
  return metrics.find((weekMetric) => weekMetric.metric === metric)?.median ?? null
}

/** The properties the sync writes on a week note: the week's medians,
 *  rounded as on a day note, every key on every week. */
export const renderWeekProperties = (summary: WeekSummary): Record<string, unknown> => {
  const { metrics } = summary

  return {
    type: WEEK_NOTE_TYPE,
    woche: summary.week.label,
    von: summary.week.start,
    bis: summary.week.end,
    tage_mit_daten: summary.days.length,
    recovery: roundOrNull(medianOf(metrics, "recovery"), 0),
    hrv: roundOrNull(medianOf(metrics, "hrv"), 1),
    ruhepuls: roundOrNull(medianOf(metrics, "resting_heart_rate"), 0),
    atemfrequenz: roundOrNull(medianOf(metrics, "respiratory_rate"), 1),
    hauttemperatur: roundOrNull(medianOf(metrics, "skin_temp"), 1),
    schlaf_stunden: roundOrNull(medianOf(metrics, "sleep_hours"), 1),
    schlaf_leistung: roundOrNull(medianOf(metrics, "sleep_performance"), 0),
    strain: roundOrNull(medianOf(metrics, "strain"), 1),
    einschlafen: summary.bedtimes?.median ?? null,
    workouts: summary.workouts,
    hinweise: summary.alerts.length,
    updated_by: WHOOP_WRITER,
  }
}

/** A value as the tables show it, hours as whole minutes, so a difference
 *  matches the two values beside it. */
const toShownValue = (value: number, shape: ValueShape): number => {
  switch (shape) {
    case "whole":
      return Math.round(value)
    case "tenths":
      return roundTo(value, 1)
    case "hours":
      return Math.round(value * MINUTES_PER_HOUR)
  }
}

/** A shown value, or the size of a difference, without its unit. */
const formatShownValue = (shownValue: number, shape: ValueShape): string => {
  return shape === "hours" ? formatMinutes(shownValue) : formatNumber(shownValue)
}

const formatMetricValue = (value: number | null, format: MetricFormat): string => {
  if (value === null) return NO_VALUE
  return `${formatShownValue(toShownValue(value, format.shape), format.shape)}${format.unit}`
}

/** `+3,5`, `−0:30` or `±0`: the week's median against the baseline, as the
 *  table shows both. */
const formatDifference = (weekMetric: WeekMetric, format: MetricFormat): string => {
  if (weekMetric.median === null || weekMetric.baseline === null) return NO_VALUE

  const shownMedian = toShownValue(weekMetric.median, format.shape)
  const shownBaseline = toShownValue(weekMetric.baseline, format.shape)
  const difference = roundTo(shownMedian - shownBaseline, 1)

  if (difference === 0) return "±0"

  const sign = difference < 0 ? MINUS_SIGN : "+"
  return `${sign}${formatShownValue(Math.abs(difference), format.shape)}`
}

const toTableRow = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`

const renderMetricTable = (metrics: readonly WeekMetric[]): string[] => {
  const renderMetricRow = (weekMetric: WeekMetric): string => {
    const format = METRIC_FORMATS[weekMetric.metric]
    return toTableRow([
      format.label,
      formatMetricValue(weekMetric.median, format),
      formatMetricValue(weekMetric.baseline, format),
      formatDifference(weekMetric, format),
    ])
  }

  return [
    toTableRow(["Wert", "Woche", "Normalwert", "Unterschied"]),
    toTableRow(["---", "---", "---", "---"]),
    ...metrics.map(renderMetricRow),
  ]
}

/** `Woche 50 · Mo 07.12. bis So 13.12.2026`, and while the week runs, the
 *  date its figures reach. */
const renderWeekHeader = (summary: WeekSummary): string => {
  const { week } = summary
  const weekNumber = DateTime.fromISO(week.start, { zone: "utc" }).weekNumber
  const span = `${formatDayLabel(week.start)} bis ${formatDayLabel(week.end)}${week.end.slice(0, 4)}`
  const runningWeek =
    summary.through < week.end ? ` · laufende Woche, Stand ${formatDayLabel(summary.through)}` : ""

  return `Woche ${weekNumber} · ${span}${runningWeek}`
}

/** The dates up to the summary's last one that have no WHOOP data, or null
 *  when every one has. */
const renderMissingDatesLine = (summary: WeekSummary): string | null => {
  const datesWithData = new Set(summary.days.map((day) => day.date))
  const missingDates = listDates(summary.week.start, summary.through).filter(
    (date) => !datesWithData.has(date),
  )

  if (missingDates.length === 0) return null
  return `Keine Whoop-Daten: ${missingDates.map(formatDayLabel).join(", ")}`
}

const renderBedtimeLine = (bedtimes: BedtimeSummary | null): string | null => {
  if (!bedtimes) return null
  return `- Einschlafen: im Median ${bedtimes.median}, frühestens ${bedtimes.earliest}, spätestens ${bedtimes.latest}`
}

/** `Laufen 2×, Krafttraining`, in the order the sports first appear. */
const formatSports = (workouts: readonly WorkoutSummary[]): string => {
  const countsBySport = new Map<string, number>()

  for (const workout of workouts) {
    const sport = toSportName(workout.sport)
    countsBySport.set(sport, (countsBySport.get(sport) ?? 0) + 1)
  }
  return [...countsBySport]
    .map(([sport, count]) => (count === 1 ? sport : `${sport} ${count}×`))
    .join(", ")
}

const renderWorkoutLine = (days: readonly HealthDay[]): string => {
  const workouts = days.flatMap((day) => day.workouts)

  if (workouts.length === 0) return "- Workouts: keine"
  return `- Workouts: ${workouts.length} (${formatSports(workouts)})`
}

const renderAlertLines = (alerts: readonly WeekAlert[]): string[] => {
  if (alerts.length === 0) return ["- Hinweise: keine"]

  return alerts.map(({ alert, heldOnDays }) => {
    const dayWord = heldOnDays === 1 ? "Tag" : "Tagen"
    return `- Hinweis an ${heldOnDays} ${dayWord}: ${describeAlert(alert)}`
  })
}

/** `in 3 von 7 Nächten`, with the median when there is one. */
const formatNightCount = (params: {
  nightsReached: number
  nights: number
  median: string | null
}): string => {
  const medianText = params.median === null ? "" : `, im Median ${params.median}`
  return `in ${params.nightsReached} von ${params.nights} Nächten${medianText}`
}

const renderGoalLines = (goals: WeekGoalProgress | null, goalsLink: string): string[] => {
  if (!goals) return [`Noch keine messbaren Ziele in ${goalsLink}.`]

  const { sleepHours, bedtime, workouts } = goals
  const sleepLine = sleepHours
    ? `- Schlaf ab ${formatNumber(sleepHours.goal)} h: ${formatNightCount({
        nightsReached: sleepHours.nightsReached,
        nights: sleepHours.nights,
        median:
          sleepHours.median === null
            ? null
            : formatMetricValue(sleepHours.median, METRIC_FORMATS.sleep_hours),
      })}`
    : null
  const bedtimeLine = bedtime
    ? `- Einschlafen bis ${bedtime.goal}: ${formatNightCount(bedtime)}`
    : null
  const workoutLine = workouts
    ? `- Workouts pro Woche: ${workouts.count} von ${formatNumber(workouts.goal)}`
    : null

  return [sleepLine, bedtimeLine, workoutLine].filter((line) => line !== null)
}

const renderDayRow = (params: {
  date: string
  day: HealthDay | undefined
  healthFolder: string
}): string => {
  const { date, day } = params
  const dayLabel = formatDayLabel(date)

  if (!day) return toTableRow([dayLabel, ...DAY_TABLE_HEADER.slice(1).map(() => NO_VALUE)])

  // A table cell escapes the pipe between a link's target and its text.
  const dayLink = `[[${toLinkTarget(dayNotePath(params.healthFolder, date))}\\|${dayLabel}]]`
  const formatDayMetric = (metric: HealthMetric): string => {
    return formatMetricValue(readMetric(day, metric), METRIC_FORMATS[metric])
  }

  return toTableRow([
    dayLink,
    formatDayMetric("recovery"),
    formatDayMetric("hrv"),
    formatDayMetric("resting_heart_rate"),
    formatDayMetric("sleep_hours"),
    day.sleep ? toClockTime(day.sleep.start) : NO_VALUE,
    formatDayMetric("strain"),
    day.workouts.length > 0 ? formatSports(day.workouts) : NO_VALUE,
  ])
}

/** One row per date from Monday through the summary's last date, with a
 *  link to the day's note when the date has data. */
const renderDayTable = (summary: WeekSummary, healthFolder: string): string[] => {
  const daysByDate = new Map(summary.days.map((day) => [day.date, day]))
  const dates = listDates(summary.week.start, summary.through)

  return [
    toTableRow(DAY_TABLE_HEADER),
    toTableRow(DAY_TABLE_HEADER.map(() => "---")),
    ...dates.map((date) => renderDayRow({ date, day: daysByDate.get(date), healthFolder })),
  ]
}

/** The `## Whoop` section of a week note, as lines. */
export const renderWeekSection = (summary: WeekSummary, healthFolder: string): string[] => {
  const goalsLink = `[[${toLinkTarget(goalsNotePath(healthFolder))}|Gesundheitsziele]]`
  const missingDatesLine = renderMissingDatesLine(summary)
  const bedtimeLine = renderBedtimeLine(summary.bedtimes)

  return toWhoopSection([
    renderWeekHeader(summary),
    ...(missingDatesLine ? [missingDatesLine] : []),
    "",
    ...renderMetricTable(summary.metrics),
    "",
    "Woche: Median der Tage dieser Woche. Normalwert: Median der 30 Tage vor der Woche.",
    "",
    ...(bedtimeLine ? [bedtimeLine] : []),
    renderWorkoutLine(summary.days),
    ...renderAlertLines(summary.alerts),
    "",
    "### Ziele",
    "",
    ...renderGoalLines(summary.goals, goalsLink),
    "",
    "### Tage",
    "",
    ...renderDayTable(summary, healthFolder),
  ])
}
