/** Knowledge updates in two steps, so no change lands unseen:
 *  1. propose: every change is checked against the vault as it is now
 *     (target exists or not, old text found exactly once, no secrets), each
 *     new note's title is compared with the titles already in the vault, the
 *     current versions are pinned, and the plan is stored with a preview for
 *     the user;
 *  2. apply: the plan runs only if no target changed since the proposal and,
 *     when the plan asks for it, the user confirmed. Each change keeps the
 *     earlier version in history, is verified after writing, and is audited. */

import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, posix } from "node:path"
import { DateTime } from "luxon"
import type { Logger } from "../../logger.js"
import type { SearchIndex } from "../search/search-index.js"
import { foldName } from "../search/search-helpers.js"
import type { VaultConfig } from "../config.js"
import {
  resolveSafePath,
  resolveVaultRelativePath,
  vaultFs,
} from "../vault-operations/vault-filesystem.js"
import { vaultPatcher } from "../vault-operations/vault-patcher.js"
import { resolveDeleteOptions } from "../vault-operations/delete-options.js"
import { readContentWithVersion } from "../safety/content-version.js"
import { findSecrets, findSensitiveTopics } from "../safety/secret-scan.js"
import type { ClientIdentity } from "../safety/client-identity.js"
import type { SafetyServices } from "../safety/safety-services.js"
import { changeLog, formatChangeLogLine } from "./change-log.js"
import { describeError, describeErrorForLog } from "../../utils/describe-error.js"
import { isErrnoException } from "../../utils/is-errno-exception.js"
import { isWithinEditDistance, nearMissEditBudget } from "../../utils/levenshtein-distance.js"

type KnowledgeAction = "CREATE" | "UPDATE" | "APPEND" | "DELETE" | "IGNORE"

/** One requested change, as the client sends it. Which fields apply depends
 *  on the action; propose checks the combination. */
export type ChangeRequest = {
  action: KnowledgeAction
  path?: string | undefined
  reason: string
  body?: string | undefined
  properties?: Record<string, unknown> | undefined
  oldText?: string | undefined
  newText?: string | undefined
  content?: string | undefined
  heading?: string | undefined
}

type PlannedChange = ChangeRequest & {
  /** Canonical vault-relative path; absent only for IGNORE without a path. */
  canonicalPath?: string | undefined
  /** The version propose saw; null when the note did not exist. */
  baseVersion: string | null
}

type PlanBody = {
  summary: string
  changes: PlannedChange[]
  confirmationReasons: string[]
  warnings: string[]
}

type ProposeResult = {
  plan_id: string
  expires_at: string
  requires_user_confirmation: boolean
  confirmation_reasons?: string[]
  warnings?: string[]
  preview: string
}

type ApplyReportItem = {
  action: KnowledgeAction
  path?: string
  outcome: "applied" | "skipped" | "failed"
  version_after?: string | null
  history_id?: number
  detail?: string
}

type ApplyResult = {
  plan_id: string
  status: "applied" | "failed"
  report: ApplyReportItem[]
  /** The line the server added to the change log, when it keeps one. */
  change_log?: { path: string; line: string }
  /** Why no change log line was added, when one was expected. */
  change_log_problem?: string
}

// A plan describes the vault at proposal time; an hour leaves room for the
// user to read and answer, and a stale plan is re-proposed, not applied.
const PLAN_TTL_HOURS = 1

// More target notes than this in one plan is a bulk change, which the
// knowledge rules put before the user.
const CONFIRMATION_NOTE_THRESHOLD = 3

// Characters of old and new text the preview shows per change.
const PREVIEW_TEXT_LIMIT = 400

const WRITER_TAGS: ReadonlySet<string> = new Set(["claude", "chatgpt", "gemini"])

const isoNow = (): string => {
  const iso = DateTime.now().toUTC().toISO({ suppressMilliseconds: true })

  if (!iso) throw new Error("current time cannot be formatted")
  return iso
}

const today = (): string => {
  const date = DateTime.now().toISODate()

  if (!date) throw new Error("current date cannot be formatted")
  return date
}

const clip = (text: string): string => {
  const codePoints = [...text]
  return codePoints.length > PREVIEW_TEXT_LIMIT
    ? `${codePoints.slice(0, PREVIEW_TEXT_LIMIT).join("")}…`
    : text
}

