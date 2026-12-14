/** The health tools' use cases over the stored WHOOP days and the owner's
 *  notes, each returning its JSON shape:
 *  - the overview: the connection, the newest day against the baselines, the
 *    active alerts, goal progress and body measurements;
 *  - a range of days with their context: WHOOP values, journal answers,
 *    daily note properties and the decisions made that day;
 *  - patterns: the days after each context factor or journal question
 *    against the other days, per metric, with the day count on both sides;
 *  - the active alerts alone, for the context lookup.
 *  The days are rebuilt from the store only after a sync run succeeded. */

import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import { toIsoDate } from "../../utils/iso-time.js"
import { describeNonCalendarDate, STRICT_ISO_DATE_RE } from "../vault-operations/daily-notes.js"
import type { DailyNotesEnvSettings } from "../vault-operations/daily-notes.js"
import {
  compareGroups,
  computeBaseline,
  countDates,
  findActiveAlerts,
  findGoalProgress,
  HEALTH_METRICS,
  listDates,
  readMetric,
  roundOrNull,
  roundTo,
  shiftDate,
} from "./health-analysis.js"
import type { GoalProgress, GroupComparison, HealthAlert, HealthMetric } from "./health-analysis.js"
import { healthContext } from "./health-context.js"
import type { DayContext, Decision } from "./health-context.js"
import { buildHealthDays } from "./health-days.js"
import type { HealthDay, WorkoutSummary } from "./health-days.js"
import {
  describeAlert,
  goalsNotePath,
  splitJournalAnswers,
  toClockTime,
  toSportName,
} from "./health-notes.js"
import {
  bodyMeasurementStateSchema,
  journalStateSchema,
  syncProgressSchema,
} from "./health-state.js"
import type { BodyMeasurementState, JournalState } from "./health-state.js"
import type { HealthStore } from "./health-store.js"
import type { JournalAnswers, JournalDays } from "./whoop-journal.js"
import type { WhoopConnectionStatus, WhoopTokenStore } from "./whoop-token-store.js"

export type AlertSummary = {
  kind: HealthAlert["kind"]
  since: string
  date: string
  message: string
}

type MetricReading = { value: number; baseline?: number; difference?: number }

type GoalsSummary = {
  from: string
  to: string
  sleep_hours?: { goal: number; nights: number; nights_reached: number; median?: number }
  bedtime?: { goal: string; nights: number; nights_reached: number; median?: string }
  workouts_per_week?: { goal: number; this_week: number; last_7_days: number }
}

type JournalSummary = {
  imported_at: string
  days: number
  first_date: string
  newest_date: string
  import_due?: true
}

type HealthOverview = {
  connection: WhoopConnectionStatus["state"]
  reconnect_reason?: string
  last_sync?: string
  sync_error?: string
  days_on_record: number
  first_date?: string
  newest_date?: string
  newest?: Partial<Record<HealthMetric, MetricReading>>
  alerts: AlertSummary[]
  goals?: GoalsSummary
  body?: { height_m?: number; weight_kg?: number; max_heart_rate?: number }
  journal?: JournalSummary
}

type WorkoutEntry = { sport: string; start: string; minutes: number; strain?: number }

type WhoopValues = Partial<Record<HealthMetric, number>> & {
  sleep_need_hours?: number
  bedtime?: string
  wake_time?: string
  nap_hours?: number
  workouts?: WorkoutEntry[]
}

type DayEntry = {
  date: string
  whoop?: WhoopValues
  journal?: { yes: string[]; no: string[] }
  daily_note?: string
  context?: Record<string, unknown>
  decisions?: string[]
}

type HealthDaysResult = { from: string; to: string; days: DayEntry[] }

type GroupEntry = { days: number; median: number }

type ComparisonEntry = {
  metric: HealthMetric
  with: GroupEntry
  without: GroupEntry
  difference: number
}

type PatternEntry = { factor: string; comparisons: ComparisonEntry[] }

type HealthPatternsResult = {
  from: string
  to: string
  metrics: HealthMetric[]
  patterns: PatternEntry[]
  too_little_data?: { factor: string; with_days: number; without_days: number }[]
}

