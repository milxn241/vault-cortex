import { describe, expect, it } from "vitest"
import { renderConnectedPage, renderConnectFailedPage, renderConnectPage } from "../whoop-pages.js"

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
