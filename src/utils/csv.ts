/** Comma-separated text read into rows of fields, as RFC 4180 defines it
 *  (https://www.rfc-editor.org/rfc/rfc4180):
 *  - a field in double quotes may hold commas, line breaks and doubled quotes,
 *    each pair standing for one quote;
 *  - a record ends at CRLF or LF, and a final line break adds no empty record;
 *  - a quote inside an unquoted field is kept as text, and a quoted field left
 *    open runs to the end of the text. */

const QUOTE = '"'
const COMMA = ","
const CARRIAGE_RETURN = "\r"
const LINE_FEED = "\n"

export const parseCsvRows = (text: string): string[][] => {
  const rows: string[][] = []
  // Parser state threads from one character to the next: the fields of the
  // record being read, the field being read, whether that field is inside
  // quotes, and whether the record holds any character yet.
  let fields: string[] = []
  let field = ""
  let quoted = false
  let recordStarted = false
  let index = 0

  const endField = (): void => {
    fields.push(field)
    field = ""
  }

  const endRecord = (): void => {
    endField()
    rows.push(fields)
    fields = []
    recordStarted = false
  }

  while (index < text.length) {
    const char = text.charAt(index)
    const nextChar = text.charAt(index + 1)

    if (quoted) {
      if (char === QUOTE && nextChar === QUOTE) {
        field += QUOTE
        index += 2
        continue
      }
      if (char === QUOTE) quoted = false
      else field += char
      index += 1
      continue
    }
    if (char === CARRIAGE_RETURN && nextChar === LINE_FEED) {
      endRecord()
      index += 2
      continue
    }
    if (char === LINE_FEED) {
      endRecord()
      index += 1
      continue
    }

    recordStarted = true

    if (char === COMMA) endField()
    else if (char === QUOTE && field === "") quoted = true
    else field += char
    index += 1
  }

  if (recordStarted) endRecord()
  return rows
}
