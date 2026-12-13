/** Parses a fixture record the way the client does, failing the test when the
 *  fixture does not match its schema. */

import { toWhoopRecord } from "../../whoop-api.js"
import type { WhoopRecord, WhoopRecordKind } from "../../whoop-api.js"

export const parseWhoopRecord = (kind: WhoopRecordKind, rawRecord: unknown): WhoopRecord => {
  const whoopRecord = toWhoopRecord(kind, rawRecord)

  if (!whoopRecord) throw new Error(`fixture does not match the ${kind} schema`)
  return whoopRecord
}