/** A context factor: a name, and whether it held on a date (null when that is
 *  unknown). */
type Factor = { name: string; heldOn: (date: string) => boolean | null }

const MS_PER_HOUR = 3_600_000

/** The date ranges one call reads. Two months of days, each with its
 *  context, fit one answer; patterns need many days, up to two years. */
export const HEALTH_RANGE_LIMITS = {
  days: { defaultDays: 7, maxDays: 62 },
  patterns: { defaultDays: 365, maxDays: 730 },
} as const

const DEFAULT_PATTERN_METRICS: readonly HealthMetric[] = [
  "recovery",
  "hrv",
  "resting_heart_rate",
  "sleep_hours",
  "sleep_performance",
]

// A scale property (1 to 5) splits into its upper two steps and the rest.
const SCALE_MIN = 1
const SCALE_MAX = 5
const SCALE_HIGH_FROM = 4

/** The answer lists the strongest patterns first, and only this many: past
 *  that, an agent reads noise. */
export const MAX_PATTERNS = 12
const MAX_TOO_LITTLE_DATA = 20
// A factor seen on one day only is usually free text, not a habit.
const MIN_LISTED_FACTOR_DAYS = 2

const DECISION_FACTOR = "entscheidung"
const WORKOUT_FACTOR = "training"
const JOURNAL_FACTOR_PREFIX = "logbuch: "

// The journal comes only from the owner's uploads of WHOOP's export; after a
// month without one, the patterns miss the newest answers.
export const JOURNAL_IMPORT_DUE_DAYS = 30

const toHours = (milliseconds: number): number => roundTo(milliseconds / MS_PER_HOUR, 1)

const assertIsoDate = (date: string): void => {
  if (!STRICT_ISO_DATE_RE.test(date)) {
    throw new Error(`invalid date "${date}" — use YYYY-MM-DD format (e.g. "2026-05-13")`)
  }
  if (!DateTime.fromISO(date).isValid) throw new Error(describeNonCalendarDate(date))
}

/** The dates from `from` through `to`. A missing `to` is today, and a missing
 *  `from` lies `defaultDays` dates before `to`. */
const resolveRange = (params: {
  from: string | undefined
  to: string | undefined
  today: string
  defaultDays: number
  maxDays: number
}): { from: string; to: string } => {
  if (params.from !== undefined) assertIsoDate(params.from)
  if (params.to !== undefined) assertIsoDate(params.to)

  const to = params.to ?? params.today
  const from = params.from ?? shiftDate(to, 1 - params.defaultDays)

  if (from > to) throw new Error(`from (${from}) is after to (${to})`)

  const dateCount = countDates(from, to)

  if (dateCount > params.maxDays) {
    throw new Error(`the range holds ${dateCount} days; one call reads at most ${params.maxDays}`)
  }
  return { from, to }
}

const toAlertSummary = (alert: HealthAlert): AlertSummary => ({
  kind: alert.kind,
  since: alert.since,
  date: alert.date,
  message: describeAlert(alert),
})

/** Each metric of the newest day, with its baseline and the difference to
 *  it once the baseline exists. */
const readNewestMetrics = (
  days: readonly HealthDay[],
  newestDay: HealthDay,
): Partial<Record<HealthMetric, MetricReading>> => {
  const readings: Partial<Record<HealthMetric, MetricReading>> = {}

  for (const metric of HEALTH_METRICS) {
    const value = readMetric(newestDay, metric)
    const baseline = computeBaseline({ days, metric, date: newestDay.date })

    if (value === null) continue
    readings[metric] =
      baseline === null
        ? { value: roundTo(value, 1) }
        : {
            value: roundTo(value, 1),
            baseline: roundTo(baseline, 1),
            difference: roundTo(value - baseline, 1),
          }
  }
  return readings
}