const countOccurrences = (text: string, searchText: string): number => {
  return text.split(searchText).length - 1
}

const isInsideFolder = (path: string, folder: string): boolean => {
  return folder !== "" && (path === folder || path.startsWith(`${folder}/`))
}

/** The templates folder Obsidian's core Templates plugin uses, or null when
 *  its settings are absent or unreadable. Template notes must not carry a
 *  writer's stamp, which every note made from them would then inherit. */
const readTemplatesFolder = async (vaultPath: string, logger: Logger): Promise<string | null> => {
  try {
    const raw = await readFile(join(vaultPath, ".obsidian", "templates.json"), "utf8")
    const parsed: unknown = JSON.parse(raw)
    const folder: unknown =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "folder") : undefined
    return typeof folder === "string" && folder.trim() !== ""
      ? posix.normalize(folder.trim().replace(/^\/+|\/+$/g, ""))
      : null
  } catch (error) {
    if (isErrnoException(error, "ENOENT")) return null
    logger.warn("templates_config_unreadable", describeErrorForLog(error))
    return null
  }
}

type PlanContext = {
  vaultPath: string
  search: Pick<SearchIndex, "recordTrashEntry" | "deleteTrashEntry">
  config: VaultConfig
  safety: SafetyServices
}

/** How the plan's messages name a change. */
const changeLabel = (request: ChangeRequest): string => {
  return `${request.action} ${request.path ?? "(no path)"}`
}

/** Checks one change against the vault and returns it pinned to the version
 *  it was checked against, plus the problems that block the plan. */
const checkChange = async (
  context: PlanContext,
  request: ChangeRequest,
  // eslint-disable-next-line complexity -- one flat check list per action reads better split by action than across helpers
): Promise<{ change: PlannedChange; errors: string[] }> => {
  const errors: string[] = []
  const label = changeLabel(request)

  if (request.action === "IGNORE") {
    return { change: { ...request, baseVersion: null }, errors }
  }
  if (!request.path) {
    return {
      change: { ...request, baseVersion: null },
      errors: [`${label}: path is required`],
    }
  }
  if (!request.path.endsWith(".md")) {
    errors.push(`${label}: path must end in .md`)
  }

  const canonicalPath = (() => {
    try {
      return resolveVaultRelativePath({ vaultPath: context.vaultPath, notePath: request.path })
    } catch (error) {
      errors.push(`${label}: ${describeError(error)}`)
      return undefined
    }
  })()

  if (!canonicalPath) {
    return { change: { ...request, baseVersion: null }, errors }
  }
  if (isInsideFolder(canonicalPath, context.config.memoryDir)) {
    errors.push(
      `${label}: ${context.config.memoryDir}/ is the memory layer; change it with the memory tools`,
    )
  }

  const current = await readContentWithVersion(resolveSafePath(context.vaultPath, canonicalPath))
  const currentText = current?.content.toString("utf8") ?? ""
  const change: PlannedChange = { ...request, canonicalPath, baseVersion: current?.version ?? null }

  switch (request.action) {
    case "CREATE": {
      if (current) errors.push(`${label}: a note already exists there; use UPDATE or APPEND`)
      if (!request.body?.trim()) errors.push(`${label}: body is required`)
      break
    }
    case "UPDATE": {
      if (!current) errors.push(`${label}: no note exists there; use CREATE`)
      const hasTextEdit = request.oldText !== undefined || request.newText !== undefined
      const hasPropertyEdit = request.properties !== undefined

      if (!hasTextEdit && !hasPropertyEdit) {
        errors.push(`${label}: give old_text and new_text, or properties`)
      }
      if (hasTextEdit && (!request.oldText || request.newText === undefined)) {
        errors.push(`${label}: old_text and new_text go together`)
      }
      if (current && request.oldText) {
        const occurrences = countOccurrences(currentText, request.oldText)

        if (occurrences !== 1) {
          errors.push(
            `${label}: old_text occurs ${occurrences} times; it must match exactly once (add surrounding text)`,
          )
        }
      }
      break
    }
    case "APPEND": {
      if (!current) errors.push(`${label}: no note exists there; use CREATE`)
      if (!request.content?.trim()) errors.push(`${label}: content is required`)
      break
    }
    case "DELETE": {
      if (!current) errors.push(`${label}: no note exists there`)
      break
    }
  }

  return { change, errors }
}

