// Launchers from before 1.4.0 download `release.mjs`, check who built it, and run it with Node.
// This is that file. It carries the program for each platform, unpacks the one for this machine,
// and becomes it. `trial pack` puts the programs in. AGENTS.md says when it can be deleted.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"

const programs = {/* PROGRAMS */}

const refuse = (reason, next) => {
  console.log(JSON.stringify({
    release: null, project: null, commit: null, state: "refused", failedAt: null, reason, retrySafe: false,
    toLiveMs: null, overCeiling: false, store: process.env.GITHUB_ACTIONS === "true" ? "github" : "file", next,
  }))
  process.exit(10)
}
const program = programs[`${process.platform}-${process.arch}`]
if (!program) refuse("unsupported-platform", `Run release on ${Object.keys(programs).join(", ")}. This is ${process.platform}-${process.arch}.`)

const folder = join(homedir(), ".cache/estate-release/programs", program.sha256)
const path = join(folder, "release")
const isGenuine = () => {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex") === program.sha256 } catch { return false }
}
if (!isGenuine()) {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const part = `${path}.${process.pid}`
    writeFileSync(part, gunzipSync(Buffer.from(program.gzip, "base64")), { mode: 0o700, flush: true })
    renameSync(part, path)
  } catch { refuse("cache-unavailable", "Make the estate-release cache writable and rerun release.") }
}

const env = { ...process.env, ESTATE_RELEASE_CHOSEN: "1" }
// The first launchers ran whatever was in their cache without checking it.
if (fileURLToPath(import.meta.url).includes("/.cache/estate-release/") && !(Number(env.ESTATE_RELEASE_LAUNCHER) >= 2)) env.ESTATE_RELEASE_OUTDATED = "1"
process.execve(path, [path, ...process.argv.slice(2)], env)