const toGoalsSummary = (progress: GoalProgress): GoalsSummary => {
  const { sleepHours, bedtime, workouts } = progress
  const sleepMedian = roundOrNull(sleepHours?.median, 1)

  return {
    from: progress.from,
    to: progress.to,
    ...(sleepHours && {
      sleep_hours: {
        goal: sleepHours.goal,
        nights: sleepHours.nights,
        nights_reached: sleepHours.nightsReached,
        ...(sleepMedian !== null && { median: sleepMedian }),
      },
    }),
    ...(bedtime && {
      bedtime: {
        goal: bedtime.goal,
        nights: bedtime.nights,
        nights_reached: bedtime.nightsReached,
        ...(bedtime.median !== null && { median: bedtime.median }),
      },
    }),
    ...(workouts && {
      workouts_per_week: {
        goal: workouts.goal,
        this_week: workouts.thisWeek,
        last_7_days: workouts.lastSevenDays,
      },
    }),
  }
}

const toBodySummary = (body: BodyMeasurementState): HealthOverview["body"] => {
  const summary = {
    ...(body.heightMeter !== null && { height_m: body.heightMeter }),
    ...(body.weightKilogram !== null && { weight_kg: roundTo(body.weightKilogram, 1) }),
    ...(body.maxHeartRate !== null && { max_heart_rate: body.maxHeartRate }),
  }
  return Object.keys(summary).length > 0 ? summary : undefined
}

const toJournalSummary = (journal: JournalState, now: DateTime): JournalSummary | undefined => {
  const dates = Object.keys(journal.days).toSorted()
  const firstDate = dates.at(0)
  const newestDate = dates.at(-1)

  if (!firstDate || !newestDate) return undefined

  const importedAt = DateTime.fromISO(journal.importedAt)
  const isImportDue = importedAt < now.minus({ days: JOURNAL_IMPORT_DUE_DAYS })
  return {
    imported_at: journal.importedAt,
    days: dates.length,
    first_date: firstDate,
    newest_date: newestDate,
    ...(isImportDue && { import_due: true }),
  }
}

const toWorkoutEntry = (workout: WorkoutSummary): WorkoutEntry => {
  const strain = roundOrNull(workout.strain, 1)

  return {
    sport: toSportName(workout.sport),
    start: toClockTime(workout.start),
    minutes: workout.durationMinutes,
    ...(strain !== null && { strain }),
  }
}

const readMetricValues = (day: HealthDay): Partial<Record<HealthMetric, number>> => {
  const values: Partial<Record<HealthMetric, number>> = {}

  for (const metric of HEALTH_METRICS) {
    const value = readMetric(day, metric)

    if (value !== null) values[metric] = roundTo(value, 1)
  }
  return values
}

const toWhoopValues = (day: HealthDay): WhoopValues => {
  const { sleep } = day

  return {
    ...readMetricValues(day),
    ...(sleep && {
      sleep_need_hours: toHours(sleep.needMs),
      bedtime: toClockTime(sleep.start),
      wake_time: toClockTime(sleep.end),
    }),
    ...(day.napAsleepMs > 0 && { nap_hours: toHours(day.napAsleepMs) }),
    ...(day.workouts.length > 0 && { workouts: day.workouts.map(toWorkoutEntry) }),
  }
}

const toDayEntry = (params: {
  date: string
  day: HealthDay | undefined
  journalAnswers: JournalAnswers | undefined
  context: DayContext | undefined
  decisions: readonly Decision[]
}): DayEntry => {
  const { date, day, journalAnswers, context, decisions } = params
  const hasContextProperties = context !== undefined && Object.keys(context.properties).length > 0

  return {
    date,
    ...(day && { whoop: toWhoopValues(day) }),
    ...(journalAnswers && { journal: splitJournalAnswers(journalAnswers) }),
    ...(context && { daily_note: context.path }),
    ...(hasContextProperties && { context: { ...context.properties } }),
    ...(decisions.length > 0 && { decisions: decisions.map((decision) => decision.title) }),
  }
}

/** The text items of a property value: a text, or a list of texts. Null for
 *  any other value. */
const toTextItems = (value: unknown): string[] | null => {
  if (typeof value === "string") return value.trim() ? [value.trim()] : []
  if (!Array.isArray(value)) return null
  if (!value.every((item) => typeof item === "string")) return null
  return value.map((item) => item.trim()).filter((item) => item !== "")
}

const isScaleValue = (value: number): boolean => {
  return Number.isInteger(value) && value >= SCALE_MIN && value <= SCALE_MAX
}

