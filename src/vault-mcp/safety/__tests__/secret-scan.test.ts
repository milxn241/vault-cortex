import { describe, it, expect } from "vitest"
import { findSecrets, findSensitiveTopics } from "../secret-scan.js"

describe("findSecrets", () => {
  it.each([
    { label: "private key block", text: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    { label: "GitHub token", text: "ghp_abcdefghijklmnopqrstuvwxyz0123456789" },
    { label: "AWS access key", text: "key AKIAABCDEFGHIJKLMNOP here" },
    { label: "password or secret assignment", text: "Passwort: Sommer2026!" },
  ])("finds a $label", ({ label, text }) => {
    expect(findSecrets(text)).toEqual([label])
  })

  it("ignores prose about passwords", () => {
    expect(findSecrets("Ich muss mein Passwort bald ändern.")).toEqual([])
  })
})

describe("findSensitiveTopics", () => {
  it("matches German words with umlauts as whole words", () => {
    expect(findSensitiveTopics("Termin bei der Ärztin")).toEqual(["health"])
  })

  it("does not match a topic word inside a longer word", () => {
    expect(findSensitiveTopics("Courtyard planning")).toEqual([])
  })

  it("names each touched topic once", () => {
    expect(findSensitiveTopics("Steuererklärung und Anwalt")).toEqual(["finance", "legal"])
  })
})
