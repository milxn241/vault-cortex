/** The safety layer over real HTTP: the write guard in enforce mode, the
 *  delete gate, knowledge plans and restore, against a real server and vault. */

import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Client } from "@modelcontextprotocol/sdk/client/index.js"
import {
  callTool,
  createTestClient,
  freePort,
  startServer,
  textContent,
  toolNames,
} from "./test-harness.js"

const NOTE_PATH = "Projects/alpha.md"

let server: Awaited<ReturnType<typeof startServer>>
let client: Client

beforeAll(async () => {
  server = await startServer(await freePort(), {
    WRITE_GUARD_MODE: "enforce",
    DELETE_MODE: "confirm",
    KNOWLEDGE_TOOLS_ENABLED: "true",
    STAMP_WRITER: "false",
  })
  client = await createTestClient(server.port)
})

afterAll(async () => {
  await client.close()
  await server.cleanup()
})

describe("safety layer over HTTP", () => {
  it("serves the knowledge tools", async () => {
    const names = await toolNames(client)
    expect(names).toEqual(
      expect.arrayContaining([
        "vault_find_context",
        "vault_restore_version",
        "vault_update_knowledge_apply",
        "vault_update_knowledge_propose",
      ]),
    )
  })

  it("blocks a write before the note is read, and allows it after", async () => {
    const before = await readFile(join(server.vaultPath, NOTE_PATH), "utf8")
    const patchArgs = { path: NOTE_PATH, operation: "append", content: "- appended by test" }

    const blocked = await callTool({ client, name: "vault_patch_note", args: patchArgs })
    expect(blocked.isError).toBe(true)
    expect(textContent(blocked)).toContain(`read-before-write: "${NOTE_PATH}" was not read`)
    expect(await readFile(join(server.vaultPath, NOTE_PATH), "utf8")).toBe(before)

    const read = await callTool({ client, name: "vault_read_note", args: { path: NOTE_PATH } })
    expect(textContent(read)).toMatch(
      /\[vault-cortex\] version of "Projects\/alpha\.md": v1:[0-9a-f]{16}$/,
    )

    const patched = await callTool({ client, name: "vault_patch_note", args: patchArgs })
    expect(patched.isError).toBeFalsy()
    expect(textContent(patched)).toContain("[vault-cortex] verified.")
    expect(await readFile(join(server.vaultPath, NOTE_PATH), "utf8")).toContain(
      "- appended by test",
    )
  })

  it("refuses a direct delete in confirm mode", async () => {
    await callTool({ client, name: "vault_read_note", args: { path: "Projects/beta.md" } })

    const result = await callTool({
      client,
      name: "vault_delete_note",
      args: { path: "Projects/beta.md" },
    })

    expect(result.isError).toBe(true)
    expect(textContent(result)).toContain("delete needs the user's approval on this server")
  })

  it("applies a proposed plan and lists the kept version", async () => {
    const proposed = await callTool({
      client,
      name: "vault_update_knowledge_propose",
      args: {
        summary: "note a follow-up",
        changes: [
          {
            action: "APPEND",
            path: "Projects/beta.md",
            content: "- follow-up from plan",
            reason: "test",
          },
        ],
      },
    })
    const proposal: { plan_id: string; requires_user_confirmation: boolean } = JSON.parse(
      textContent(proposed),
    )
    expect(proposal.requires_user_confirmation).toBe(false)

    const applied = await callTool({
      client,
      name: "vault_update_knowledge_apply",
      args: { plan_id: proposal.plan_id },
    })
    const applyResult: { status: string } = JSON.parse(textContent(applied))
    expect(applyResult.status).toBe("applied")
    expect(await readFile(join(server.vaultPath, "Projects/beta.md"), "utf8")).toContain(
      "- follow-up from plan",
    )

    const listed = await callTool({
      client,
      name: "vault_restore_version",
      args: { path: "Projects/beta.md" },
    })
    const listing: { versions: Array<{ tool: string; by: string }> } = JSON.parse(
      textContent(listed),
    )
    expect(listing.versions.map((version) => [version.tool, version.by])).toEqual([
      ["vault_update_knowledge_apply", "static"],
    ])
  })
})

describe("rules note and change log over HTTP", () => {
  const RULES_PATH = "System/Rules.md"
  const LOG_PATH = "System/Log.md"
  const RULES_TEXT = "# Rules\n\nnewest entries go on top\n"
  const OLDER_ENTRY = "- 2026-12-01 · chatgpt · APPEND · [[alpha]] · older entry"

  let rulesServer: Awaited<ReturnType<typeof startServer>>
  let rulesClient: Client

  beforeAll(async () => {
    rulesServer = await startServer(await freePort(), {
      WRITE_GUARD_MODE: "enforce",
      KNOWLEDGE_TOOLS_ENABLED: "true",
      KNOWLEDGE_RULES_PATH: RULES_PATH,
      CHANGE_LOG_PATH: LOG_PATH,
      STAMP_WRITER: "false",
    })
    await mkdir(join(rulesServer.vaultPath, "System"), { recursive: true })
    await writeFile(join(rulesServer.vaultPath, RULES_PATH), RULES_TEXT)
    await writeFile(join(rulesServer.vaultPath, LOG_PATH), `# Log\n\n${OLDER_ENTRY}\n`)
    rulesClient = await createTestClient(rulesServer.port)
  })

  afterAll(async () => {
    await rulesClient.close()
    await rulesServer.cleanup()
  })

  it("refuses a plan until find_context delivered the rules, then logs the applied plan", async () => {
    const proposeArgs = {
      summary: "note a follow-up",
      changes: [
        { action: "APPEND", path: NOTE_PATH, content: "- follow-up with rules", reason: "test" },
      ],
    }

    const refused = await callTool({
      client: rulesClient,
      name: "vault_update_knowledge_propose",
      args: proposeArgs,
    })
    expect(refused.isError).toBe(true)
    expect(textContent(refused)).toContain(
      `rules: the vault's rules note "${RULES_PATH}" was not read`,
    )

    const first = await callTool({
      client: rulesClient,
      name: "vault_find_context",
      args: { query: "alpha" },
    })
    const firstResult: { rules_note: { path: string; content?: string } } = JSON.parse(
      textContent(first),
    )
    expect(firstResult.rules_note.content).toBe(RULES_TEXT)

    const second = await callTool({
      client: rulesClient,
      name: "vault_find_context",
      args: { query: "alpha" },
    })
    const secondResult: { rules_note: { path: string; content?: string } } = JSON.parse(
      textContent(second),
    )
    expect(secondResult.rules_note.content).toBeUndefined()

    const proposed = await callTool({
      client: rulesClient,
      name: "vault_update_knowledge_propose",
      args: proposeArgs,
    })
    const proposal: { plan_id: string } = JSON.parse(textContent(proposed))
    const applied = await callTool({
      client: rulesClient,
      name: "vault_update_knowledge_apply",
      args: { plan_id: proposal.plan_id },
    })
    const applyResult: { status: string; change_log?: { path: string; line: string } } = JSON.parse(
      textContent(applied),
    )

    expect(applyResult.status).toBe("applied")
    expect(applyResult.change_log?.path).toBe(LOG_PATH)
    const logLines = (await readFile(join(rulesServer.vaultPath, LOG_PATH), "utf8")).split("\n")
    expect(logLines.slice(2, 4)).toEqual([applyResult.change_log?.line, OLDER_ENTRY])
    expect(applyResult.change_log?.line).toMatch(
      /^- \d{4}-\d{2}-\d{2} · static · APPEND · \[\[alpha\]\] · note a follow-up$/,
    )
  })
})
