// Watches one `do` after the release that started it has died.
//
// The watcher runs in its own session. It holds the call's lock, starts the step, keeps the reply
// and ends what a step that did not answer left running. A later resume or rollback asks it first:
//
// - the step has died but a worker it started is still there: the call is running, so nothing writes;
// - the step answered and only a helper it was allowed to leave holds the lock: the lock is busy,
//   the write is not, and the saved reply stands;
// - the watcher has ended and nothing it started remains: the call has ended.
//
// Past the call's own time limit the way out is to end whatever is still holding it.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import type { WritingStep } from "./contract.ts"
import { lineRedactor, redactText, secretsFrom } from "./redact.ts"

const missing = Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))
const addressInUse = Schema.is(Schema.Struct({ code: Schema.Literal("EADDRINUSE") }))

// Every process a `do` starts carries this, however far it wanders from the step.
export const CALL_MARK = "ESTATE_RELEASE_CALL"

const Reply = Schema.Struct({
  code: Schema.NullOr(Schema.Int),
  output: Schema.String,
  // Nothing the step started can still be writing. A step that answered may leave its helpers.
  certain: Schema.Boolean,
})
export type Reply = typeof Reply.Type

const Note = Schema.Struct({
  // The release process that asked for the write. A helper it leaves behind is not this call.
  owner: Schema.Int,
  // This watcher, or 0 once it has saved how the step ended.
  watcher: Schema.Int,
  until: Schema.Int,
  reply: Schema.optional(Reply),
})
type Note = typeof Note.Type

export type CallFate =
  | { kind: "clear"; until?: number; reply?: Reply }
  | { kind: "running"; until?: number }
  // The step answered. Only a helper it was allowed to leave still holds the call's lock.
  | { kind: "helper"; until?: number; reply: Reply }

export type WatchedCall = {
  journal: string
  release: string
  step: WritingStep
  count: number
  command: string
  input: string
  limitMs: number
  cwd: string
  env: NodeJS.ProcessEnv
  secretNames: readonly string[]
}

function callName(call: { release: string; step: WritingStep; count: number }) {
  return `${call.release}.${call.step}.${call.count}`
}

export function notePath(journal: string, name: string) {
  return join(journal, `.${name}.call`)
}

// The newest call of a step, from its note. A killed release may not have recorded the write,
// and the note is the only trace of the worker it left running.
export async function latestCall(journal: string, release: string, step: WritingStep) {
  const prefix = `.${release}.${step}.`
  const names = await readdir(journal).catch(() => [] as string[])
  const counts = names
    .filter(name => name.startsWith(prefix) && name.endsWith(".call"))
    .map(name => Number(name.slice(prefix.length, -".call".length)))
    .filter(count => Number.isInteger(count))
  return counts.length > 0 ? Math.max(...counts) : undefined
}

function socketAddress(key: string) {
  return "\0estate-release-" + createHash("sha256").update(key).digest("hex")
}

async function holdAddress(address: string): Promise<Server | undefined> {
  const server = createServer(socket => socket.destroy())
  try {
    await new Promise<void>((resolveReady, reject) => {
      server.once("error", reject)
      server.listen(address, resolveReady)
    })
    return server
  } catch (error) {
    server.close()
    if (addressInUse(error)) return undefined
    throw error
  }
}

function closeServer(server: Server) {
  return new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()))
}

// Orphans of this process's children come back here, so a worker cannot slip away by leaving its group.
function adoptOrphans() {
  if (process.platform !== "linux") return
  const PR_SET_CHILD_SUBREAPER = 36
  try {
    process.binding("syscalls").prctl?.(PR_SET_CHILD_SUBREAPER, 1)
  } catch {
    // Without it the watcher still sees the mark. It just cannot collect the orphans itself.
  }
}

type Binding = { prctl?: (option: number, arg: number) => number }

declare global {
  // Node's private binding. Used only to become a child subreaper.
  namespace NodeJS {
    interface Process {
      binding(id: "syscalls"): Binding
    }
  }
}

function processIds() {
  const ids: number[] = []
  for (const name of readdirSync("/proc")) {
    const pid = Number(name)
    if (Number.isInteger(pid) && pid > 0) ids.push(pid)
  }
  return ids
}

function markValue(pid: number) {
  try {
    const environment = readFileSync(`/proc/${pid}/environ`).toString("latin1").split("\0")
    const entry = environment.find(item => item.startsWith(`${CALL_MARK}=`))
    return entry?.slice(CALL_MARK.length + 1)
  } catch {
    return undefined
  }
}

