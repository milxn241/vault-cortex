/** Authenticated encryption for text kept at rest: AES-256-GCM with a fresh
 *  random nonce per value. A sealed value is `v1.<nonce>.<tag>.<ciphertext>`,
 *  each part in base64url, so it fits a text column or a JSON file. Opening
 *  a value sealed under another key, or one changed after sealing, throws. */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

const CIPHER = "aes-256-gcm"

// AES-256 takes a 32-byte key.
const KEY_BYTES = 32

// 12 bytes is the nonce size GCM is specified for (NIST SP 800-38D §5.2.1.1).
const NONCE_BYTES = 12

// The full 16-byte tag. Node accepts shorter GCM tags unless the length is
// pinned, and a short tag is easier to forge.
const TAG_BYTES = 16

const SEALED_VERSION = "v1"

/** Reads a key given as base64 (standard or URL-safe), such as the output of
 *  `openssl rand -base64 32`. */
export const parseEncryptionKey = (encodedKey: string): Buffer => {
  const key = Buffer.from(encodedKey.trim(), "base64")

  if (key.byteLength !== KEY_BYTES) {
    throw new Error(`encryption key must be ${KEY_BYTES} bytes, encoded as base64`)
  }
  return key
}

export const sealText = (key: Buffer, plaintext: string): string => {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: TAG_BYTES })
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  const encodedParts = [nonce, tag, ciphertext].map((part) => part.toString("base64url"))

  return [SEALED_VERSION, ...encodedParts].join(".")
}

export const openText = (key: Buffer, sealed: string): string => {
  const [version, encodedNonce, encodedTag, encodedCiphertext, ...extraParts] = sealed.split(".")
  const hasAllParts =
    version === SEALED_VERSION &&
    encodedNonce !== undefined &&
    encodedTag !== undefined &&
    encodedCiphertext !== undefined &&
    extraParts.length === 0

  if (!hasAllParts) throw new Error("sealed value is malformed")

  const decipher = createDecipheriv(CIPHER, key, Buffer.from(encodedNonce, "base64url"), {
    authTagLength: TAG_BYTES,
  })
  decipher.setAuthTag(Buffer.from(encodedTag, "base64url"))
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encodedCiphertext, "base64url")),
    decipher.final(),
  ])

  return plaintext.toString("utf8")
}
