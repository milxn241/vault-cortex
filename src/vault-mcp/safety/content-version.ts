/** Content versions: a note's or file's version is the sha256 of its bytes.
 *  Two reads that return the same version saw the same content, so a write
 *  can prove the client saw what it is about to change. */

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { isErrnoException } from "../../utils/is-errno-exception.js"

/** Length of the hex digest a version carries. 16 hex characters (64 bits)
 *  are far past accidental collision for one vault, and short enough for a
 *  model to copy back as expected_version. */
const VERSION_HEX_LENGTH = 16

const VERSION_PREFIX = "v1:"

/** The version of the given content. */
export const computeContentVersion = (content: string | Buffer): string => {
  const digest = createHash("sha256").update(content).digest("hex")
  return `${VERSION_PREFIX}${digest.slice(0, VERSION_HEX_LENGTH)}`
}

/** The file's content and version, or null when no file is at the path. A
 *  folder at the path reads as no file. */
export const readContentWithVersion = async (
  fullPath: string,
): Promise<{ content: Buffer; version: string } | null> => {
  try {
    const content = await readFile(fullPath)
    return { content, version: computeContentVersion(content) }
  } catch (error) {
    if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "EISDIR")) {
      return null
    }
    throw error
  }
}
