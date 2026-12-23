#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process"
import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from "node:fs"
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

const issue = journal.context?.doIssued?.[step]
const issued = issue?.count ?? 0
appendFileSync("calls.jsonl", JSON.stringify({
  step, mode, state, env: input.env, attempt: input.attempt, issued, issuedAt: issue?.at,
  rehearsal: input.rehearsal,
  issuedInputCount: input.issued?.count, issuedDeployment: input.issued?.evidence?.deploymentId,
}) + "\n")
if (process.env.FIXTURE_PRIVATE_MARKER || process.env.GITHUB_TOKEN) throw Error("Inherited an unlisted variable")
if (controls.requireEnv && (process.env.FIXTURE_STEP_TOKEN !== "synthetic-listed-value"
  || process.env.GITHUB_RUN_ID !== "1234" || process.env.CI !== "true"
  || process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS
  || process.env.LANE_MACHINE_HOME || process.env.FIXTURE_FLEET_VALUE)) {
  throw Error("Missing project environment or GitHub run metadata")
}
if (controls.requireFleetEnv && (process.env.XDG_RUNTIME_DIR !== "/fixture/runtime"
  || process.env.DBUS_SESSION_BUS_ADDRESS !== "unix:path=/fixture/bus"
  || process.env.LANE_MACHINE_HOME !== "/fixture/machine-home"
  || process.env.FIXTURE_FLEET_VALUE !== "synthetic-fleet-value")) {
  throw Error("Missing fleet environment")
}
if (controls.requireMachineHomeVault) {
  if (!process.env.LANE_MACHINE_HOME || process.env.HOME === process.env.LANE_MACHINE_HOME) {
    throw Error("Missing separate lane machine home")
  }
  const result = execFileSync("bwrun", [
    "FACTORY_TEST_SECRET=FACTORY_TEST_ESTATE_RELEASE_SECRET", "--", process.execPath, "-e",
    "if (process.env.FACTORY_TEST_SECRET !== 'fixture-only-dummy-value') process.exit(1)",
  ], { encoding: "utf8" })
  if (result !== "") throw Error("Unexpected bwrun output")
}

// leakSecret makes a careless step echo its listed credential everywhere it can.
const credential = controls.leakSecret ? process.env.FIXTURE_STEP_TOKEN : undefined
function encodedCredentials(value) {
  const bytes = Buffer.from(value)
  const base64 = bytes.toString("base64")
  const url = bytes.toString("base64url")
  return [
    new URLSearchParams({ token: value }).toString().slice("token=".length),
    base64, base64.replace(/=+$/, ""), url, url.padEnd(base64.length, "="),
    "Basic " + Buffer.from("test-user:" + value).toString("base64"),
  ].join(" | ")
}
const secret = controls.leakSecret === "encoded" ? encodedCredentials(credential) : credential
if (secret) console.error(`provider accepted token=${secret}`)