/** The day properties of a date's daily note; null when the date has no
 *  daily note or the note has none, so the date counts as unknown. */
const readContextOn = (
  contexts: ReadonlyMap<string, DayContext>,
  date: string,
): Readonly<Record<string, unknown>> | null => {
  const properties = contexts.get(date)?.properties

  if (!properties || Object.keys(properties).length === 0) return null
  return properties
}

/** The factors the daily notes' properties form:
 *  - a yes/no property holds where it is true; a day with other day
 *    properties but not this one counts as without it;
 *  - a 1-to-5 scale holds at 4 or 5, and is unknown where it is missing;
 *  - each item of a text or list property holds where the property lists it. */
type PropertyKinds = {
  yesNoKeys: Set<string>
  /** Each number property, and whether every value it took fits the scale. */
  numberKeys: Map<string, boolean>
  textItemsByKey: Map<string, Set<string>>
}

const collectPropertyKinds = (contexts: ReadonlyMap<string, DayContext>): PropertyKinds => {
  const kinds: PropertyKinds = {
    yesNoKeys: new Set(),
    numberKeys: new Map(),
    textItemsByKey: new Map(),
  }
  const properties = [...contexts.values()].flatMap((context) => Object.entries(context.properties))

  for (const [key, value] of properties) {
    if (typeof value === "boolean") kinds.yesNoKeys.add(key)
    if (typeof value === "number") {
      kinds.numberKeys.set(key, (kinds.numberKeys.get(key) ?? true) && isScaleValue(value))
    }

    const items = toTextItems(value) ?? []

    if (items.length === 0) continue
    kinds.textItemsByKey.set(key, new Set([...(kinds.textItemsByKey.get(key) ?? []), ...items]))
  }
  return kinds
}

const buildContextFactors = (contexts: ReadonlyMap<string, DayContext>): Factor[] => {
  const { yesNoKeys, numberKeys, textItemsByKey } = collectPropertyKinds(contexts)

  const yesNoFactors = [...yesNoKeys].map((key) => ({
    name: key,
    heldOn: (date: string) => {
      const properties = readContextOn(contexts, date)
      return properties ? properties[key] === true : null
    },
  }))
  const scaleFactors = [...numberKeys]
    .filter(([, isScale]) => isScale)
    .map(([key]) => ({
      name: `${key} ≥ ${SCALE_HIGH_FROM}`,
      heldOn: (date: string) => {
        const value = contexts.get(date)?.properties[key]
        return typeof value === "number" ? value >= SCALE_HIGH_FROM : null
      },
    }))
  const textFactors = [...textItemsByKey].flatMap(([key, items]) =>
    [...items].map((item) => ({
      name: `${key}: ${item}`,
      heldOn: (date: string) => {
        const properties = readContextOn(contexts, date)
        return properties ? (toTextItems(properties[key]) ?? []).includes(item) : null
      },
    })),
  )
  return [...yesNoFactors, ...scaleFactors, ...textFactors]
}

/** A decision day is one the decisions note has a heading for. Days before
 *  its first decision are unknown, since the note did not exist then. */
const buildDecisionFactor = (decisions: readonly Decision[]): Factor | null => {
  const decisionDates = new Set(decisions.map((decision) => decision.date))
  const firstDecisionDate = [...decisionDates].toSorted().at(0)

  if (!firstDecisionDate) return null
  return {
    name: DECISION_FACTOR,
    heldOn: (date) => (date < firstDecisionDate ? null : decisionDates.has(date)),
  }
}

/** One factor per journal question: it holds where the question was
 *  answered yes, and is unknown on dates it was not answered. */
const buildJournalFactors = (journalDays: JournalDays): Factor[] => {
  const questions = new Set(Object.values(journalDays).flatMap((answers) => Object.keys(answers)))

  return [...questions].map((question) => ({
    name: `${JOURNAL_FACTOR_PREFIX}${question}`,
    heldOn: (date: string) => journalDays[date]?.[question] ?? null,
  }))
}

const buildWorkoutFactor = (daysByDate: ReadonlyMap<string, HealthDay>): Factor => ({
  name: WORKOUT_FACTOR,
  heldOn: (date) => {
    const day = daysByDate.get(date)
    return day ? day.workouts.length > 0 : null
  },
})