/** Matches one word of a note title, a run of letters, combining marks and
 *  digits. Spaces, punctuation and symbols only separate words. */
const TITLE_WORD_PATTERN = /[\p{L}\p{M}\p{N}]+/gu

/** Matches each run of digits in a title, so titles that differ only in
 *  their numbers can be told apart. */
const NUMBER_RUN_PATTERN = /\p{N}+/gu

/** A note's title, its file name without .md, as the duplicate check
 *  compares it. */
type TitleForm = {
  /** The title's words in lower case, joined without spaces or punctuation. */
  compact: string
  /** The offsets in compact where one of the title's words starts or ends. */
  wordBoundaries: ReadonlySet<number>
  /** compact without its digits. */
  compactWithoutNumbers: string
}

/** The note's title form, or null when the title holds no letter or digit
 *  to compare. */
const readTitleForm = (notePath: string): TitleForm | null => {
  const words = foldName(posix.basename(notePath, ".md")).match(TITLE_WORD_PATTERN) ?? []
  const compact = words.join("")

  if (!compact) return null

  const wordEnds = words.map((unusedWord, index) => words.slice(0, index + 1).join("").length)
  return {
    compact,
    wordBoundaries: new Set([0, ...wordEnds]),
    compactWithoutNumbers: compact.replace(NUMBER_RUN_PATTERN, ""),
  }
}

/** Whether a run of outer's words spells inner. "Garden" is in "Garden
 *  Plan", but "Health" is not in "Healthcare". */
const holdsAsWholeWords = (outer: TitleForm, inner: TitleForm): boolean => {
  return [...outer.wordBoundaries].some((start) => {
    const end = start + inner.compact.length
    return outer.wordBoundaries.has(end) && outer.compact.startsWith(inner.compact, start)
  })
}

/** Whether an existing note's title makes it a possible duplicate of a new
 *  note. It does when:
 *  - the titles are equal once letter case, spaces and punctuation are
 *    ignored;
 *  - one title holds the other as whole words;
 *  - or they are within nearMissEditBudget edits of each other.
 *  Titles that differ only in their numbers name separate notes by design
 *  (one per day, year or part), and a title of numbers alone, such as a
 *  date, matches only an equal title. */
const isPossibleDuplicateTitle = (newTitle: TitleForm, existingTitle: TitleForm): boolean => {
  if (newTitle.compact === existingTitle.compact) return true

  const onlyNumbersDiffer = newTitle.compactWithoutNumbers === existingTitle.compactWithoutNumbers
  const eitherIsNumbersOnly =
    !newTitle.compactWithoutNumbers || !existingTitle.compactWithoutNumbers

  if (onlyNumbersDiffer || eitherIsNumbersOnly) return false

  const oneHoldsTheOther =
    holdsAsWholeWords(newTitle, existingTitle) || holdsAsWholeWords(existingTitle, newTitle)

  if (oneHoldsTheOther) return true

  const shorterTitleLength = Math.min(newTitle.compact.length, existingTitle.compact.length)
  return isWithinEditDistance({
    first: newTitle.compact,
    second: existingTitle.compact,
    maxDistance: nearMissEditBudget(shorterTitleLength),
  })
}

/** One warning for each new note whose title an existing note's title may
 *  duplicate (isPossibleDuplicateTitle), listing those notes. Notes in the
 *  templates folder are left out, because a template is a pattern for notes
 *  and not a note a new one could duplicate. */
