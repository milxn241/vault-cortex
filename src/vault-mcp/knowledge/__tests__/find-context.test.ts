import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { computeContentVersion } from "../../safety/content-version.js"
import { knowledgeContext } from "../find-context.js"
import { logger } from "../../../logger.js"
import type { Logger } from "../../../logger.js"
import type { AlertSummary } from "../../health/health-queries.js"

const RULES_PATH = "Rules.md"
const RULES_TEXT = "# Rules\n\nnewest entries go on top\n"

const createVault = async (): Promise<string> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "find-context-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  return vaultPath
}

const search = {
  hybridSearch: vi.fn(async () => ({ results: [], search_mode: "fts" as const, reranked: false })),
  getBacklinks: vi.fn(() => []),
  memoryRecall: vi.fn(async () => ({
    entries: [],
    total: 0,
    truncated: false,
    search_mode: "fts" as const,
    reranked: false,
  })),
}

const findContext = async (params: {
  vaultPath: string
  hasSeenRulesVersion: (version: string) => boolean
  readHealthAlerts?: (contextLogger: Logger) => AlertSummary[]
  logger?: Logger
}): ReturnType<typeof knowledgeContext.findContext> => {
  return knowledgeContext.findContext(
    {
      vaultPath: params.vaultPath,
      search,
      query: "decisions",
      limit: 8,
      contentNoteCount: 0,
      memoryEnabled: false,
      rulesNotePath: RULES_PATH,
      hasSeenRulesVersion: params.hasSeenRulesVersion,
      readHealthAlerts: params.readHealthAlerts,
    },
    params.logger ?? logger,
  )
}

describe("vault_find_context rules note", () => {
  it("returns the rules note's full text when the session has not seen this version", async () => {
    const vaultPath = await createVault()
    await writeFile(join(vaultPath, RULES_PATH), RULES_TEXT)
    const hasSeenRulesVersion = vi.fn(() => false)

    const result = await findContext({ vaultPath, hasSeenRulesVersion })

    const version = computeContentVersion(Buffer.from(RULES_TEXT))
    expect(result.rules_note).toEqual({ path: RULES_PATH, version, content: RULES_TEXT })
    expect(hasSeenRulesVersion).toHaveBeenCalledTimes(1)
    expect(hasSeenRulesVersion).toHaveBeenCalledWith(version)
  })

  it("returns only path and version once the session has seen this version", async () => {
    const vaultPath = await createVault()
    await writeFile(join(vaultPath, RULES_PATH), RULES_TEXT)

    const result = await findContext({ vaultPath, hasSeenRulesVersion: () => true })

    const version = computeContentVersion(Buffer.from(RULES_TEXT))
    expect(result.rules_note).toEqual({ path: RULES_PATH, version })
  })

  it("returns null when the vault has no rules note", async () => {
    const vaultPath = await createVault()

    const result = await findContext({ vaultPath, hasSeenRulesVersion: () => false })

    expect(result.rules_note).toBeNull()
  })
})

describe("vault_find_context health alerts", () => {
  const sleepAlert: AlertSummary = {
    kind: "sleep_deficit",
    since: "2026-12-10",
    date: "2026-12-13",
    message: "In 3 der letzten 4 Nächte zu wenig Schlaf (Schlafleistung unter 70 %, seit 10.12.).",
  }

  it("adds the active health alerts whatever the query", async () => {
    const vaultPath = await createVault()

    const result = await findContext({
      vaultPath,
      hasSeenRulesVersion: () => false,
      readHealthAlerts: () => [sleepAlert],
    })

    expect(result.health_alerts).toEqual([sleepAlert])
  })

  it("leaves health_alerts out when no alert is active", async () => {
    const vaultPath = await createVault()
    const readHealthAlerts = vi.fn(() => [])

    const result = await findContext({ vaultPath, hasSeenRulesVersion: () => false, readHealthAlerts })

    expect(readHealthAlerts).toHaveBeenCalledTimes(1)
    expect(Object.keys(result)).not.toContain("health_alerts")
  })

  it("answers without health alerts and warns when they cannot be read", async () => {
    const vaultPath = await createVault()
    const warn = vi.fn()
    const contextLogger: Logger = { ...logger, warn, child: () => contextLogger }

    const result = await findContext({
      vaultPath,
      hasSeenRulesVersion: () => false,
      readHealthAlerts: () => {
        throw new Error("health store unreadable")
      },
      logger: contextLogger,
    })

    expect(Object.keys(result)).not.toContain("health_alerts")
    expect(result.rules_note).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith("find_context_health_alerts_failed", {
      error: "[Error]: health store unreadable",
    })
  })
})
