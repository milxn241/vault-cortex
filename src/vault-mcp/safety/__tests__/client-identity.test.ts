import { describe, it, expect } from "vitest"
import { classifyWriter, resolveClientIdentity } from "../client-identity.js"

describe("classifyWriter", () => {
  it.each([
    { label: "claude.ai", clientName: "Claude", expected: "claude" },
    { label: "Claude Code", clientName: "claude-code", expected: "claude" },
    { label: "ChatGPT connector", clientName: "ChatGPT", expected: "chatgpt" },
    { label: "OpenAI client", clientName: "OpenAI Connector", expected: "chatgpt" },
    { label: "Gemini app", clientName: "Gemini", expected: "gemini" },
    { label: "Google client", clientName: "Google", expected: "gemini" },
    { label: "another client", clientName: "Cursor", expected: "cursor" },
  ])("labels $label as $expected", ({ clientName, expected }) => {
    expect(classifyWriter(clientName, "client-1")).toBe(expected)
  })

  it("labels the static token as static", () => {
    expect(classifyWriter(null, "static")).toBe("static")
  })
})

describe("resolveClientIdentity", () => {
  it("keys reads by the MCP session and names the writer from the registered client", async () => {
    const identity = await resolveClientIdentity({
      authInfo: { token: "t", clientId: "client-1", scopes: [] },
      sessionId: "session-1",
      lookupClientName: async (clientId) => (clientId === "client-1" ? "ChatGPT" : undefined),
    })

    expect(identity).toEqual({
      writer: "chatgpt",
      clientId: "client-1",
      clientName: "ChatGPT",
      sessionKey: "session-1",
    })
  })
})
