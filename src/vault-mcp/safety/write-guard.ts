/** Write guard: wraps every tool call that reads or writes a vault path, so
 *  the server, not the model's discipline, keeps the safety rules:
 *  - READ-BEFORE-WRITE: changing an existing note needs a read of its current
 *    version in the same session, or an `expected_version` that matches;
 *  - conflict check: a note that changed after the session read it is not
 *    overwritten blindly;
 *  - rules first: with the knowledge tools on, any write needs the current
 *    version of the vault's rules note read in the same session;
 *  - history: the content before each write is kept, so every write (a
 *    delete included) can be restored;
 *  - VERIFY-AFTER-WRITE: the result is read back and checked;
 *  - audit: every write is logged with writer, versions and outcome;
 *  - delete gate: DELETE_MODE can route deletes through a confirmed plan.
 *  `warn` mode reports violations in the result; `enforce` refuses them. */

import { posix } from "node:path"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { SafetyConfig } from "../config.js"
import { TOOL_NAMES } from "../mcp-core/tool-registry.js"
import type { ToolName } from "../mcp-core/tool-registry.js"
import { resolveSafePath, resolveVaultRelativePath } from "../vault-operations/vault-filesystem.js"
import { assertVisibleStoredPath } from "../vault-operations/stored-path.js"
import { readContentWithVersion } from "./content-version.js"
import type { ClientIdentity } from "./client-identity.js"
import type { ReadLedger } from "./read-ledger.js"
import type { SafetyStore } from "./safety-store.js"

/** How a tool touches its paths:
 *  - `read` records the version the session saw;
 *  - `modify` changes an existing note and needs a fresh read;
 *  - `write` creates, or with `overwrite` replaces, and needs a fresh read
 *    only when a note is already there;
 *  - `tracked` adds or edits in place without a read requirement (task and
 *    memory entries carry their own guards), but is snapshotted and audited;
 *  - `delete` removes the path, subject to DELETE_MODE;
 *  - `move` renames the first path to the second. */
type GuardKind = "read" | "modify" | "write" | "tracked" | "delete" | "move"

type GuardPolicy = Readonly<{ kind: GuardKind; pathKeys: readonly string[] }>

const MEMORY_FILE_KEY = "file"

