/** MCP tool definitions — computes the enabled tool set from the registry
 *  and orchestrates tool group registration through the gated wrapper. */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { TOOL_REGISTRY, TOOL_REGISTRY_BY_NAME } from "./tool-registry.js"
import type { RegistryEntry, ToolGroup, ToolName } from "./tool-registry.js"
import { createToolAvailability } from "./tool-availability.js"
import { createSafeHandlers, createStrictInputObject } from "./tools/tool-helpers.js"
import type {
  RegisterGatedTool,
  ToolInputObject,
  ToolRegistrationContext,
} from "./tools/tool-helpers.js"
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js"
import { registerVaultCrudTools } from "./tools/vault-crud-tools.js"
import { registerSearchTools } from "./tools/search-tools.js"
import { registerMemoryTools } from "./tools/memory-tools.js"
import { registerDailyNoteTools } from "./tools/daily-note-tools.js"
import { registerTaskTools } from "./tools/task-tools.js"
import { registerAssetTools } from "./tools/asset-tools.js"
import { registerKnowledgeTools } from "./tools/knowledge-tools.js"
import { registerHealthTools } from "./tools/health-tools.js"
import { z } from "zod"
import type { SafetyServices } from "../safety/safety-services.js"
import type { HealthQueries } from "../health/health-queries.js"
import { acceptsExpectedVersion, EXPECTED_VERSION_KEY } from "../safety/write-guard.js"

/** One AND-chain of independent predicates over the registry decides the
 *  tool surface. Each axis contributes one predicate: the flag-gated groups
 *  (memory, asset, knowledge, health), read-only mode — which keeps exactly
 *  the tools whose own `readOnlyHint` annotation says they don't write — and
 *  the DISABLED_TOOLS per-tool list. Subtractive only: no predicate can
 *  re-enable a tool another predicate removed. */
const isEntryEnabled = (params: {
  entry: RegistryEntry
  config: VaultConfig
  safety: SafetyServices | undefined
  health: HealthQueries | undefined
}): boolean => {
  const { entry, config, safety, health } = params

  if (entry.group === "memory" && !config.memoryEnabled) return false
  if (entry.group === "knowledge" && !safety?.config.knowledgeToolsEnabled) return false
  if (entry.group === "health" && !health) return false
  if (entry.group === "asset" && !config.fileToolsEnabled) return false
  if (config.readOnlyMode && !entry.annotations.readOnlyHint) return false
  if (config.disabledTools.has(entry.name)) return false
  return true
}

/** The set of tool names this config serves — shared by registration, the
 *  router's server metadata, and prompt gating so they cannot disagree. */
export const computeEnabledToolNames = (
  config: VaultConfig,
  safety?: SafetyServices | undefined,
  health?: HealthQueries | undefined,
): ReadonlySet<ToolName> => {
  const enabledEntries = TOOL_REGISTRY.filter((entry) =>
    isEntryEnabled({ entry, config, safety, health }),
  )
  return new Set(enabledEntries.map((entry) => entry.name))
}

/** The optional input the write guard adds to every tool that changes an
 *  existing path. */
const EXPECTED_VERSION_SCHEMA = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Version you last read (from a read result's version line). If the note changed since, the write is refused instead of overwriting the newer text.",
  )

/** Binds the SDK server and the enabled set into the gate every group module
 *  registers through. See RegisterGatedTool for the contract. */
const createGatedRegisterTool = (params: {
  server: McpServer
  enabledToolNames: ReadonlySet<ToolName>
  search: Pick<SearchIndex, "trackForegroundWork">
  safety: SafetyServices | undefined
}): RegisterGatedTool => {
  const { server, enabledToolNames, search, safety } = params

  return (name, config, handler) => {
    const entry = TOOL_REGISTRY_BY_NAME.get(name)

    if (!entry) {
      throw new Error(`tool is not in the registry: ${name}`)
    }
    if (!enabledToolNames.has(name)) return

    // The index counts the call as in flight and returns the handler's own result; background
    // embedding waits while the count is above zero, for a few seconds at most per model call,
    // because model inference would share the one JavaScript thread with the call.
    // The safety layer runs inside the foreground tracking, so its reads and
    // snapshots count as part of the call.
    const guardedHandler: typeof handler = safety
      ? async (args, extra) => {
          const identity = await safety.resolveIdentity(extra)
          return safety.guard.run({
            tool: name,
            args,
            identity,
            invoke: async () => handler(args, extra),
          })
        }
      : handler

    const trackedHandler: typeof handler = (args, extra) => {
      // The async wrapper turns a handler's synchronous result into a promise
      return search.trackForegroundWork(async () => guardedHandler(args, extra))
    }

    const guardAddsExpectedVersion =
      safety !== undefined && safety.config.writeGuardMode !== "off" && acceptsExpectedVersion(name)
    const inputSchema = guardAddsExpectedVersion
      ? { ...config.inputSchema, [EXPECTED_VERSION_KEY]: EXPECTED_VERSION_SCHEMA }
      : config.inputSchema

    // Type inference picks the raw shape for InputArgs; no tool has an output schema
    server.registerTool<ZodRawShapeCompat, ToolInputObject<typeof config.inputSchema>>(
      name,
      {
        ...config,
        inputSchema: createStrictInputObject(inputSchema),
        annotations: entry.annotations,
      },
      trackedHandler,
    )
  }
}

/** Group register functions, invoked in registration order. Groups whose
 *  tools are all disabled are skipped entirely, so a disabled group performs
 *  none of its per-group setup. */
const GROUP_REGISTRARS: readonly (readonly [
  ToolGroup,
  (context: ToolRegistrationContext) => void,
])[] = [
  ["vault-crud", registerVaultCrudTools],
  ["search", registerSearchTools],
  ["memory", registerMemoryTools],
  ["daily-note", registerDailyNoteTools],
  ["task", registerTaskTools],
  ["asset", registerAssetTools],
  ["knowledge", registerKnowledgeTools],
  ["health", registerHealthTools],
]

export const registerTools = (params: {
  server: McpServer
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  logger: Logger
  config: VaultConfig
  safety?: SafetyServices | undefined
  health?: HealthQueries | undefined
}): void => {
  const enabledToolNames = computeEnabledToolNames(params.config, params.safety, params.health)
  const availability = createToolAvailability(enabledToolNames)
  const context: ToolRegistrationContext = {
    ...availability,
    ...createSafeHandlers({
      isToolEnabled: availability.isToolEnabled,
      vaultPath: params.vaultPath,
    }),
    registerTool: createGatedRegisterTool({
      server: params.server,
      enabledToolNames,
      search: params.search,
      safety: params.safety,
    }),
    vaultPath: params.vaultPath,
    search: params.search,
    pdfExtractor: params.pdfExtractor,
    logger: params.logger,
    config: params.config,
    safety: params.safety,
    health: params.health,
  }

  const groupHasEnabledTools = (group: ToolGroup): boolean => {
    return TOOL_REGISTRY.some((entry) => entry.group === group && enabledToolNames.has(entry.name))
  }

  for (const [group, registerGroup] of GROUP_REGISTRARS) {
    if (groupHasEnabledTools(group)) {
      registerGroup(context)
    }
  }

  params.logger.info("registered tools", { count: enabledToolNames.size })
}
