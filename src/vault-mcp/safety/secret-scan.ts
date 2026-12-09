/** Content screening for knowledge writes:
 *  - secrets (keys, tokens, passwords) are refused outright, since a vault
 *    synced to several devices is the wrong home for them;
 *  - sensitive topics (health, money, legal) are flagged so the plan asks the
 *    user before it is applied. */

type Pattern = Readonly<{ label: string; pattern: RegExp }>

/** Credential shapes with a distinctive prefix or structure. Each matches the
 *  credential itself, not prose about it. */
const SECRET_PATTERNS: readonly Pattern[] = [
  { label: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "OpenAI/Anthropic API key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/ },
  { label: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  {
    label: "JSON web token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  {
    label: "password or secret assignment",
    // `password: hunter2`, `api_key = abc…`, `Passwort: …` — a label followed
    // by a value with no spaces, the shape of a pasted credential.
    pattern:
      /\b(?:password|passwort|passwd|pwd|api[_-]?key|secret|token|zugangsdaten)\s*[:=]\s*\S{6,}/i,
  },
]

/** A case-insensitive pattern matching any of the words as a whole word.
 *  Letter boundaries use Unicode letters, so "Ärztin" and "Vermögen" match
 *  where `\b` would not. A word may end in `\p{L}*` to match any ending. */
const wholeWordsPattern = (words: readonly string[]): RegExp => {
  return new RegExp(`(?<!\\p{L})(?:${words.join("|")})(?!\\p{L})`, "iu")
}

/** Topic words for health, finance and legal matters, German and English. */
const SENSITIVE_TOPIC_PATTERNS: readonly Pattern[] = [
  {
    label: "health",
    pattern: wholeWordsPattern([
      "diagnosen?",
      "diagnosis",
      "krankheit\\p{L}*",
      "erkrankung\\p{L}*",
      "therapie\\p{L}*",
      "therapy",
      "medikament\\p{L}*",
      "medication",
      "arzt",
      "ärztin",
      "doctor",
      "symptom\\p{L}*",
      "psych\\p{L}*",
      "depression\\p{L}*",
      "klinik\\p{L}*",
      "hospital",
    ]),
  },
  {
    label: "finance",
    pattern: wholeWordsPattern([
      "gehalt",
      "salary",
      "schulden",
      "debt",
      "kredit\\p{L}*",
      "loan",
      "kontostand",
      "steuer\\p{L}*",
      "tax(?:es)?",
      "vermögen",
      "einkommen",
      "income",
      "bankkonto",
    ]),
  },
  { label: "bank account (IBAN)", pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}\b/ },
  {
    label: "legal",
    pattern: wholeWordsPattern([
      "anwalt",
      "anwältin",
      "lawyer",
      "attorney",
      "klage",
      "lawsuit",
      "gericht\\p{L}*",
      "court",
      "vertragsstrafe",
      "abmahnung",
      "strafanzeige",
      "polizei",
    ]),
  },
]

const matchingLabels = (text: string, patterns: readonly Pattern[]): string[] => {
  return patterns.filter((entry) => entry.pattern.test(text)).map((entry) => entry.label)
}

/** Labels of the credential shapes found in the text; empty when none. */
export const findSecrets = (text: string): string[] => matchingLabels(text, SECRET_PATTERNS)

/** Labels of the sensitive topics the text touches; empty when none. */
export const findSensitiveTopics = (text: string): string[] =>
  matchingLabels(text, SENSITIVE_TOPIC_PATTERNS)