const findDuplicateWarnings = async (
  context: PlanContext,
  changes: readonly PlannedChange[],
  logger: Logger,
): Promise<string[]> => {
  const newNotes = changes
    .filter((change) => change.action === "CREATE")
    .flatMap((change) => {
      const title = change.canonicalPath ? readTitleForm(change.canonicalPath) : null
      return title ? [{ change, title }] : []
    })

  if (newNotes.length === 0) return []

  const [notePaths, templatesFolder] = await Promise.all([
    vaultFs.listNotes({ vaultPath: context.vaultPath }, logger),
    readTemplatesFolder(context.vaultPath, logger),
  ])
  const isTemplate = (notePath: string): boolean => {
    return templatesFolder !== null && isInsideFolder(notePath, templatesFolder)
  }
  const existingNotes = notePaths
    .filter((notePath) => !isTemplate(notePath))
    .flatMap((notePath) => {
      const title = readTitleForm(notePath)
      return title ? [{ notePath, title }] : []
    })

  return newNotes.flatMap(({ change, title: newTitle }) => {
    const candidatePaths = existingNotes
      .filter((existingNote) => isPossibleDuplicateTitle(newTitle, existingNote.title))
      .map((existingNote) => existingNote.notePath)

    if (candidatePaths.length === 0) return []
    return [`${changeLabel(change)}: check for duplicates first: ${candidatePaths.join(", ")}`]
  })
}

const textsOf = (request: ChangeRequest): string[] => {
  const propertyText = request.properties ? JSON.stringify(request.properties) : ""
  const texts = [request.body, request.newText, request.content, propertyText]
  return texts.filter((text) => text !== undefined).filter((text) => text !== "")
}

const describeChangePreview = (change: PlannedChange): string => {
  const head = `- ${change.action} ${change.canonicalPath ?? change.path ?? ""} — ${change.reason}`

  switch (change.action) {
    case "CREATE":
      return `${head}\n  new note:\n  ${clip(change.body ?? "").replaceAll("\n", "\n  ")}`
    case "UPDATE": {
      const textLines = change.oldText
        ? `\n  replace: ${clip(change.oldText)}\n  with:    ${clip(change.newText ?? "")}`
        : ""
      const propertyLines = change.properties
        ? `\n  properties: ${JSON.stringify(change.properties)}`
        : ""
      return `${head}${textLines}${propertyLines}`
    }
    case "APPEND": {
      const where = change.heading ? ` under "${change.heading}"` : " at the end"
      return `${head}\n  append${where}:\n  ${clip(change.content ?? "").replaceAll("\n", "\n  ")}`
    }
    case "DELETE":
      return `${head}\n  the note is removed (its content stays in history for restore)`
    case "IGNORE":
      return head
  }
}

const propose = async (
  context: PlanContext,
  params: { summary: string; changes: readonly ChangeRequest[]; identity: ClientIdentity },
  logger: Logger,
): Promise<ProposeResult> => {
  const checked = await Promise.all(params.changes.map((request) => checkChange(context, request)))
  const errors = checked.flatMap((entry) => entry.errors)
  const changes = checked.map((entry) => entry.change)
  const targetPaths = changes
    .filter((change) => change.action !== "IGNORE")
    .map((change) => change.canonicalPath)
    .filter((path) => path !== undefined)
  const duplicatePaths = targetPaths.filter((path, index) => targetPaths.indexOf(path) !== index)

  if (duplicatePaths.length > 0) {
    errors.push(
      `each note may appear in one change only: ${[...new Set(duplicatePaths)].join(", ")}`,
    )
  }

  // The summary becomes the change log line, so it is scanned like the changes.
  const allText = [params.summary, ...params.changes.flatMap(textsOf)].join("\n")
  const secrets = findSecrets(allText)

  if (secrets.length > 0) {
    errors.push(
      `the plan contains what looks like a secret (${secrets.join(", ")}); passwords, keys and tokens never go into the vault`,
    )
  }

  const { writeGuardMode } = context.safety.config
  const rulesProblem =
    writeGuardMode === "off" ? null : await context.safety.guard.findRulesProblem(params.identity)
  const rulesBlock = rulesProblem !== null && writeGuardMode === "enforce"

  if (rulesBlock) errors.push(rulesProblem)
  if (errors.length > 0) {
    throw new Error(`plan rejected:\n- ${errors.join("\n- ")}`)
  }

  const warnings = await findDuplicateWarnings(context, changes, logger)
  const confirmationReasons: string[] = []

  if (targetPaths.length > CONFIRMATION_NOTE_THRESHOLD) {
    confirmationReasons.push(`changes ${targetPaths.length} notes`)
  }
  if (changes.some((change) => change.action === "DELETE")) {
    confirmationReasons.push("deletes a note")
  }
  const sensitiveTopics = findSensitiveTopics(allText)

  if (sensitiveTopics.length > 0) {
    confirmationReasons.push(`touches sensitive topics (${sensitiveTopics.join(", ")})`)
  }
  if (warnings.length > 0) {
    confirmationReasons.push("possible duplicate notes")
  }

  const planId = randomUUID()
  const expiresAt = DateTime.now()
    .toUTC()
    .plus({ hours: PLAN_TTL_HOURS })
    .toISO({ suppressMilliseconds: true })

  if (!expiresAt) throw new Error("plan expiry cannot be formatted")

  const body: PlanBody = { summary: params.summary, changes, confirmationReasons, warnings }
  context.safety.store.savePlan({
    id: planId,
    createdAt: isoNow(),
    expiresAt,
    writer: params.identity.writer,
    clientId: params.identity.clientId,
    status: "proposed",
    body: JSON.stringify(body),
  })
  logger.info("knowledge_plan_proposed", {
    planId,
    changeCount: changes.length,
    requiresConfirmation: confirmationReasons.length > 0,
  })

  const preview = [`Plan: ${params.summary}`, ...changes.map(describeChangePreview)].join("\n")
  // In warn mode the rules problem is reported, but it is no reason to ask the user.
  const resultWarnings = rulesProblem ? [rulesProblem, ...warnings] : warnings
  return {
    plan_id: planId,
    expires_at: expiresAt,
    requires_user_confirmation: confirmationReasons.length > 0,
    ...(confirmationReasons.length > 0 ? { confirmation_reasons: confirmationReasons } : {}),
    ...(resultWarnings.length > 0 ? { warnings: resultWarnings } : {}),
    preview,
  }
}

