import { describe, it, expect, onTestFinished, vi } from "vitest"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { DateTime } from "luxon"
import { loadConfig, loadSafetyConfig } from "../../config.js"
import { createSafetyServices } from "../../safety/safety-services.js"
import type { SafetyServices } from "../../safety/safety-services.js"
import type { ClientIdentity } from "../../safety/client-identity.js"
import { statOrNull } from "../../../utils/fs.js"
import { knowledgePlans } from "../knowledge-plans.js"
import type { ChangeRequest } from "../knowledge-plans.js"
import { versionRestore } from "../version-restore.js"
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

const GEMINI: ClientIdentity = {
  writer: "gemini",
  clientId: "client-gemini",
  clientName: "Gemini",
  sessionKey: "session-gemini",
}

const DECISIONS_PATH = "Decisions.md"
const DECISIONS_TEXT =
  "---\ntype: entscheidung\ntags:\n  - planen\n---\n# Decisions\n\n- first decision\n"

type Fixture = {
  vaultPath: string
  safety: SafetyServices
  context: Parameters<typeof knowledgePlans.propose>[0]
}

const createFixture = async (env: Record<string, string> = {}): Promise<Fixture> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "knowledge-plans-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))
  await writeFile(join(vaultPath, DECISIONS_PATH), DECISIONS_TEXT)
  await mkdir(join(vaultPath, "About Me"), { recursive: true })

  const config = loadConfig({})
  const safety = createSafetyServices({
    config: loadSafetyConfig({ WRITE_GUARD_MODE: "enforce", ...env }),
    dbPath: ":memory:",
    vaultPath,
    memoryDir: config.memoryDir,
    logger,
  })
  onTestFinished(() => safety.store.close())

  const search = {
    recordTrashEntry: vi.fn(),
    deleteTrashEntry: vi.fn(),
  }
  return { vaultPath, safety, context: { vaultPath, search, config, safety } }
}

const appendDecision: ChangeRequest = {
  action: "APPEND",
  path: DECISIONS_PATH,
  content: "- second decision",
  reason: "new decision",
}

const today = DateTime.now().toISODate()