function marked(pid: number, value: string) {
  return markValue(pid) === value
}

// A worker still writing for this step, found by the mark it carries. The note may not have reached
// disk when the release was killed.
export function liveCall(release: string, step: WritingStep) {
  const prefix = `${release}.${step}.`
  for (const pid of processIds()) {
    const value = markValue(pid)
    if (!value?.startsWith(prefix)) continue
    const count = Number(value.slice(prefix.length))
    if (Number.isInteger(count)) return count
  }
  return undefined
}

// Parent from /proc, read past the process name. A zombie still has a parent, so it still counts.
function parentOf(pid: number) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "latin1")
    const parent = Number(text.slice(text.lastIndexOf(")") + 1).trim().split(" ")[1])
    return Number.isInteger(parent) ? parent : undefined
  } catch {
    return undefined
  }
}

function alive(pid: number) {
  return parentOf(pid) !== undefined
}

// Children of `root`, and theirs. A worker that dropped the mark is still one of them.
function descendantsOf(root: number) {
  const parents = new Map<number, number>()
  for (const pid of processIds()) {
    const parent = parentOf(pid)
    if (parent !== undefined) parents.set(pid, parent)
  }
  const family = [root]
  for (let at = 0; at < family.length; at++) {
    for (const [pid, parent] of parents) {
      if (parent === family[at] && !family.includes(pid)) family.push(pid)
    }
  }
  return family.slice(1)
}

// What the step started and has not ended: its mark, or a child of the watcher that holds it.
function survivors(value: string, watcher: number | undefined) {
  const found = processIds().filter(pid => pid !== process.pid && pid !== watcher && marked(pid, value))
  const children = watcher !== undefined && watcher !== process.pid ? descendantsOf(watcher) : []
  return [...new Set([...found, ...children])]
}

function signal(pid: number) {
  try { process.kill(pid, "SIGKILL") } catch { /* already gone */ }
}

// Ends everything this call left behind. False when something is still there after about two seconds.
async function sweep(value: string, watcher: number | undefined) {
  for (let round = 0; round < 100; round++) {
    const left = survivors(value, watcher)
    const watcherAlive = watcher !== undefined && watcher !== process.pid && alive(watcher)
    if (left.length === 0 && !watcherAlive) return true
    for (const pid of left) signal(pid)
    if (watcherAlive && watcher !== undefined) signal(watcher)
    await delay(20)
  }
  return false
}

async function saveNote(path: string, note: Note) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(note), { mode: 0o600 })
  await rename(temp, path)
}

async function readNote(path: string): Promise<Note | undefined> {
  try {
    return Schema.decodeUnknownSync(Schema.fromJsonString(Note))(await readFile(path, "utf8"))
  } catch {
    return undefined
  }
}

// Holds the call's lock, runs the step, saves what it said and ends what a failed step left running.
export async function keepWatch(call: WatchedCall) {
  adoptOrphans()
  const name = callName(call)
  const server = await holdAddress(socketAddress(`${call.journal}/call/${name}`))
  if (!server) return
  const path = notePath(call.journal, name)
  const until = Date.now() + call.limitMs
  const owner = process.ppid ?? 0
  try {
    await saveNote(path, { owner, watcher: process.pid, until })
    const secrets = secretsFrom(call.env, call.secretNames)
    const stderr = lineRedactor(secrets, text => { process.stderr.write(text) })
    const child = spawn(resolve(call.cwd, call.command), ["do"], {
      cwd: call.cwd,
      env: { ...call.env, [CALL_MARK]: name, ESTATE_RELEASE_OWNER: String(process.ppid ?? process.pid) },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const output = await new Promise<{ text: string; code: number | null }>(resolveOutput => {
      let text = ""
      const stop = () => { if (child.pid) signal(child.pid) }
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        text += chunk
        if (Buffer.byteLength(text) > 65_536) stop()
      })
      child.stderr.on("data", (chunk: string) => { stderr.push(chunk) })
      child.once("close", code => { stderr.flush(); resolveOutput({ text: redactText(text, secrets).text, code }) })
      child.once("error", () => { stderr.flush(); resolveOutput({ text: redactText(text, secrets).text, code: null }) })
      child.stdin.on("error", () => undefined)
      child.stdin.end(call.input)
    })
    const line = output.text.replace(/\r?\n$/, "")
    const answered = output.code === 0 && !/[\r\n]/.test(line)
    // A step that answered may leave helpers. One that was killed may still have a worker writing,
    // and ending it here would hide it from the release that resumes.
    const certain = answered || survivors(name, process.pid).length === 0
    await saveNote(path, {
      owner, watcher: 0, until,
      reply: { code: output.code, output: output.text, certain },
    })
  } finally {
    await closeServer(server)
  }
}

