import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile, mkdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { loadSafetyConfig } from "../../config.js"
import { createSafetyServices } from "../safety-services.js"
import type { SafetyServices } from "../safety-services.js"
import type { ClientIdentity } from "../client-identity.js"
import { computeContentVersion } from "../content-version.js"
import { TOOL_NAMES } from "../../mcp-core/tool-registry.js"
import { logger } from "../../../logger.js"

const CLAUDE: ClientIdentity = {
  writer: "claude",
  clientId: "client-claude",
  clientName: "Claude",
  sessionKey: "session-claude",
}

const CHATGPT: ClientIdentity = {
  writer: "chatgpt",
  clientId: "client-chatgpt",
  clientName: "ChatGPT",
  sessionKey: "session-chatgpt",
}

const NOTE_PATH = "Projects/Plan.md"
const ORIGINAL_TEXT = "# Plan\n\nfirst line\n"

const createVault = async (): Promise<{ vaultPath: string; notePath: string }> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "write-guard-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  await mkdir(join(vaultPath, "Projects"), { recursive: true })
  const notePath = join(vaultPath, NOTE_PATH)
  await writeFile(notePath, ORIGINAL_TEXT)
  return { vaultPath, notePath }
}

const createSafety = (vaultPath: string, env: Record<string, string>): SafetyServices => {
  const safety = createSafetyServices({
    config: loadSafetyConfig(env),
    dbPath: ":memory:",
    vaultPath,
    memoryDir: "About Me",
    logger,
  })
  onTestFinished(() => safety.store.close())
  return safety
}

const okResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }] })

const resultText = (result: CallToolResult): string => {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
}

/** A read through the guard, as vault_read_note would make it. */
const readThroughGuard = async (
  safety: SafetyServices,
  identity: ClientIdentity,
): Promise<CallToolResult> => {
  return safety.guard.run({
    tool: TOOL_NAMES.VAULT_READ_NOTE,
    args: { path: NOTE_PATH },
    identity,
    invoke: async () => okResult("note text"),
  })
}

/** A patch through the guard whose tool appends a line to the note. */
const appendThroughGuard = async (params: {
  safety: SafetyServices
  identity: ClientIdentity
  notePath: string
  args?: Record<string, unknown>
}): Promise<{ result: CallToolResult; invoke: ReturnType<typeof vi.fn> }> => {
  const invoke = vi.fn(async () => {
    const current = await readFile(params.notePath, "utf8")
    await writeFile(params.notePath, `${current}added line\n`)
    return okResult("patched")
  })
  const result = await params.safety.guard.run({
    tool: TOOL_NAMES.VAULT_PATCH_NOTE,
    args: { path: NOTE_PATH, operation: "append", content: "added line", ...params.args },
    identity: params.identity,
    invoke,
  })
  return { result, invoke }
}

