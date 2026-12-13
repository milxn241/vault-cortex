import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { computeContentVersion } from "../../safety/content-version.js"
import { knowledgeContext } from "../find-context.js"
import { logger } from "../../../logger.js"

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
    },
    logger,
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
