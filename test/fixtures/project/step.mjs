#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { basename } from "node:path"

function read(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return fallback
    throw error
  }
}

const step = basename(process.argv[1])
const mode = process.argv[2]
const input = JSON.parse(readFileSync(0, "utf8"))
const controls = read("controls.json", {})
const journal = read(`.release-records/${input.release}.json`, { state: "plan" })
const { state } = journal
const provider = read("provider.json", {})
const previous = {
  commit: "a".repeat(40),
  deployment: "first",
  activatedAt: "2026-01-01T00:00:00.000Z",
}

appendFileSync("calls.jsonl", JSON.stringify({ step, mode, state, attempt: input.attempt }) + "\n")
if (process.env.FIXTURE_PRIVATE_MARKER) throw Error("Inherited an unlisted variable")

const reply = (evidence, done = true) => console.log(JSON.stringify({ done, evidence }))
const target = controls.behavior?.[state]
if (target === "temporary") process.exit(75)
if (target === "refuse") {
  console.log(JSON.stringify({ reason: "fixture-refusal", fix: "release rehearse" }))
  process.exit(10)
}
if (target === "failed") {
  reply({}, false)
  process.exit(1)
}
if (target === "crash") throw Error("Fixture defect")
if (target === "timeout") {
  setInterval(() => {}, 60_000)
  await new Promise(() => {})
}
if (target === "pause" && !read("unpause.json", false)) {
  for (let tick = 0; tick < 400 && !read("unpause.json", false); tick++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const results = {
  identify: { commit: input.commit, digest: "sha256:fixture", location: "./artifact" },
  plan: { hash: controls.planHash ?? "same-plan", change: "update", schema: "additive" },
  migrate: { migrations: ["add_example_column"] },
  upload: { deployments: { web: input.release } },
  read_live: { services: { web: provider.live ?? previous } },
  verify: { checks: { health: controls.verify ?? "ok" } },
  rollback: { restored: { web: input.evidence.read_live?.services.web.commit ?? previous.commit } },
}

const flag = `${input.release}:${step}`
if (mode === "do") {
  if (provider[flag]) throw Error("Duplicate write")
  provider[flag] = true
  if (step === "upload") {
    provider.live = { commit: input.commit, deployment: input.release, activatedAt: new Date().toISOString() }
  } else if (step === "rollback") {
    provider.live = input.evidence.read_live.services.web
  }
  writeFileSync("provider.json", JSON.stringify(provider))
}

if (controls.kill === state && mode !== "check" && !read("crash-fired.json", false)) {
  writeFileSync("crash-fired.json", "true")
  process.kill(process.ppid, "SIGKILL")
  process.exit(0)
}
if (target === "lost-reply" && mode === "do") process.exit(75)
reply(results[step], mode !== "check" || Boolean(provider[flag]))
