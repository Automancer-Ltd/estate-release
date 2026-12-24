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
  // The value as a number, when the credential is itself written as one.
  readonly numberValue?: number
  // Texts taken from inside the value that are hidden wherever they appear alone: the
  // string values of a JSON document, and the lines of any multi-line value.
  readonly needles: ReadonlyArray<string>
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
    if (typeof parsed === "object" && parsed !== null && Object.keys(parsed).length > 0) return parsed as object
  } catch {
    // Most credentials are not JSON.
  }
  return undefined
}

function numericMeaning(value: string): number | undefined {
  const trimmed = value.trim()
  if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) return Number(trimmed)
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

// The lines of a value worth hiding on their own: long enough not to be ordinary words,
// and never the "-----BEGIN ...-----" frame of a PEM block, which anyone may print.
function significantLines(text: string): string[] {
  const lines: string[] = []
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (line.length < MINIMUM_LENGTH) continue
    if (/^-----.*-----$/.test(line)) continue
    if (!lines.includes(line)) lines.push(line)
  }
  return lines
}

function stringValues(document: unknown): string[] {
  const values: string[] = []
  const visit = (entry: unknown): void => {
    if (typeof entry === "string") values.push(entry)
    else if (Array.isArray(entry)) entry.forEach(visit)
    else if (entry !== null && typeof entry === "object") Object.values(entry).forEach(visit)
  }
  visit(document)
  return values
}

// What must be hidden wherever it appears alone: each string inside a listed JSON
// document, each line of such a string or of the value itself, and the value without
// a trailing line break. A private key is printed over several lines, indented, with
// Windows breaks or with its breaks written out; every one of those spellings carries
// at least one of these texts.
function needleTexts(value: string, document: object | undefined): string[] {
  const needles = new Set<string>()
  const add = (text: string) => {
    if (text.length >= MINIMUM_LENGTH && !/^-----.*-----$/.test(text.trim())) needles.add(text)
  }
  const trimmed = value.trim()
  if (trimmed !== value) add(trimmed)
  for (const line of significantLines(value)) add(line)
  if (document) {
    for (const inner of stringValues(document)) {
      add(inner)
      add(inner.trim())
      for (const line of significantLines(inner)) add(line)
    }
  }
  return [...needles].sort((a, b) => b.length - a.length)
}

// The middle windows of the value encoded as Base64 at each byte offset (a
// value inside "user:value" lands at one of three alignments), in both
// alphabets, with padding dropped, plus the whole encoding at each alignment.
// A window is long enough (eight characters, six bytes) not to be ordinary
// text. The whole encoding joins the forms, so a whole match goes first.
const WINDOW = 8
function base64Pieces(text: string): string[] {
  const pieces = new Set<string>()
  for (const pad of ["", "a", "ab"]) {
    for (const encoded of [Buffer.from(pad + text).toString("base64"), Buffer.from(pad + text).toString("base64url")]) {
      const plain = encoded.replace(/=+$/, "")
      // The first group carries the pad bytes; a window starting in it may
      // still carry value bytes, so every window from the start is kept.
      for (let at = 0; at + WINDOW <= plain.length; at++) pieces.add(plain.slice(at, at + WINDOW))
      if (pad === "") pieces.add(plain)
    }
  }
  return [...pieces].sort((a, b) => b.length - a.length)
}

export function secretsFrom(env: Readonly<Record<string, string | undefined>>, names: Iterable<string>): Secret[] {
  const secrets: Secret[] = []
  for (const name of new Set(names)) {
    const value = env[name]
    if (!value || value.length < MINIMUM_LENGTH) continue
    const bytes = Buffer.from(value)
    const base64 = bytes.toString("base64")
    const urlSafe = bytes.toString("base64url")
    const spellings = [
      value, JSON.stringify(value).slice(1, -1),
      new URLSearchParams({ v: value }).toString().slice("v=".length),
      encodeURIComponent(value),
    ]
    const forms = [
      ...spellings,
      base64, base64.replace(/=+$/, ""), urlSafe, urlSafe.padEnd(base64.length, "="),
      // The value escaped first (JSON, URL forms), then Base64: alone it is a
      // whole encoding; inside "user:value" only its middle blocks stay put.
      ...spellings.flatMap(spelling => base64Pieces(spelling)),
    ]
    const document = jsonDocument(value)
    // Artifact links can put an already encoded value in a query parameter.
    secrets.push({
      name, value, forms: [...new Set(forms.flatMap(form => [form, encodeURIComponent(form)]))],
      spellings: jsonSpellings(value), longest: 6 * value.length, document,
      numberValue: numericMeaning(value), needles: needleTexts(value, document),
    })
  }
  return secrets
}

