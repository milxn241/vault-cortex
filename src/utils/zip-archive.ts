/** The entries of a ZIP archive held in memory, read as APPNOTE.TXT lays the
 *  format out (https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT):
 *  - the end-of-central-directory record locates the central directory, whose
 *    headers give each entry's name, sizes, checksum and local header;
 *  - an entry is stored (method 0) or deflated (method 8); reading inflates it
 *    to its declared size at most and checks it against its CRC-32;
 *  - ZIP64 archives, archives split across disks and encrypted entries are
 *    refused;
 *  - names decode as UTF-8, which reads ASCII names the same in either of the
 *    format's two name encodings. */

import { crc32, inflateRawSync } from "node:zlib"

export type ZipEntry = Readonly<{
  name: string
  /** The entry's size once read, as the central directory declares it. */
  uncompressedBytes: number
  /** The entry's bytes. Throws for an encrypted entry, an unsupported method
   *  or data that does not match the declared size and checksum. */
  read: () => Buffer
}>

const END_RECORD_SIGNATURE = 0x06054b50
const CENTRAL_HEADER_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const END_RECORD_BYTES = 22
const CENTRAL_HEADER_BYTES = 46
const LOCAL_HEADER_BYTES = 30
const MAX_ARCHIVE_COMMENT_BYTES = 0xffff
// A count or offset at its largest value means the real one sits in a ZIP64
// record.
const ZIP64_ENTRY_COUNT = 0xffff
const ZIP64_SIZE = 0xffffffff
const STORED_METHOD = 0
const DEFLATE_METHOD = 8
// General purpose flag bit 0 marks an encrypted entry.
const ENCRYPTED_FLAG = 0x1

type CentralEntry = Readonly<{
  name: string
  flags: number
  method: number
  checksum: number
  compressedBytes: number
  uncompressedBytes: number
  localHeaderOffset: number
}>

const assertInside = (archive: Buffer, start: number, length: number): void => {
  if (start < 0 || start + length > archive.length) throw new Error("the ZIP archive is truncated")
}

/** The end record's offset; the archive comment after it is at most 65,535
 *  bytes, so the search stops there. */
const findEndRecordOffset = (archive: Buffer): number => {
  const lastOffset = archive.length - END_RECORD_BYTES
  const firstOffset = Math.max(0, lastOffset - MAX_ARCHIVE_COMMENT_BYTES)

  for (let offset = lastOffset; offset >= firstOffset; offset -= 1) {
    if (archive.readUInt32LE(offset) === END_RECORD_SIGNATURE) return offset
  }
  throw new Error("the file is not a ZIP archive")
}

const readCentralDirectory = (archive: Buffer): { offset: number; entryCount: number } => {
  const endOffset = findEndRecordOffset(archive)
  const diskNumber = archive.readUInt16LE(endOffset + 4)
  const directoryDisk = archive.readUInt16LE(endOffset + 6)
  const entriesOnDisk = archive.readUInt16LE(endOffset + 8)
  const entryCount = archive.readUInt16LE(endOffset + 10)
  const directoryBytes = archive.readUInt32LE(endOffset + 12)
  const offset = archive.readUInt32LE(endOffset + 16)
  const isZip64 =
    entryCount === ZIP64_ENTRY_COUNT || directoryBytes === ZIP64_SIZE || offset === ZIP64_SIZE

  if (isZip64) throw new Error("ZIP64 archives are not supported")
  if (diskNumber !== 0 || directoryDisk !== 0 || entriesOnDisk !== entryCount) {
    throw new Error("ZIP archives split across disks are not supported")
  }
  assertInside(archive, offset, directoryBytes)
  return { offset, entryCount }
}

