/** Knowledge tool registrations: context lookup, two-step knowledge updates
 *  (propose, then apply after the user's yes) and version restore. All four
 *  need the safety layer, which the registry's gate already guarantees. */

import { z } from "zod"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"
import { knowledgeContext, MAX_CONTENT_NOTES } from "../../knowledge/find-context.js"
import { knowledgePlans } from "../../knowledge/knowledge-plans.js"
import type { ChangeRequest } from "../../knowledge/knowledge-plans.js"
import { versionRestore } from "../../knowledge/version-restore.js"

// Above this many changes a plan stops being reviewable in one read.
const MAX_PLAN_CHANGES = 20

const changeSchema = z.strictObject({
  action: z
    .enum(["CREATE", "UPDATE", "APPEND", "DELETE", "IGNORE"])
    .describe(
      "CREATE a new note, UPDATE text or properties, APPEND content, DELETE a note, or IGNORE (record why nothing is saved)",
    ),
  path: z
    .string()
    .min(1)
    .optional()
    .describe("Vault-relative note path ending in .md (optional for IGNORE)"),
  reason: z.string().min(1).describe("Why this change, in one sentence; shown to the user"),
  body: z.string().optional().describe("CREATE: the note body"),
  properties: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "CREATE: properties of the new note. UPDATE: properties to merge (null removes a key)",
    ),
  old_text: z.string().optional().describe("UPDATE: exact text to replace; must occur once"),
  new_text: z.string().optional().describe("UPDATE: replacement for old_text"),
  content: z.string().optional().describe("APPEND: text to add"),
  heading: z
    .string()
    .optional()
    .describe("APPEND: add at the end of this heading's section instead of the note's end"),
})