const GUARD_POLICIES: ReadonlyMap<ToolName, GuardPolicy> = new Map<ToolName, GuardPolicy>([
  [TOOL_NAMES.VAULT_READ_NOTE, { kind: "read", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_READ_FILE, { kind: "read", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_GET_MEMORY, { kind: "read", pathKeys: [MEMORY_FILE_KEY] }],
  [TOOL_NAMES.VAULT_WRITE_NOTE, { kind: "write", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_WRITE_FILE, { kind: "write", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_PATCH_NOTE, { kind: "modify", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_REPLACE_IN_NOTE, { kind: "modify", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_DELETE_SPAN, { kind: "modify", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_REPLACE_SPAN, { kind: "modify", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_UPDATE_PROPERTIES, { kind: "modify", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_DELETE_MEMORY, { kind: "modify", pathKeys: [MEMORY_FILE_KEY] }],
  [TOOL_NAMES.VAULT_INSERT_AT_ANCHOR, { kind: "tracked", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_CREATE_TASK, { kind: "tracked", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_UPDATE_TASK, { kind: "tracked", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_UPDATE_MEMORY, { kind: "tracked", pathKeys: [MEMORY_FILE_KEY] }],
  [TOOL_NAMES.VAULT_DELETE_NOTE, { kind: "delete", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_DELETE_FILE, { kind: "delete", pathKeys: ["path"] }],
  [TOOL_NAMES.VAULT_MOVE_NOTE, { kind: "move", pathKeys: ["old_path", "new_path"] }],
  [TOOL_NAMES.VAULT_MOVE_FILE, { kind: "move", pathKeys: ["old_path", "new_path"] }],
])

/** Kinds whose tools gain the optional `expected_version` input. */
const VERSIONED_KINDS: ReadonlySet<GuardKind> = new Set(["modify", "write", "delete", "move"])

// A snapshot above this size is skipped and the audit says so: history is for
// notes and small attachments, not for large media the vault syncs anyway.
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024

export const EXPECTED_VERSION_KEY = "expected_version"

/** True when the tool takes the optional `expected_version` input. */
export const acceptsExpectedVersion = (name: ToolName): boolean => {
  const policy = GUARD_POLICIES.get(name)
  return Boolean(policy && VERSIONED_KINDS.has(policy.kind))
}

const readStringArg = (args: object, key: string): string | undefined => {
  const value: unknown = Reflect.get(args, key)
  return typeof value === "string" ? value : undefined
}

const textBlock = (text: string): { type: "text"; text: string } => ({ type: "text", text })

type GuardedPath = Readonly<{ path: string; fullPath: string }>

type PathState = Readonly<{ path: string; fullPath: string; version: string | null }>

export type WriteGuard = ReturnType<typeof createWriteGuard>

export const createWriteGuard = (params: {
  config: SafetyConfig
  vaultPath: string
  memoryDir: string
  store: SafetyStore
  ledger: ReadLedger
}) => {
  const { config, vaultPath, memoryDir, store, ledger } = params

  /** The canonical vault-relative path a tool argument names, or undefined
   *  when it names none the guard can check; the tool's own checks then
   *  refuse the call. */
  const resolveGuardedPath = (key: string, rawValue: string): GuardedPath | undefined => {
    const notePath = key === MEMORY_FILE_KEY ? posix.join(memoryDir, `${rawValue}.md`) : rawValue

    try {
      const path = resolveVaultRelativePath({ vaultPath, notePath })
      return { path, fullPath: resolveSafePath(vaultPath, path) }
    } catch {
      // An unsafe path: the tool refuses it with its own error.
      return undefined
    }
  }

  const resolvePolicyPaths = (policy: GuardPolicy, args: object): GuardedPath[] => {
    return policy.pathKeys
      .map((key) => {
        const rawValue = readStringArg(args, key)
        return rawValue === undefined ? undefined : resolveGuardedPath(key, rawValue)
      })
      .filter((guarded) => guarded !== undefined)
  }

  /** The path's current content and version. A path the guard cannot read
   *  (no permission, a hidden or escaping link) reads as absent, so the tool
   *  itself refuses it with its own error. */
  const readState = async (
    guarded: GuardedPath,
  ): Promise<PathState & { content: Buffer | null }> => {
    try {
      await assertVisibleStoredPath({ vaultPath, fullPath: guarded.fullPath })
      const entry = await readContentWithVersion(guarded.fullPath)
      return { ...guarded, version: entry?.version ?? null, content: entry?.content ?? null }
    } catch {
      // The tool's own read reports this path's problem to the client.
      return { ...guarded, version: null, content: null }
    }
  }

  /** The READ-BEFORE-WRITE or conflict problem with changing this path, or
   *  null when the session saw its current version. */
  const findFreshnessProblem = (params: {
    identity: ClientIdentity
    state: PathState
    expectedVersion: string | undefined
  }): string | null => {
    const { identity, state, expectedVersion } = params

    if (state.version === null) return null
    if (expectedVersion !== undefined) {
      if (expectedVersion === state.version) return null
      return `version conflict: "${state.path}" is at ${state.version}, not the expected ${expectedVersion}; it changed after you read it. Read it again and redo the change on the current text.`
    }
    const seen = ledger.lastSeen({ sessionKey: identity.sessionKey, path: state.path })

    if (!seen) {
      return `read-before-write: "${state.path}" was not read in this session. Read it first (the read returns its version), then write.`
    }
    if (seen.version !== state.version) {
      return `stale read: "${state.path}" changed after you read it (you saw ${seen.version}, it is now ${state.version}). Read it again before writing.`
    }
    return null
  }

  /** The rules note's current version, or null when the knowledge tools are
   *  off or the vault has no rules note: then there are no rules to read. */
  const readRulesVersion = async (): Promise<string | null> => {
    if (!config.knowledgeToolsEnabled) return null

    const rules = resolveGuardedPath("path", config.rulesNotePath)

    if (!rules) return null
    const state = await readState(rules)
    return state.version
  }

  /** True when the session saw exactly this version of the path. */
  const hasSeenVersion = (params: {
    identity: ClientIdentity
    path: string
    version: string
  }): boolean => {
    const seen = ledger.lastSeen({ sessionKey: params.identity.sessionKey, path: params.path })
    return seen?.version === params.version
  }

  /** The problem with writing before the session has the vault's current
   *  rules, or null when it has them (or the vault has none). Agents are told
   *  to read the rules first; this keeps that from resting on their memory. */
  const findRulesProblem = async (identity: ClientIdentity): Promise<string | null> => {
    const rulesVersion = await readRulesVersion()

    if (rulesVersion === null) return null
    if (hasSeenVersion({ identity, path: config.rulesNotePath, version: rulesVersion })) {
      return null
    }
    const seen = ledger.lastSeen({ sessionKey: identity.sessionKey, path: config.rulesNotePath })
    const reason = seen ? "changed since this session read it" : "was not read in this session"
    return `rules: the vault's rules note "${config.rulesNotePath}" ${reason}. Read all of it first (vault_find_context returns it in full), follow it, then write.`
  }

  const findDeleteProblem = (): string | null => {
    switch (config.deleteMode) {
      case "allow":
        return null
      case "confirm":
        return "delete needs the user's approval on this server: propose it with vault_update_knowledge_propose (action DELETE), show the plan to the user, and apply it with vault_update_knowledge_apply once they confirm."
      case "deny":
        return "delete is disabled on this server (DELETE_MODE=deny)."
    }
  }

  const findProblems = (params: {
    kind: GuardKind
    identity: ClientIdentity
    states: readonly PathState[]
    args: object
  }): string[] => {
    const { kind, identity, states, args } = params
    const expectedVersion = readStringArg(args, EXPECTED_VERSION_KEY)
    const overwrite = Reflect.get(args, "overwrite") === true

    switch (kind) {
      case "read":
      case "tracked":
        return []
      case "modify":
        return states
          .map((state) => findFreshnessProblem({ identity, state, expectedVersion }))
          .filter((problem) => problem !== null)
      case "write": {
        // Without overwrite the tool refuses an existing note itself.
        if (!overwrite) return []
        return states
          .map((state) => findFreshnessProblem({ identity, state, expectedVersion }))
          .filter((problem) => problem !== null)
      }
      case "delete": {
        const deleteProblem = findDeleteProblem()
        const freshness = states
          .map((state) => findFreshnessProblem({ identity, state, expectedVersion }))
          .filter((problem) => problem !== null)
        return deleteProblem ? [deleteProblem, ...freshness] : freshness
      }
      case "move": {
        const [source] = states
        const problem = source
          ? findFreshnessProblem({ identity, state: source, expectedVersion })
          : null
        return problem ? [problem] : []
      }
    }
  }

  /** Problems that block a call even in warn mode: DELETE_MODE is its own
   *  switch, independent of the write guard's mode. */
  const isBlocking = (kind: GuardKind, problems: readonly string[]): boolean => {
    if (problems.length === 0) return false
    if (config.writeGuardMode === "enforce") return true
    return kind === "delete" && config.deleteMode !== "allow"
  }

  /** What the write left behind, and whether it matches the kind's promise. */
  const verifyAfterWrite = (params: {
    kind: GuardKind
    before: readonly PathState[]
    after: readonly PathState[]
  }): string[] => {
    const { kind, before, after } = params

    switch (kind) {
      case "read":
        return []
      case "modify":
      case "write":
      case "tracked":
        return after.flatMap((state, index) => {
          if (state.version === null)
            return [`verify failed: "${state.path}" is missing after the write.`]
          if (kind === "modify" && before[index]?.version === state.version) {
            return [`verify: "${state.path}" is unchanged; the write changed nothing.`]
          }
          return []
        })
      case "delete":
        return after
          .filter((state) => state.version !== null)
          .map((state) => `verify failed: "${state.path}" still exists after the delete.`)
      case "move": {
        const [source, target] = after
        const problems: string[] = []

        if (source?.version !== null && source?.path !== target?.path) {
          problems.push(`verify failed: "${source?.path ?? "?"}" still exists after the move.`)
        }
        if (target?.version === null) {
          problems.push(`verify failed: "${target.path}" is missing after the move.`)
        }
        return problems
      }
    }
  }

  const saveSnapshots = (params: {
    identity: ClientIdentity
    tool: ToolName
    states: readonly (PathState & { content: Buffer | null })[]
  }): { historyIds: number[]; skipped: string[] } => {
    const historyIds: number[] = []
    const skipped: string[] = []

    for (const state of params.states) {
      if (state.content === null || state.version === null) continue
      if (state.content.byteLength > MAX_SNAPSHOT_BYTES) {
        skipped.push(`history: "${state.path}" is too large to keep a copy of.`)
        continue
      }
      historyIds.push(
        store.saveSnapshot({
          path: state.path,
          writer: params.identity.writer,
          tool: params.tool,
          version: state.version,
          content: state.content,
        }),
      )
    }
    return { historyIds, skipped }
  }

  const recordAfterStates = (params: {
    kind: GuardKind
    identity: ClientIdentity
    after: readonly PathState[]
  }): void => {
    for (const state of params.after) {
      if (state.version === null) {
        ledger.forget({ sessionKey: params.identity.sessionKey, path: state.path })
        continue
      }
      ledger.recordSeen({
        sessionKey: params.identity.sessionKey,
        path: state.path,
        version: state.version,
      })
    }
  }

  const versionsByPath = (states: readonly PathState[]): Record<string, string | null> => {
    return Object.fromEntries(states.map((state) => [state.path, state.version]))
  }

  const runRead = async (params: {
    identity: ClientIdentity
    paths: readonly GuardedPath[]
    invoke: () => Promise<CallToolResult>
  }): Promise<CallToolResult> => {
    const result = await params.invoke()

    if (result.isError) return result

    const states = await Promise.all(params.paths.map(readState))
    const versionLines = states
      .filter((state) => state.version !== null)
      .map((state) => {
        ledger.recordSeen({
          sessionKey: params.identity.sessionKey,
          path: state.path,
          version: state.version ?? "",
        })
        return `[vault-cortex] version of "${state.path}": ${state.version}`
      })

    if (versionLines.length === 0) return result
    return { ...result, content: [...result.content, textBlock(versionLines.join("\n"))] }
  }

  const runWrite = async (params: {
    tool: ToolName
    kind: GuardKind
    identity: ClientIdentity
    args: object
    paths: readonly GuardedPath[]
    invoke: () => Promise<CallToolResult>
  }): Promise<CallToolResult> => {
    const { tool, kind, identity, args, paths, invoke } = params
    const before = await Promise.all(paths.map(readState))
    // With the guard off, only DELETE_MODE routes a call here; it has no rules check.
    const rulesProblem = config.writeGuardMode === "off" ? null : await findRulesProblem(identity)
    const problems = [
      ...(rulesProblem ? [rulesProblem] : []),
      ...findProblems({ kind, identity, states: before, args }),
    ]
    const auditBase = {
      writer: identity.writer,
      clientName: identity.clientName,
      sessionKey: identity.sessionKey,
      tool,
      paths: paths.map((guarded) => guarded.path),
      beforeVersions: versionsByPath(before),
    }

    if (isBlocking(kind, problems)) {
      store.appendAudit({
        ...auditBase,
        outcome: "blocked",
        afterVersions: versionsByPath(before),
        warnings: problems,
        historyIds: [],
      })
      return {
        content: [textBlock(`blocked by the vault safety guard:\n- ${problems.join("\n- ")}`)],
        isError: true,
      }
    }

    // Snapshot only what the tool can change: a move keeps its target's absence.
    const snapshotStates = kind === "move" ? before.slice(0, 1) : before
    const { historyIds, skipped } = saveSnapshots({ identity, tool, states: snapshotStates })
    const result = await invoke()

    if (result.isError) {
      store.appendAudit({
        ...auditBase,
        outcome: "error",
        afterVersions: versionsByPath(before),
        warnings: problems,
        historyIds,
      })
      return result
    }

    const after = await Promise.all(paths.map(readState))
    const verifyProblems = verifyAfterWrite({ kind, before, after })
    const warnings = [...problems, ...skipped, ...verifyProblems]
    recordAfterStates({ kind, identity, after })
    store.appendAudit({
      ...auditBase,
      outcome: "ok",
      afterVersions: versionsByPath(after),
      warnings,
      historyIds,
    })

    const afterVersionText = after
      .filter((state) => state.version !== null)
      .map((state) => `"${state.path}" is now ${state.version}`)
    const historyText =
      historyIds.length > 0
        ? ` Earlier version kept as history #${historyIds.join(", #")} (restore with vault_restore_version).`
        : ""
    const verifiedText = verifyProblems.length === 0 ? "verified" : "VERIFY FAILED"
    const removedPaths = after
      .filter((state) => state.version === null)
      .map((state) => `"${state.path}" is gone`)
    const stateParts = [...afterVersionText, ...removedPaths]
    const stateText = stateParts.length > 0 ? ` ${stateParts.join("; ")}.` : ""
    const summaryLines = [
      `[vault-cortex] ${verifiedText}.${stateText}${historyText}`,
      ...warnings.map((warning) => `[vault-cortex] warning: ${warning}`),
    ]
    return { ...result, content: [...result.content, textBlock(summaryLines.join("\n"))] }
  }

  /** Runs one tool call through the guard. Tools without a policy, and every
   *  call when the guard is off, pass through untouched. */
  const run = async (params: {
    tool: ToolName
    args: object
    identity: ClientIdentity
    invoke: () => Promise<CallToolResult>
  }): Promise<CallToolResult> => {
    const policy = GUARD_POLICIES.get(params.tool)

    if (!policy || config.writeGuardMode === "off") {
      if (policy?.kind === "delete" && config.deleteMode !== "allow") {
        return runWrite({
          ...params,
          kind: policy.kind,
          paths: resolvePolicyPaths(policy, params.args),
        })
      }
      return params.invoke()
    }

    const paths = resolvePolicyPaths(policy, params.args)

    if (paths.length === 0) return params.invoke()
    if (policy.kind === "read")
      return runRead({ identity: params.identity, paths, invoke: params.invoke })
    return runWrite({ ...params, kind: policy.kind, paths })
  }

  /** Records a version the session saw through a tool outside the policy
   *  table, such as vault_find_context's full-content results. */
  const recordSeen = (params: {
    identity: ClientIdentity
    path: string
    version: string
  }): void => {
    ledger.recordSeen({
      sessionKey: params.identity.sessionKey,
      path: params.path,
      version: params.version,
    })
  }

  return { run, recordSeen, hasSeenVersion, findFreshnessProblem, findRulesProblem }
}
