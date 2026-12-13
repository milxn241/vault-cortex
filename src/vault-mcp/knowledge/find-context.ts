/** vault_find_context's use case: one call that gathers what an agent needs
 *  before answering or writing about a topic: the rules note (in full the
 *  first time a session sees its current version), the best
 *  matching notes with their versions and backlinks, matching memory entries,
 *  the folder the topic most likely belongs in, and the active health alerts
 *  whatever the topic, so the next conversation raises them. */

import { posix } from "node:path"
import type { MemoryRecallEntry, SearchIndex, SearchResult } from "../search/search-index.js"
import type { Logger } from "../../logger.js"
import { resolveSafePath } from "../vault-operations/vault-filesystem.js"
import { readContentWithVersion } from "../safety/content-version.js"
import { assertVisibleStoredPath } from "../vault-operations/stored-path.js"
import { describeErrorForLog } from "../../utils/describe-error.js"
import type { AlertSummary } from "../health/health-queries.js"

type ContextSearch = Pick<SearchIndex, "hybridSearch" | "getBacklinks" | "memoryRecall">

type ContextNote = {
  path: string
  title: string
  folder: string
  type: string | null
  tags: string[]
  snippet: string
  modified: string
  version: string | null
  backlinks?: string[]
}

type ContextNoteContent = { path: string; version: string; content: string }

/** The rules note; content only when the session has not seen this version. */
type RulesNote = { path: string; version: string; content?: string }

type FindContextResult = {
  query: string
  rules_note: RulesNote | null
  notes: ContextNote[]
  contents?: ContextNoteContent[]
  memory?: MemoryRecallEntry[]
  likely_folder?: string
  shared_tags?: string[]
  health_alerts?: AlertSummary[]
}

type ReadHealthAlerts = (logger: Logger) => AlertSummary[]

// Backlinks for the leading results only: they show how a topic is wired in,
// and the tail of a result list rarely matters for that.
const BACKLINK_RESULT_COUNT = 3

// Full text costs the most context, so it is capped well below the note count.
export const MAX_CONTENT_NOTES = 3

const MEMORY_ENTRY_LIMIT = 5

const readVersionOrNull = async (vaultPath: string, path: string): Promise<string | null> => {
  const entry = await readContentWithVersion(resolveSafePath(vaultPath, path))
  return entry?.version ?? null
}

/** The rules note with its full text the first time a session sees this
 *  version, so an agent always has the vault's rules before it writes. */
const readRulesNote = async (params: {
  vaultPath: string
  path: string
  hasSeenVersion: (version: string) => boolean
}): Promise<RulesNote | null> => {
  const entry = await readContentWithVersion(resolveSafePath(params.vaultPath, params.path))

  if (!entry) return null
  if (params.hasSeenVersion(entry.version)) return { path: params.path, version: entry.version }
  return { path: params.path, version: entry.version, content: entry.content.toString("utf8") }
}

/** The folder most of the results share, when one folder holds at least two. */
const findLikelyFolder = (results: readonly SearchResult[]): string | undefined => {
  const folderCounts = new Map<string, number>()

  for (const result of results) {
    const folder = posix.dirname(result.path)
    folderCounts.set(folder, (folderCounts.get(folder) ?? 0) + 1)
  }
  const ranked = [...folderCounts.entries()].toSorted((left, right) => right[1] - left[1])
  const top = ranked[0]

  if (!top || top[1] < 2 || top[0] === ".") return undefined
  return top[0]
}

/** Tags that two or more results carry, most shared first. */
const findSharedTags = (results: readonly SearchResult[]): string[] => {
  const tagCounts = new Map<string, number>()

  for (const tag of results.flatMap((result) => result.tags)) {
    tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
  }
  return [...tagCounts.entries()]
    .filter(([, count]) => count >= 2)
    .toSorted((left, right) => right[1] - left[1])
    .map(([tag]) => tag)
}

