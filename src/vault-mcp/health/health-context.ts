/** Reads the owner's notes that give WHOOP days their context:
 *  - each date's daily note, whose properties hold what the agents record
 *    about the day (stress, caffeine, events, topics);
 *  - the decisions note, one `## 2026-12-13 – Title` heading per decision;
 *  - the goals note, whose properties hold the owner's health goals.
 *  A note that does not exist reads as no context. A daily note format the
 *  server cannot reproduce reads as no daily notes, with a `warn`. */

import type { Logger } from "../../logger.js"
import { describeError } from "../../utils/describe-error.js"
import { readFileOrNull } from "../../utils/fs.js"
import { mapWithConcurrency } from "../../utils/map-with-concurrency.js"
import { parseNoteSkippingUnreadableBlock } from "../obsidian-markdown/frontmatter.js"
import type { ParsedNote } from "../obsidian-markdown/frontmatter.js"
import { parseHeadings } from "../obsidian-markdown/headings.js"
import { splitIntoLines } from "../obsidian-markdown/lines.js"
import { getDailyNotePath, readDailyNotesConfig } from "../vault-operations/daily-notes.js"
import type { DailyNotesEnvSettings } from "../vault-operations/daily-notes.js"
import { resolveSafePath } from "../vault-operations/vault-filesystem.js"
import type { HealthGoals } from "./health-analysis.js"

export type DayContext = Readonly<{
  /** The daily note's vault path. */
  path: string
  /** The note's properties, without the vault's bookkeeping keys. */
  properties: Readonly<Record<string, unknown>>
}>

export type Decision = Readonly<{ date: string; title: string }>

// Properties that record a note's bookkeeping, not the day.
const BOOKKEEPING_KEYS: ReadonlySet<string> = new Set([
  "type",
  "created",
  "updated",
  "updated_by",
  "tags",
  "aliases",
  "cssclasses",
  "related",
])

// Daily notes are small; eight reads at a time keep a year's range quick
// without holding many file handles open.
const DAILY_NOTE_READ_CONCURRENCY = 8

/** A decision heading: an ISO date, a hyphen, en dash or em dash, and the
 *  title (`2026-12-13 – Title`). */
const DECISION_HEADING_RE = /^(?<date>\d{4}-\d{2}-\d{2})\s*[-–—]\s*(?<title>\S.*)$/u

/** A local clock time, `H:mm` or `HH:mm`, from 0:00 to 23:59. */
const CLOCK_TIME_RE = /^(?:[01]?\d|2[0-3]):[0-5]\d$/

/** The goal properties of the goals note. */
const GOAL_KEYS = {
  sleepHours: "ziel_schlaf_stunden",
  bedtime: "ziel_bettzeit",
  workoutsPerWeek: "ziel_workouts_pro_woche",
} as const

/** The parsed note at `path`, or null when there is none. A properties block
 *  the parser cannot read is dropped with a `warn`, as Obsidian drops it. */
const readParsedNote = async (
  params: { vaultPath: string; path: string },
  logger: Logger,
): Promise<ParsedNote | null> => {
  const content = await readFileOrNull(resolveSafePath(params.vaultPath, params.path))

  if (content === null) return null

  const parsed = parseNoteSkippingUnreadableBlock(content)

  if (parsed.unreadableBlockError) {
    logger.warn("health_context_properties_unreadable", {
      path: params.path,
      error: describeError(parsed.unreadableBlockError),
    })
  }
  return parsed
}

/** The vault path of each date's daily note; empty when the daily note format
 *  cannot name files. */
