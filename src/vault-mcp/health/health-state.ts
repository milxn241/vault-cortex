/** The shapes of the named state values the health store keeps, shared by
 *  the modules that write and read them. */

import { z } from "zod"

/** The owner's permission to keep WHOOP data, given on the connect page. */
export const consentSchema = z.object({
  /** The permission text as the page showed it. */
  text: z.string(),
  givenAt: z.string(),
})

export type Consent = z.infer<typeof consentSchema>

export const syncProgressSchema = z.object({
  lastRunAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  /** When the full history was first imported; null until then. */
  historyImportedAt: z.string().nullable(),
  lastError: z.object({ at: z.string(), message: z.string() }).nullable(),
})

export type SyncProgress = z.infer<typeof syncProgressSchema>

export const EMPTY_SYNC_PROGRESS: SyncProgress = {
  lastRunAt: null,
  lastSuccessAt: null,
  historyImportedAt: null,
  lastError: null,
}

export const bodyMeasurementStateSchema = z.object({
  heightMeter: z.number().nullable(),
  weightKilogram: z.number().nullable(),
  maxHeartRate: z.number().nullable(),
  /** When the sync read the values from WHOOP. */
  fetchedAt: z.string(),
})

export type BodyMeasurementState = z.infer<typeof bodyMeasurementStateSchema>

/** The WHOOP journal from the owner's uploads of the app's data export: each
 *  date's questions and whether each was answered yes. */
export const journalStateSchema = z.object({
  /** When the owner last uploaded an export. */
  importedAt: z.string(),
  days: z.record(z.string(), z.record(z.string(), z.boolean())),
})

export type JournalState = z.infer<typeof journalStateSchema>
