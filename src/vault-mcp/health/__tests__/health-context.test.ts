import { describe, expect, it, onTestFinished } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { healthContext } from "../health-context.js"
import { createRecordingLogger } from "./helpers/recording-logger.js"

const JOURNAL_SETTINGS = { folder: "05 - Journal", format: "YYYY-MM-DD" }
const DECISIONS_PATH = "03 - Persönliches/Decisions.md"
const GOALS_PATH = "08 - Gesundheit/Gesundheitsziele.md"

const createVault = async (notes: Record<string, string>): Promise<string> => {
  const vaultPath = await mkdtemp(join(tmpdir(), "health-context-"))
  onTestFinished(() => rm(vaultPath, { recursive: true, force: true }))

  for (const [path, content] of Object.entries(notes)) {
    const fullPath = join(vaultPath, path)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content)
  }
  return vaultPath
}

describe("healthContext.readDayContexts", () => {
  it("reads each date's daily note properties without the bookkeeping keys", async () => {
    const vaultPath = await createVault({
      "05 - Journal/2026-12-12.md": [
        "---",
        "type: tagesnotiz",
        "created: 2026-12-12",
        "updated: 2026-12-13",
        "updated_by: claude",
        "tags: [journal]",
        "stress: 4",
        "koffein_spaet: true",
        "ereignisse: [Prüfung]",
        "---",
        "Langer Tag.",
        "",
      ].join("\n"),
      "05 - Journal/2026-12-13.md": "Nur Text, keine Eigenschaften.\n",
    })
    const { logger } = createRecordingLogger()

    const contexts = await healthContext.readDayContexts(
      {
        vaultPath,
        dates: ["2026-12-11", "2026-12-12", "2026-12-13"],
        dailyNotesEnvSettings: JOURNAL_SETTINGS,
      },
      logger,
    )

    expect([...contexts.entries()]).toEqual([
      [
        "2026-12-12",
        {
          path: "05 - Journal/2026-12-12.md",
          properties: { stress: 4, koffein_spaet: true, ereignisse: ["Prüfung"] },
        },
      ],
      ["2026-12-13", { path: "05 - Journal/2026-12-13.md", properties: {} }],
    ])
  })

  it("names the daily notes with the vault's daily note format", async () => {
    const vaultPath = await createVault({
      "05 - Journal/13/12/2026.md": "---\nenergie: 2\n---\n",
    })
    const { logger } = createRecordingLogger()

    const contexts = await healthContext.readDayContexts(
      {
        vaultPath,
        dates: ["2026-12-13"],
        dailyNotesEnvSettings: { folder: "05 - Journal", format: "DD/MM/YYYY" },
      },
      logger,
    )

    expect([...contexts.entries()]).toEqual([
      ["2026-12-13", { path: "05 - Journal/13/12/2026.md", properties: { energie: 2 } }],
    ])
  })

  it("reads a note whose properties block is unreadable as having none, with a warn", async () => {
    const vaultPath = await createVault({
      "05 - Journal/2026-12-13.md": "---\ntitle: Meeting: Q3 plan\n---\nText\n",
    })
    const { logger, lines } = createRecordingLogger()

    const contexts = await healthContext.readDayContexts(
      { vaultPath, dates: ["2026-12-13"], dailyNotesEnvSettings: JOURNAL_SETTINGS },
      logger,
    )

    expect([...contexts.entries()]).toEqual([
      ["2026-12-13", { path: "05 - Journal/2026-12-13.md", properties: {} }],
    ])
    expect(lines).toEqual([
      {
        level: "warn",
        message: "health_context_properties_unreadable",
        data: {
          path: "05 - Journal/2026-12-13.md",
          error:
            "[Error]: properties block is not valid YAML at line 2, column 8: Nested mappings are not allowed in compact mappings",
        },
      },
    ])
  })

  it("reads no daily notes, with a warn, when the format cannot name files", async () => {
    const vaultPath = await createVault({
      "05 - Journal/2026-12-13.md": "---\nstress: 2\n---\n",
    })
    const { logger, lines } = createRecordingLogger()

    const contexts = await healthContext.readDayContexts(
      {
        vaultPath,
        dates: ["2026-12-13"],
        dailyNotesEnvSettings: { folder: "05 - Journal", format: "YYYY-MM-DD [W]w" },
      },
      logger,
    )

    expect(contexts.size).toBe(0)
    expect(lines).toEqual([
      {
        level: "warn",
        message: "health_daily_note_paths_unavailable",
        data: {
          error:
            "[Error]: daily note format contains unsupported token(s): w — the server cannot reproduce the filenames Obsidian creates with these tokens; change the format in Obsidian or set DAILY_NOTES_FORMAT to a supported format",
        },
      },
    ])
  })
})

