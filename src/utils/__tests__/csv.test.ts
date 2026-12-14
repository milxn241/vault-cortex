import { describe, expect, it } from "vitest"
import { parseCsvRows } from "../csv.js"

describe("parseCsvRows", () => {
  it("splits fields at commas and records at line feeds", () => {
    expect(parseCsvRows("a,b,c\n1,2,3\n")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ])
  })

  it("ends records at CRLF without keeping the carriage return", () => {
    expect(parseCsvRows("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ])
  })

  it("keeps a last record that ends without a line break", () => {
    expect(parseCsvRows("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ])
  })

  it("reads commas, line breaks and doubled quotes inside a quoted field as text", () => {
    expect(parseCsvRows('"Kaffee, spät","zwei\nZeilen","sagte ""ja"""\n')).toEqual([
      ["Kaffee, spät", "zwei\nZeilen", 'sagte "ja"'],
    ])
  })

  it("keeps empty fields, quoted or not", () => {
    expect(parseCsvRows('a,,""\n,b,\n')).toEqual([
      ["a", "", ""],
      ["", "b", ""],
    ])
  })

  it("reads an empty line as a record with one empty field", () => {
    expect(parseCsvRows("a\n\nb\n")).toEqual([["a"], [""], ["b"]])
  })

  it("keeps a quote inside an unquoted field as text", () => {
    expect(parseCsvRows('12" Pizza,ja\n')).toEqual([['12" Pizza', "ja"]])
  })

  it("runs a quoted field left open to the end of the text", () => {
    expect(parseCsvRows('a,"offen\nbis zum Ende')).toEqual([["a", "offen\nbis zum Ende"]])
  })

  it("reads empty text as no records", () => {
    expect(parseCsvRows("")).toEqual([])
  })
})
