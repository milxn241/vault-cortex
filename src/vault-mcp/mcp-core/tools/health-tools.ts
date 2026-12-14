/** Health tool registrations: the WHOOP overview, a range of days with their
 *  context, and patterns between context and body. All three read stored
 *  data only; the registry's gate registers them while HEALTH_ENABLED is on. */

import { z } from "zod"
import { ANALYSIS_LIMITS, HEALTH_METRICS } from "../../health/health-analysis.js"
import {
  HEALTH_RANGE_LIMITS,
  JOURNAL_IMPORT_DUE_DAYS,
  MAX_PATTERNS,
} from "../../health/health-queries.js"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"

const DATE_ERRORS_ENTRY =
  '- "invalid date …" / "… is not a calendar date" — pass real dates in YYYY-MM-DD form'

const describeRangeErrors = (maxDays: number): string => {
  return `Errors:
${DATE_ERRORS_ENTRY}
- "from (…) is after to (…)" — swap the two dates
- "the range holds … days; one call reads at most ${maxDays}" — split the range into calls`
}

export const registerHealthTools = ({
  registerTool,
  safeHandler,
  whenToolEnabledText,
  logger: sessionLogger,
  health,
}: ToolRegistrationContext): void => {
  if (!health) return

  const { days: dayLimits, patterns: patternLimits } = HEALTH_RANGE_LIMITS
  const { baselineWindowDays, minBaselineValues, maxAlertDataAgeDays, minGroupDays } =
    ANALYSIS_LIMITS
  const decisionsText = health.decisionsPath
    ? ` and the titles of the decisions dated that day in ${health.decisionsPath}`
    : ""

  registerTool(
    TOOL_NAMES.HEALTH_OVERVIEW,
    {
      title: "Health Overview",
      description: `The owner's current WHOOP picture in one call: connection and last sync; the newest day's recovery, HRV, resting heart rate, respiratory rate, skin temperature, sleep and strain, each against the owner's own baseline (the median of the ${baselineWindowDays} days before it); active alerts; progress toward the goals in ${health.goalsPath}; body measurements; the WHOOP journal import.

Example: health_overview({})

When to use: When a conversation touches sleep, energy, stress, training or how the owner feels, and before advice that depends on their current state.${whenToolEnabledText("health_days", " For several days use health_days.")}${whenToolEnabledText("health_patterns", " For what goes with better or worse values use health_patterns.")}

Behavior: A baseline appears once ${minBaselineValues} of those ${baselineWindowDays} days have the value. Alerts state deviations from the baseline and name no condition; the list is empty when nothing stands out or the newest data is over ${maxAlertDataAgeDays} days old. Goals are the ziel_schlaf_stunden (hours), ziel_bettzeit (HH:mm) and ziel_workouts_pro_woche properties of the goals note, measured over the last 7 days. journal appears once the owner has uploaded a WHOOP data export on the server's /whoop/import page; import_due means the last upload is over ${JOURNAL_IMPORT_DUE_DAYS} days old, so remind the owner to request a new export in the WHOOP app and upload it there.

Returns: JSON with connection ("connected", "reconnect_needed" with reconnect_reason, or "not_connected"), last_sync, sync_error, days_on_record, first_date, newest_date, newest (metric → { value, baseline, difference }), alerts ([{ kind, since, date, message }]), goals, body (height_m, weight_kg, max_heart_rate) and journal (imported_at, days, first_date, newest_date, import_due).`,
      inputSchema: {},
    },
    async (_args, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.HEALTH_OVERVIEW,
      })
      reqLogger.info("tool_call", {})
      return safeHandler(
        reqLogger,
        () => health.getOverview(reqLogger),
        (result) => {
          reqLogger.info("tool_result", {
            daysOnRecord: result.days_on_record,
            alerts: result.alerts.length,
          })
          return JSON.stringify(result)
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.HEALTH_DAYS,
    {
      title: "Health Days",
      description: `WHOOP values for a range of dates, each with the day's context: the WHOOP journal answers the owner uploaded, the properties of the date's daily note (what was recorded about the day, such as stress, caffeine or events)${decisionsText}.

Example: health_days({}) — the last ${dayLimits.defaultDays} days
Example: health_days({ from: "2026-12-01", to: "2026-12-07" })

When to use: For questions about specific days or weeks ("how did I sleep last week?"), and to look at the days around an event or decision.

Behavior: A date holds the night before it (sleep, recovery) and that day's strain and workouts. Every date in the range is listed; whoop is absent on a date without data.

${describeRangeErrors(dayLimits.maxDays)}

Returns: JSON with from, to and days ([{ date, whoop, journal, daily_note, context, decisions }]). whoop holds recovery, hrv, resting_heart_rate, respiratory_rate, skin_temp, sleep_hours, sleep_performance, strain, sleep_need_hours, bedtime, wake_time, nap_hours and workouts ([{ sport, start, minutes, strain }]); journal lists the questions answered yes and no; daily_note is the note's path when it exists, and context its properties.`,
      inputSchema: {
        from: z
          .string()
          .min(1)
          .optional()
          .describe(
            `First date, YYYY-MM-DD. Defaults to ${dayLimits.defaultDays - 1} days before to.`,
          ),
        to: z
          .string()
          .min(1)
          .optional()
          .describe("Last date, YYYY-MM-DD. Defaults to today in the server's timezone."),
      },
    },
    async ({ from, to }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.HEALTH_DAYS,
      })
      reqLogger.info("tool_call", { from, to })
      return safeHandler(
        reqLogger,
        () => health.getDays({ from, to }, reqLogger),
        (result) => {
          reqLogger.info("tool_result", { days: result.days.length })
          return JSON.stringify(result)
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.HEALTH_PATTERNS,
    {
      title: "Health Patterns",
      description: `What tends to go with better or worse WHOOP values: for each factor, the median of each metric after the days the factor held against the median after the other days, with the day count on both sides. Factors come from the daily notes' properties (a yes/no property; a 1-to-5 scale at 4 or 5; each item of a text or list property), the WHOOP journal ("logbuch: " and the question, held where answered yes), decision days ("entscheidung") and workout days ("training").

Example: health_patterns({})
Example: health_patterns({ factor: "alkohol", metric: "hrv" })

When to use: When the owner asks what affects their sleep, recovery or energy, and before suggesting a habit change. Report a pattern with its day counts, as a tendency and not a cause.

Behavior: Sleep and recovery are read on the date after the factor's day (that night), strain on the same date. A comparison needs ${minGroupDays} days on each side; factors with fewer are listed in too_little_data. A day whose daily note has other properties but not a yes/no one counts as without it; a day without a daily note, or without an answer to a journal question, counts on neither side for that factor.

${describeRangeErrors(patternLimits.maxDays)}

Returns: JSON with from, to, metrics, patterns ([{ factor, comparisons: [{ metric, with: { days, median }, without: { days, median }, difference }] }], strongest first, at most ${MAX_PATTERNS}) and too_little_data ([{ factor, with_days, without_days }]).`,
      inputSchema: {
        factor: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Only factors whose name starts with this text, case ignored (e.g. "stress", "themen", "logbuch")',
          ),
        metric: z
          .enum(HEALTH_METRICS)
          .optional()
          .describe(
            "Compare this metric only. Defaults to recovery, hrv, resting_heart_rate, sleep_hours and sleep_performance.",
          ),
        from: z
          .string()
          .min(1)
          .optional()
          .describe(
            `First date, YYYY-MM-DD. Defaults to ${patternLimits.defaultDays - 1} days before to.`,
          ),
        to: z
          .string()
          .min(1)
          .optional()
          .describe("Last date, YYYY-MM-DD. Defaults to today in the server's timezone."),
      },
    },
    async ({ factor, metric, from, to }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.HEALTH_PATTERNS,
      })
      // The factor names what the owner records about their days, so only
      // its presence is logged.
      reqLogger.info("tool_call", { hasFactor: factor !== undefined, metric, from, to })
      return safeHandler(
        reqLogger,
        () => health.findPatterns({ factor, metric, from, to }, reqLogger),
        (result) => {
          reqLogger.info("tool_result", { patterns: result.patterns.length })
          return JSON.stringify(result)
        },
      )
    },
  )
}