describe("knowledge plans", () => {
  it("applies an appended entry and stamps the writer without dropping existing tags", async () => {
    const { vaultPath, context } = await createFixture()

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
      logger,
    )
    const applied = await knowledgePlans.apply(
      context,
      { planId: proposal.plan_id, userConfirmed: false, identity: CLAUDE },
      logger,
    )

    expect(proposal.requires_user_confirmation).toBe(false)
    expect(applied.status).toBe("applied")
    expect(
      applied.report.map((item) => [item.action, item.path, item.outcome, item.detail]),
    ).toEqual([["APPEND", DECISIONS_PATH, "applied", undefined]])
    expect(await readFile(join(vaultPath, DECISIONS_PATH), "utf8")).toBe(
      `---\ntype: entscheidung\ntags:\n  - planen\n  - claude\nupdated: ${today}\nupdated_by: claude\n---\n# Decisions\n\n- first decision\n- second decision\n`,
    )
  })

  it("writes nothing when the note changed after the proposal", async () => {
    const { vaultPath, context } = await createFixture()

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
      logger,
    )
    const changedText = `${DECISIONS_TEXT}- edited in Obsidian\n`
    await writeFile(join(vaultPath, DECISIONS_PATH), changedText)

    await expect(
      knowledgePlans.apply(
        context,
        { planId: proposal.plan_id, userConfirmed: false, identity: CLAUDE },
        logger,
      ),
    ).rejects.toThrow("version conflict, nothing was changed: Decisions.md")
    expect(await readFile(join(vaultPath, DECISIONS_PATH), "utf8")).toBe(changedText)
  })

  it("needs the user's yes before deleting, and keeps the note restorable", async () => {
    const { vaultPath, safety, context } = await createFixture()
    const deleteDecisions: ChangeRequest = {
      action: "DELETE",
      path: DECISIONS_PATH,
      reason: "user asked",
    }

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "remove decisions", changes: [deleteDecisions], identity: CLAUDE },
      logger,
    )
    await expect(
      knowledgePlans.apply(
        context,
        { planId: proposal.plan_id, userConfirmed: false, identity: CLAUDE },
        logger,
      ),
    ).rejects.toThrow("this plan needs the user's explicit yes (deletes a note)")
    expect(await statOrNull(join(vaultPath, DECISIONS_PATH))).not.toBeNull()

    const applied = await knowledgePlans.apply(
      context,
      { planId: proposal.plan_id, userConfirmed: true, identity: CLAUDE },
      logger,
    )
    expect(applied.report.map((item) => item.outcome)).toEqual(["applied"])
    expect(await statOrNull(join(vaultPath, DECISIONS_PATH))).toBeNull()

    const listing = await versionRestore.listVersions(
      { vaultPath, safety },
      { path: DECISIONS_PATH },
    )
    const [kept] = listing.versions
    expect(listing.current_version).toBeNull()
    expect(kept?.by).toBe("claude")

    await versionRestore.restoreVersion(
      { vaultPath, safety },
      { path: DECISIONS_PATH, historyId: kept?.history_id ?? 0, identity: CLAUDE },
      logger,
    )
    expect(await readFile(join(vaultPath, DECISIONS_PATH), "utf8")).toBe(DECISIONS_TEXT)
  })

  it("rejects a plan that carries a secret", async () => {
    const { context } = await createFixture()

    await expect(
      knowledgePlans.propose(
        context,
        {
          summary: "save access",
          changes: [{ ...appendDecision, content: "api_key = sk-proj-abcdefghijklmnopqrstuvwx" }],
          identity: CLAUDE,
        },
        logger,
      ),
    ).rejects.toThrow(
      "plan rejected:\n- the plan contains what looks like a secret (OpenAI/Anthropic API key, password or secret assignment); passwords, keys and tokens never go into the vault",
    )
  })

  it("rejects an update whose old text is not unique", async () => {
    const { vaultPath, context } = await createFixture()
    await writeFile(join(vaultPath, "Twice.md"), "same\nsame\n")

    await expect(
      knowledgePlans.propose(
        context,
        {
          summary: "edit",
          changes: [
            {
              action: "UPDATE",
              path: "Twice.md",
              oldText: "same",
              newText: "other",
              reason: "fix",
            },
          ],
          identity: CLAUDE,
        },
        logger,
      ),
    ).rejects.toThrow(
      "plan rejected:\n- UPDATE Twice.md: old_text occurs 2 times; it must match exactly once (add surrounding text)",
    )
  })

  it("rejects changes inside the memory folder", async () => {
    const { vaultPath, context } = await createFixture()
    await writeFile(join(vaultPath, "About Me", "Me.md"), "# Me\n")

    await expect(
      knowledgePlans.propose(
        context,
        {
          summary: "edit memory",
          changes: [{ action: "APPEND", path: "About Me/Me.md", content: "- x", reason: "x" }],
          identity: CLAUDE,
        },
        logger,
      ),
    ).rejects.toThrow(
      "plan rejected:\n- APPEND About Me/Me.md: About Me/ is the memory layer; change it with the memory tools",
    )
  })

  it("asks for confirmation when a plan touches a sensitive topic", async () => {
    const { context } = await createFixture()

    const proposal = await knowledgePlans.propose(
      context,
      {
        summary: "health note",
        changes: [{ ...appendDecision, content: "- neue Therapie ab Januar" }],
        identity: CLAUDE,
      },
      logger,
    )

    expect(proposal.requires_user_confirmation).toBe(true)
    expect(proposal.confirmation_reasons).toEqual(["touches sensitive topics (health)"])
  })

  it("refuses to apply another client's plan", async () => {
    const { context } = await createFixture()

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
      logger,
    )

    await expect(
      knowledgePlans.apply(
        context,
        { planId: proposal.plan_id, userConfirmed: true, identity: CHATGPT },
        logger,
      ),
    ).rejects.toThrow(`plan "${proposal.plan_id}" was proposed by another client; propose it again`)
  })

  it.each([
    { label: "ChatGPT", identity: CHATGPT, writer: "chatgpt" },
    { label: "Gemini", identity: GEMINI, writer: "gemini" },
  ])(
    "creates a note with created, updated and the $label writer tag",
    async ({ identity, writer }) => {
      const { vaultPath, context } = await createFixture()

      const proposal = await knowledgePlans.propose(
        context,
        {
          summary: "new idea",
          changes: [
            {
              action: "CREATE",
              path: "Ideas/Garden.md",
              body: "# Garden\n\nRaised beds.\n",
              properties: { type: "idee", tags: ["garten"] },
              reason: "new topic",
            },
          ],
          identity,
        },
        logger,
      )
      await knowledgePlans.apply(
        context,
        { planId: proposal.plan_id, userConfirmed: false, identity },
        logger,
      )

      expect(await readFile(join(vaultPath, "Ideas/Garden.md"), "utf8")).toBe(
        `---\ncreated: ${today}\ntype: idee\ntags:\n  - garten\n  - ${writer}\nupdated: ${today}\nupdated_by: ${writer}\n---\n# Garden\n\nRaised beds.\n`,
      )
    },
  )
})

