/** Reads the WHOOP API v2 for the signed-in member.
 *  - Collections are paged: each page carries `next_token`, and every later
 *    page is asked for with the same time window.
 *  - A refused access token is refreshed once and the request sent again.
 *  - A 429 waits as long as WHOOP asks before trying again.
 *  - A record that does not match its schema is skipped with a `warn`, so one
 *    odd record does not stop the sync. */

import { setTimeout as wait } from "node:timers/promises"
import type { Logger } from "../../logger.js"
import { bodyMeasurementSchema, collectionPageSchema, toWhoopRecord } from "./whoop-api.js"
import type { WhoopBodyMeasurement, WhoopRecord, WhoopRecordKind } from "./whoop-api.js"
import type { WhoopTokenStore } from "./whoop-token-store.js"

const API_PREFIX = "/developer"

/** The collection path of each record kind. */
const COLLECTION_PATHS: Readonly<Record<WhoopRecordKind, string>> = {
  cycle: "/v2/cycle",
  recovery: "/v2/recovery",
  sleep: "/v2/activity/sleep",
  workout: "/v2/activity/workout",
}

const BODY_MEASUREMENT_PATH = "/v2/user/measurement/body"

// WHOOP's largest page size.
const PAGE_LIMIT = 25

// A request that hangs longer than this is abandoned; the next sync retries.
const API_REQUEST_TIMEOUT_MS = 30_000

// WHOOP allows 100 requests a minute, so a 429 clears within a minute.
// Five waits ride out a burst; beyond that, the sync gives up until its next run.
const MAX_RATE_LIMIT_WAITS = 5

// Used when a 429 carries no usable wait: the length of WHOOP's rate window.
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60

// A longer requested wait is capped, so a wrong header cannot stall the sync.
const MAX_RATE_LIMIT_WAIT_SECONDS = 120

/** Matches a header value that is a whole number of seconds. */
const WHOLE_SECONDS_RE = /^\d+$/

/** A WHOOP API answer the client cannot use. */
export class WhoopApiError extends Error {
  readonly status: number

  constructor(params: { path: string; status: number }) {
    super(`WHOOP API ${params.path} answered HTTP ${params.status}`)
    this.name = "WhoopApiError"
    this.status = params.status
  }
}

/** The time window a collection is read for; WHOOP filters on each
 *  record's start, `start` inclusive and `end` exclusive. Unset reads all. */
export type CollectionWindow = Readonly<{ start?: string | undefined; end?: string | undefined }>

/** How long a 429 asks to wait: Retry-After, else X-RateLimit-Reset (both in
 *  seconds), else the length of WHOOP's rate window. */
const readRateLimitWaitSeconds = (headers: Headers): number => {
  const advisedWait = [headers.get("retry-after"), headers.get("x-ratelimit-reset")].find(
    (value) => value !== null && WHOLE_SECONDS_RE.test(value.trim()),
  )
  const advisedSeconds = advisedWait ? Number(advisedWait) : DEFAULT_RATE_LIMIT_WAIT_SECONDS

  return Math.min(advisedSeconds, MAX_RATE_LIMIT_WAIT_SECONDS)
}

export type WhoopClient = ReturnType<typeof createWhoopClient>

export const createWhoopClient = (params: {
  baseUrl: string
  tokens: Pick<WhoopTokenStore, "getAccessToken" | "refreshAfterRejection">
}) => {
  const { baseUrl, tokens } = params

  const buildUrl = (path: string, query: Readonly<Record<string, string | undefined>>): URL => {
    const requestUrl = new URL(`${API_PREFIX}${path}`, baseUrl)

    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) requestUrl.searchParams.set(name, value)
    }
    return requestUrl
  }

  const sendWithToken = (requestUrl: URL, accessToken: string): Promise<Response> => {
    return fetch(requestUrl, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
    })
  }

  /** GETs one API path and returns its JSON body. */
  const getJson = async (
    path: string,
    query: Readonly<Record<string, string | undefined>>,
    logger: Logger,
  ): Promise<unknown> => {
    const requestUrl = buildUrl(path, query)

    // Each pass sends the request once. The token can change after a refusal,
    // and the wait count grows with each 429, so both are loop state.
    let accessToken = await tokens.getAccessToken()
    let refreshedAfterRefusal = false
    let rateLimitWaits = 0

    while (true) {
      const response = await sendWithToken(requestUrl, accessToken)

      if (response.status === 401 && !refreshedAfterRefusal) {
        await response.body?.cancel()
        accessToken = await tokens.refreshAfterRejection(accessToken)
        refreshedAfterRefusal = true
        continue
      }
      if (response.status === 429 && rateLimitWaits < MAX_RATE_LIMIT_WAITS) {
        await response.body?.cancel()
        const waitSeconds = readRateLimitWaitSeconds(response.headers)
        logger.warn("whoop_rate_limited", { path, waitSeconds })
        await wait(waitSeconds * 1000)
        rateLimitWaits += 1
        continue
      }
      if (!response.ok) {
        await response.body?.cancel()
        throw new WhoopApiError({ path, status: response.status })
      }
      return response.json()
    }
  }

  /** Every record of one kind in the window, newest first, as WHOOP pages them. */
  const listCollection = async (
    kind: WhoopRecordKind,
    window: CollectionWindow,
    logger: Logger,
  ): Promise<WhoopRecord[]> => {
    const path = COLLECTION_PATHS[kind]
    const collected: WhoopRecord[] = []

    // The token of the next page; undefined asks for the first page.
    let nextToken: string | undefined
    let skippedRecords = 0

    do {
      const page = collectionPageSchema.parse(
        await getJson(
          path,
          {
            limit: String(PAGE_LIMIT),
            start: window.start,
            end: window.end,
            nextToken,
          },
          logger,
        ),
      )

      for (const rawRecord of page.records) {
        const whoopRecord = toWhoopRecord(kind, rawRecord)

        if (whoopRecord) collected.push(whoopRecord)
        else skippedRecords += 1
      }
      nextToken = page.next_token || undefined
    } while (nextToken)

    if (skippedRecords > 0) {
      logger.warn("whoop_records_skipped", { kind, skippedRecords })
    }
    logger.debug("whoop_collection_read", { kind, records: collected.length })
    return collected
  }

  const getBodyMeasurement = async (logger: Logger): Promise<WhoopBodyMeasurement> => {
    return bodyMeasurementSchema.parse(await getJson(BODY_MEASUREMENT_PATH, {}, logger))
  }

  return { listCollection, getBodyMeasurement }
}