const toComparisonEntry = (comparison: GroupComparison): ComparisonEntry | null => {
  const { withFactor, withoutFactor, difference } = comparison

  if (difference === null || withFactor.median === null || withoutFactor.median === null) {
    return null
  }
  return {
    metric: comparison.metric,
    with: { days: withFactor.days, median: roundTo(withFactor.median, 1) },
    without: { days: withoutFactor.days, median: roundTo(withoutFactor.median, 1) },
    difference: roundTo(difference, 1),
  }
}

/** The largest difference of a pattern, relative to the value without the
 *  factor, so metrics of different scales rank together. */
const findStrongestEffect = (pattern: PatternEntry): number => {
  const effects = pattern.comparisons.map((comparison) => {
    const baseline = Math.abs(comparison.without.median)
    return baseline > 0 ? Math.abs(comparison.difference) / baseline : 0
  })
  return Math.max(0, ...effects)
}

export type HealthQueries = ReturnType<typeof createHealthQueries>

export const createHealthQueries = (params: {
  store: HealthStore
  tokens: Pick<WhoopTokenStore, "readStatus">
  vaultPath: string
  healthFolder: string
  decisionsPath: string | null
  dailyNotesEnvSettings: DailyNotesEnvSettings
}) => {
  const { store, vaultPath, dailyNotesEnvSettings } = params
  const goalsPath = goalsNotePath(params.healthFolder)

  // The days as of the last successful sync, kept because rebuilding them
  // opens every stored record. A newer sync changes the key.
  let cachedDays: { syncKey: string | null; days: readonly HealthDay[] } | null = null

  const readDays = (logger: Logger): readonly HealthDay[] => {
    const syncKey = store.readState("sync_progress", syncProgressSchema)?.lastSuccessAt ?? null

    if (cachedDays && cachedDays.syncKey === syncKey) return cachedDays.days

    const days = [...buildHealthDays(store.listRecords(logger)).values()]
    cachedDays = { syncKey, days }
    return days
  }

  const readDecisions = async (logger: Logger): Promise<Decision[]> => {
    const { decisionsPath } = params

    if (!decisionsPath) return []
    return healthContext.readDecisions({ vaultPath, decisionsPath }, logger)
  }

  const today = (): string => toIsoDate(DateTime.now())

  const readJournalDays = (): JournalDays => {
    return store.readState("journal", journalStateSchema)?.days ?? {}
  }

  const getOverview = async (logger: Logger): Promise<HealthOverview> => {
    const [connection, goals] = await Promise.all([
      params.tokens.readStatus(),
      healthContext.readGoals({ vaultPath, goalsPath }, logger),
    ])
    const progress = store.readState("sync_progress", syncProgressSchema)
    const body = store.readState("body_measurement", bodyMeasurementStateSchema)
    const journal = store.readState("journal", journalStateSchema)
    const days = readDays(logger)
    const [firstDay] = days
    const newestDay = days.at(-1)
    const goalProgress = goals ? findGoalProgress(days, goals) : null
    const bodySummary = body ? toBodySummary(body) : undefined
    const journalSummary = journal ? toJournalSummary(journal, DateTime.now()) : undefined

    return {
      connection: connection.state,
      ...(connection.state === "reconnect_needed" && { reconnect_reason: connection.reason }),
      ...(progress?.lastSuccessAt && { last_sync: progress.lastSuccessAt }),
      ...(progress?.lastError && { sync_error: progress.lastError.message }),
      days_on_record: days.length,
      ...(firstDay && { first_date: firstDay.date }),
      ...(newestDay && {
        newest_date: newestDay.date,
        newest: readNewestMetrics(days, newestDay),
      }),
      alerts: findActiveAlerts(days, today()).map(toAlertSummary),
      ...(goalProgress && { goals: toGoalsSummary(goalProgress) }),
      ...(bodySummary && { body: bodySummary }),
      ...(journalSummary && { journal: journalSummary }),
    }
  }

  const getDays = async (
    range: { from: string | undefined; to: string | undefined },
    logger: Logger,
  ): Promise<HealthDaysResult> => {
    const { from, to } = resolveRange({
      ...range,
      today: today(),
      ...HEALTH_RANGE_LIMITS.days,
    })
    const dates = listDates(from, to)
    const daysByDate = new Map(readDays(logger).map((day) => [day.date, day]))
    const journalDays = readJournalDays()
    const [contexts, decisions] = await Promise.all([
      healthContext.readDayContexts({ vaultPath, dates, dailyNotesEnvSettings }, logger),
      readDecisions(logger),
    ])

    const days = dates.map((date) =>
      toDayEntry({
        date,
        day: daysByDate.get(date),
        journalAnswers: journalDays[date],
        context: contexts.get(date),
        decisions: decisions.filter((decision) => decision.date === date),
      }),
    )
    return { from, to, days }
  }

  const findPatterns = async (
    request: {
      from: string | undefined
      to: string | undefined
      metric: HealthMetric | undefined
      factor: string | undefined
    },
    logger: Logger,
  ): Promise<HealthPatternsResult> => {
    const { from, to } = resolveRange({
      from: request.from,
      to: request.to,
      today: today(),
      ...HEALTH_RANGE_LIMITS.patterns,
    })
    const metrics = request.metric ? [request.metric] : [...DEFAULT_PATTERN_METRICS]
    const allDays = readDays(logger)
    const daysInRange = allDays.filter((day) => day.date >= from && day.date <= to)
    // Factors of the day before `from` still show in the first date's night.
    const contextDates = listDates(shiftDate(from, -1), to)
    const [contexts, decisions] = await Promise.all([
      healthContext.readDayContexts(
        { vaultPath, dates: contextDates, dailyNotesEnvSettings },
        logger,
      ),
      readDecisions(logger),
    ])
    const factorPrefix = request.factor?.trim().toLowerCase() ?? ""
    const factors = [
      ...buildContextFactors(contexts),
      ...buildJournalFactors(readJournalDays()),
      buildDecisionFactor(decisions),
      buildWorkoutFactor(new Map(allDays.map((day) => [day.date, day]))),
    ]
      .filter((factor) => factor !== null)
      .filter((factor) => factor.name.toLowerCase().startsWith(factorPrefix))

    const compared = factors.map((factor) => {
      const comparisons = metrics.map((metric) =>
        compareGroups({ days: daysInRange, metric, factorOn: factor.heldOn }),
      )
      return { factor, comparisons }
    })
    const patterns = compared
      .map(({ factor, comparisons }) => ({
        factor: factor.name,
        comparisons: comparisons.map(toComparisonEntry).filter((entry) => entry !== null),
      }))
      .filter((pattern) => pattern.comparisons.length > 0)
      .toSorted((left, right) => findStrongestEffect(right) - findStrongestEffect(left))
    const patternNames = new Set(patterns.map((pattern) => pattern.factor))
    const tooLittleData = compared
      .filter(({ factor }) => !patternNames.has(factor.name))
      .map(({ factor, comparisons }) => ({
        factor: factor.name,
        with_days: Math.max(0, ...comparisons.map((comparison) => comparison.withFactor.days)),
        without_days: Math.max(
          0,
          ...comparisons.map((comparison) => comparison.withoutFactor.days),
        ),
      }))
      .filter((entry) => entry.with_days >= MIN_LISTED_FACTOR_DAYS)
      .toSorted((left, right) => right.with_days - left.with_days)
      .slice(0, MAX_TOO_LITTLE_DATA)

    logger.info("health patterns", {
      factors: factors.length,
      patterns: patterns.length,
      days: daysInRange.length,
    })
    return {
      from,
      to,
      metrics,
      patterns: patterns.slice(0, MAX_PATTERNS),
      ...(tooLittleData.length > 0 && { too_little_data: tooLittleData }),
    }
  }

  const listActiveAlerts = (logger: Logger): AlertSummary[] => {
    return findActiveAlerts(readDays(logger), today()).map(toAlertSummary)
  }

  return {
    goalsPath,
    decisionsPath: params.decisionsPath,
    getOverview,
    getDays,
    findPatterns,
    listActiveAlerts,
  }
}