describe("duplicate check on new notes", () => {
  const NEW_NOTE_PATH = "Inbox/Garden Plan.md"
  const DUPLICATE_REASONS = ["possible duplicate notes"]

  const writeNotes = async (vaultPath: string, notePaths: readonly string[]): Promise<void> => {
    await Promise.all(
      notePaths.map(async (notePath) => {
        await mkdir(join(vaultPath, dirname(notePath)), { recursive: true })
        await writeFile(join(vaultPath, notePath), "# Note\n")
      }),
    )
  }

  const proposeNewNote = async (
    context: Fixture["context"],
    notePath: string,
  ): Promise<{
    requiresUserConfirmation: boolean
    confirmationReasons: string[] | undefined
    warnings: string[] | undefined
  }> => {
    const proposal = await knowledgePlans.propose(
      context,
      {
        summary: "new note",
        changes: [{ action: "CREATE", path: notePath, body: "# Plan\n", reason: "new topic" }],
        identity: CLAUDE,
      },
      logger,
    )
    return {
      requiresUserConfirmation: proposal.requires_user_confirmation,
      confirmationReasons: proposal.confirmation_reasons,
      warnings: proposal.warnings,
    }
  }

  it.each([
    {
      label: "the same title in another folder",
      newPath: NEW_NOTE_PATH,
      existingPath: "Archive/Garden Plan.md",
    },
    {
      label: "the same title in other letter case, spacing and punctuation",
      newPath: NEW_NOTE_PATH,
      existingPath: "Archive/garden-plan.md",
    },
    {
      label: "the same date title in another folder",
      newPath: "Inbox/Updates/2026-12-13.md",
      existingPath: "Journal/2026-12-13.md",
    },
    {
      label: "a title that holds the new title",
      newPath: NEW_NOTE_PATH,
      existingPath: "Archive/Garden Plan Ideas.md",
    },
    {
      label: "a title that the new title holds",
      newPath: NEW_NOTE_PATH,
      existingPath: "Archive/Garden.md",
    },
    {
      label: "a title one typo away",
      newPath: NEW_NOTE_PATH,
      existingPath: "Archive/Gardn Plan.md",
    },
  ])("warns about $label and asks for the user's yes", async ({ newPath, existingPath }) => {
    const { vaultPath, context } = await createFixture()
    await writeNotes(vaultPath, [existingPath])

    const result = await proposeNewNote(context, newPath)

    expect(result).toEqual({
      requiresUserConfirmation: true,
      confirmationReasons: DUPLICATE_REASONS,
      warnings: [`CREATE ${newPath}: check for duplicates first: ${existingPath}`],
    })
  })

  it.each([
    {
      label: "notes with unrelated titles",
      newPath: NEW_NOTE_PATH,
      existingPaths: ["Ideas/Idea Collection.md", "System/Change Log.md"],
    },
    {
      label: "a title found only inside a longer word",
      newPath: "Inbox/Gardening Tips.md",
      existingPaths: ["Archive/Garden.md"],
    },
    {
      label: "another day's note of the same kind",
      newPath: "Health/2026-12-13 Tracker.md",
      existingPaths: ["Health/2026-12-12 Tracker.md"],
    },
    {
      label: "the notes of other kinds on the day a date-named note is for",
      newPath: "Inbox/Updates/2026-12-13.md",
      existingPaths: ["Health/2026-12-13 Tracker.md", "Inbox/Updates/2026-12-12.md"],
    },
    {
      label: "dated notes beside their overview note",
      newPath: "Health/Tracker.md",
      existingPaths: ["Health/2026-12-13 Tracker.md"],
    },
    {
      label: "titles without a letter or digit",
      newPath: "Inbox/---.md",
      existingPaths: ["Archive/___.md"],
    },
  ])("does not warn about $label", async ({ newPath, existingPaths }) => {
    const { vaultPath, context } = await createFixture()
    await writeNotes(vaultPath, existingPaths)

    const result = await proposeNewNote(context, newPath)

    expect(result).toEqual({
      requiresUserConfirmation: false,
      confirmationReasons: undefined,
      warnings: undefined,
    })
  })

  it("lists every matching note in path order", async () => {
    const { vaultPath, context } = await createFixture()
    await writeNotes(vaultPath, ["Garden.md", "Archive/Garden Plan.md", "Ideas/Seeds.md"])

    const result = await proposeNewNote(context, NEW_NOTE_PATH)

    expect(result.warnings).toEqual([
      `CREATE ${NEW_NOTE_PATH}: check for duplicates first: Archive/Garden Plan.md, Garden.md`,
    ])
  })

  it("leaves out the notes in the templates folder", async () => {
    const { vaultPath, context } = await createFixture()
    await mkdir(join(vaultPath, ".obsidian"))
    await writeFile(
      join(vaultPath, ".obsidian", "templates.json"),
      JSON.stringify({ folder: "Templates" }),
    )
    await writeNotes(vaultPath, ["Templates/Garden Plan.md", "Archive/Garden Plan.md"])

    const result = await proposeNewNote(context, NEW_NOTE_PATH)

    expect(result.warnings).toEqual([
      `CREATE ${NEW_NOTE_PATH}: check for duplicates first: Archive/Garden Plan.md`,
    ])
  })
})

