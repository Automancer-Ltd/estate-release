import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

// A throwaway origin with v1 on the previous commit and an unreleased candidate
// on main. Nothing here can reach GitHub.
async function rehearsal(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "publish-rehearsal-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const origin = join(dir, "origin.git")
  const work = join(dir, "work")
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8" }).trim()
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin])
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" })
  git("config", "user.name", "Release fixture")
  git("config", "user.email", "fixture@example.invalid")
  git("config", "commit.gpgsign", "false")
  const commit = async (version: string) => {
    await writeFile(join(work, "package.json"), JSON.stringify({ version }))
    git("add", "package.json")
    git("commit", "-qm", version)
    return git("rev-parse", "HEAD")
  }
  const previous = await commit("1.0.0")
  git("push", "-q", "origin", "HEAD:main", "HEAD:refs/tags/v1", "HEAD:refs/tags/v1.0.0")
  const candidate = await commit("1.0.1")
  git("push", "-q", "origin", "HEAD:main")
  const other = await commit("1.0.2")
  git("push", "-q", "origin", "HEAD:main")
  await writeFile(join(origin, "hooks/post-receive"), `#!/bin/sh\ncat >> "${dir}/pushes"\n`)
  await chmod(join(origin, "hooks/post-receive"), 0o755)
  await writeFile(join(dir, "gh"), `#!/bin/sh\nexec node "${root}test/fixtures/publish-gh.mjs" "$@"\n`)
  await chmod(join(dir, "gh"), 0o755)

  const set = async (changes: Record<string, unknown>) => {
    const path = join(dir, "state.json")
    const state = JSON.parse(await readFile(path, "utf8").catch(() => "{}")) as Record<string, unknown>
    await writeFile(path, JSON.stringify({ ...state, ...changes }))
  }
  await set({ check: "success", selfTest: "success", published: [], body: "Notes" })
  return {
    previous, candidate, other, set,
    rollback: () => { git("push", "-q", "--force", "origin", `${previous}:refs/tags/v1`) },
    publish: () => spawnSync(process.execPath, [join(root, "scripts/publish.ts"), candidate, "--wait", "1"], {
      cwd: work, encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE: dir, PUBLISH_REPO: "fixture/copy", PUBLISH_POLL_MS: "50" },
    }),
    tag: (name: string) => git("ls-remote", "origin", `refs/tags/${name}`).split("\t")[0],
    // One entry for every time the server accepted a change to a tag.
    pushes: async () => (await readFile(join(dir, "pushes"), "utf8").catch(() => ""))
      .split("\n").filter(Boolean).map((line) => line.split(" ")[2]),
    body: async () => (JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { body: string }).body,
  }
}

test("unfinished or failed checks never reach a numbered tag", async (t) => {
  const release = await rehearsal(t)
  for (const [check, selfTest, status] of [
    ["running", "success", 75], ["success", "running", 75],
    ["failure", "success", 1], ["success", "failure", 1], ["success", "skipped", 1],
  ] as const) {
    await release.set({ check, selfTest })
    const result = release.publish()
    assert.equal(result.status, status, `${check}/${selfTest}: ${result.stderr}`)
    assert.deepEqual(await release.pushes(), [])
    assert.equal(release.tag("v1"), release.previous)
  }
})

test("an interrupted publication resumes without repeating a tag or restarting the clock", async (t) => {
  const release = await rehearsal(t)
  const clock = (stderr: string) => /the clock runs from the merge at (\S+)/.exec(stderr)?.[1]

  await release.set({ killAt: "release download" })
  const afterPublication = release.publish()
  assert.equal(afterPublication.signal, "SIGKILL", afterPublication.stderr)
  assert.equal(release.tag("v1.0.1"), release.candidate)
  assert.equal(release.tag("v1"), release.previous)

  await release.set({ killAt: "workflow run" })
  const afterPromotion = release.publish()
  assert.equal(afterPromotion.signal, "SIGKILL", afterPromotion.stderr)
  assert.equal(release.tag("v1"), release.candidate)

  const finished = release.publish()
  assert.equal(finished.status, 0, finished.stderr)
  assert.deepEqual(await release.pushes(), ["refs/tags/v1.0.1", "refs/tags/v1"])
  assert.ok(clock(afterPublication.stderr))
  assert.equal(clock(afterPromotion.stderr), clock(afterPublication.stderr))
  assert.equal(clock(finished.stderr), clock(afterPublication.stderr))
  assert.equal((JSON.parse(finished.stdout) as { rollback: string }).rollback, release.previous)
  assert.match(await release.body(), new RegExp(`Rollback: v1 was ${release.previous}`))
})

test("a rerun does not undo a rollback", async (t) => {
  const release = await rehearsal(t)
  const first = release.publish()
  assert.equal(first.status, 0, first.stderr)
  // The documented rollback, on the throwaway origin.
  release.rollback()
  const again = release.publish()
  assert.equal(again.status, 1, again.stderr)
  assert.equal(release.tag("v1"), release.previous)
})

test("publish refuses to move v1 if it changed after the initial check", async (t) => {
  const release = await rehearsal(t)
  await release.set({ moveV1DuringDownload: release.other })
  const result = release.publish()
  assert.equal(result.status, 1, result.stderr)
  assert.equal(release.tag("v1"), release.other)
  assert.doesNotMatch(await release.body(), new RegExp(`Rollback: v1 was ${release.other}`))
})

test("a repeat does not undo a rollback even if the first run died before noting promotion", async (t) => {
  const release = await rehearsal(t)
  // Edit 1 writes Rollback, edit 2 writes attempted, git push moves v1, edit 3 writes Promoted.
  await release.set({ killOnEdit: 3 })
  const interrupted = release.publish()
  assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr)
  assert.equal(release.tag("v1"), release.candidate)
  assert.doesNotMatch(await release.body(), /Promoted to v1:/)
  release.rollback()
  const again = release.publish()
  assert.equal(again.status, 1, again.stderr)
  assert.equal(release.tag("v1"), release.previous)
})
