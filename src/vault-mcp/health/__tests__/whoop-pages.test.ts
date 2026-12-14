import { describe, expect, it } from "vitest"
import type { JournalImportResult } from "../journal-import.js"
import {
  renderConnectedPage,
  renderConnectFailedPage,
  renderConnectPage,
  renderImportedPage,
  renderImportPage,
} from "../whoop-pages.js"

const CONSENT_CHECKBOX = '<input type="checkbox" name="consent" value="yes" required>'

describe("renderConnectPage", () => {
  it("asks for the permission with a required checkbox beside its full text", () => {
    expect(renderConnectPage()).toContain(
      `${CONSENT_CHECKBOX}\n      <span>Ich erlaube diesem Server, meine Whoop-Daten dauerhaft und verschlüsselt zu speichern und daraus Notizen in meinem Vault zu schreiben.</span>`,
    )
  })

  it("has one submit button, so Enter in the token field starts the sign-in", () => {
    const submitButtons = renderConnectPage().match(/<button type="submit"/g) ?? []

    expect(submitButtons).toEqual(['<button type="submit"'])
  })

  it("masks the token field", () => {
    expect(renderConnectPage()).toContain(
      '<input type="password" id="token" name="token" placeholder="MCP_AUTH_TOKEN" required autocomplete="off">',
    )
  })

  it("shows an error escaped", () => {
    expect(renderConnectPage({ error: "<b>Fehler</b>" })).toContain(
      '<div class="error">&lt;b&gt;Fehler&lt;/b&gt;</div>',
    )
  })
})

describe("renderConnectedPage", () => {
  it("names the folder the day notes appear in", () => {
    expect(renderConnectedPage({ healthFolder: "08 - Gesundheit" })).toContain(
      "Die Tagesnotizen erscheinen in den nächsten Minuten unter „08 - Gesundheit/Whoop“",
    )
  })
})

describe("renderConnectFailedPage", () => {
  it("states the reason and links back to the form", () => {
    expect(renderConnectFailedPage({ reason: "Whoop & Co. sind weg." })).toContain(
      '<p>Whoop &amp; Co. sind weg.</p>\n  <p><a href="/whoop/connect">Erneut verbinden</a></p>',
    )
  })
})

/** The content of a page's card, without the page frame and its style. */
const readCardContent = (html: string): string => {
  const cardStart = '<div class="card">\n'
  return html.slice(html.indexOf(cardStart) + cardStart.length, html.lastIndexOf("\n</div>"))
}

describe("renderImportPage", () => {
  it("posts the export as a multipart form with the masked token and one button", () => {
    expect(readCardContent(renderImportPage())).toBe(
      [
        "  <h1>Whoop-Logbuch importieren</h1>",
        "  ",
        "  <p>Die Whoop-Schnittstelle liefert das Logbuch nicht. Fordere deshalb in den Einstellungen der Whoop-App einen Datenexport an und lade die ZIP-Datei aus der Mail hier hoch.</p>",
        "  <p>Der Server übernimmt daraus nur die Ja/Nein-Antworten des Logbuchs, deine Anmerkungen liest er nicht. Die Fragen, die du mit Ja beantwortet hast, stehen danach in deinen Whoop-Tagesnotizen.</p>",
        '  <form method="POST" action="/whoop/import" enctype="multipart/form-data">',
        '    <div class="label">Server-Token</div>',
        '    <div class="token-input">',
        '      <input type="password" id="token" name="token" placeholder="MCP_AUTH_TOKEN" required autocomplete="off">',
        "      <button type=\"button\" class=\"reveal\" aria-label=\"Token zeigen oder verbergen\" onclick=\"var tokenInput=document.getElementById('token');var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Verbergen':'Zeigen'\">Zeigen</button>",
        "    </div>",
        '    <div class="label">Whoop-Export (ZIP oder CSV)</div>',
        '    <input type="file" class="file-input" name="export" accept=".zip,.csv,.gz" required>',
        '    <button type="submit" class="connect">Logbuch importieren</button>',
        "  </form>",
      ].join("\n"),
    )
  })

  it("shows an error escaped", () => {
    expect(renderImportPage({ error: "<b>Fehler</b>" })).toContain(
      '<div class="error">&lt;b&gt;Fehler&lt;/b&gt;</div>',
    )
  })
})

describe("renderImportedPage", () => {
  const IMPORTED: Extract<JournalImportResult, { status: "imported" }> = {
    status: "imported",
    days: 184,
    changedDays: 12,
    firstDate: "2025-06-01",
    lastDate: "2026-12-12",
    skippedRows: 2,
    updatesNotes: true,
  }

  it("states the days, the changes, the skipped rows and when the notes follow", () => {
    expect(readCardContent(renderImportedPage(IMPORTED))).toBe(
      [
        "  <h1>Logbuch importiert</h1>",
        "  <p>Der Server hat die Antworten von 184 Tagen übernommen (2025-06-01 bis 2026-12-12), davon 12 neu oder geändert.</p>",
        "  <p>2 Zeilen konnte er nicht lesen und hat sie übersprungen.</p>",
        "  <p>Die Whoop-Tagesnotizen zeigen die Antworten nach dem Abgleich, der jetzt läuft, meist in wenigen Minuten.</p>",
        "  <p>Lade jeden Monat einen neuen Export hoch, damit die Auswertungen aktuell bleiben.</p>",
      ].join("\n"),
    )
  })

  it("uses the singular for one day and row", () => {
    const page = renderImportedPage({ ...IMPORTED, days: 1, skippedRows: 1 })

    expect(readCardContent(page).split("\n").slice(1, 3)).toEqual([
      "  <p>Der Server hat die Antworten von 1 Tag übernommen (2025-06-01 bis 2026-12-12), davon 12 neu oder geändert.</p>",
      "  <p>1 Zeile konnte er nicht lesen und hat sie übersprungen.</p>",
    ])
  })

  it.each([
    {
      label: "no answer changed",
      result: { ...IMPORTED, changedDays: 0, updatesNotes: false },
      noteText: "Es gab keine neuen Antworten, die Tagesnotizen bleiben, wie sie sind.",
    },
    {
      label: "the server is read-only",
      result: { ...IMPORTED, updatesNotes: false },
      noteText:
        "Der Server ist schreibgeschützt: Die KI-Werkzeuge kennen die Antworten jetzt, die Tagesnotizen bleiben unverändert.",
    },
  ])("says the notes stay as they are when $label", ({ result, noteText }) => {
    const page = renderImportedPage({ ...result, skippedRows: 0 })

    expect(readCardContent(page).split("\n").at(2)).toBe(`  <p>${noteText}</p>`)
  })
})