describe("write guard in enforce mode", () => {
  it("refuses to change a note the session never read, and leaves it untouched", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce" })

    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe(
      `blocked by the vault safety guard:\n- read-before-write: "${NOTE_PATH}" was not read in this session. Read it first (the read returns its version), then write.`,
    )
    expect(invoke).not.toHaveBeenCalled()
    expect(await readFile(notePath, "utf8")).toBe(ORIGINAL_TEXT)
    expect(safety.store.listAudit(1).map((entry) => entry.outcome)).toEqual(["blocked"])
  })

  it("lets a session write after reading, then verifies and keeps the earlier version", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce" })

    const readResult = await readThroughGuard(safety, CLAUDE)
    const { result } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    const originalVersion = computeContentVersion(ORIGINAL_TEXT)
    const newVersion = computeContentVersion(`${ORIGINAL_TEXT}added line\n`)
    expect(resultText(readResult)).toBe(
      `note text\n[vault-cortex] version of "${NOTE_PATH}": ${originalVersion}`,
    )
    expect(result.isError).toBeUndefined()
    expect(resultText(result)).toBe(
      `patched\n[vault-cortex] verified. "${NOTE_PATH}" is now ${newVersion}. Earlier version kept as history #1 (restore with vault_restore_version).`,
    )
    const [snapshot] = safety.store.listSnapshots(NOTE_PATH, 5)
    expect(snapshot?.version).toBe(originalVersion)
    expect(safety.store.getSnapshot(1)?.content.toString("utf8")).toBe(ORIGINAL_TEXT)
  })

  it("refuses a write when another client changed the note after this session read it", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce" })

    await readThroughGuard(safety, CLAUDE)
    await readThroughGuard(safety, CHATGPT)
    await appendThroughGuard({ safety, identity: CHATGPT, notePath })
    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain(`stale read: "${NOTE_PATH}" changed after you read it`)
    expect(invoke).not.toHaveBeenCalled()
    expect(await readFile(notePath, "utf8")).toBe(`${ORIGINAL_TEXT}added line\n`)
  })

  it("accepts a matching expected_version without a recorded read", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce" })

    const { result } = await appendThroughGuard({
      safety,
      identity: CLAUDE,
      notePath,
      args: { expected_version: computeContentVersion(ORIGINAL_TEXT) },
    })

    expect(result.isError).toBeUndefined()
    expect(await readFile(notePath, "utf8")).toBe(`${ORIGINAL_TEXT}added line\n`)
  })

  it("refuses a stale expected_version even after a read", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce" })

    await readThroughGuard(safety, CLAUDE)
    const { result, invoke } = await appendThroughGuard({
      safety,
      identity: CLAUDE,
      notePath,
      args: { expected_version: "v1:0000000000000000" },
    })

    expect(resultText(result)).toBe(
      `blocked by the vault safety guard:\n- version conflict: "${NOTE_PATH}" is at ${computeContentVersion(ORIGINAL_TEXT)}, not the expected v1:0000000000000000; it changed after you read it. Read it again and redo the change on the current text.`,
    )
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("write guard in warn mode", () => {
  it("lets an unread write through but reports it and audits the warning", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "warn" })

    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    const warning = `read-before-write: "${NOTE_PATH}" was not read in this session. Read it first (the read returns its version), then write.`
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(resultText(result)).toContain(`[vault-cortex] warning: ${warning}`)
    const [audit] = safety.store.listAudit(1)
    expect(audit?.outcome).toBe("ok")
    expect(audit?.warnings).toEqual([warning])
    expect(audit?.writer).toBe("claude")
  })
})

describe("delete gate", () => {
  const deleteThroughGuard = async (
    safety: SafetyServices,
    notePath: string,
  ): Promise<{ result: CallToolResult; invoke: ReturnType<typeof vi.fn> }> => {
    const invoke = vi.fn(async () => {
      await unlink(notePath)
      return okResult("deleted")
    })
    await readThroughGuard(safety, CLAUDE)
    const result = await safety.guard.run({
      tool: TOOL_NAMES.VAULT_DELETE_NOTE,
      args: { path: NOTE_PATH },
      identity: CLAUDE,
      invoke,
    })
    return { result, invoke }
  }

  it("routes deletes through a confirmed plan in confirm mode, even when the guard only warns", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "warn", DELETE_MODE: "confirm" })

    const { result, invoke } = await deleteThroughGuard(safety, notePath)

    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain("delete needs the user's approval on this server")
    expect(invoke).not.toHaveBeenCalled()
    expect(await readFile(notePath, "utf8")).toBe(ORIGINAL_TEXT)
  })

  it("keeps the deleted note's content in history when deletes are allowed", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce", DELETE_MODE: "allow" })

    const { result } = await deleteThroughGuard(safety, notePath)

    expect(result.isError).toBeUndefined()
    expect(resultText(result)).toBe(
      `deleted\n[vault-cortex] verified. "${NOTE_PATH}" is gone. Earlier version kept as history #1 (restore with vault_restore_version).`,
    )
    expect(safety.store.getSnapshot(1)?.content.toString("utf8")).toBe(ORIGINAL_TEXT)
  })
})

describe("guard off", () => {
  it("passes calls through without version lines, history or audit", async () => {
    const { vaultPath, notePath } = await createVault()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "off" })

    const readResult = await readThroughGuard(safety, CLAUDE)
    const { result } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(readResult).toEqual(okResult("note text"))
    expect(result).toEqual(okResult("patched"))
    expect(safety.store.listAudit(5)).toEqual([])
    expect(safety.store.listSnapshots(NOTE_PATH, 5)).toEqual([])
  })
})