const readCentralEntry = (archive: Buffer, headerOffset: number): CentralEntry => {
  assertInside(archive, headerOffset, CENTRAL_HEADER_BYTES)

  if (archive.readUInt32LE(headerOffset) !== CENTRAL_HEADER_SIGNATURE) {
    throw new Error("the ZIP archive's central directory is damaged")
  }

  const nameLength = archive.readUInt16LE(headerOffset + 28)
  const nameStart = headerOffset + CENTRAL_HEADER_BYTES
  assertInside(archive, nameStart, nameLength)

  return {
    name: archive.toString("utf8", nameStart, nameStart + nameLength),
    flags: archive.readUInt16LE(headerOffset + 8),
    method: archive.readUInt16LE(headerOffset + 10),
    checksum: archive.readUInt32LE(headerOffset + 16),
    compressedBytes: archive.readUInt32LE(headerOffset + 20),
    uncompressedBytes: archive.readUInt32LE(headerOffset + 24),
    localHeaderOffset: archive.readUInt32LE(headerOffset + 42),
  }
}

/** The bytes after the next central directory header, which carries a name,
 *  an extra field and a comment after its fixed part. */
const findNextHeaderOffset = (archive: Buffer, headerOffset: number): number => {
  const nameLength = archive.readUInt16LE(headerOffset + 28)
  const extraLength = archive.readUInt16LE(headerOffset + 30)
  const commentLength = archive.readUInt16LE(headerOffset + 32)
  return headerOffset + CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength
}

const inflateEntry = (entry: CentralEntry, compressed: Buffer): Buffer => {
  if (entry.method === STORED_METHOD) return Buffer.from(compressed)
  if (entry.method !== DEFLATE_METHOD) {
    throw new Error(`ZIP entry "${entry.name}" uses compression method ${entry.method}`)
  }

  try {
    // The declared size caps the output, so an entry cannot unpack into more
    // memory than its header admits.
    return inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedBytes) })
  } catch (error) {
    throw new Error(`ZIP entry "${entry.name}" cannot be inflated to its declared size`, {
      cause: error,
    })
  }
}

const readEntryData = (archive: Buffer, entry: CentralEntry): Buffer => {
  if (entry.flags & ENCRYPTED_FLAG) throw new Error(`ZIP entry "${entry.name}" is encrypted`)

  const headerOffset = entry.localHeaderOffset
  assertInside(archive, headerOffset, LOCAL_HEADER_BYTES)

  if (archive.readUInt32LE(headerOffset) !== LOCAL_HEADER_SIGNATURE) {
    throw new Error(`ZIP entry "${entry.name}" has no local header`)
  }

  // The local header's name and extra field may differ in length from the
  // central directory's copies, so the data starts after its own.
  const dataStart =
    headerOffset +
    LOCAL_HEADER_BYTES +
    archive.readUInt16LE(headerOffset + 26) +
    archive.readUInt16LE(headerOffset + 28)
  assertInside(archive, dataStart, entry.compressedBytes)

  const data = inflateEntry(entry, archive.subarray(dataStart, dataStart + entry.compressedBytes))
  const matchesHeader = data.length === entry.uncompressedBytes && crc32(data) === entry.checksum

  if (!matchesHeader) throw new Error(`ZIP entry "${entry.name}" does not match its checksum`)
  return data
}

/** Every entry of the archive, in central directory order. Throws when the
 *  bytes are not a ZIP archive this reader supports. */
export const listZipEntries = (archive: Buffer): ZipEntry[] => {
  const directory = readCentralDirectory(archive)
  const entries: ZipEntry[] = []
  // Walks the directory header by header; each header's length depends on
  // the name, extra field and comment it carries.
  let headerOffset = directory.offset

  for (let entryIndex = 0; entryIndex < directory.entryCount; entryIndex += 1) {
    const entry = readCentralEntry(archive, headerOffset)

    entries.push({
      name: entry.name,
      uncompressedBytes: entry.uncompressedBytes,
      read: () => readEntryData(archive, entry),
    })
    headerOffset = findNextHeaderOffset(archive, headerOffset)
  }
  return entries
}