// Also recognise a header inside a URL. Only match escapes that can occur
// in the Base64 alphabet, so decoding a malformed diagnostic cannot throw.
const basic = /(Basic(?:[ \t]+|%20|\+))((?:[a-z0-9+/]|%2[bf])+(?:=|%3d){0,2})/gi
// Whatever follows "Authorization:" is a credential by shape, listed or not:
// curl -v prints the whole line. The value runs to the end of the line, or to
// a quote, comma or bracket in a JSON rendering. A value that is only
// "[redacted]" or empty is left as it is.
const authorization = /(Authorization(?::|\\u003a|%3a)(?:[ \t]|%20|\\t|\\u0020|\\u0009)*)(?![ \t]*(?:Bearer |Basic |Digest |Negotiate |NTLM |Token |ApiKey )?\[redacted\])(?:[^\r\n"',\\{}[\]]+)/i
// A JSON key: "Authorization": "Bearer ..." — the value is the next string.
const authorizationKey = /("Authorization"\s*:\s*")([^"]*)(")/i

type Span = { start: number; end: number; name: string }

function applySpans(text: string, spans: Span[], found: string[]): string {
  if (!spans.length) return text
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  let clean = ""
  let done = 0
  for (const span of spans) {
    if (span.start >= done) {
      clean += text.slice(done, span.start) + REDACTED
      done = span.end
    } else if (span.end > done) {
      done = span.end
    }
    if (!found.includes(span.name)) found.push(span.name)
  }
  return clean + text.slice(done)
}

// --- A listed JSON document, recognised by what it means -------------------------
// The same document may come back with its members in another order, laid out over
// several lines, its strings escaped any way a JSON writer escapes them and its
// numbers rounded. Comparing the parsed meaning, member by member, finds it anyway.

type Along = { kind: "to"; end: number } | { kind: "cut" } | { kind: "other" }
const other: Along = { kind: "other" }
const cut: Along = { kind: "cut" }

const isBlank = (character: string) => character === " " || character === "\t" || character === "\n" || character === "\r"
function pastBlanks(text: string, from: number) {
  let i = from
  while (i < text.length && isBlank(text[i]!)) i++
  return i
}

function wordAlong(text: string, from: number, want: string): Along {
  for (let n = 0; n < want.length; n++) {
    if (from + n >= text.length) return cut
    if (text[from + n] !== want[n]) return other
  }
  return { kind: "to", end: from + want.length }
}

const isNumericChar = (character: string) =>
  (character >= "0" && character <= "9") || character === "-" || character === "+" || character === "." || character === "e" || character === "E"

// The string at `from` and where it ends, or whether the text ends inside it.
function stringAlong(text: string, from: number): { value: string; end: number } | Along {
  if (from >= text.length) return cut
  if (text[from] !== "\"") return other
  let i = from + 1
  while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1
  if (i >= text.length) return cut
  try {
    const value: unknown = JSON.parse(text.slice(from, i + 1))
    return typeof value === "string" ? { value, end: i + 1 } : other
  } catch {
    return other
  }
}

export function along(text: string, from: number, want: unknown): Along {
  const i = pastBlanks(text, from)
  if (i >= text.length) return cut
  if (want === null) return wordAlong(text, i, "null")
  if (typeof want === "boolean") return wordAlong(text, i, want ? "true" : "false")
  if (typeof want === "number") {
    let end = i
    while (end < text.length && isNumericChar(text[end]!)) end++
    if (end === text.length) return cut
    return Number(text.slice(i, end)) === want ? { kind: "to", end } : other
  }
  if (typeof want === "string") {
    const got = stringAlong(text, i)
    if ("kind" in got) return got
    return got.value === want ? { kind: "to", end: got.end } : other
  }
  if (Array.isArray(want)) {
    if (text[i] !== "[") return other
    let at = i + 1
    for (let n = 0; n < want.length; n++) {
      if (n > 0) {
        at = pastBlanks(text, at)
        if (at >= text.length) return cut
        if (text[at] !== ",") return other
        at++
      }
      const step = along(text, at, want[n])
      if (step.kind !== "to") return step
      at = step.end
    }
    const closing = pastBlanks(text, at)
    if (closing >= text.length) return cut
    return text[closing] === "]" ? { kind: "to", end: closing + 1 } : other
  }
  if (typeof want === "object") {
    if (text[i] !== "{") return other
    const members = want as Record<string, unknown>
    const seen = new Set<string>()
    let at = i + 1
    for (;;) {
      at = pastBlanks(text, at)
      if (at >= text.length) return cut
      if (text[at] === "}") break
      if (seen.size > 0) {
        if (text[at] !== ",") return other
        at = pastBlanks(text, at + 1)
        if (at >= text.length) return cut
      }
      const key = stringAlong(text, at)
      if ("kind" in key) return key
      if (seen.has(key.value) || !Object.prototype.hasOwnProperty.call(members, key.value)) return other
      at = pastBlanks(text, key.end)
      if (at >= text.length) return cut
      if (text[at] !== ":") return other
      const step = along(text, at + 1, members[key.value])
      if (step.kind !== "to") return step
      at = step.end
      seen.add(key.value)
    }
    return seen.size === Object.keys(members).length ? { kind: "to", end: at + 1 } : other
  }
  return other
}

// Where a listed document appears in `text`, in whatever layout.
function documentSpans(text: string, secrets: ReadonlyArray<Secret>): Span[] {
  const spans: Span[] = []
  for (const secret of secrets) {
    if (!secret.document) continue
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "{" && text[i] !== "[") continue
      const step = along(text, i, secret.document)
      if (step.kind === "to") spans.push({ start: pastBlanks(text, i), end: step.end, name: secret.name })
    }
  }
  return spans
}

