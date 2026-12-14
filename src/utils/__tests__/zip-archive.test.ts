import { describe, expect, it } from "vitest"
import { listZipEntries } from "../zip-archive.js"
import { buildZipArchive } from "./helpers/build-zip-archive.js"

const END_RECORD_BYTES = 22

/** The archive with a 32-bit field of its end record overwritten; the archive
 *  must have no comment. */
const patchEndRecord = (archive: Buffer, fieldOffset: number, value: number): Buffer => {
  const patched = Buffer.from(archive)
  patched.writeUInt32LE(value, archive.length - END_RECORD_BYTES + fieldOffset)
  return patched
}

/** The archive with the first entry's declared uncompressed size overwritten. */
const patchDeclaredSize = (archive: Buffer, size: number): Buffer => {
  const patched = Buffer.from(archive)
  const directoryOffset = archive.readUInt32LE(archive.length - END_RECORD_BYTES + 16)
  patched.writeUInt32LE(size, directoryOffset + 24)
  return patched
}

describe("listZipEntries", () => {
  it("lists each entry's name and declared size in directory order", () => {
    const archive = buildZipArchive([
      { name: "logbuch.csv", content: "a,b\n" },
      { name: "ordner/schlaf.csv", content: "Schläfst du gut?\n" },
    ])

    const entries = listZipEntries(archive).map((entry) => ({
      name: entry.name,
      uncompressedBytes: entry.uncompressedBytes,
    }))

    expect(entries).toEqual([
      { name: "logbuch.csv", uncompressedBytes: 4 },
      { name: "ordner/schlaf.csv", uncompressedBytes: 18 },
    ])
  })

  it("reads a deflated entry and a stored entry", () => {
    const archive = buildZipArchive([
      { name: "deflated.txt", content: "Koffein ".repeat(50) },
      { name: "stored.txt", content: "Alkohol", method: "stored" },
    ])

    const texts = listZipEntries(archive).map((entry) => entry.read().toString("utf8"))

    expect(texts).toEqual(["Koffein ".repeat(50), "Alkohol"])
  })

  it("finds the central directory behind an archive comment", () => {
    const archive = buildZipArchive([{ name: "a.txt", content: "eins" }], {
      comment: "Export vom 14.12.",
    })

    expect(listZipEntries(archive).map((entry) => entry.read().toString("utf8"))).toEqual(["eins"])
  })

  it("lists no entries for an empty archive", () => {
    expect(listZipEntries(buildZipArchive([]))).toEqual([])
  })

  it("refuses bytes that are not a ZIP archive", () => {
    expect(() => listZipEntries(Buffer.from("Startzeit,Frage\n", "utf8"))).toThrow(
      new Error("the file is not a ZIP archive"),
    )
  })

  it("refuses an archive whose central directory lies past its end", () => {
    const archive = buildZipArchive([{ name: "a.txt", content: "eins" }])

    expect(() => listZipEntries(patchEndRecord(archive, 16, archive.length + 10))).toThrow(
      new Error("the ZIP archive is truncated"),
    )
  })

  it("refuses a ZIP64 archive", () => {
    const archive = buildZipArchive([{ name: "a.txt", content: "eins" }])

    expect(() => listZipEntries(patchEndRecord(archive, 16, 0xffffffff))).toThrow(
      new Error("ZIP64 archives are not supported"),
    )
  })

  it("refuses to read an encrypted entry", () => {
    const [entry] = listZipEntries(
      buildZipArchive([{ name: "geheim.csv", content: "x", method: "stored", flags: 0x1 }]),
    )

    expect(() => entry?.read()).toThrow(new Error('ZIP entry "geheim.csv" is encrypted'))
  })

  it("refuses to read an entry compressed with another method", () => {
    const [entry] = listZipEntries(
      buildZipArchive([{ name: "bzip.csv", content: "x", method: "stored", methodCode: 12 }]),
    )

    expect(() => entry?.read()).toThrow(
      new Error('ZIP entry "bzip.csv" uses compression method 12'),
    )
  })

  it("refuses to read an entry whose data does not match its checksum", () => {
    const archive = buildZipArchive([{ name: "a.txt", content: "eins", method: "stored" }])
    const damaged = Buffer.from(archive)
    // The stored data starts after the 30-byte local header and the name.
    damaged.write("x", 30 + "a.txt".length, "utf8")
    const [entry] = listZipEntries(damaged)

    expect(() => entry?.read()).toThrow(new Error('ZIP entry "a.txt" does not match its checksum'))
  })

  it("stops inflating an entry at its declared size", () => {
    const archive = buildZipArchive([{ name: "gross.txt", content: "a".repeat(10_000) }])
    const [entry] = listZipEntries(patchDeclaredSize(archive, 10))

    expect(() => entry?.read()).toThrow(
      new Error('ZIP entry "gross.txt" cannot be inflated to its declared size'),
    )
  })
})