describe("healthContext.readDecisions", () => {
  it("reads every heading that starts with a date, in note order", async () => {
    const vaultPath = await createVault({
      [DECISIONS_PATH]: [
        "# Entscheidungen",
        "",
        "## 2026-12-13 – Wohnung in Leipzig nehmen",
        "Begründung.",
        "## 2026-12-10 - Laufen dreimal pro Woche",
        "### 2026-12-09—Kein Kaffee nach 14 Uhr",
        "## Offene Fragen",
        "```",
        "## 2026-12-01 – Beispiel im Codeblock",
        "```",
        "",
      ].join("\n"),
    })
    const { logger } = createRecordingLogger()

    const decisions = await healthContext.readDecisions(
      { vaultPath, decisionsPath: DECISIONS_PATH },
      logger,
    )

    expect(decisions).toEqual([
      { date: "2026-12-13", title: "Wohnung in Leipzig nehmen" },
      { date: "2026-12-10", title: "Laufen dreimal pro Woche" },
      { date: "2026-12-09", title: "Kein Kaffee nach 14 Uhr" },
    ])
  })

  it("reads none when the decisions note does not exist", async () => {
    const vaultPath = await createVault({})
    const { logger } = createRecordingLogger()

    const decisions = await healthContext.readDecisions(
      { vaultPath, decisionsPath: DECISIONS_PATH },
      logger,
    )

    expect(decisions).toEqual([])
  })
})

describe("healthContext.readGoals", () => {
  it("reads the three goal properties", async () => {
    const vaultPath = await createVault({
      [GOALS_PATH]: [
        "---",
        "ziel_schlaf_stunden: 7.5",
        'ziel_bettzeit: "23:00"',
        "ziel_workouts_pro_woche: 3",
        "---",
        "",
      ].join("\n"),
    })
    const { logger } = createRecordingLogger()

    const goals = await healthContext.readGoals({ vaultPath, goalsPath: GOALS_PATH }, logger)

    expect(goals).toEqual({ sleepHours: 7.5, bedtime: "23:00", workoutsPerWeek: 3 })
  })

  it("counts a goal with a value of the wrong kind as not set", async () => {
    const vaultPath = await createVault({
      [GOALS_PATH]: [
        "---",
        "ziel_schlaf_stunden: acht",
        'ziel_bettzeit: "24:30"',
        "ziel_workouts_pro_woche: 4",
        "---",
        "",
      ].join("\n"),
    })
    const { logger } = createRecordingLogger()

    const goals = await healthContext.readGoals({ vaultPath, goalsPath: GOALS_PATH }, logger)

    expect(goals).toEqual({ sleepHours: null, bedtime: null, workoutsPerWeek: 4 })
  })

  it("is null when the note sets no goal", async () => {
    const vaultPath = await createVault({ [GOALS_PATH]: "---\nziel_schlaf_stunden: 0\n---\n" })
    const { logger } = createRecordingLogger()

    const goals = await healthContext.readGoals({ vaultPath, goalsPath: GOALS_PATH }, logger)

    expect(goals).toBeNull()
  })

  it("is null when the goals note does not exist", async () => {
    const vaultPath = await createVault({})
    const { logger } = createRecordingLogger()

    const goals = await healthContext.readGoals({ vaultPath, goalsPath: GOALS_PATH }, logger)

    expect(goals).toBeNull()
  })
})