const readTags = (properties: Record<string, unknown>): string[] => {
  const tagsKey = Object.keys(properties).find((key) => key.toLowerCase() === "tags")
  const tags: unknown = tagsKey ? properties[tagsKey] : undefined

  if (Array.isArray(tags)) return tags.filter((tag) => typeof tag === "string")
  if (typeof tags === "string") return tags.split(/[,\s]+/).filter((tag) => tag !== "")
  return []
}

/** The properties that record who changed a note and when. The writer's tag
 *  joins the note's tags and never replaces them. */
const buildStampProperties = (params: {
  identity: ClientIdentity
  existingProperties: Record<string, unknown>
}): Record<string, unknown> => {
  const existingTags = readTags(params.existingProperties)
  const writerTag = WRITER_TAGS.has(params.identity.writer) ? params.identity.writer : undefined
  const tags =
    writerTag && !existingTags.includes(writerTag) ? [...existingTags, writerTag] : existingTags
  return {
    updated: today(),
    updated_by: params.identity.writer,
    ...(tags.length > 0 ? { tags } : {}),
  }
}

const applyChange = async (
  context: PlanContext,
  params: { change: PlannedChange; identity: ClientIdentity; stamp: boolean },
  logger: Logger,
): Promise<void> => {
  const { change, identity, stamp } = params
  const path = change.canonicalPath
  const { vaultPath } = context

  if (!path) return

  switch (change.action) {
    case "CREATE": {
      const baseProperties = change.properties ?? {}
      const stampProperties = stamp
        ? buildStampProperties({ identity, existingProperties: baseProperties })
        : {}
      const createdProperties = stamp ? { created: today() } : {}
      await vaultFs.writeNote(
        {
          vaultPath,
          path,
          body: change.body ?? "",
          properties: { ...createdProperties, ...baseProperties, ...stampProperties },
          overwrite: false,
        },
        logger,
      )
      return
    }
    case "UPDATE": {
      if (change.oldText && change.newText !== undefined) {
        await vaultPatcher.replaceInNote(
          { vaultPath, path, oldText: change.oldText, newText: change.newText },
          logger,
        )
      }
      if (change.properties) {
        await vaultFs.updateProperties({ vaultPath, path, properties: change.properties }, logger)
      }
      break
    }
    case "APPEND": {
      await vaultPatcher.patchNote(
        {
          vaultPath,
          path,
          operation: "append",
          content: change.content ?? "",
          heading: change.heading,
        },
        logger,
      )
      break
    }
    case "DELETE": {
      const deleteOptions = await resolveDeleteOptions(
        { config: context.config, vaultPath, search: context.search },
        logger,
      )
      await vaultFs.deleteNote(
        { vaultPath, path, pruneEmptyFolders: false, ...deleteOptions },
        logger,
      )
      return
    }
    case "IGNORE":
      return
  }

  if (!stamp) return

  const existingProperties = await vaultFs.readNoteProperties({ vaultPath, path }, logger)
  await vaultFs.updateProperties(
    { vaultPath, path, properties: buildStampProperties({ identity, existingProperties }) },
    logger,
  )
}