// What a later release can know about a call this machine started. The lock is held while the
// watcher runs; once it has saved the reply, a helper still holding the lock is not the write.
export async function callState(
  journal: string, release: string, step: WritingStep, count: number,
): Promise<CallFate> {
  const name = callName({ release, step, count })
  const note = await readNote(notePath(journal, name))
  if (!note) return { kind: "clear" }
  if (note.reply && note.watcher === 0) {
    // The step answered. A helper it left holding the lock is not the write.
    if (note.reply.certain) {
      const server = await holdAddress(socketAddress(`${journal}/call/${name}`))
      if (!server) return { kind: "helper", until: note.until, reply: note.reply }
      await closeServer(server)
      return { kind: "clear", until: note.until, reply: note.reply }
    }
    // The step was killed. While something it started is still here, the write has not ended.
    if (survivors(name, undefined).length > 0) return { kind: "running", until: note.until }
    return { kind: "clear", until: note.until, reply: note.reply }
  }
  const watcher = note.watcher !== 0 ? note.watcher : undefined
  if ((watcher !== undefined && alive(watcher)) || survivors(name, watcher).length > 0) {
    return { kind: "running", until: note.until }
  }
  return { kind: "clear", until: note.until, reply: note.reply }
}

// The way out, past the call's own time limit: end the watcher and whatever it still holds.
export async function endCall(journal: string, release: string, step: WritingStep, count: number) {
  const name = callName({ release, step, count })
  const note = await readNote(notePath(journal, name))
  const watcher = note && note.watcher !== 0 ? note.watcher : undefined
  const ended = await sweep(name, watcher)
  if (ended) await saveNote(notePath(journal, name), { owner: note?.owner ?? 0, watcher: 0, until: note?.until ?? Date.now() })
  return ended
}

const Order = Schema.Struct({
  journal: Schema.NonEmptyString,
  release: Schema.NonEmptyString,
  step: Schema.Literals(["migrate", "upload", "rollback"]),
  count: Schema.Int,
  command: Schema.NonEmptyString,
  input: Schema.String,
  limitMs: Schema.Int,
  cwd: Schema.NonEmptyString,
  secretNames: Schema.Array(Schema.String),
})

// Starts the watcher in its own session and returns once it holds the call, so the release dying
// cannot take the watch, or the step's reply, with it.
export function startWatcher(call: WatchedCall) {
  const entry = process.argv[1] ?? fileURLToPath(import.meta.url)
  const child = spawn(process.execPath, [entry, "--keep"], {
    cwd: call.cwd,
    env: { ...call.env, ESTATE_RELEASE_KEEP: "1" },
    stdio: ["pipe", "ignore", "pipe"],
  })
  let errors = ""
  let started = false
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    if (started) process.stderr.write(chunk)
    else errors += chunk
  })
  child.stdin.end(JSON.stringify({ ...call, env: undefined }))
  const path = notePath(call.journal, callName(call))
  const deadline = Date.now() + 5000
  return (async () => {
    while (Date.now() < deadline) {
      try {
        if ((await stat(path)).isFile()) {
          started = true
          if (errors) process.stderr.write(errors)
          return
        }
      } catch (error) {
        if (!missing(error)) throw error
      }
      if (child.exitCode !== null) break
      await delay(20)
    }
    throw Error(`The write watcher did not start${errors ? `: ${errors.slice(0, 500)}` : ""}`)
  })().finally(() => { child.unref() })
}

function readStdin() {
  return new Promise<string>((resolveInput, reject) => {
    let text = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk: string) => { text += chunk })
    process.stdin.once("end", () => { resolveInput(text) })
    process.stdin.once("error", reject)
  })
}

export async function keepFromStdin() {
  const order = Schema.decodeUnknownSync(Schema.fromJsonString(Order))(await readStdin())
  const env = { ...process.env }
  delete env.ESTATE_RELEASE_KEEP
  await keepWatch({ ...order, env })
}
