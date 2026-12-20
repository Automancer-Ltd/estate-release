// Credentials that a project passes to its steps must never reach the journal, the
// workflow artifact, the one-line result, the notify payload or the logs, even when a
// step echoes one by mistake. Everything a step writes passes through this first.

export const REDACTED = "[redacted]"

// Shorter values are too likely to match ordinary text such as "true" or a region.
const MINIMUM_LENGTH = 8

export type Secret = { readonly name: string; readonly forms: ReadonlyArray<string> }

export function secretsFrom(env: Readonly<Record<string, string | undefined>>, names: Iterable<string>): Secret[] {
  const secrets: Secret[] = []
  for (const name of new Set(names)) {
    const value = env[name]
    if (!value || value.length < MINIMUM_LENGTH) continue
    // The forms a value takes inside a URL or a JSON string.
    const forms = new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])
    secrets.push({ name, forms: [...forms] })
  }
  return secrets
}

export function redactText(text: string, secrets: ReadonlyArray<Secret>) {
  const found: string[] = []
  let clean = text
  // Longer forms first, so a value that contains another is removed whole.
  const forms = secrets.flatMap(secret => secret.forms.map(form => ({ name: secret.name, form })))
    .sort((a, b) => b.form.length - a.form.length)
  for (const { name, form } of forms) {
    if (!clean.includes(form)) continue
    clean = clean.replaceAll(form, REDACTED)
    if (!found.includes(name)) found.push(name)
  }
  return { text: clean, found }
}

// Redacts complete lines and holds back a partial line until it ends, so a value split
// across two writes is still found.
export function lineRedactor(secrets: ReadonlyArray<Secret>, write: (text: string) => void) {
  const longest = Math.max(0, ...secrets.flatMap(secret => secret.forms.map(form => form.length)))
  let pending = ""
  return {
    push(chunk: string) {
      if (secrets.length === 0) return write(chunk)
      // Complete values are replaced at once, so the kept tail holds at most part of one.
      const text = redactText(pending + chunk, secrets).text
      let cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1
      // A long line with no break is written in parts, keeping back enough to catch a split value.
      if (cut === 0 && text.length > 65_536) cut = text.length - longest
      if (cut > 0) write(text.slice(0, cut))
      pending = text.slice(Math.max(cut, 0))
    },
    flush() {
      if (pending) write(redactText(pending, secrets).text)
      pending = ""
    },
  }
}