/** What the change promised, checked against the note as it is now. */
const verifyChange = (change: PlannedChange, afterText: string | null): string | null => {
  switch (change.action) {
    case "CREATE":
      return afterText !== null && afterText.includes((change.body ?? "").trim())
        ? null
        : "the new note does not hold the body"
    case "UPDATE": {
      if (afterText === null) return "the note is missing"
      if (change.newText && !afterText.includes(change.newText)) return "new_text is missing"
      return null
    }
    case "APPEND":
      return afterText !== null && afterText.includes((change.content ?? "").trim())
        ? null
        : "the appended content is missing"
    case "DELETE":
      return afterText === null ? null : "the note still exists"
    case "IGNORE":
      return null
  }
}

const parsePlanBody = (body: string): PlanBody => {
  const parsed: PlanBody = JSON.parse(body)
  return parsed
}

const apply = async (
  context: PlanContext,
  params: { planId: string; userConfirmed: boolean; identity: ClientIdentity },
  logger: Logger,
  // eslint-disable-next-line complexity -- the gate checks run in sequence before any write
): Promise<ApplyResult> => {
  const { store, guard, config: safetyConfig } = context.safety
  const stored = store.getPlan(params.planId)

  if (!stored) throw new Error(`plan not found: "${params.planId}"; propose it again`)
  if (stored.status !== "proposed") {
    throw new Error(`plan "${params.planId}" was already ${stored.status}; propose a new plan`)
  }
  if (stored.expiresAt < isoNow()) {
    throw new Error(`plan "${params.planId}" expired at ${stored.expiresAt}; propose it again`)
  }
  if (stored.clientId !== params.identity.clientId) {
    throw new Error(`plan "${params.planId}" was proposed by another client; propose it again`)
  }

  const plan = parsePlanBody(stored.body)

  if (plan.confirmationReasons.length > 0 && !params.userConfirmed) {
    throw new Error(
      `this plan needs the user's explicit yes (${plan.confirmationReasons.join("; ")}). Show the preview, ask, and apply with user_confirmed: true only after they agree.`,
    )
  }

  const conflicts: string[] = []

  for (const change of plan.changes) {
    if (!change.canonicalPath || change.action === "IGNORE") continue
    const current = await readContentWithVersion(
      resolveSafePath(context.vaultPath, change.canonicalPath),
    )
    const currentVersion = current?.version ?? null

    if (currentVersion !== change.baseVersion) {
      conflicts.push(
        `${change.canonicalPath} (planned on ${change.baseVersion ?? "no note"}, now ${currentVersion ?? "no note"})`,
      )
    }
  }
  if (conflicts.length > 0) {
    store.setPlanStatus(params.planId, "conflict")
    throw new Error(
      `version conflict, nothing was changed: ${conflicts.join("; ")}. Read the notes again and propose a new plan.`,
    )
  }

  const templatesFolder = safetyConfig.stampWriter
    ? await readTemplatesFolder(context.vaultPath, logger)
    : null
  const report: ApplyReportItem[] = []

  for (const change of plan.changes) {
    const path = change.canonicalPath

    if (!path || change.action === "IGNORE") {
      report.push({
        action: change.action,
        ...(path ? { path } : {}),
        outcome: "skipped",
        detail: change.reason,
      })
      continue
    }

    const fullPath = resolveSafePath(context.vaultPath, path)
    const before = await readContentWithVersion(fullPath)
    const historyId = before
      ? store.saveSnapshot({
          path,
          writer: params.identity.writer,
          tool: "vault_update_knowledge_apply",
          version: before.version,
          content: before.content,
        })
      : undefined
    const stamp =
      safetyConfig.stampWriter && !(templatesFolder && isInsideFolder(path, templatesFolder))

    try {
      await applyChange(context, { change, identity: params.identity, stamp }, logger)
    } catch (error) {
      const detail = describeError(error)
      report.push({ action: change.action, path, outcome: "failed", detail })
      store.appendAudit({
        writer: params.identity.writer,
        clientName: params.identity.clientName,
        sessionKey: params.identity.sessionKey,
        tool: "vault_update_knowledge_apply",
        paths: [path],
        outcome: "error",
        beforeVersions: { [path]: before?.version ?? null },
        afterVersions: { [path]: before?.version ?? null },
        warnings: [detail],
        historyIds: historyId === undefined ? [] : [historyId],
        detail: `plan ${params.planId}`,
      })
      store.setPlanStatus(params.planId, "failed")
      return { plan_id: params.planId, status: "failed", report }
    }

    const after = await readContentWithVersion(fullPath)
    const verifyProblem = verifyChange(change, after?.content.toString("utf8") ?? null)

    if (after) {
      guard.recordSeen({ identity: params.identity, path, version: after.version })
    }
    store.appendAudit({
      writer: params.identity.writer,
      clientName: params.identity.clientName,
      sessionKey: params.identity.sessionKey,
      tool: "vault_update_knowledge_apply",
      paths: [path],
      outcome: "ok",
      beforeVersions: { [path]: before?.version ?? null },
      afterVersions: { [path]: after?.version ?? null },
      warnings: verifyProblem ? [`verify failed: ${verifyProblem}`] : [],
      historyIds: historyId === undefined ? [] : [historyId],
      detail: `plan ${params.planId}: ${change.action} — ${change.reason}`,
    })
    report.push({
      action: change.action,
      path,
      outcome: "applied",
      version_after: after?.version ?? null,
      ...(historyId === undefined ? {} : { history_id: historyId }),
      ...(verifyProblem ? { detail: `verify failed: ${verifyProblem}` } : {}),
    })
  }

  store.setPlanStatus(params.planId, "applied")
  logger.info("knowledge_plan_applied", { planId: params.planId, changeCount: report.length })

  const changeLogOutcome = await recordInChangeLog(
    context,
    { plan, report, identity: params.identity, planId: params.planId },
    logger,
  )
  return { plan_id: params.planId, status: "applied", report, ...changeLogOutcome }
}

