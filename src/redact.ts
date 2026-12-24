// Credentials that a project passes to its steps must never reach the journal, the
// workflow artifact, the one-line result, the notify payload or the logs, even when a
// step echoes one by mistake. Everything a step writes passes through this first.

import { isDeepStrictEqual } from "node:util"

export const REDACTED = "[redacted]"

// Shorter values are too likely to match ordinary text such as "true" or a region.
const MINIMUM_LENGTH = 8

export type Secret = {
  readonly name: string
  readonly value: string
  readonly forms: ReadonlyArray<string>
  // Any JSON spelling of the value, which streamed output does not decode.
  readonly spellings: RegExp
  // The longest text the spellings can match: six characters per value character.
  readonly longest: number
  // The parsed value, when the credential is itself a JSON object or array.
  readonly document?: object
}

const shortEscapes: Record<number, string> = { 8: "b", 9: "t", 10: "n", 12: "f", 13: "r" }

// Every character of the value may be written literally, as \uXXXX in any case, or,
// for "/", as \/. Short escapes such as \n are the same as their \uXXXX form.
function jsonSpellings(value: string) {
  const alternatives = [...value].map(character => {
    const code = character.charCodeAt(0)
    const hex = code.toString(16).padStart(4, "0")
    const options = [
      escapeRegExp(JSON.stringify(character).slice(1, -1)),
      "\\\\u" + [...hex].map(digit => `[${digit}${digit.toUpperCase()}]`).join(""),
    ]
    if (shortEscapes[code]) options.push(`\\\\${shortEscapes[code]}`)
    if (character === "/") options.push("\\\\/")
    return `(?:${[...new Set(options)].join("|")})`
  })
  return new RegExp(alternatives.join(""), "g")
}

function escapeRegExp(text: string) {
  return text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")
}

function jsonDocument(value: string) {
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed === "object" && parsed !== null && Object.keys(parsed).length > 0) return parsed
  } catch {
    // Most credentials are not JSON.
  }
  return undefined
}

export function secretsFrom(env: Readonly<Record<string, string | undefined>>, names: Iterable<string>): Secret[] {
  const secrets: Secret[] = []
  for (const name of new Set(names)) {
    const value = env[name]
    if (!value || value.length < MINIMUM_LENGTH) continue
    const bytes = Buffer.from(value)
    const base64 = bytes.toString("base64")
    const urlSafe = bytes.toString("base64url")
    const forms = [
      value, JSON.stringify(value).slice(1, -1),
      new URLSearchParams({ v: value }).toString().slice("v=".length),
      base64, base64.replace(/=+$/, ""), urlSafe, urlSafe.padEnd(base64.length, "="),
    ]
    // Artifact links can put an already encoded value in a query parameter.
    secrets.push({
      name, value, forms: [...new Set(forms.flatMap(form => [form, encodeURIComponent(form)]))],
      spellings: jsonSpellings(value), longest: 6 * value.length, document: jsonDocument(value),
    })
  }
  return secrets
}

// Also recognise a header inside a URL. Only match escapes that can occur
// in the Base64 alphabet, so decoding a malformed diagnostic cannot throw.
const basic = /(Basic(?:[ \t]+|%20|\+))((?:[a-z0-9+/]|%2[bf])+(?:=|%3d){0,2})/gi

export function redactText(text: string, secrets: ReadonlyArray<Secret>) {
  const found: string[] = []
  if (!secrets.length) return { text, found }
  // Basic encodes the username and password together. Encoding the password
  // alone won't match when the username changes the Base64 alignment.
  let clean = text.replace(basic, (match, scheme: string, token: string) => {
    const decoded = Buffer.from(decodeURIComponent(token), "base64").toString("utf8")
    const secret = secrets.find(({ value }) => decoded.includes(value))
    if (!secret) return match
    if (!found.includes(secret.name)) found.push(secret.name)
    return scheme + REDACTED
  })
  // Longer forms first, so a value that contains another is removed whole.
  const forms = secrets.flatMap(secret => secret.forms.map(form => ({ name: secret.name, form })))
    .sort((a, b) => b.form.length - a.form.length)
  for (const { name, form } of forms) {
    if (!clean.includes(form)) continue
    clean = clean.replaceAll(form, REDACTED)
    if (!found.includes(name)) found.push(name)
  }
  for (const secret of secrets) {
    let hit = false
    const replaced = clean.replace(secret.spellings, () => {
      hit = true
      return REDACTED
    })
    if (!hit) continue
    clean = replaced
    if (!found.includes(secret.name)) found.push(secret.name)
  }
  return { text: clean, found }
}

export function redactOutput(output: string, secrets: ReadonlyArray<Secret>) {
  if (secrets.length === 0) return { text: output, found: [] as string[] }
  const trimmed = output.replace(/\r?\n$/, "")
  if (!/[\r\n]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const found: string[] = []
      return { text: JSON.stringify(redactJson(parsed, secrets, found)), found }
    } catch {
      // Fall back to raw text redaction for non-JSON responses.
    }
  }
  return redactText(output, secrets)
}

// A credential made of digits can come back as a JSON number, and one that is a JSON
// document as an object. Neither is a string that redactText would see.
function isSecretValue(value: unknown, secret: Secret) {
  if (typeof value === "number") {
    // Compare as numbers too: a long one is rounded, and may be spelled with an exponent.
    return String(value).includes(secret.value) || (Math.abs(value) >= 1e7 && Number(secret.value) === value)
  }
  return secret.document !== undefined && isDeepStrictEqual(value, secret.document)
}

function redactJson(value: unknown, secrets: ReadonlyArray<Secret>, found: string[]): unknown {
  if (typeof value === "number" || (typeof value === "object" && value !== null)) {
    const secret = secrets.find(candidate => isSecretValue(value, candidate))
    if (secret) {
      if (!found.includes(secret.name)) found.push(secret.name)
      return REDACTED
    }
  }
  if (typeof value === "string") {
    const result = redactText(value, secrets)
    for (const name of result.found) if (!found.includes(name)) found.push(name)
    return result.text
  }
  if (Array.isArray(value)) return value.map(item => redactJson(item, secrets, found))
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      const keyResult = redactText(key, secrets)
      for (const name of keyResult.found) if (!found.includes(name)) found.push(name)
      Object.defineProperty(clean, keyResult.text, {
        value: redactJson(entry, secrets, found),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return clean
  }
  return value
}

// Redacts complete lines and holds back a partial line until it ends, so a value split
// across two writes is still found.
export function lineRedactor(secrets: ReadonlyArray<Secret>, write: (text: string) => void) {
  // On long lines retain at least a full step response (including a Basic
  // username), or a full encoded value if one is larger.
  const keep = Math.max(65_536, ...secrets.flatMap(secret => [secret.longest, ...secret.forms.map(form => form.length)]))
  const multiline = secrets.some(secret => /[\r\n]/.test(secret.value))
  let pending = ""
  return {
    push(chunk: string) {
      if (secrets.length === 0) return write(chunk)
      pending += chunk
      // Wait for the full line, including any Base64 padding in the next chunk.
      // Keep a lookbehind for credentials which themselves span lines.
      const end = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r")) + 1
      if (end && !multiline) {
        write(redactText(pending.slice(0, end), secrets).text)
        pending = pending.slice(end)
      }
      if (pending.length > 65_536 + keep) {
        const clean = redactText(pending, secrets).text
        const cut = Math.max(0, clean.length - keep)
        if (cut) write(clean.slice(0, cut))
        pending = clean.slice(cut)
      }
    },
    flush() {
      if (pending) write(redactText(pending, secrets).text)
      pending = ""
    },
  }
}
