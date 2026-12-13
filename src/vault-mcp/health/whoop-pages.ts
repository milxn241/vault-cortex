/** The pages of the WHOOP sign-in, in German like the vault they serve:
 *  - the connect form, where the owner proves the server token and gives the
 *    permission WHOOP's API terms require before data is kept;
 *  - the pages the sign-in ends on;
 *  - the privacy page WHOOP's app registration links to. */

import { escapeHtml } from "../../utils/escape-html.js"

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

/** The connect form. It has one button, so Enter in the token field submits
 *  the sign-in and never anything else. */
export const renderConnectPage = (params: { error?: string | undefined } = {}): string => {
  const errorBlock = params.error ? `<div class="error">${escapeHtml(params.error)}</div>` : ""

  return renderPage({
    title: "Whoop verbinden",
    body: `  <h1>Whoop verbinden</h1>
  ${errorBlock}
  <p>Nach der Anmeldung bei Whoop holt dieser Server deine Werte zu Erholung, Schlaf, Belastung, Workouts und Körpermaßen und schreibt sie als Tagesnotizen in deinen Vault. Mehr dazu in der <a href="/privacy">Datenschutzerklärung</a>.</p>
  <form method="POST" action="/whoop/connect">
    <div class="label">Server-Token</div>
    <div class="token-input">
      <input type="password" id="token" name="token" placeholder="MCP_AUTH_TOKEN" required autocomplete="off">
      <button type="button" class="reveal" aria-label="Token zeigen oder verbergen" onclick="var tokenInput=document.getElementById('token');var hidden=tokenInput.type==='password';tokenInput.type=hidden?'text':'password';this.textContent=hidden?'Verbergen':'Zeigen'">Zeigen</button>
    </div>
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

export const renderPrivacyPage = (): string => {
  return renderPage({
    title: "Datenschutz",
    body: `  <h1>Datenschutzerklärung</h1>
  <p>Dieser Server gehört einer einzelnen Person und verarbeitet nur ihre eigenen Daten. Andere Nutzer gibt es nicht.</p>
  <h2>Welche Daten</h2>
  <p>Nach ihrer Anmeldung bei Whoop liest der Server ihre Werte zu Erholung, Schlaf, Belastung, Workouts und Körpermaßen über die offizielle Whoop-Schnittstelle.</p>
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
  <p>This is a single-owner server. It reads the owner's own WHOOP data through WHOOP's official API, stores it encrypted, writes daily summaries into the owner's notes, and shares it with no one.</p>`,
  })
}
