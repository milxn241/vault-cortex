import { describe, expect, it } from "vitest"
import { randomBytes } from "node:crypto"
import { openText, parseEncryptionKey, sealText } from "../aes-gcm-seal.js"

const KEY = randomBytes(32)

describe("sealText and openText", () => {
  it("opens a sealed value to the original text", () => {
    const sealed = sealText(KEY, "Ruhepuls 52 · HRV 54 ms ✓")

    expect(openText(KEY, sealed)).toBe("Ruhepuls 52 · HRV 54 ms ✓")
  })

  it("opens an empty text", () => {
    expect(openText(KEY, sealText(KEY, ""))).toBe("")
  })

  it("seals the same text to a different value each time", () => {
    expect(sealText(KEY, "same")).not.toBe(sealText(KEY, "same"))
  })

  it("does not contain the plaintext", () => {
    expect(sealText(KEY, "recovery_score")).not.toContain("recovery_score")
  })

  it("refuses to open a value sealed under another key", () => {
    const sealed = sealText(KEY, "secret")

    expect(() => openText(randomBytes(32), sealed)).toThrow(
      new Error("Unsupported state or unable to authenticate data"),
    )
  })

  it("refuses to open a value whose ciphertext was changed", () => {
    const [version, nonce, tag, ciphertext] = sealText(KEY, "recovery 67").split(".")
    const flipped = Buffer.from(ciphertext ?? "", "base64url")
    flipped[0] = (flipped[0] ?? 0) ^ 1
    const tampered = [version, nonce, tag, flipped.toString("base64url")].join(".")

    expect(() => openText(KEY, tampered)).toThrow(
      new Error("Unsupported state or unable to authenticate data"),
    )
  })

  it("refuses a value whose tag was shortened", () => {
    const [version, nonce, tag, ciphertext] = sealText(KEY, "recovery 67").split(".")
    const shortTag = Buffer.from(tag ?? "", "base64url").subarray(0, 4).toString("base64url")

    expect(() => openText(KEY, [version, nonce, shortTag, ciphertext].join("."))).toThrow(
      Object.assign(new TypeError("Invalid authentication tag length: 4"), {
        code: "ERR_CRYPTO_INVALID_AUTH_TAG",
      }),
    )
  })

  it.each([
    { label: "an unknown version", sealed: "v2.a.b.c" },
    { label: "a missing part", sealed: "v1.a.b" },
    { label: "an extra part", sealed: "v1.a.b.c.d" },
  ])("refuses $label", ({ sealed }) => {
    expect(() => openText(KEY, sealed)).toThrow(new Error("sealed value is malformed"))
  })
})

describe("parseEncryptionKey", () => {
  it("reads a 32-byte key from base64", () => {
    const key = randomBytes(32)

    expect(parseEncryptionKey(key.toString("base64")).equals(key)).toBe(true)
  })

  it("reads a key with surrounding whitespace, as pasted into an env file", () => {
    const key = randomBytes(32)

    expect(parseEncryptionKey(` ${key.toString("base64")}\n`).equals(key)).toBe(true)
  })

  it("refuses a key of another length", () => {
    expect(() => parseEncryptionKey(randomBytes(16).toString("base64"))).toThrow(
      new Error("encryption key must be 32 bytes, encoded as base64"),
    )
  })
})
