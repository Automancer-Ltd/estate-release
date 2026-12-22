import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const recordName = join(root, "scripts/record-name.sh")
const restoreRecord = join(root, "scripts/restore-record.sh")

const releaseId = "rel_123e4567-e89b-12d3-a456-426614174000"
const otherReleaseId = "rel_223e4567-e89b-12d3-a456-426614174001"

function run(script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(script, args, { encoding: "utf8", env: { ...process.env, ...env } })
}

test("record-name is unique and carries the release id and command", () => {
  const first = run(recordName, ["ship", "", JSON.stringify({ release: releaseId, state: "live" })])
  const second = run(recordName, ["ship", "", JSON.stringify({ release: releaseId, state: "live" })])
  assert.equal(first.status, 0, first.stderr)
  assert.equal(second.status, 0, second.stderr)
  assert.match(first.stdout.trim(), new RegExp(`^release-record-${releaseId}-ship-[0-9a-z-]+$`))
  assert.notEqual(first.stdout.trim(), second.stdout.trim())

  const fallback = run(recordName, ["verify", releaseId, JSON.stringify({ release: null })])
  assert.match(fallback.stdout.trim(), new RegExp(`^release-record-${releaseId}-verify-[0-9a-z-]+$`))

  const plan = run(recordName, ["plan", "", JSON.stringify({ release: null })])
  assert.match(plan.stdout.trim(), /^release-record-plan-[0-9a-z-]+$/)
})

async function makeZip(zipPath: string, entries: Array<[string, string]>) {
  const code = "import sys, zipfile\n"
    + "with zipfile.ZipFile(sys.argv[1], 'w') as z:\n"
    + "    for i in range(0, len(sys.argv) - 2, 2):\n"
    + "        z.writestr(sys.argv[2 + i], sys.argv[3 + i])\n"
  const result = spawnSync("python3", ["-c", code, zipPath, ...entries.flat()], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
}

async function makeGhStub(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "release-record-stub-"))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const state = join(dir, "state")
  const zips = join(state, "zips")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(zips, { recursive: true })
  await writeFile(join(state, "counter"), "0")
  const stub = join(dir, "gh")
  await writeFile(stub, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    'url=""',
    'for arg in "$@"; do',
    '  case "$arg" in',
    '    *"/artifacts/"*"/zip") url="$arg" ;;',
    '    *"/artifacts?"*) url="$arg" ;;',
    "  esac",
    "done",
    'if [[ "$url" == *"/zip" ]]; then',
    "  # The real zip endpoint is actions/artifacts/<id>/zip, not",
    "  # actions/runs/<run>/artifacts/<id>/zip; reject the run-scoped form.",
    '  if [[ ! "$url" =~ /actions/artifacts/[0-9]+/zip$ ]]; then',
    "    printf 'gh: Not Found (HTTP 404)\\n' >&2",
    "    exit 1",
    "  fi",
    '  id="${url%%/zip}"',
    '  id="${id##*/}"',
    '  cat "$GH_STUB_STATE/zips/$id.zip"',
    "  exit 0",
    "fi",
    'if [[ "$url" == *"/artifacts?"* ]]; then',
    '  count=$(cat "$GH_STUB_STATE/counter")',
    '  echo $((count + 1)) > "$GH_STUB_STATE/counter"',
    '  if [[ "$count" -lt "${GH_STUB_DELAY:-0}" ]]; then',
    "    printf '{\"artifacts\":[]}\\n'",
    "    exit 0",
    "  fi",
    "  # GH_STUB_HIDE_AFTER hides every artifact created at or after that time for",
    "  # the first GH_STUB_LAG listings, the way the REST list briefly misses a",
    "  # fresh upload while an earlier record for the same release is visible.",
    '  if [[ -n "${GH_STUB_HIDE_AFTER:-}" && "$count" -lt "${GH_STUB_LAG:-0}" ]]; then',
    '    jq --arg after "$GH_STUB_HIDE_AFTER" \\',
    "      '{artifacts: [.artifacts[] | select(.created_at < $after)]}' \"$GH_STUB_STATE/list.json\"",
    "    exit 0",
    "  fi",
    '  cat "$GH_STUB_STATE/list.json"',
    "  exit 0",
    "fi",
    "printf 'unexpected gh call: %s\\n' \"$*\" >&2",
    "exit 1",
    "",
  ].join("\n"))
  await chmod(stub, 0o755)
  return { dir, state, zips, stub }
}

function artifact(id: number, name: string, createdAt: string) {
  return { id, name, created_at: createdAt, expired: false }
}

async function stubEnv(stub: string, dir: string, state: string, extra: NodeJS.ProcessEnv = {}) {
  return {
    PATH: `${dir}:${process.env.PATH}`,
    GITHUB_REPOSITORY: "Automancer-Ltd/estate-release",
    GH_TOKEN: "synthetic-token",
    GH_STUB_STATE: state,
    ...extra,
  } satisfies NodeJS.ProcessEnv
}

