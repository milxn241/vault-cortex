/** The pages of the WHOOP module, in German like the vault they serve:
 *  - the connect form, where the owner proves the server token and gives the
 *    permission WHOOP's API terms require before data is kept;
 *  - the pages the sign-in ends on;
 *  - the journal import form, where the owner uploads the WHOOP app's data
 *    export, and the page its import ends on;
 *  - the privacy page WHOOP's app registration links to. */

import { escapeHtml } from "../../utils/escape-html.js"
import type { JournalImportResult } from "./journal-import.js"

/** The permission the connect form asks for, stored word for word with the
 *  time it was given. */
export const WHOOP_CONSENT_TEXT =
  "Ich erlaube diesem Server, meine Whoop-Daten dauerhaft und verschlüsselt zu speichern und daraus Notizen in meinem Vault zu schreiben."

const PAGE_STYLE = `
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,-apple-system,sans-serif;background:#0f1117;color:#e4e4e7;display:flex;justify-content:center;align-items:center;min-height:100vh;padding:1rem}
  .card{background:#1c1c22;border:1px solid #2e2e38;border-radius:12px;padding:2rem;max-width:480px;width:100%}
  h1{font-size:1.25rem;margin-bottom:1rem;color:#fafafa}
  h2{font-size:1rem;margin:1.25rem 0 .5rem;color:#fafafa}
  p,li{font-size:.9rem;line-height:1.5;margin-bottom:.75rem}
  ul{padding-left:1.25rem}
  a{color:#a5b4fc}
  .label{font-size:.75rem;color:#a1a1aa;text-transform:uppercase;letter-spacing:.05em;margin-bottom:.25rem}
  .token-input{display:flex;gap:.5rem;margin:.25rem 0 1rem}
  .token-input input{flex:1;min-width:0;padding:.6rem .75rem;background:#0f1117;border:1px solid #2e2e38;border-radius:6px;color:#fafafa;font-size:.9rem;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .token-input input:focus{outline:none;border-color:#6366f1}
  .reveal{flex:0 0 auto;padding:0 .75rem;background:#27272a;border:1px solid #2e2e38;border-radius:6px;color:#a1a1aa;font-size:.8rem;cursor:pointer}
  .consent{display:flex;gap:.6rem;align-items:flex-start;font-size:.9rem;line-height:1.5;margin-bottom:1.25rem}
  .consent input{margin-top:.3rem;flex:0 0 auto}
  .file-input{display:block;width:100%;margin:.25rem 0 1.25rem;font-size:.85rem;color:#a1a1aa}
  .connect{width:100%;padding:.6rem 1rem;border:none;border-radius:6px;font-size:.9rem;cursor:pointer;font-weight:500;background:#6366f1;color:#fff}
  .connect:hover{background:#4f46e5}
  .error{background:#7f1d1d;border:1px solid #991b1b;color:#fca5a5;padding:.5rem .75rem;border-radius:6px;font-size:.85rem;margin-bottom:1rem}
`

const renderPage = (params: { title: string; body: string }): string => {
  return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(params.title)} — Vault Cortex</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<div class="card">