const findContext = async (
  params: {
    vaultPath: string
    search: ContextSearch
    query: string
    limit: number
    contentNoteCount: number
    memoryEnabled: boolean
    rulesNotePath: string
    /** True when the calling session already saw this version of the rules
     *  note; otherwise its full text is returned. */
    hasSeenRulesVersion: (version: string) => boolean
    /** The active health alerts; undefined while the server keeps no health
     *  data. */
    readHealthAlerts: ReadHealthAlerts | undefined
  },
  logger: Logger,
): Promise<FindContextResult> => {
  const { vaultPath, search, query } = params
  const searchResult = await search.hybridSearch({ query, limit: params.limit }, logger)
  const noteResults = searchResult.results.filter((result) => result.kind === "note")

  const notes = await Promise.all(
    noteResults.map(async (result, index): Promise<ContextNote> => {
      const version = await readVersionOrNull(vaultPath, result.path)
      const backlinks =
        index < BACKLINK_RESULT_COUNT
          ? search.getBacklinks({ path: result.path }, logger).map((entry) => entry.path)
          : undefined
      return {
        path: result.path,
        title: result.title,
        folder: result.folder,
        type: result.type,
        tags: result.tags,
        snippet: result.snippet,
        modified: result.modified,
        version,
        ...(backlinks && backlinks.length > 0 ? { backlinks } : {}),
      }
    }),
  )

  const contentNotes = notes.slice(0, Math.min(params.contentNoteCount, MAX_CONTENT_NOTES))
  const contents = await Promise.all(
    contentNotes.map(async (note): Promise<ContextNoteContent | undefined> => {
      const fullPath = resolveSafePath(vaultPath, note.path)
      await assertVisibleStoredPath({ vaultPath, fullPath })
      const entry = await readContentWithVersion(fullPath)
      return entry
        ? { path: note.path, version: entry.version, content: entry.content.toString("utf8") }
        : undefined
    }),
  )
  const readContents = contents.filter((content) => content !== undefined)

  const rulesNote = await readRulesNote({
    vaultPath,
    path: params.rulesNotePath,
    hasSeenVersion: params.hasSeenRulesVersion,
  })
  const memory = params.memoryEnabled ? await recallMemory({ search, query }, logger) : undefined
  const likelyFolder = findLikelyFolder(noteResults)
  const sharedTags = findSharedTags(noteResults)
  const healthAlerts = params.readHealthAlerts
    ? readHealthAlertsOrNone(params.readHealthAlerts, logger)
    : []

  return {
    query,
    rules_note: rulesNote,
    notes,
    ...(readContents.length > 0 ? { contents: readContents } : {}),
    ...(memory && memory.length > 0 ? { memory } : {}),
    ...(likelyFolder ? { likely_folder: likelyFolder } : {}),
    ...(sharedTags.length > 0 ? { shared_tags: sharedTags } : {}),
    ...(healthAlerts.length > 0 ? { health_alerts: healthAlerts } : {}),
  }
}

/** The active health alerts; an empty list when they cannot be read, so a
 *  health data problem never hides the note results. */
const readHealthAlertsOrNone = (
  readHealthAlerts: ReadHealthAlerts,
  logger: Logger,
): AlertSummary[] => {
  try {
    return readHealthAlerts(logger)
  } catch (error) {
    logger.warn("find_context_health_alerts_failed", describeErrorForLog(error))
    return []
  }
}

/** Memory entries matching the query; an empty list when recall fails, so a
 *  memory problem never hides the note results. */
const recallMemory = async (
  params: { search: ContextSearch; query: string },
  logger: Logger,
): Promise<MemoryRecallEntry[]> => {
  try {
    const recalled = await params.search.memoryRecall(
      { query: params.query, limit: MEMORY_ENTRY_LIMIT },
      logger,
    )
    return recalled.entries
  } catch (error) {
    logger.warn("find_context_memory_recall_failed", describeErrorForLog(error))
    return []
  }
}

export const knowledgeContext = { findContext }
