/** Who is calling: the OAuth client behind a tool call, reduced to the writer
 *  label the vault's `updated_by` property and the audit log use. */

import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"

export type ClientIdentity = Readonly<{
  /** `claude`, `chatgpt`, `gemini`, or the client's registered name in lower case;
   *  `static` for the static token and `unknown` without auth. */
  writer: string
  clientId: string | null
  clientName: string | null
  /** Keys the read ledger: the MCP session when there is one, else the
   *  OAuth client, so one conversation's reads never vouch for another's. */
  sessionKey: string
}>

/** Looks up a registered client's display name; undefined when unknown. */
export type ClientNameLookup = (clientId: string) => Promise<string | undefined>

/** Matches client names that belong to Anthropic's apps (claude.ai, Claude
 *  Desktop, Claude Code). */
const CLAUDE_CLIENT_RE = /claude|anthropic/i

/** Matches client names that belong to OpenAI's apps (ChatGPT connectors). */
const CHATGPT_CLIENT_RE = /chatgpt|openai/i

/** Matches client names that belong to Google's apps (Gemini custom apps). */
const GEMINI_CLIENT_RE = /gemini|google/i

/** The writer label for a client name. */
export const classifyWriter = (clientName: string | null, clientId: string | null): string => {
  if (clientId === "static") return "static"
  if (!clientName) return clientId ? "unknown" : "anonymous"
  if (CLAUDE_CLIENT_RE.test(clientName)) return "claude"
  if (CHATGPT_CLIENT_RE.test(clientName)) return "chatgpt"
  if (GEMINI_CLIENT_RE.test(clientName)) return "gemini"
  return clientName.trim().toLowerCase()
}

/** Resolves the caller of one tool call. A failed lookup degrades to an
 *  unnamed client rather than failing the call. */
export const resolveClientIdentity = async (params: {
  authInfo: AuthInfo | undefined
  sessionId: string | undefined
  lookupClientName: ClientNameLookup | undefined
}): Promise<ClientIdentity> => {
  const clientId = params.authInfo?.clientId ?? null
  const isRegisteredClient = Boolean(clientId) && clientId !== "static"
  const lookedUpName =
    isRegisteredClient && clientId && params.lookupClientName
      ? await params.lookupClientName(clientId)
      : undefined
  const clientName = lookedUpName ?? null
  const sessionKey = params.sessionId ?? clientId ?? "anonymous"

  return {
    writer: classifyWriter(clientName, clientId),
    clientId,
    clientName,
    sessionKey,
  }
}