${params.body}
</div>
</body>
</html>`
}

const renderErrorBlock = (error: string | undefined): string => {
  return error ? `<div class="error">${escapeHtml(error)}</div>` : ""
}

/** The password field for the server token, with a button that shows it. */
const TOKEN_FIELD = `<div class="label">Server-Token</div>
    <div class="token-input">
      <input type="password" id="token" name="token" placeholder="MCP_AUTH_TOKEN" required autocomplete="off">
      <button type="button" class="reveal" aria-label="Token zeigen oder verbergen" onclick="var tokenInput=document.getElementById('token');var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Verbergen':'Zeigen'">Zeigen</button>
    </div>`

/** The connect form. It has one button, so Enter in the token field submits
 *  the sign-in and never anything else. */
export const renderConnectPage = (params: { error?: string | undefined } = {}): string => {
  const errorBlock = renderErrorBlock(params.error)

  return renderPage({
    title: "Whoop verbinden",
    body: `  <h1>Whoop verbinden</h1>
  ${errorBlock}
  <p>Nach der Anmeldung bei Whoop holt dieser Server deine Werte zu Erholung, Schlaf, Belastung, Workouts und Körpermaßen und schreibt sie als Tagesnotizen in deinen Vault. Mehr dazu in der <a href="/privacy">Datenschutzerklärung</a>.</p>
  <form method="POST" action="/whoop/connect">
    ${TOKEN_FIELD}
    <label class="consent">
      <input type="checkbox" name="consent" value="yes" required>
      <span>${escapeHtml(WHOOP_CONSENT_TEXT)}</span>
    </label>
    <button type="submit" class="connect">Bei Whoop anmelden</button>
  </form>`,
  })
}

export const renderConnectedPage = (params: { healthFolder: string }): string => {
  return renderPage({
    title: "Whoop verbunden",
    body: `  <h1>Whoop ist verbunden</h1>
  <p>Der Server lädt jetzt deinen Whoop-Verlauf. Die Tagesnotizen erscheinen in den nächsten Minuten unter „${escapeHtml(params.healthFolder)}/Whoop“, danach aktualisiert der Server sie alle paar Stunden.</p>
  <p>Du kannst dieses Fenster schließen.</p>`,
  })
}

/** The end of a sign-in that did not connect; `reason` says why in words the
 *  owner can act on. */
export const renderConnectFailedPage = (params: { reason: string }): string => {
  return renderPage({
    title: "Whoop nicht verbunden",
    body: `  <h1>Whoop ist nicht verbunden</h1>
  <p>${escapeHtml(params.reason)}</p>
  <p><a href="/whoop/connect">Erneut verbinden</a></p>`,
  })
}

/** The journal import form. Like the connect form it has one button, so
 *  Enter in the token field submits the upload. */
export const renderImportPage = (params: { error?: string | undefined } = {}): string => {
  return renderPage({
    title: "Whoop-Logbuch importieren",
    body: `  <h1>Whoop-Logbuch importieren</h1>
  ${renderErrorBlock(params.error)}
  <p>Die Whoop-Schnittstelle liefert das Logbuch nicht. Fordere deshalb in den Einstellungen der Whoop-App einen Datenexport an und lade die ZIP-Datei aus der Mail hier hoch.</p>
  <p>Der Server übernimmt daraus nur die Ja/Nein-Antworten des Logbuchs, deine Anmerkungen liest er nicht. Die Fragen, die du mit Ja beantwortet hast, stehen danach in deinen Whoop-Tagesnotizen.</p>
  <form method="POST" action="/whoop/import" enctype="multipart/form-data">
    ${TOKEN_FIELD}
    <div class="label">Whoop-Export (ZIP oder CSV)</div>
    <input type="file" class="file-input" name="export" accept=".zip,.csv,.gz" required>
    <button type="submit" class="connect">Logbuch importieren</button>
  </form>`,
  })
}

/** `count` with the noun in its German singular or plural form. */
const formatCount = (count: number, forms: { one: string; other: string }): string => {
  return `${count} ${count === 1 ? forms.one : forms.other}`
}

const describeNoteUpdate = (
  result: Extract<JournalImportResult, { status: "imported" }>,
): string => {
  if (result.changedDays === 0) {
    return "Es gab keine neuen Antworten, die Tagesnotizen bleiben, wie sie sind."
  }
  if (!result.updatesNotes) {
    return "Der Server ist schreibgeschützt: Die KI-Werkzeuge kennen die Antworten jetzt, die Tagesnotizen bleiben unverändert."
  }
  return "Die Whoop-Tagesnotizen zeigen die Antworten nach dem Abgleich, der jetzt läuft, meist in wenigen Minuten."
}

export const renderImportedPage = (
  result: Extract<JournalImportResult, { status: "imported" }>,
): string => {
  const daysText = formatCount(result.days, { one: "Tag", other: "Tagen" })
  const skippedText =
    result.skippedRows > 0
      ? `${formatCount(result.skippedRows, { one: "Zeile", other: "Zeilen" })} konnte er nicht lesen und hat sie übersprungen.`
      : null
  const paragraphs = [
    `Der Server hat die Antworten von ${daysText} übernommen (${result.firstDate} bis ${result.lastDate}), davon ${result.changedDays} neu oder geändert.`,
    skippedText,
    describeNoteUpdate(result),
    "Lade jeden Monat einen neuen Export hoch, damit die Auswertungen aktuell bleiben.",
  ].filter((paragraph) => paragraph !== null)

  return renderPage({
    title: "Logbuch importiert",
    body: `  <h1>Logbuch importiert</h1>
${paragraphs.map((paragraph) => `  <p>${escapeHtml(paragraph)}</p>`).join("\n")}`,
  })
}

export const renderPrivacyPage = (): string => {
  return renderPage({
    title: "Datenschutz",
    body: `  <h1>Datenschutzerklärung</h1>
  <p>Dieser Server gehört einer einzelnen Person und verarbeitet nur ihre eigenen Daten. Andere Nutzer gibt es nicht.</p>
  <h2>Welche Daten</h2>
  <p>Nach ihrer Anmeldung bei Whoop liest der Server ihre Werte zu Erholung, Schlaf, Belastung, Workouts und Körpermaßen über die offizielle Whoop-Schnittstelle.</p>
  <p>Lädt sie den Datenexport der Whoop-App hoch, übernimmt der Server daraus die Ja/Nein-Antworten ihres Whoop-Logbuchs, ohne ihre Anmerkungen.</p>
  <h2>Wo sie liegen</h2>
  <ul>
    <li>Die Rohdaten und die Zugangsschlüssel liegen verschlüsselt (AES-256-GCM) auf dem Server, außerhalb des Vaults.</li>
    <li>Tageszusammenfassungen schreibt der Server als Notizen in den Obsidian-Vault der Eigentümerin oder des Eigentümers.</li>
    <li>Die KI-Assistenten, die sie selbst mit dem Server verbunden hat, dürfen diese Daten in ihrem Auftrag lesen.</li>
  </ul>
  <h2>Weitergabe</h2>
  <p>Die Daten werden nicht verkauft, nicht für Werbung genutzt und an niemanden sonst weitergegeben.</p>
  <h2>Löschen</h2>
  <p>Die Verbindung lässt sich jederzeit in der Whoop-App trennen. Die gespeicherten Daten löscht die Eigentümerin oder der Eigentümer auf dem eigenen Server.</p>
  <h2>English summary</h2>
  <p>This is a single-owner server. It reads the owner's own WHOOP data through WHOOP's official API, and the journal answers from WHOOP data exports the owner uploads, stores them encrypted, writes daily summaries into the owner's notes, and shares them with no one.</p>`,
  })
}