const resolveDailyNotePaths = async (
  params: {
    vaultPath: string
    dates: readonly string[]
    dailyNotesEnvSettings: DailyNotesEnvSettings
  },
  logger: Logger,
): Promise<ReadonlyMap<string, string>> => {
  const { vaultPath } = params
  const config = await readDailyNotesConfig(
    { vaultPath, envSettings: params.dailyNotesEnvSettings },
    logger,
  )

  try {
    const paths = await Promise.all(
      params.dates.map(async (date) => {
        const dailyNotePath = await getDailyNotePath(
          { vaultPath, date, settings: { source: "resolved", config } },
          logger,
        )
        return [date, dailyNotePath] as const
      }),
    )
    return new Map(paths)
  } catch (error) {
    logger.warn("health_daily_note_paths_unavailable", { error: describeError(error) })
    return new Map()
  }
}

const withoutBookkeeping = (properties: Readonly<Record<string, unknown>>) => {
  return Object.fromEntries(
    Object.entries(properties).filter(([key]) => !BOOKKEEPING_KEYS.has(key)),
  )
}

/** The daily note of each date that has one, with its day properties. A note
 *  that cannot be read is left out with a `warn`. */
const readDayContexts = async (
  params: {
    vaultPath: string
    dates: readonly string[]
    dailyNotesEnvSettings: DailyNotesEnvSettings
  },
  logger: Logger,
): Promise<ReadonlyMap<string, DayContext>> => {
  const { vaultPath } = params
  const dailyNotePaths = await resolveDailyNotePaths(params, logger)

  const readContext = async ([date, path]: readonly [string, string]) => {
    try {
      const parsed = await readParsedNote({ vaultPath, path }, logger)
      return parsed
        ? ([date, { path, properties: withoutBookkeeping(parsed.data) }] as const)
        : null
    } catch (error) {
      logger.warn("health_daily_note_unreadable", { path, error: describeError(error) })
      return null
    }
  }

  const contexts = await mapWithConcurrency({
    items: [...dailyNotePaths.entries()],
    concurrency: DAILY_NOTE_READ_CONCURRENCY,
    mapper: readContext,
  })
  return new Map(contexts.filter((context) => context !== null))
}

const toDecision = (headingText: string): Decision | null => {
  const groups = DECISION_HEADING_RE.exec(headingText)?.groups
  const date = groups?.["date"]
  const title = groups?.["title"]

  if (!date || !title) return null
  return { date, title: title.trim() }
}

/** Every heading of the decisions note that starts with a date, in note
 *  order; none when the note does not exist. */
const readDecisions = async (
  params: { vaultPath: string; decisionsPath: string },
  logger: Logger,
): Promise<Decision[]> => {
  const parsed = await readParsedNote(
    { vaultPath: params.vaultPath, path: params.decisionsPath },
    logger,
  )

  if (!parsed) return []
  return parseHeadings(splitIntoLines(parsed.content))
    .map((heading) => toDecision(heading.text))
    .filter((decision) => decision !== null)
}

const readPositiveNumber = (value: unknown): number | null => {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

const readClockTime = (value: unknown): string | null => {
  return typeof value === "string" && CLOCK_TIME_RE.test(value.trim()) ? value.trim() : null
}

/** The goals the goals note's properties set; null when the note does not
 *  exist or sets none. A property with a value of the wrong kind counts as
 *  not set. */
const readGoals = async (
  params: { vaultPath: string; goalsPath: string },
  logger: Logger,
): Promise<HealthGoals | null> => {
  const parsed = await readParsedNote(
    { vaultPath: params.vaultPath, path: params.goalsPath },
    logger,
  )

  if (!parsed) return null

  const goals: HealthGoals = {
    sleepHours: readPositiveNumber(parsed.data[GOAL_KEYS.sleepHours]),
    bedtime: readClockTime(parsed.data[GOAL_KEYS.bedtime]),
    workoutsPerWeek: readPositiveNumber(parsed.data[GOAL_KEYS.workoutsPerWeek]),
  }
  const hasGoals = Object.values(goals).some((goal) => goal !== null)
  return hasGoals ? goals : null
}

export const healthContext = {
  resolveDailyNotePaths,
  readDayContexts,
  readDecisions,
  readGoals,
}