describe("change log", () => {
  const LOG_PATH = "Log.md"
  const OLDER_ENTRY = "- 2026-12-01 · chatgpt · APPEND · [[Goals]] · older entry"
  const LOG_TEXT = `---\ntype: log\n---\n# Log\n\n## Entries\n\n${OLDER_ENTRY}\n`
  const decisionLine = `- ${today} · claude · APPEND · [[Decisions]] · record a decision`

  const proposeAndApply = async (
    context: Fixture["context"],
    changes: ChangeRequest[] = [appendDecision],
  ): Promise<Awaited<ReturnType<typeof knowledgePlans.apply>>> => {
    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes, identity: CLAUDE },
      logger,
    )
    return knowledgePlans.apply(
      context,
      { planId: proposal.plan_id, userConfirmed: false, identity: CLAUDE },
      logger,
    )
  }

  it("adds the plan's line above the newest entry and keeps the log restorable", async () => {
    const { vaultPath, safety, context } = await createFixture({ CHANGE_LOG_PATH: LOG_PATH })
    await writeFile(join(vaultPath, LOG_PATH), LOG_TEXT)

    const applied = await proposeAndApply(context)

    expect(applied.change_log).toEqual({ path: LOG_PATH, line: decisionLine })
    expect(await readFile(join(vaultPath, LOG_PATH), "utf8")).toBe(
      `---\ntype: log\n---\n# Log\n\n## Entries\n\n${decisionLine}\n${OLDER_ENTRY}\n`,
    )
    expect(safety.store.listSnapshots(LOG_PATH, 5).map((entry) => entry.tool)).toEqual([
      "vault_update_knowledge_apply",
    ])
    expect(safety.store.listAudit(1).map((entry) => [entry.paths, entry.detail])).toEqual([
      [[LOG_PATH], `plan ${applied.plan_id}: change log line`],
    ])
  })

  it("appends the first line to a log that has no entry yet", async () => {
    const { vaultPath, context } = await createFixture({ CHANGE_LOG_PATH: LOG_PATH })
    await writeFile(join(vaultPath, LOG_PATH), "# Log\n")

    await proposeAndApply(context)

    expect(await readFile(join(vaultPath, LOG_PATH), "utf8")).toBe(`# Log\n${decisionLine}\n`)
  })

  it("adds no line of its own when the plan edits the log itself", async () => {
    const { vaultPath, context } = await createFixture({ CHANGE_LOG_PATH: LOG_PATH })
    await writeFile(join(vaultPath, LOG_PATH), LOG_TEXT)
    const ownLine = `- ${today} · claude · APPEND · [[Decisions]] · written by the agent`

    const applied = await proposeAndApply(context, [
      appendDecision,
      { action: "APPEND", path: LOG_PATH, content: ownLine, reason: "log the decision" },
    ])

    expect(applied.status).toBe("applied")
    expect(applied.change_log).toBeUndefined()
    const logText = await readFile(join(vaultPath, LOG_PATH), "utf8")
    expect(logText.split("\n").filter((line) => line.startsWith(`- ${today}`))).toEqual([ownLine])
  })

  it("reports a missing log note without undoing the plan", async () => {
    const { vaultPath, context } = await createFixture({ CHANGE_LOG_PATH: LOG_PATH })

    const applied = await proposeAndApply(context)

    expect(applied.status).toBe("applied")
    expect(applied.change_log_problem).toBe(`the change log note "${LOG_PATH}" does not exist`)
    expect(await readFile(join(vaultPath, DECISIONS_PATH), "utf8")).toContain("- second decision")
  })

  it("keeps no log when CHANGE_LOG_PATH is none", async () => {
    const { vaultPath, context } = await createFixture()
    await writeFile(join(vaultPath, LOG_PATH), LOG_TEXT)

    const applied = await proposeAndApply(context)

    expect(applied.change_log).toBeUndefined()
    expect(applied.change_log_problem).toBeUndefined()
    expect(await readFile(join(vaultPath, LOG_PATH), "utf8")).toBe(LOG_TEXT)
  })
})

