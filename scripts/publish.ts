// Publishes a merged commit as a numbered release and moves v1 to it.
// Every step reads its state from GitHub first, so after any interruption the
// same command continues where it stopped. See AGENTS.md, "Publish and move v1".
//
//   node scripts/publish.ts <full-commit-sha> [--wait SECONDS]
//
// Exit 0: v1 serves the commit and the published check passed. Exit 75: still
// waiting, run the same command again. Exit 1: stopped, read the message.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"

class Stop extends Error {
  readonly code: 1 | 75
  constructor(message: string, code: 1 | 75 = 1) {
    super(message)
    this.code = code
  }
}

const say = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`)
const run = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }).trim()
const git = (...args: string[]) => run("git", args)

const { values, positionals } = parseArgs({ allowPositionals: true, options: { wait: { type: "string" } } })
const commit = positionals[0] ?? ""
const waitSeconds = Number(values.wait ?? 570)
const pollMs = Number(process.env.PUBLISH_POLL_MS ?? 10_000)
const deadline = Date.now() + waitSeconds * 1000

async function until<T>(what: string, read: () => T | undefined): Promise<T> {
  say(`waiting for ${what}`)
  let problem = ""
  for (;;) {
    try {
      const value = read()
      if (value !== undefined) return value
    } catch (error) {
      if (error instanceof Stop) throw error
      problem = ` Last error: ${error instanceof Error ? error.message : String(error)}`
    }
    if (Date.now() >= deadline) throw new Stop(`Still waiting for ${what}. Run the same command again.${problem}`, 75)
    await delay(pollMs)
  }
}

async function publish() {
  if (!/^[0-9a-f]{40}$/.test(commit) || !(waitSeconds >= 0)) {
    throw new Stop("Usage: node scripts/publish.ts <full-commit-sha> [--wait SECONDS]")
  }
  // git and gh must act on the same repository, so a copy can never reach the original.
  const origin = git("remote", "get-url", "origin")
  const repo = /github\.com[:/](.+?)(?:\.git)?\/?$/.exec(origin)?.[1] ?? process.env.PUBLISH_REPO
  if (!repo) throw new Stop(`Cannot tell which GitHub repository ${origin} is.`)
  const gh = (...args: string[]) => run("gh", [...args, "--repo", repo])
  const json = <T>(...args: string[]): T => JSON.parse(gh(...args)) as T

  git("fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main")
  const onMain = (sha: string, descendant: string) => {
    try {
      git("merge-base", "--is-ancestor", sha, descendant)
      return true
    } catch {
      return false
    }
  }
  if (!onMain(commit, "refs/remotes/origin/main")) throw new Stop(`${commit} is not on main. Merge it first.`)
  const version = (JSON.parse(git("show", `${commit}:package.json`)) as { version: string }).version
  const tag = `v${version}`
  // The merge is the original instruction. It is read from the commit, so a
  // resumed run cannot restart the clock.
  const instructionAt = new Date(git("show", "-s", "--format=%cI", commit)).toISOString()
  const elapsed = () => Math.round((Date.now() - Date.parse(instructionAt)) / 1000)
  const remoteTag = (name: string) =>
    git("ls-remote", "origin", `refs/tags/${name}`).split(/\s/)[0] || undefined
  say(`${tag} from ${commit} in ${repo}; the clock runs from the merge at ${instructionAt} (${elapsed()}s ago)`)

  const tagged = remoteTag(tag)
  if (tagged && tagged !== commit) {
    throw new Stop(`${tag} already names ${tagged}. Numbered tags never move: raise the version in package.json.`)
  }
  const checkedV1 = remoteTag("v1")
  if (checkedV1 && checkedV1 !== commit && !onMain(checkedV1, commit)) {
    throw new Stop(`v1 is at ${checkedV1}, which is not an ancestor of ${commit}. A newer release owns v1.`)
  }

  // Both required jobs of main's own run for this exact commit, before any tag moves.
  await until("main CI (check and self-test) to pass", () => {
    const latest = json<{ databaseId: number; status: string }[]>(
      "run", "list", "--workflow", "ci.yml", "--commit", commit, "--event", "push", "--branch", "main",
      "--limit", "1", "--json", "databaseId,status",
    )[0]
    if (!latest) return undefined
    const { jobs } = json<{ jobs: { name: string; status: string; conclusion: string }[] }>(
      "run", "view", String(latest.databaseId), "--json", "jobs",
    )
    const passed = ["check", "self-test"].map((name) => {
      const job = jobs.find((found) => found.name === name)
      if (job?.status === "completed" && job.conclusion === "success") return true
      if (job?.status === "completed" || (!job && latest.status === "completed")) {
        throw new Stop(`Run ${latest.databaseId}: ${name} did not pass. Nothing was tagged. Fix it, or run gh run rerun ${latest.databaseId} --repo ${repo}, then repeat this command.`)
      }
      return false
    })
    return passed.every(Boolean) || undefined
  })

  if (tagged) {
    say(`${tag} is already pushed`)
  } else {
    git("push", "origin", `${commit}:refs/tags/${tag}`)
    say(`pushed ${tag}`)
  }

  type Release = { isDraft: boolean; body: string; assets: { name: string }[] }
  const readRelease = () => json<Release>("release", "view", tag, "--json", "isDraft,body,assets")
  const release = await until(`the published ${tag} release`, () => {
    const workflow = json<{ databaseId: number; status: string; conclusion: string }[]>(
      "run", "list", "--workflow", "release.yml", "--branch", tag, "--limit", "1", "--json", "databaseId,status,conclusion",
    )[0]
    if (workflow?.status === "completed" && workflow.conclusion !== "success") {
      throw new Stop(`Publish run ${workflow.databaseId} ended ${workflow.conclusion}. Fix it, run gh run rerun ${workflow.databaseId} --failed --repo ${repo}, then repeat this command.`)
    }
    const found = readRelease()
    const names = found.assets.map((asset) => asset.name)
    return !found.isDraft && names.includes("release.mjs") && names.includes("SHA256SUMS") ? found : undefined
  })

  let body = release.body.replaceAll("\r", "")
  const note = (line: string) => {
    if (body.split("\n").includes(line)) return
    const directory = mkdtempSync(join(tmpdir(), "publish-notes-"))
    try {
      writeFileSync(join(directory, "notes.md"), `${body.trimEnd()}\n${line}\n`)
      gh("release", "edit", tag, "--notes-file", join(directory, "notes.md"))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    body = readRelease().body.replaceAll("\r", "")
  }
  const attempted = `Move to v1 attempted: ${commit}`
  const promoted = `Promoted to v1: ${commit}`

  if (remoteTag("v1") === commit) {
    say("v1 already serves this commit")
  } else {
    const lines = body.split("\n")
    if (lines.includes(promoted) || lines.includes(attempted)) {
      throw new Stop(`v1 was moved to ${tag} earlier and has since been moved away, probably rolled back. It stays where it is.`)
    }
    const download = mkdtempSync(join(tmpdir(), "publish-assets-"))
    try {
      gh("release", "download", tag, "--pattern", "release.mjs", "--pattern", "SHA256SUMS", "--dir", download)
      const digest = createHash("sha256").update(readFileSync(join(download, "release.mjs"))).digest("hex")
      if (readFileSync(join(download, "SHA256SUMS"), "utf8").trim() !== `${digest}  release.mjs`) {
        throw new Stop(`${tag}: release.mjs does not match SHA256SUMS. v1 was not moved.`)
      }
      gh("attestation", "verify", join(download, "release.mjs"),
        "--signer-workflow", `${repo}/.github/workflows/release.yml`,
        "--source-ref", `refs/tags/${tag}`, "--source-digest", commit, "--deny-self-hosted-runners")
      say("the bundle matches its checksum and provenance")
    } finally {
      rmSync(download, { recursive: true, force: true })
    }
    const current = remoteTag("v1")
    if (current !== checkedV1) {
      throw new Stop(`v1 changed from ${checkedV1 ?? "nothing"} to ${current ?? "nothing"} while preparing ${tag}. Refusing to move v1.`)
    }
    // Kept on the release itself, where a resumed run or a rollback can read it.
    if (checkedV1) note(`Rollback: v1 was ${checkedV1}`)
    note(attempted)
    git("push", `--force-with-lease=refs/tags/v1:${checkedV1 ?? ""}`, "origin", `${commit}:refs/tags/v1`)
    if (remoteTag("v1") !== commit) throw new Stop("v1 did not read back as the new commit.")
    say(`v1 moved from ${checkedV1 ?? "nothing"} to ${commit}, ${elapsed()}s after the merge`)
  }
  note(promoted)
  const rollback = body.split("\n").findLast((line) => line.startsWith("Rollback: v1 was "))?.split(" ").at(-1)

  const title = `published v1 ${commit}`
  const checks = () =>
    json<{ databaseId: number; status: string; conclusion: string; displayTitle: string }[]>(
      "run", "list", "--workflow", "ci.yml", "--event", "workflow_dispatch", "--limit", "30",
      "--json", "databaseId,status,conclusion,displayTitle",
    ).filter((found) => found.displayTitle === title)
  const earlier = checks()
  let check = earlier.find((found) => found.conclusion === "success" || found.status !== "completed")
  if (!check) {
    gh("workflow", "run", "ci.yml", "--ref", "main", "-f", "published=v1", "-f", `expected=${commit}`)
    say("started the published v1 check")
  }
  const known = new Set(earlier.map((found) => found.databaseId))
  check = await until("the published v1 check to pass", () => {
    const found = checks().find((item) => (check ? item.databaseId === check.databaseId : !known.has(item.databaseId)))
    if (found?.status !== "completed") return undefined
    if (found.conclusion !== "success") {
      throw new Stop(`Published check ${found.databaseId} ended ${found.conclusion}. v1 serves ${commit}; to roll back, push ${rollback ?? "the previous commit"} to refs/tags/v1.`)
    }
    return found
  })

  process.stdout.write(`${JSON.stringify({
    tag, commit, rollback: rollback ?? null, publishedCheck: check.databaseId,
    instructionAt, checkedSeconds: elapsed(),
  })}\n`)
}

try {
  await publish()
} catch (error) {
  say(error instanceof Error ? error.message : String(error))
  process.exitCode = error instanceof Stop ? error.code : 1
}
