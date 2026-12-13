/** A Logger that keeps every line it is given, for tests that assert on a
 *  module's log lines. Children share the parent's lines. */

import type { Logger } from "../../../../logger.js"

export type RecordedLogLine = {
  level: "debug" | "info" | "warn" | "error"
  message: string
  data: Record<string, unknown> | undefined
}

export const createRecordingLogger = (): { logger: Logger; lines: RecordedLogLine[] } => {
  const lines: RecordedLogLine[] = []
  const logger: Logger = {
    debug: (message, data) => lines.push({ level: "debug", message, data }),
    info: (message, data) => lines.push({ level: "info", message, data }),
    warn: (message, data) => lines.push({ level: "warn", message, data }),
    error: (message, data) => lines.push({ level: "error", message, data }),
    child: () => logger,
  }
  return { logger, lines }
}
