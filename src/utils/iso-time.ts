/** ISO 8601 text of a Luxon DateTime. Luxon returns null only for an invalid
 *  DateTime, which a caller holding a valid one never meets, so null throws
 *  instead of turning into an empty string. */

import type { DateTime } from "luxon"

export const toIsoTime = (dateTime: DateTime): string => {
  const isoTime = dateTime.toISO()

  if (!isoTime) throw new Error(`time cannot be written as ISO 8601: ${dateTime.invalidReason}`)
  return isoTime
}

export const toIsoDate = (dateTime: DateTime): string => {
  const isoDate = dateTime.toISODate()

  if (!isoDate) throw new Error(`date cannot be written as ISO 8601: ${dateTime.invalidReason}`)
  return isoDate
}