// --- A listed number, recognised by what it means --------------------------------
// A long number may be rounded by whatever read it, or written with an exponent,
// in plain text on stderr as well as in a JSON reply.

function expandExponent(spelled: string): string | undefined {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(spelled)
  if (!match) return undefined
  const [, sign, whole, fraction = "", exponentText] = match
  const digits = (whole ?? "") + fraction
  const exponent = Number(exponentText)
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 400) return undefined
  const point = (whole?.length ?? 0) + exponent
  let out = digits
  if (point < 0) out = "0".repeat(-point) + digits
  else if (point > digits.length) out = digits + "0".repeat(point - digits.length)
  else if (point > 0) out = `${digits.slice(0, point)}.${digits.slice(point)}`
  return sign === "-" ? `-${out}` : out
}

function numberSpans(text: string, secrets: ReadonlyArray<Secret>): Span[] {
  const spans: Span[] = []
  const numeric = secrets.filter(secret => secret.numberValue !== undefined)
  if (!numeric.length) return spans
  let i = 0
  while (i < text.length) {
    if (!isNumericChar(text[i]!)) { i++; continue }
    let from = i
    while (i < text.length && isNumericChar(text[i]!)) i++
    let to = i
    while (from < to && !(text[from]! >= "0" && text[from]! <= "9")) from++
    while (to > from && !(text[to - 1]! >= "0" && text[to - 1]! <= "9")) to--
    if (from >= to) continue
    const spelled = text.slice(from, to)
    if (spelled.length < MINIMUM_LENGTH && !/[eE]/.test(spelled)) continue
    for (const secret of numeric) {
      const listed = secret.value.trim()
      const expanded = expandExponent(spelled)
      const hit = spelled.includes(listed)
        || (Math.abs(secret.numberValue!) >= 1e7 && Number(spelled) === secret.numberValue)
        || (expanded?.includes(listed) ?? false)
      if (hit) spans.push({ start: from, end: to, name: secret.name })
    }
  }
  return spans
}

// The text a Basic token stands for, with every spelling of the value removed:
// the value itself, escaped before encoding, and at every byte offset.
function decodedContains(text: string, secrets: ReadonlyArray<Secret>): string | undefined {
  const variants = secrets.flatMap(secret => [
    secret.value, secret.value.trim(),
    JSON.stringify(secret.value).slice(1, -1),
    new URLSearchParams({ v: secret.value }).toString().slice("v=".length),
    encodeURIComponent(secret.value),
  ])
  const hit = variants.find(variant => variant && text.includes(variant))
  if (!hit) return undefined
  return secrets.find(secret =>
    [secret.value, secret.value.trim(), JSON.stringify(secret.value).slice(1, -1),
      new URLSearchParams({ v: secret.value }).toString().slice("v=".length),
      encodeURIComponent(secret.value)].includes(hit),
  )?.name
}

// Hide whatever follows "Authorization:". The scheme survives ("Basic ", a
// leading space, an escaped colon), the credential becomes [redacted].
function hideAuthorization(text: string): { text: string; hidden: boolean } {
  let hidden = false
  let clean = text.replace(authorization, (match, scheme: string) => {
    hidden = true
    return scheme + REDACTED
  })
  clean = clean.replace(authorizationKey, (match, before: string, _value: string, after: string) => {
    hidden = true
    return before + REDACTED + after
  })
  return { text: clean, hidden }
}