test("restore-record picks the newest artifact for the release id", async (t) => {
  const { dir, state, zips, stub } = await makeGhStub(t)
  await makeZip(join(zips, "100.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  await makeZip(join(zips, "101.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "verified" })]])
  await makeZip(join(zips, "102.zip"), [[`${otherReleaseId}.json`, JSON.stringify({ id: otherReleaseId, state: "live" })]])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [
      artifact(100, `release-record-${releaseId}-ship-1`, "2026-12-22T14:00:00Z"),
      artifact(101, `release-record-${releaseId}-verify-2`, "2026-12-22T14:01:00Z"),
      artifact(102, `release-record-${otherReleaseId}-ship-3`, "2026-12-22T14:02:00Z"),
    ],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out], await stubEnv(stub, dir, state))
  assert.equal(result.status, 0, result.stderr)
  const restored = JSON.parse(await readFile(join(out, `${releaseId}.json`), "utf8"))
  assert.equal(restored.state, "verified")
})

test("restore-record falls back to the legacy release-record name", async (t) => {
  const { dir, state, zips, stub } = await makeGhStub(t)
  await makeZip(join(zips, "200.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [artifact(200, "release-record", "2026-12-22T14:00:00Z")],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out], await stubEnv(stub, dir, state))
  assert.equal(result.status, 0, result.stderr)
  const restored = JSON.parse(await readFile(join(out, `${releaseId}.json`), "utf8"))
  assert.equal(restored.state, "live")
})

test("restore-record retries when the artifact is not listed yet", async (t) => {
  const { dir, state, zips, stub } = await makeGhStub(t)
  await makeZip(join(zips, "300.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [artifact(300, `release-record-${releaseId}-ship-1`, "2026-12-22T14:00:00Z")],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out],
    await stubEnv(stub, dir, state, { GH_STUB_DELAY: "1", RESTORE_RECORD_DELAYS: "0 1" }))
  assert.equal(result.status, 0, result.stderr)
  const restored = JSON.parse(await readFile(join(out, `${releaseId}.json`), "utf8"))
  assert.equal(restored.state, "live")
})

test("download-release-record.sh restores the newest matching artifact by release id", async (t) => {
  const { dir, state, zips } = await makeGhStub(t)
  const helper = join(root, "test/fixtures/download-release-record.sh")
  await makeZip(join(zips, "500.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  await makeZip(join(zips, "501.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "verified" })]])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [
      artifact(500, `release-record-${releaseId}-ship-1`, "2026-12-22T14:00:00Z"),
      artifact(501, `release-record-${releaseId}-verify-2`, "2026-12-22T14:01:00Z"),
    ],
  }))
  const runnerTemp = join(dir, "runner-temp")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(runnerTemp, { recursive: true })
  const result = spawnSync("bash", [helper, releaseId, "verified"], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "Automancer-Ltd/estate-release", GH_TOKEN: "synthetic-token", GH_STUB_STATE: state, GITHUB_RUN_ID: "999", RUNNER_TEMP: runnerTemp },
  })
  assert.equal(result.status, 0, result.stderr)
  const restored = JSON.parse(await readFile(join(runnerTemp, "verified", `${releaseId}.json`), "utf8"))
  assert.equal(restored.state, "verified")
})

test("restore-record waits out a list that still shows only the earlier record", async (t) => {
  const { dir, state, zips, stub } = await makeGhStub(t)
  await makeZip(join(zips, "600.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  // The journal holds every release on the route, so the newer artifact also
  // carries another release that is not in the state being checked.
  await makeZip(join(zips, "601.zip"), [
    [`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "verified" })],
    [`${otherReleaseId}.json`, JSON.stringify({ id: otherReleaseId, state: "live" })],
  ])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [
      artifact(600, `release-record-${releaseId}-ship-1`, "2026-12-22T14:00:00Z"),
      artifact(601, `release-record-${releaseId}-verify-2`, "2026-12-22T14:01:00Z"),
    ],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out, "verified"],
    await stubEnv(stub, dir, state, {
      RESTORE_RECORD_DELAYS: "0 0",
      GH_STUB_HIDE_AFTER: "2026-12-22T14:01:00Z",
      GH_STUB_LAG: "1",
    }))
  assert.equal(result.status, 0, result.stderr)
  const restored = JSON.parse(await readFile(join(out, `${releaseId}.json`), "utf8"))
  assert.equal(restored.state, "verified")
  assert.match(result.stderr, /not in state verified yet/)
})

test("restore-record fails when the expected state never appears", async (t) => {
  const { dir, state, zips, stub } = await makeGhStub(t)
  await makeZip(join(zips, "700.zip"), [[`${releaseId}.json`, JSON.stringify({ id: releaseId, state: "live" })]])
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [artifact(700, `release-record-${releaseId}-ship-1`, "2026-12-22T14:00:00Z")],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out, "verified"],
    await stubEnv(stub, dir, state, { RESTORE_RECORD_DELAYS: "0 0" }))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /in state verified after bounded retries/)
  await assert.rejects(readFile(join(out, `${releaseId}.json`), "utf8"))
})

test("restore-record fails after bounded retries when nothing matches", async (t) => {
  const { dir, state, stub } = await makeGhStub(t)
  await writeFile(join(state, "list.json"), JSON.stringify({
    artifacts: [artifact(400, "unrelated", "2026-12-22T14:00:00Z")],
  }))
  const out = join(dir, "journal")
  const result = run(restoreRecord, ["999", releaseId, out],
    await stubEnv(stub, dir, state, { RESTORE_RECORD_DELAYS: "0 0" }))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /No release-record artifact/)
})