describe("rules note in plans", () => {
  const RULES_PATH = "Rules.md"
  const rulesWarning = `rules: the vault's rules note "${RULES_PATH}" was not read in this session. Read all of it first (vault_find_context returns it in full), follow it, then write.`

  it("rejects a plan in enforce mode until the session has read the rules note", async () => {
    const { vaultPath, context } = await createFixture({ KNOWLEDGE_RULES_PATH: RULES_PATH })
    await writeFile(join(vaultPath, RULES_PATH), "# Rules\n")

    await expect(
      knowledgePlans.propose(
        context,
        { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
        logger,
      ),
    ).rejects.toThrow(new Error(`plan rejected:\n- ${rulesWarning}`))
  })

  it("accepts the plan once the session saw the rules note's current version", async () => {
    const { vaultPath, safety, context } = await createFixture({ KNOWLEDGE_RULES_PATH: RULES_PATH })
    await writeFile(join(vaultPath, RULES_PATH), "# Rules\n")
    await safety.guard.run({
      tool: "vault_read_note",
      args: { path: RULES_PATH },
      identity: CLAUDE,
      invoke: async () => ({ content: [{ type: "text", text: "# Rules" }] }),
    })

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
      logger,
    )

    expect(proposal.warnings).toBeUndefined()
  })

  it("only warns in warn mode, without asking the user for a yes", async () => {
    const { vaultPath, context } = await createFixture({
      WRITE_GUARD_MODE: "warn",
      KNOWLEDGE_RULES_PATH: RULES_PATH,
    })
    await writeFile(join(vaultPath, RULES_PATH), "# Rules\n")

    const proposal = await knowledgePlans.propose(
      context,
      { summary: "record a decision", changes: [appendDecision], identity: CLAUDE },
      logger,
    )

    expect(proposal.warnings).toEqual([rulesWarning])
    expect(proposal.requires_user_confirmation).toBe(false)
  })

  it("rejects a summary that carries a secret", async () => {
    const { context } = await createFixture()

    await expect(
      knowledgePlans.propose(
        context,
        {
          summary: "saved key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
          changes: [appendDecision],
          identity: CLAUDE,
        },
        logger,
      ),
    ).rejects.toThrow("the plan contains what looks like a secret")
  })
})