export function redactText(text: string, secrets: ReadonlyArray<Secret>) {
  const found: string[] = []
  if (!secrets.length) return { text, found }
  // Basic encodes the username and password together. Encoding the password
  // alone won't match when the username changes the Base64 alignment.
  let clean = text.replace(basic, (match, scheme: string, token: string) => {
    let decoded = ""
    try { decoded = Buffer.from(decodeURIComponent(token), "base64").toString("utf8") } catch { return match }
    const name = decodedContains(decoded, secrets)
    if (!name) return match
    if (!found.includes(name)) found.push(name)
    return scheme + REDACTED
  })
  // Every Authorization header, listed credential or not.
  const { text: authorised, hidden } = hideAuthorization(clean)
  clean = authorised
  if (hidden) for (const secret of secrets) if (!found.includes(secret.name)) found.push(secret.name)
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
  // A listed JSON document in any layout: members in another order, over several
  // lines, its strings and numbers spelled by another writer.
  clean = applySpans(clean, documentSpans(clean, secrets), found)
  // The string values of such a document, and the lines of a multi-line value, wherever
  // they appear alone and however the breaks around them are written: indented, with
  // Windows breaks, written out as \n, or with the last break missing.
  const needles = secrets.flatMap(secret => secret.needles.flatMap(needle => {
    const escaped = JSON.stringify(needle).slice(1, -1)
    return [
      { name: secret.name, form: needle },
      ...(escaped !== needle ? [{ name: secret.name, form: escaped }] : []),
      { name: secret.name, form: encodeURIComponent(needle) },
    ]
  })).sort((a, b) => b.form.length - a.form.length)
  for (const { name, form } of needles) {
    if (!form || !clean.includes(form)) continue
    clean = clean.replaceAll(form, REDACTED)
    if (!found.includes(name)) found.push(name)
  }
  // A listed number in plain text, rounded or with an exponent.
  clean = applySpans(clean, numberSpans(clean, secrets), found)
  return { text: clean, found }
}

export function redactOutput(output: string, secrets: ReadonlyArray<Secret>) {
  if (secrets.length === 0) return { text: output, found: [] as string[] }
  const trimmed = output.replace(/\r?\n$/, "")
  // The reply may be laid out over several lines ("jq ." prints a key file that
  // way); it is read as JSON whatever the layout, then written back on one line.
  try {
    const parsed: unknown = JSON.parse(trimmed)
    const found: string[] = []
    return { text: JSON.stringify(redactJson(parsed, secrets, found)), found }
  } catch {
    // Fall back to raw text redaction for non-JSON responses.
  }
  return redactText(output, secrets)
}

// A credential made of digits can come back as a JSON number, and one that is a JSON
// document as an object. Neither is a string that redactText would see.
function isSecretValue(value: unknown, secret: Secret) {
  if (typeof value === "number") {
    // Compare as numbers too: a long one is rounded, and may be spelled with an exponent.
    return String(value).includes(secret.value) || (Math.abs(value) >= 1e7 && secret.numberValue === value)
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
      // Whatever an Authorization member carries is a credential by shape.
      const hidden = /^authorization$/i.test(key)
      if (hidden && typeof entry === "string" && entry !== REDACTED) {
        for (const secret of secrets) if (!found.includes(secret.name)) found.push(secret.name)
      }
      Object.defineProperty(clean, keyResult.text, {
        value: hidden && typeof entry === "string" && entry !== REDACTED
          ? REDACTED : redactJson(entry, secrets, found),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return clean
  }
  return value
}

// The end of the last whole line in `text`, up to `end`, before anything that may
// still become a listed document. A document printed over several lines is held from
// the line it begins on until it is whole, so no line of it reaches the log; a
// document that turns out to be somebody else's is let go at once.
function beforeDocuments(text: string, end: number, secrets: ReadonlyArray<Secret>): number {
  const documented = secrets.filter(secret => secret.document)
  if (!documented.length || !end) return end
  for (let i = 0; i < end; i++) {
    if (text[i] !== "{" && text[i] !== "[") continue
    for (const secret of documented) {
      const step = along(text, i, secret.document)
      const open = step.kind === "cut" || (step.kind === "to" && step.end > end)
      if (!open) continue
      const lineStart = Math.max(text.lastIndexOf("\n", i - 1), text.lastIndexOf("\r", i - 1)) + 1
      return lineStart
    }
  }
  return end
}

// Redacts complete lines and holds back a partial line until it ends, so a value split
// across two writes is still found.
export function lineRedactor(secrets: ReadonlyArray<Secret>, write: (text: string) => void) {
  // On long lines retain at least a full step response (including a Basic
  // username), or a full encoded value if one is larger.
  const keep = Math.max(65_536, ...secrets.flatMap(secret => [
    secret.longest,
    ...secret.forms.map(form => form.length),
    ...secret.needles.map(needle => needle.length),
  ]))
  const multiline = secrets.some(secret => /[\r\n]/.test(secret.value))
  let pending = ""
  return {
    push(chunk: string) {
      if (secrets.length === 0) return write(chunk)
      pending += chunk
      // Wait for the full line, including any Base64 padding in the next chunk.
      // Keep a lookbehind for credentials which themselves span lines, and hold
      // back anything from the line a listed document begins on until it is whole.
      let end = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r")) + 1
      if (multiline) end = 0
      end = beforeDocuments(pending, end, secrets)
      if (end) {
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