export const registerKnowledgeTools = ({
  registerTool,
  safeHandler,
  whenToolEnabledText,
  search,
  vaultPath,
  logger: sessionLogger,
  config,
  safety,
  health,
}: ToolRegistrationContext): void => {
  if (!safety) return

  const rulesPath = safety.config.rulesNotePath
  const healthAlertsText = health
    ? " health_alerts lists the active alerts from the owner's WHOOP data, whatever the query: raise each one briefly, once per conversation."
    : ""

  registerTool(
    TOOL_NAMES.VAULT_FIND_CONTEXT,
    {
      title: "Find Context",
      description: `Gather everything relevant to a topic in one call, before answering from the vault or changing it: the vault's rules note (${rulesPath}), the best matching notes with versions, snippets and backlinks, matching memory entries, the folder the topic most likely belongs in, and optionally the full text of the top notes.

Example: vault_find_context({ query: "moving to Berlin" })
Example: vault_find_context({ query: "project Atlas decisions", include_content: 2 })

When to use: First step of any knowledge task — before deciding whether to CREATE, UPDATE or APPEND, and before answering a question from the vault. Notes returned with include_content count as read, so they can be changed right after.

Behavior: The first call in a conversation, and the first after the rules note changes, returns the rules note's full text in rules_note.content. Read all of it and follow it in every write: until it has been read, the server flags or refuses writes.${healthAlertsText}

Returns: JSON with query, rules_note ({ path, version, content when not yet read } or null), notes (path, title, folder, type, tags, snippet, modified, version, backlinks), and when present contents (path, version, content), memory, likely_folder${health ? ", shared_tags and health_alerts ([{ kind, since, date, message }])" : " and shared_tags"}.

Errors:
- "search index error" style messages — retry; the index may still be building`,
      inputSchema: {
        query: z.string().min(1).describe("Topic, question or keywords"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .default(8)
          .describe("Max notes (default 8)"),
        include_content: z
          .number()
          .int()
          .min(0)
          .max(MAX_CONTENT_NOTES)
          .optional()
          .default(0)
          .describe(
            `Return the full text of this many top notes (0-${MAX_CONTENT_NOTES}, default 0)`,
          ),
      },
    },
    async ({ query, limit, include_content }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.VAULT_FIND_CONTEXT,
      })
      reqLogger.info("tool_call", { query, limit, include_content })
      const identity = await safety.resolveIdentity(extra)
      return safeHandler(
        reqLogger,
        async () => {
          const result = await knowledgeContext.findContext(
            {
              vaultPath,
              search,
              query,
              limit,
              contentNoteCount: include_content,
              memoryEnabled: config.memoryEnabled,
              rulesNotePath: rulesPath,
              hasSeenRulesVersion: (version) =>
                safety.guard.hasSeenVersion({ identity, path: rulesPath, version }),
              readHealthAlerts: health?.listActiveAlerts,
            },
            reqLogger,
          )
          const seenEntries = [
            ...(result.contents ?? []),
            ...(result.rules_note?.content === undefined ? [] : [result.rules_note]),
          ]
          for (const entry of seenEntries) {
            safety.guard.recordSeen({ identity, path: entry.path, version: entry.version })
          }
          return result
        },
        (result) => {
          reqLogger.info("tool_result", { resultCount: result.notes.length })
          return JSON.stringify(result)
        },
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_UPDATE_KNOWLEDGE_PROPOSE,
    {
      title: "Propose Knowledge Update",
      description: `Step 1 of 2 for saving knowledge: check a set of changes against the vault and store them as a plan, without writing anything. Each change is checked now (target exists or not, old_text occurs exactly once, no secrets, possible duplicates) and pinned to the note's current version.

Example: vault_update_knowledge_propose({ summary: "Record decision on hosting", changes: [{ action: "APPEND", path: "Decisions.md", content: "- 2026-12-05: keep the current host", reason: "new decision" }] })

When to use: Whenever new knowledge should be saved — follow ${rulesPath}. Prefer UPDATE or APPEND on an existing note over CREATE; use IGNORE to record that something is deliberately not saved.

Returns: JSON with plan_id, expires_at (one hour), requires_user_confirmation, confirmation_reasons, warnings and a preview. Show the preview to the user. When requires_user_confirmation is true, ask for an explicit yes before applying.

Errors:
- "plan rejected: …" — lists every failed check (missing note, old_text not unique, note exists, memory folder, secret found); fix the changes and propose again`,
      inputSchema: {
        summary: z
          .string()
          .min(1)
          .describe("One line describing the whole update; the change log records it"),
        changes: z
          .array(changeSchema)
          .min(1)
          .max(MAX_PLAN_CHANGES)
          .describe("Changes, applied in this order"),
      },
    },
    async ({ summary, changes }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.VAULT_UPDATE_KNOWLEDGE_PROPOSE,
      })
      reqLogger.info("tool_call", { changeCount: changes.length })
      const identity = await safety.resolveIdentity(extra)
      const requests = changes.map((change): ChangeRequest => ({
        action: change.action,
        path: change.path,
        reason: change.reason,
        body: change.body,
        properties: change.properties,
        oldText: change.old_text,
        newText: change.new_text,
        content: change.content,
        heading: change.heading,
      }))
      return safeHandler(
        reqLogger,
        async () =>
          knowledgePlans.propose(
            { vaultPath, search, config, safety },
            { summary, changes: requests, identity },
            reqLogger,
          ),
        (result) => JSON.stringify(result),
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_UPDATE_KNOWLEDGE_APPLY,
    {
      title: "Apply Knowledge Update",
      description: `Step 2 of 2: apply a stored knowledge plan.${whenToolEnabledText(TOOL_NAMES.VAULT_UPDATE_KNOWLEDGE_PROPOSE, " Plans come from vault_update_knowledge_propose.")} Nothing is written if any target note changed since the proposal. Each change keeps the earlier version in history, is read back and verified, and is logged with who made it. Notes get updated, updated_by and the writer's tag when the server stamps writers. When the server keeps a change log, it adds the plan's one-line record there itself, built from the summary; do not write another.

Example: vault_update_knowledge_apply({ plan_id: "…", user_confirmed: true })

When to use: Right after proposing, once the user has seen the preview — and said yes, when the plan requires confirmation. Never set user_confirmed without the user's explicit agreement in this conversation.

Returns: JSON with plan_id, status (applied or failed) and report: one entry per change with outcome, version_after, history_id${whenToolEnabledText(TOOL_NAMES.VAULT_RESTORE_VERSION, " (for vault_restore_version)")} and any verify problem, plus change_log (path, line) when a log line was added or change_log_problem when it could not be. Report it to the user.

Errors:
- "plan not found" / "expired" / "already applied" / "proposed by another client" — propose again
- "this plan needs the user's explicit yes" — ask the user, then apply with user_confirmed: true
- "version conflict, nothing was changed" — read the notes again and propose a new plan`,
      inputSchema: {
        plan_id: z.string().min(1).describe("plan_id returned when the plan was proposed"),
        user_confirmed: z
          .boolean()
          .optional()
          .default(false)
          .describe("True only after the user explicitly agreed to this plan"),
      },
    },
    async ({ plan_id, user_confirmed }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.VAULT_UPDATE_KNOWLEDGE_APPLY,
      })
      reqLogger.info("tool_call", { planId: plan_id, userConfirmed: user_confirmed })
      const identity = await safety.resolveIdentity(extra)
      return safeHandler(
        reqLogger,
        async () =>
          knowledgePlans.apply(
            { vaultPath, search, config, safety },
            { planId: plan_id, userConfirmed: user_confirmed, identity },
            reqLogger,
          ),
        (result) => JSON.stringify(result),
      )
    },
  )

  registerTool(
    TOOL_NAMES.VAULT_RESTORE_VERSION,
    {
      title: "Restore Note Version",
      description: `List the earlier versions the server kept of a note, or put one back. The server keeps a copy before every write it makes (a delete included), so a note changed or deleted by mistake can be recovered. Restoring keeps the current content as a new version first.

Example: vault_restore_version({ path: "02 - Projekte/Atlas.md" }) — list versions
Example: vault_restore_version({ path: "02 - Projekte/Atlas.md", history_id: 42 }) — restore one

When to use: The user wants an earlier state of a note back, or a write went wrong. List first, show the user the choices, restore only the version they pick.

Returns: Without history_id, JSON with path, current_version and versions (history_id, saved_at, by, tool, version, bytes), newest first. With history_id, JSON with path, restored_history_id, version and previous_history_id.

Errors:
- "only notes can be restored here" — the path must end in .md
- "history #… is not a version of …" — list the versions and pick an id from that list`,
      inputSchema: {
        path: z.string().min(1).describe("Vault-relative note path ending in .md"),
        history_id: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Version to restore; omit to list versions"),
      },
    },
    async ({ path, history_id }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.VAULT_RESTORE_VERSION,
      })
      reqLogger.info("tool_call", { path, historyId: history_id })
      const identity = await safety.resolveIdentity(extra)
      const context = { vaultPath, safety }

      if (history_id === undefined) {
        return safeHandler(
          reqLogger,
          async () => versionRestore.listVersions(context, { path }),
          (listing) => JSON.stringify(listing),
        )
      }
      return safeHandler(
        reqLogger,
        async () =>
          versionRestore.restoreVersion(
            context,
            { path, historyId: history_id, identity },
            reqLogger,
          ),
        (result) => JSON.stringify(result),
      )
    },
  )
}
