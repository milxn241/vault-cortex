/** A local stand-in for WHOOP's OAuth and API v2 endpoints, served over real
 *  HTTP so the client's paging, token handling and retries run unchanged.
 *  - The token endpoint rotates tokens as WHOOP does: each refresh spends the
 *    refresh token it was sent, and a spent one is refused with
 *    `invalid_grant`.
 *  - Collection endpoints accept only the access token issued last, filter on
 *    each record's start, page newest first and hand out `next_token`.
 *  - A scripted answer for a path is served once, ahead of the normal
 *    answer, to stage a 401, a 429 or a server error. */

import express from "express"
import type { Request, Response } from "express"
import type { Server } from "node:http"

type RecordedRequest = {
  method: string
  path: string
  query: Record<string, string>
  authorization: string | undefined
  form: Record<string, string> | undefined
}

type ScriptedAnswer = { status: number; headers?: Record<string, string>; body?: unknown }

type CollectionPath = "/v2/cycle" | "/v2/recovery" | "/v2/activity/sleep" | "/v2/activity/workout"

export type FakeWhoopServer = {
  baseUrl: string
  requests: RecordedRequest[]
  /** Records served for one collection; each needs a `start`, except
   *  recoveries, which take their cycle's start for filtering. */
  setCollection: (path: CollectionPath, records: ReadonlyArray<Record<string, unknown>>) => void
  setBodyMeasurement: (body: Record<string, unknown>) => void
  /** Queues one answer for the next request to `path` (API or token path). */
  scriptNextAnswer: (path: string, answer: ScriptedAnswer) => void
  /** Seconds each issued access token lasts. */
  setTokenLifetimeSeconds: (seconds: number) => void
  /** Leaves the refresh token out of the next token answer. */
  omitNextRefreshToken: () => void
  /** Sets the token pair the server accepts, as after a completed sign-in. */
  issueTokens: () => { accessToken: string; refreshToken: string }
  close: () => Promise<void>
}

const COLLECTION_PATHS: readonly CollectionPath[] = [
  "/v2/cycle",
  "/v2/recovery",
  "/v2/activity/sleep",
  "/v2/activity/workout",
]

const PAGE_SIZE_DEFAULT = 25

const readStringRecord = (value: unknown): Record<string, string> => {
  const entries = typeof value === "object" && value !== null ? Object.entries(value) : []
  return Object.fromEntries(
    entries.filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

export const startFakeWhoopServer = async (): Promise<FakeWhoopServer> => {
  const app = express()
  const requests: RecordedRequest[] = []
  const collections = new Map<CollectionPath, ReadonlyArray<Record<string, unknown>>>()
  const scripted = new Map<string, ScriptedAnswer[]>()

  // The fake's token state changes with every grant, as WHOOP's does.
  let tokenSerial = 0
  let validAccessToken: string | undefined
  let validRefreshToken: string | undefined
  let tokenLifetimeSeconds = 3600
  let omitRefreshToken = false
  let bodyMeasurement: Record<string, unknown> = {
    height_meter: 1.8,
    weight_kilogram: 75,
    max_heart_rate: 195,
  }

  const issueTokens = (): { accessToken: string; refreshToken: string } => {
    tokenSerial += 1
    validAccessToken = `access-${tokenSerial}`
    validRefreshToken = `refresh-${tokenSerial}`
    return { accessToken: validAccessToken, refreshToken: validRefreshToken }
  }

  const answerScripted = (path: string, res: Response): boolean => {
    const queue = scripted.get(path)
    const answer = queue?.shift()

    if (!answer) return false
    res.status(answer.status).set(answer.headers ?? {})
    if (answer.body === undefined) res.end()
    else res.json(answer.body)
    return true
  }

  app.use(express.urlencoded({ extended: false }))

  app.use((req: Request, _res: Response, next) => {
    const isForm =
      req.is("application/x-www-form-urlencoded") === "application/x-www-form-urlencoded"
    requests.push({
      method: req.method,
      path: req.path,
      query: readStringRecord(req.query),
      authorization: req.get("authorization"),
      form: isForm ? readStringRecord(req.body) : undefined,
    })
    next()
  })

  app.post("/oauth/oauth2/token", (req: Request, res: Response) => {
    if (answerScripted("/oauth/oauth2/token", res)) return

    const form = readStringRecord(req.body)
    const isSpentRefresh =
      form.grant_type === "refresh_token" && form.refresh_token !== validRefreshToken

    if (isSpentRefresh) {
      res.status(400).json({ error: "invalid_grant", error_description: "refresh token spent" })
      return
    }
    const issued = issueTokens()
    const includeRefreshToken = !omitRefreshToken
    omitRefreshToken = false
    res.json({
      access_token: issued.accessToken,
      ...(includeRefreshToken ? { refresh_token: issued.refreshToken } : {}),
      expires_in: tokenLifetimeSeconds,
      scope: "offline read:recovery",
      token_type: "bearer",
    })
  })

  /** The start a record is filtered and ordered by. */
  const recordStart = (path: CollectionPath, record: Record<string, unknown>): string => {
    if (path !== "/v2/recovery") return String(record.start)
    const cycle = (collections.get("/v2/cycle") ?? []).find(
      (candidate) => candidate.id === record.cycle_id,
    )
    return String(cycle?.start ?? "")
  }

  for (const path of COLLECTION_PATHS) {
    app.get(`/developer${path}`, (req: Request, res: Response) => {
      if (answerScripted(path, res)) return
      if (req.get("authorization") !== `Bearer ${validAccessToken}`) {
        res.status(401).json({ error: "unauthorized" })
        return
      }
      const query = readStringRecord(req.query)
      const pageSize = Number(query.limit ?? PAGE_SIZE_DEFAULT)
      const offset = Number(query.nextToken ?? 0)
      const inWindow = (collections.get(path) ?? []).filter((record) => {
        const start = recordStart(path, record)
        return (!query.start || start >= query.start) && (!query.end || start < query.end)
      })
      const newestFirst = inWindow.toSorted((a, b) =>
        recordStart(path, b).localeCompare(recordStart(path, a)),
      )
      const page = newestFirst.slice(offset, offset + pageSize)
      const nextOffset = offset + pageSize
      res.json({
        records: page,
        next_token: nextOffset < newestFirst.length ? String(nextOffset) : null,
      })
    })
  }

  app.get("/developer/v2/user/measurement/body", (req: Request, res: Response) => {
    if (answerScripted("/v2/user/measurement/body", res)) return
    if (req.get("authorization") !== `Bearer ${validAccessToken}`) {
      res.status(401).json({ error: "unauthorized" })
      return
    }
    res.json(bodyMeasurement)
  })

  const server: Server = await new Promise((resolveServer) => {
    const listening = app.listen(0, "127.0.0.1", () => resolveServer(listening))
  })
  const address = server.address()

  if (typeof address !== "object" || address === null) {
    throw new Error("fake WHOOP server is not listening on a port")
  }
  const { port } = address

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setCollection: (path, records) => {
      collections.set(path, records)
    },
    setBodyMeasurement: (body) => {
      bodyMeasurement = body
    },
    scriptNextAnswer: (path, answer) => {
      scripted.set(path, [...(scripted.get(path) ?? []), answer])
    },
    setTokenLifetimeSeconds: (seconds) => {
      tokenLifetimeSeconds = seconds
    },
    omitNextRefreshToken: () => {
      omitRefreshToken = true
    },
    issueTokens,
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()))
      }),
  }
}