describe("rules note", () => {
  const RULES_PATH = "System/Rules.md"
  const RULES_ENV = { KNOWLEDGE_RULES_PATH: RULES_PATH }

  const createVaultWithRules = async (): Promise<{
    vaultPath: string
    notePath: string
    rulesPath: string
  }> => {
    const { vaultPath, notePath } = await createVault()
    await mkdir(join(vaultPath, "System"), { recursive: true })
    const rulesPath = join(vaultPath, RULES_PATH)
    await writeFile(rulesPath, "# Rules\n\nnewest entries go on top\n")
    return { vaultPath, notePath, rulesPath }
  }

  const readRulesThroughGuard = async (safety: SafetyServices): Promise<void> => {
    await safety.guard.run({
      tool: TOOL_NAMES.VAULT_READ_NOTE,
      args: { path: RULES_PATH },
      identity: CLAUDE,
      invoke: async () => okResult("rules text"),
    })
  }

  it("refuses a write in enforce mode until the session has read the rules note", async () => {
    const { vaultPath, notePath } = await createVaultWithRules()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce", ...RULES_ENV })
    await readThroughGuard(safety, CLAUDE)

    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(result.isError).toBe(true)
    expect(resultText(result)).toBe(
      `blocked by the vault safety guard:\n- rules: the vault's rules note "${RULES_PATH}" was not read in this session. Read all of it first (vault_find_context returns it in full), follow it, then write.`,
    )
    expect(invoke).not.toHaveBeenCalled()
    expect(await readFile(notePath, "utf8")).toBe(ORIGINAL_TEXT)
  })

  it("lets the write through once the session has read the rules note", async () => {
    const { vaultPath, notePath } = await createVaultWithRules()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce", ...RULES_ENV })
    await readRulesThroughGuard(safety)
    await readThroughGuard(safety, CLAUDE)

    const { result } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(result.isError).toBeUndefined()
    expect(await readFile(notePath, "utf8")).toBe(`${ORIGINAL_TEXT}added line\n`)
  })

  it("asks for a fresh read after the rules note changed", async () => {
    const { vaultPath, notePath, rulesPath } = await createVaultWithRules()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "enforce", ...RULES_ENV })
    await readRulesThroughGuard(safety)
    await readThroughGuard(safety, CLAUDE)
    await writeFile(rulesPath, "# Rules\n\nnewest entries go on top\nnew rule\n")

    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(resultText(result)).toBe(
      `blocked by the vault safety guard:\n- rules: the vault's rules note "${RULES_PATH}" changed since this session read it. Read all of it first (vault_find_context returns it in full), follow it, then write.`,
    )
    expect(invoke).not.toHaveBeenCalled()
  })

  it("only warns in warn mode, and audits the warning", async () => {
    const { vaultPath, notePath } = await createVaultWithRules()
    const safety = createSafety(vaultPath, { WRITE_GUARD_MODE: "warn", ...RULES_ENV })
    await readThroughGuard(safety, CLAUDE)

    const { result, invoke } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    const warning = `rules: the vault's rules note "${RULES_PATH}" was not read in this session. Read all of it first (vault_find_context returns it in full), follow it, then write.`
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(resultText(result)).toContain(`[vault-cortex] warning: ${warning}`)
    expect(safety.store.listAudit(1).map((entry) => entry.warnings)).toEqual([[warning]])
  })

  it("asks for nothing when the knowledge tools are off", async () => {
    const { vaultPath, notePath } = await createVaultWithRules()
    const safety = createSafety(vaultPath, {
      WRITE_GUARD_MODE: "enforce",
      KNOWLEDGE_TOOLS_ENABLED: "false",
      ...RULES_ENV,
    })
    await readThroughGuard(safety, CLAUDE)

    const { result } = await appendThroughGuard({ safety, identity: CLAUDE, notePath })

    expect(result.isError).toBeUndefined()
    expect(await readFile(notePath, "utf8")).toBe(`${ORIGINAL_TEXT}added line\n`)
  })
})
