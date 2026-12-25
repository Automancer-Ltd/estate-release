// A write owns one marker in the local journal. Reserve it before spawning, while
// the CLI still holds the route lock. Only the supervisor may remove it, after
// wait() has proved there are no more children, including reparented workers.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { Schema } from "effect"
import type { WritingStep } from "./contract.ts"

const missing = Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))

export function marker(journal: string, id: string) {
  return join(journal, `.${id}.writing`)
}

export async function waitForWrite(path: string, deadline: number) {
  const until = Math.min(deadline, performance.now() + 5000)
  for (;;) {
    try {
      const data = await readFile(path, "utf8")
      // A successful step can leave a helper. Allow readback, never another
      // write, while it is alive. Unknown or stale markers need intervention.
      if (data.endsWith(" answered")) return "answered"
      if (performance.now() >= until) return "uncertain"
    } catch (error) {
      if (missing(error)) return "clear"
      throw error
    }
    await delay(50)
  }
}

// Read-only probe for the pre-save gate: does a write marker remain, and does
// it still look live (not an answered write leaving only a helper)? Never
// creates, removes or rewrites anything.
export async function writeMarkerState(path: string) {
  try {
    const data = await readFile(path, "utf8")
    return data.endsWith(" answered") ? "answered" as const : "live" as const
  } catch (error) {
    if (missing(error)) return "clear" as const
    throw error
  }
}

export async function waitForWriteClear(path: string) {
  const until = performance.now() + 5000
  for (;;) {
    const state = await writeMarkerState(path)
    if (state === "clear") return state
    if (performance.now() >= until) return state
    await delay(50)
  }
}

// Node doesn't expose prctl or waitpid. This small Linux supervisor needs only
// the system Python standard library. A session, environment variable or open
// file descriptor alone cannot track a detached worker that closes its fds.
// fd 3 reports the direct child's status separately from the family lifetime.
const supervise = String.raw`
import ctypes, os, subprocess, sys
path, command, seconds = sys.argv[1:]
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
    sys.exit(1)
step = subprocess.Popen([command, "do"])
try:
    code = step.wait(timeout=float(seconds))
except subprocess.TimeoutExpired:
    step.kill()
    step.wait()
    code = -1
for fd in (0, 1, 2):
    os.close(fd)
try:
    while os.waitpid(-1, os.WNOHANG)[0]:
        pass
except ChildProcessError:
    os.unlink(path)
    path = None
if path and code == 0:
    with open(path, "a") as note:
        note.write(" answered")
try:
    os.write(3, (str(code) + ("+" if path else "")).encode())
except OSError:
    pass  # the release was killed
os.close(3)
if path:
    try:
        while True:
            os.wait()
    except ChildProcessError:
        os.unlink(path)
`

type Exit = { code: number | null; helpers: boolean }
export type Guard = { path: string; step: WritingStep }

export async function startWrite(guard: Guard, command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  await writeFile(guard.path, guard.step, { flag: "wx", mode: 0o600 })
  const options = { cwd, detached: true, env: { ...env, ESTATE_RELEASE_OWNER: String(process.pid) } }
  if (!existsSync("/usr/bin/python3")) {
    // Node-only hosts can run normally. After a kill there is no proof the
    // family exited, so leave the marker for the operator.
    const child = spawn(command, ["do"], { ...options, stdio: ["pipe", "pipe", "pipe"] })
    const result = new Promise<Exit>((resolve, reject) => {
      child.once("error", reject)
      child.once("close", code => {
        if (code === 0) unlink(guard.path).then(() => resolve({ code, helpers: false }), reject)
        else resolve({ code, helpers: false })
      })
    })
    return { child, result }
  }
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", supervise, guard.path, command, String(timeoutMs / 1000)],
    { ...options, stdio: ["pipe", "pipe", "pipe", "pipe"] })
  const result = new Promise<Exit>((resolve, reject) => {
    const status = child.stdio[3]
    if (!status) return reject(Error("Missing write supervisor status pipe"))
    let data = ""
    child.once("error", reject)
    status.on("error", reject)
    status.on("data", chunk => { data += String(chunk) })
    status.once("end", () => {
      child.unref()
      const code = Number(data.replace(/\+$/, ""))
      resolve({ code: data && code >= 0 ? code : null, helpers: data.endsWith("+") })
    })
  })
  return { child, result }
}
