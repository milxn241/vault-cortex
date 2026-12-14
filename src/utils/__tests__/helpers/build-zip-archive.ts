/** Builds ZIP archives in memory for tests, laid out as APPNOTE.TXT describes:
 *  each entry's local header and data, then the central directory, then the
 *  end record and an optional archive comment. */

import { crc32, deflateRawSync } from "node:zlib"

const LOCAL_HEADER_SIGNATURE = 0x04034b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const END_RECORD_SIGNATURE = 0x06054b50
const VERSION_2_0 = 20
// 1980-01-01 in the format's date field, the earliest date it can hold.
const DOS_DATE_1980_01_01 = 0x21
// General purpose flag bit 11 marks UTF-8 names.
const UTF8_NAMES_FLAG = 0x800
const STORED_METHOD = 0
const DEFLATE_METHOD = 8

export type ZipFileSpec = Readonly<{
  name: string
  content: string | Buffer
  /** Defaults to deflate. */
  method?: "stored" | "deflate"
  /** General purpose flags for both headers; defaults to UTF-8 names. */
  flags?: number
  /** A method code written in place of the real one, for refusal tests. */
  methodCode?: number
}>

export const buildZipArchive = (
  files: readonly ZipFileSpec[],
  options: { comment?: string } = {},
): Buffer => {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let localOffset = 0

  for (const file of files) {
    const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, "utf8")
    const isStored = file.method === "stored"
    const data = isStored ? content : deflateRawSync(content)
    const methodCode = file.methodCode ?? (isStored ? STORED_METHOD : DEFLATE_METHOD)
    const flags = file.flags ?? UTF8_NAMES_FLAG
    const name = Buffer.from(file.name, "utf8")
    const checksum = crc32(content)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0)
    localHeader.writeUInt16LE(VERSION_2_0, 4)
    localHeader.writeUInt16LE(flags, 6)
    localHeader.writeUInt16LE(methodCode, 8)
    localHeader.writeUInt16LE(DOS_DATE_1980_01_01, 12)
    localHeader.writeUInt32LE(checksum, 14)
    localHeader.writeUInt32LE(data.length, 18)
    localHeader.writeUInt32LE(content.length, 22)
    localHeader.writeUInt16LE(name.length, 26)
    localParts.push(localHeader, name, data)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0)
    centralHeader.writeUInt16LE(VERSION_2_0, 4)
    centralHeader.writeUInt16LE(VERSION_2_0, 6)
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(methodCode, 10)
    centralHeader.writeUInt16LE(DOS_DATE_1980_01_01, 14)
    centralHeader.writeUInt32LE(checksum, 16)
    centralHeader.writeUInt32LE(data.length, 20)
    centralHeader.writeUInt32LE(content.length, 24)
    centralHeader.writeUInt16LE(name.length, 28)
    centralHeader.writeUInt32LE(localOffset, 42)
    centralParts.push(centralHeader, name)

    localOffset += localHeader.length + name.length + data.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const comment = Buffer.from(options.comment ?? "", "utf8")
  const endRecord = Buffer.alloc(22)
  endRecord.writeUInt32LE(END_RECORD_SIGNATURE, 0)
  endRecord.writeUInt16LE(files.length, 8)
  endRecord.writeUInt16LE(files.length, 10)
  endRecord.writeUInt32LE(centralDirectory.length, 12)
  endRecord.writeUInt32LE(localOffset, 16)
  endRecord.writeUInt16LE(comment.length, 20)
  return Buffer.concat([...localParts, centralDirectory, endRecord, comment])
}