const reply = (evidence, done = true, pending) => writeSync(1, JSON.stringify({ done, pending, evidence }) + "\n")
const diagnose = (code, reason, fix) => {
  writeSync(1, JSON.stringify({ reason, fix }) + "\n")
  process.exit(code)
}
if (step === "upload" && mode === "check" && controls.requireUploadEnv && !process.env.FIXTURE_STEP_TOKEN) {
  diagnose(10, "missing-FIXTURE_STEP_TOKEN", `release resume ${input.release}`)
}
if (input.rehearsal && (!input.evidence.read_live?.services.web || input.issued || mode === "do")) {
  throw Error("Invalid rehearsal input")
}
if (controls.ghConfigDir !== undefined && controls.ghConfigDir !== (process.env.GH_CONFIG_DIR ?? null)) {
  throw Error("Unexpected GitHub CLI configuration directory")
}
if (controls.laneMachineHome !== undefined && controls.laneMachineHome !== (process.env.LANE_MACHINE_HOME ?? null)) {
  throw Error("Unexpected lane machine home")
}
if (controls.laneMachineDbusSessionBusAddress !== undefined
  && controls.laneMachineDbusSessionBusAddress !== (process.env.LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS ?? null)) {
  throw Error("Unexpected lane machine session bus address")
}
if (controls.laneMachineXdgRuntimeDir !== undefined
  && controls.laneMachineXdgRuntimeDir !== (process.env.LANE_MACHINE_XDG_RUNTIME_DIR ?? null)) {
  throw Error("Unexpected lane machine runtime directory")
}
if (controls.gitConfigParameters !== undefined && controls.gitConfigParameters !== (process.env.GIT_CONFIG_PARAMETERS ?? null)) {
  throw Error("Unexpected git configuration parameters")
}
if (step === "identify" && controls.echoGitConfigParameters) {
  console.error(`git-config=${process.env.GIT_CONFIG_PARAMETERS}`)
}
if (step === "identify" && controls.echoLaneMachineHome) {
  console.error(`lane-home=${process.env.LANE_MACHINE_HOME}`)
}
const phase = state === "plan" ? { identify: "identifying", plan: "planning" }[step] : state
const target = controls.behavior?.[phase]
if (target === "temporary") process.exit(75)
if (target === "temporary-diagnostic") diagnose(75, "provider-unavailable", "release rehearse")
if (target === "failed-diagnostic") diagnose(1, "provider-error", "release rehearse")
if (target === "refuse") diagnose(10, "fixture-refusal", "release rehearse")
if (target === "refuse-secret") diagnose(10, `token-${secret}-rejected`, `rotate ${secret} and resume`)
if (target === "invalid-json") {
  writeSync(1, "{not-json}\n")
  process.exit(0)
}
if (target === "failed" || (target === "failed-readback" && mode === "check" && input.issued?.evidence?.deploymentId)) {
  console.error("Fixture provider explanation")
  reply({}, false)
  process.exit(1)
}
if (target === "crash") throw Error("Fixture defect")
if (target === "timeout") {
  setInterval(() => {}, 60_000)
  await new Promise(() => {})
}
if (target === "pause") {
  while (!existsSync("unpause")) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
if (state === "verifying" && controls.verifyDiagnostic) console.error("Fixture verification explanation")

const results = {
  identify: { commit: input.commit, digest: "sha256:fixture",
    location: secret ? `https://artifacts.example/web.tgz?token=${encodeURIComponent(secret)}`
      : controls.echoLaneMachineHome ? process.env.LANE_MACHINE_HOME : "./artifact" },
  plan: { hash: controls.planHash ?? "same-plan", change: "update", schema: "additive" },
  migrate: { migrations: ["add_example_column"] },
  upload: { deployments: { web: input.release } },
  read_live: { services: { web: provider.live ?? previous } },
  verify: { checks: { health: controls.verify ?? "ok" } },
  rollback: { restored: { web: controls.rollbackMismatch
    ? "f".repeat(40) : input.evidence.read_live?.services.web.commit ?? previous.commit } },
}

const flag = `${input.release}:${step}`
if (mode === "do") {
  if (issued === 0) throw Error("Missing write checkpoint")
  if (target === "lost-before-start" && input.attempt === 1) process.exit(75)
  if (provider[flag] && !(controls.hideWrite && step === "upload")) throw Error("Duplicate write")
  // A slow write the release can be killed during. The step starts a worker, then waits.
  if (controls.slowWrite === step && !read("slow-started.json", false)) {
    writeFileSync("slow-started.json", JSON.stringify({ owner: Number(process.env.ESTATE_RELEASE_OWNER) || process.ppid }))
    const worker = spawn(process.execPath, [
      new URL("./worker.mjs", import.meta.url).pathname, flag, input.commit, input.release,
    ], {
      detached: true, stdio: "ignore",
      env: { ...process.env, ESTATE_RELEASE_CALL: process.env.ESTATE_RELEASE_CALL },
    })
    worker.unref()
    setInterval(() => {}, 1000)
    await new Promise(() => {})
  }
  // The step has finished, but a helper it started keeps a file open for a long time.
  if (controls.leaveHelper === step) {
    const helper = spawn(process.execPath, ["-e", "const fs=require('node:fs'); const fd=fs.openSync('helper-holds','a'); setInterval(()=>{},1000)"], {
      detached: true, stdio: "ignore",
    })
    helper.unref()
    writeFileSync("helper-started.json", String(helper.pid))
  }
  provider[flag] = true
  if (step === "upload") {
    provider.live = { commit: input.commit, deployment: input.release, activatedAt: new Date().toISOString() }
  } else if (step === "rollback") {
    provider.live = input.evidence.read_live.services.web
  }
  writeFileSync("provider.json", JSON.stringify(provider))
}

const killReadback = controls.killReadback && step === "upload" && mode === "check" && input.issued?.evidence?.deploymentId
if ((killReadback || (controls.kill === state && (input.rehearsal || mode !== "check"))) && !read("crash-fired.json", false)) {
  writeFileSync("crash-fired.json", "true")
  // The watcher names the release that started it. Kill that, not the watcher.
  const owner = Number(process.env.ESTATE_RELEASE_OWNER)
  process.kill(owner > 1 ? owner : process.ppid, "SIGKILL")
  process.exit(0)
}
if (target === "lost-reply" && mode === "do") process.exit(75)

const poll = `${flag}:poll`
const pendingChecks = controls.pendingChecks?.[step] ?? 0
const laggingChecks = step === "upload" ? controls.laggingChecks ?? 0 : 0
const earlyLiveReads = controls.earlyLiveReads ?? 0
if ((mode === "check" && provider[flag] && (provider[poll] ?? 0) < pendingChecks + laggingChecks)
  || (state === "promoting" && (provider[poll] ?? 0) < earlyLiveReads)) {
  provider[poll] = (provider[poll] ?? 0) + 1
  writeFileSync("provider.json", JSON.stringify(provider))
  if (mode === "check") reply({}, false, provider[poll] <= pendingChecks ? true : undefined)
  else reply({ services: { web: previous } })
  process.exit(0)
}
if (input.rehearsal && mode === "check" && controls.rehearsalChecks?.[step] === "pending") reply({}, false, true)
else if (input.rehearsal && mode === "check" && controls.rehearsalChecks?.[step] === "done") reply({})
else if (mode === "check" && step === "upload" && controls.hideWrite) reply({}, false)
else if (mode === "do" && step === "upload") {
  reply({ deploymentId: input.release, ...(secret && { request: { headers: { authorization: `Bearer ${secret}` } } }) })
}
else reply(results[step], mode !== "check" || Boolean(provider[flag]))
