// Stand-in for gh in publication rehearsals. State lives in $FAKE/state.json and
// tags are read from the throwaway bare repository at $FAKE/origin.git.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = process.env.FAKE
const state = JSON.parse(readFileSync(join(root, "state.json"), "utf8"))
const save = () => writeFileSync(join(root, "state.json"), JSON.stringify(state))
const args = process.argv.slice(2)
const command = `${args[0]} ${args[1]}`
const option = (name) => args[args.indexOf(name) + 1]
const out = (value) => process.stdout.write(JSON.stringify(value))
const tagExists = (tag) => {
  try {
    execFileSync("git", ["--git-dir", join(root, "origin.git"), "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`])
    return true
  } catch {
    return false
  }
}

// An interruption: the publishing process dies at this call, once.
if (state.killAt === command) {
  delete state.killAt
  save()
  process.kill(process.ppid, "SIGKILL")
  process.exit(1)
}

const job = (name, result) => result === "running"
  ? { name, status: "in_progress", conclusion: "" }
  : { name, status: "completed", conclusion: result }

if (command === "run list" && option("--workflow") === "release.yml") {
  out(tagExists(option("--branch")) ? [{ databaseId: 2, status: "completed", conclusion: "success" }] : [])
} else if (command === "run list" && option("--event") === "push") {
  const done = state.check !== "running" && state.selfTest !== "running"
  out([{ databaseId: 1, status: done ? "completed" : "in_progress" }])
} else if (command === "run list") {
  out(state.published)
} else if (command === "run view") {
  out({ jobs: [job("check", state.check), job("self-test", state.selfTest)] })
} else if (command === "workflow run") {
  const expected = args.find((value) => value.startsWith("expected=")).slice("expected=".length)
  state.published.unshift({
    databaseId: 10 + state.published.length, status: "completed", conclusion: "success",
    displayTitle: `published v1 ${expected}`,
  })
  save()
} else if (command === "release view") {
  if (!tagExists(args[2])) process.exit(1)
  out({ isDraft: false, body: state.body, assets: [{ name: "release.mjs" }, { name: "SHA256SUMS" }] })
} else if (command === "release edit") {
  state.edits = (state.edits ?? 0) + 1
  if (state.killOnEdit === state.edits) {
    delete state.killOnEdit
    save()
    process.kill(process.ppid, "SIGKILL")
    process.exit(1)
  }
  state.body = readFileSync(option("--notes-file"), "utf8")
  save()
} else if (command === "release download") {
  if (state.moveV1DuringDownload) {
    execFileSync("git", ["--git-dir", join(root, "origin.git"), "update-ref", "refs/tags/v1", state.moveV1DuringDownload])
    delete state.moveV1DuringDownload
    save()
  }
  writeFileSync(join(option("--dir"), "release.mjs"), "bundle\n")
  writeFileSync(join(option("--dir"), "SHA256SUMS"), `${createHash("sha256").update("bundle\n").digest("hex")}  release.mjs\n`)
} else if (command !== "attestation verify") {
  process.stderr.write(`unexpected gh ${args.join(" ")}\n`)
  process.exit(1)
}