/** Adds the applied plan's line to the change log. A plan that edits the log
 *  itself already records itself there, and a failed log write never undoes
 *  the plan: the result says what went wrong instead. */
const recordInChangeLog = async (
  context: PlanContext,
  params: {
    plan: PlanBody
    report: readonly ApplyReportItem[]
    identity: ClientIdentity
    planId: string
  },
  logger: Logger,
): Promise<Pick<ApplyResult, "change_log" | "change_log_problem">> => {
  const { changeLogPath } = context.safety.config
  const appliedItems = params.report.filter((item) => item.outcome === "applied")
  const appliedPaths = appliedItems.map((item) => item.path).filter((path) => path !== undefined)
  const editsChangeLog = changeLogPath !== null && appliedPaths.includes(changeLogPath)

  if (changeLogPath === null || appliedPaths.length === 0 || editsChangeLog) return {}

  const line = formatChangeLogLine({
    date: today(),
    writer: params.identity.writer,
    actions: appliedItems.map((item) => item.action),
    paths: appliedPaths,
    summary: params.plan.summary,
  })

  try {
    const record = await changeLog.recordPlan(
      { vaultPath: context.vaultPath, safety: context.safety, changeLogPath },
      { line, identity: params.identity, planId: params.planId },
      logger,
    )

    if (!record) {
      return { change_log_problem: `the change log note "${changeLogPath}" does not exist` }
    }
    return { change_log: { path: record.path, line: record.line } }
  } catch (error) {
    logger.warn("change_log_write_failed", { planId: params.planId, ...describeErrorForLog(error) })
    return { change_log_problem: `the change log line could not be added: ${describeError(error)}` }
  }
}

export const knowledgePlans = { propose, apply }
