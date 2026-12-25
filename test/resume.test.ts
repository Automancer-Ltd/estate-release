import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { build } from "esbuild"
import { DeployConfig, Phase, phases, ReleaseOutput, type ReleaseConfig } from "../src/contract.ts"
import { lineRedactor, redactOutput, secretsFrom } from "../src/redact.ts"
import { fileStore } from "../src/store.ts"

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url))
const fixture = fileURLToPath(new URL("./fixtures/project", import.meta.url))
const output = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseOutput))
const calls = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  mode: Schema.Literals(["read", "check", "do"]),
  step: Schema.String,
  state: Schema.String,
  env: Schema.String,
  attempt: Schema.Int,
  rehearsal: Schema.optional(Schema.Literal(true)),
  issued: Schema.Int,
  issuedAt: Schema.optional(Schema.String),
  issuedInputCount: Schema.optional(Schema.Int),
  issuedDeployment: Schema.optional(Schema.String),
})))

async function project(t: TestContext, place: "github-actions" | "fleet" = "github-actions", entry = cli) {
  const cwd = await mkdtemp(join(tmpdir(), "release-project-"))
  t.after(async () => { await rm(cwd, { recursive: true, force: true }) })
  await cp(fixture, cwd, { recursive: true, verbatimSymlinks: true })
  if (place === "fleet") {
    const path = join(cwd, "deploy.json")
    await writeFile(path, (await readFile(path, "utf8")).replace('"github-actions"', '"fleet"'))
  }
  const env = {
    ...process.env,
    GITHUB_ACTIONS: place === "github-actions" ? "true" : "false",
    RELEASE_JOURNAL_DIR: ".release-records",
    FIXTURE_PRIVATE_MARKER: "synthetic-private-environment-value",
    FIXTURE_STEP_TOKEN: "synthetic-listed-value",
    FIXTURE_FLEET_VALUE: "synthetic-fleet-value",
    XDG_RUNTIME_DIR: "/fixture/runtime",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
    LANE_MACHINE_HOME: "/fixture/machine-home",
    GITHUB_TOKEN: "synthetic-unlisted-token",
    GITHUB_RUN_ID: "1234",
    GH_CONFIG_DIR: "/fixture/gh-config",
    CI: "true",
  } as NodeJS.ProcessEnv & {
    FIXTURE_PRIVATE_MARKER: string
    FIXTURE_STEP_TOKEN: string
    FIXTURE_FLEET_VALUE: string
    GITHUB_TOKEN: string
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" })
  git("init", "--quiet", "--template=")
  git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.com", "commit",
    "--quiet", "--allow-empty", "-m", "Fixture commit")
  const store = fileStore(join(cwd, ".release-records"))
  return {
    cwd,
    env,
    store,
    run(...args: string[]) {
      return spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: "utf8", timeout: 15_000 })
    },
    control(value: object) {
      return writeFile(join(cwd, "controls.json"), JSON.stringify(value))
    },
    async configure(patch: Partial<typeof ReleaseConfig.Type>) {
      const path = join(cwd, "deploy.json")
      const deploy = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(await readFile(path, "utf8"))
      assert.ok(deploy.release)
      await writeFile(path, JSON.stringify({ ...deploy, release: { ...deploy.release, ...patch } }))
    },
    async history() {
      return (await readFile(join(cwd, "calls.jsonl"), "utf8")).trim().split("\n").map(line => calls(line))
    },
  }
}

function verdict(
  run: ReturnType<Awaited<ReturnType<typeof project>>["run"]>,
  code: number, state: ReleaseOutput["state"],
) {
  assert.equal(run.error, undefined)
  assert.equal(run.signal, null)
  assert.equal(run.status, code, `stdout: ${run.stdout}\nstderr: ${run.stderr}`)
  assert.equal(run.stdout.trim().split("\n").length, 1, run.stdout)
  const value = output(run.stdout)
  assert.equal(value.state, state)
  return value
}

const writePhases = new Set<Phase>(["migrating", "uploading", "rollingBack"])
for (const phase of phases) {
  test(`SIGKILL during ${phase} resumes at the checkpoint without repeating a write`, async t => {
    const app = await project(t)
    await app.control({
      kill: phase,
      verify: phase === "rollingBack" ? "failed" : "ok",
      pendingChecks: phase === "uploading" ? { upload: 3 } : {},
    })
    let interrupted
    if (phase === "verifying" || phase === "rollingBack") {
      const live = verdict(app.run("ship"), 0, "live")
      assert.ok(live.release)
      interrupted = app.run("verify", live.release)
    } else {
      interrupted = app.run("ship")
    }
    assert.equal(interrupted.error, undefined)
    assert.equal(interrupted.signal, "SIGKILL", `${interrupted.stdout}\n${interrupted.stderr}`)
    const saved = await app.store.latest("acme/web:test")
    assert.ok(saved)
    assert.equal(saved.state, phase)
    const before = await app.history()
    assert.equal(before.at(-1)?.state, phase)
    const rehearsalCheck = phase.startsWith("checkingRehearsal")
    // rollingBack first reads live before any write, so a kill there lands on that read.
    assert.equal(before.at(-1)?.mode, writePhases.has(phase) && phase !== "rollingBack" ? "do" : rehearsalCheck ? "check" : "read")
    if (writePhases.has(phase) && phase !== "rollingBack") assert.equal(before.at(-1)?.issued, 1)

    const result = app.run("resume", saved.id)
    if (phase === "rollingBack") verdict(result, 2, "rolledBack")
    else if (phase === "verifying") verdict(result, 0, "verified")
    else verdict(result, 0, "live")
    const history = await app.history()
    const added = history.slice(before.length)
    if (phase === "preparingLive") {
      assert.deepEqual(added.slice(0, 2).map(entry => [entry.state, entry.mode]), [
        ["preparingPlan", "read"], ["preparingLive", "read"],
      ])
    } else {
      assert.equal(added[0]?.state, phase)
      // rollingBack's checkpoint now names its live read, which precedes any write;
      // a resume repeats that read, then runs its writes through check.
      if (phase === "rollingBack") assert.equal(added[0]?.step, "read_live")
      else assert.equal(added[0]?.mode, writePhases.has(phase) || rehearsalCheck ? "check" : "read")
    }
    for (const entry of history.filter(entry => entry.mode === "do")) {
      assert.equal(history.filter(call => call.step === entry.step && call.mode === "do").length, 1)
    }
    const earlier = new Set(before.slice(0, -1).map(entry => entry.state))
    earlier.delete(phase)
    if (phase === "preparingLive") earlier.delete("preparingPlan")
    assert.equal(added.some(entry => earlier.has(entry.state)), false)
  })
}

test("a lost write reply starts the retry with check and adopts the existing write", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "lost-reply" } })
  const shipped = verdict(app.run("ship"), 0, "live")
  assert.ok(shipped.release)
  assert.deepEqual((await app.history()).filter(row => row.state === "uploading").map(row => [row.mode, row.attempt]), [
    ["check", 1], ["do", 1], ["check", 2],
  ])
})

test("exit 75 attempts three times and a named failure can resume without rehearsal", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "temporary" } })
  const outcome = verdict(app.run("ship"), 75, "failed")
  assert.equal(outcome.failedAt, "uploading")
  assert.equal(outcome.retrySafe, true)
  assert.ok(outcome.release)
  const before = await app.history()
  assert.deepEqual(before.filter(row => row.state === "uploading").map(row => row.attempt), [1, 2, 3])
  await app.control({})
  verdict(app.run("resume", outcome.release), 0, "live")
  assert.equal((await app.history())[before.length]?.state, "uploading")
})

for (const [behavior, code, state] of [
  ["refuse", 10, "refused"], ["failed", 1, "failed"], ["crash", 5, "uploadCrashed"],
] as const) {
  test(`step ${behavior} produces its own outcome`, async t => {
    const app = await project(t)
    await app.control({ behavior: { uploading: behavior } })
    const execution = app.run("ship")
    const outcome = verdict(execution, code, state)
    if (behavior === "failed") {
      assert.match(execution.stderr, /Fixture provider explanation/)
      assert.doesNotMatch(execution.stdout, /Fixture provider explanation/)
      assert.ok(outcome.release)
      assert.doesNotMatch(JSON.stringify(await app.store.read(outcome.release)), /Fixture provider explanation/)
    }
    assert.equal(outcome.failedAt, "uploading")
    assert.ok(outcome.reason)
    assert.ok(outcome.next)
    if (behavior === "refuse") assert.equal(outcome.next, "release rehearse")
    assert.equal((await app.history()).some(row => row.step === "upload" && row.mode === "do"), false)
  })
}

for (const [step, phase, command] of [
  ["identify", "identifying", "plan"], ["plan", "planning", "plan"],
  ["read_live", "readingRehearsalLive", "rehearse"],
] as const) {
  test(`${step} keeps its exit 75 diagnostic after three attempts`, async t => {
    const app = await project(t)
    await app.control({ behavior: { [phase]: "temporary-diagnostic" } })
    const failed = verdict(app.run(command), 75, "failed")
    assert.equal(failed.reason, "provider-unavailable")
    assert.equal(failed.next, "release rehearse")
    assert.deepEqual((await app.history()).filter(row => row.step === step).map(row => row.attempt), [1, 2, 3])
  })
}

test("plan keeps a diagnostic on a named failure and falls back to plan without one", async t => {
  const app = await project(t)
  await app.control({ behavior: { identifying: "failed-diagnostic" } })
  const failed = verdict(app.run("plan"), 1, "failed")
  assert.equal(failed.reason, "provider-error")
  assert.equal(failed.next, "release rehearse")
  await app.control({ behavior: { identifying: "temporary" } })
  const temporary = verdict(app.run("plan"), 75, "failed")
  assert.equal(temporary.reason, "identify-temporary")
  assert.equal(temporary.next, "release plan")
})

test("steps read a test vault from LANE_MACHINE_HOME when HOME points elsewhere", async t => {
  const app = await project(t, "fleet")
  const machineHome = join(app.cwd, "agy-lane-home")
  const otherHome = join(app.cwd, "other-home")
  const wrapperPath = fileURLToPath(new URL("./fixtures/bwrun", import.meta.url))
  await mkdir(machineHome, { recursive: true })
  await mkdir(otherHome, { recursive: true })
  await writeFile(join(machineHome, ".fixture-vault.json"), JSON.stringify({
    FACTORY_TEST_ESTATE_RELEASE_SECRET: "fixture-only-dummy-value",
  }))
  app.env.LANE_MACHINE_HOME = machineHome
  app.env.HOME = otherHome
  app.env.PATH = `${join(wrapperPath, "..")}:${app.env.PATH}`
  await app.control({ requireMachineHomeVault: true })

  verdict(app.run("plan"), 0, "planned")
})

test("verification keeps a failed step's diagnostic while holding the release", async t => {
  const app = await project(t)
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  await app.control({ behavior: { verifying: "temporary-diagnostic" } })
  const held = verdict(app.run("verify", live.release), 3, "held")
  assert.equal(held.reason, "provider-unavailable")
  assert.equal(held.next, "release rehearse")
})

test("a changed plan refuses before provider writes; plan and CLI refusals are read-only", async t => {
  const app = await project(t)
  verdict(app.run("plan"), 0, "planned")
  assert.equal(await app.store.latest("acme/web:test"), undefined)
  verdict(app.run("resume", "../../wrong"), 10, "refused")
  assert.equal(await app.store.latest("acme/web:test"), undefined)
  const rehearsed = verdict(app.run("rehearse"), 0, "rehearsed")
  await app.control({ planHash: "changed" })
  const refused = verdict(app.run("ship"), 10, "refused")
  assert.equal(refused.release, rehearsed.release)
  assert.equal(refused.reason, "plan-changed")
  assert.equal(refused.next, "release rehearse")
  assert.equal((await app.history()).some(row => row.mode === "do"), false)
})

test("rehearsal stops before writes when the upload check lacks a variable, then resumes", async t => {
  const app = await project(t)
  await app.control({ requireUploadEnv: true })
  const refused = verdict(app.run("rehearse"), 10, "refused")
  assert.ok(refused.release)
  assert.equal(refused.failedAt, "checkingRehearsalUpload")
  assert.equal(refused.reason, "missing-FIXTURE_STEP_TOKEN")
  assert.equal(refused.next, `release resume ${refused.release}`)
  assert.deepEqual(verdict(app.run("status", refused.release), 0, "refused"), refused)
  const before = await app.history()
  assert.deepEqual(before.map(row => [row.step, row.mode, row.rehearsal]), [
    ["identify", "read", undefined], ["plan", "read", undefined], ["read_live", "read", undefined],
    ["migrate", "check", true], ["upload", "check", true],
  ])
  await assert.rejects(readFile(join(app.cwd, "provider.json")), { code: "ENOENT" })
  assert.equal(refused.rehearsalProbes?.migrate?.outcome, "notDone")
  assert.equal(refused.rehearsalProbes?.upload?.outcome, "refused")
  assert.deepEqual((await app.store.read(refused.release))?.context.rehearsalProbes, refused.rehearsalProbes)

  await app.configure({ pass_env: ["FIXTURE_STEP_TOKEN"] })
  const resumed = verdict(app.run("resume", refused.release), 0, "rehearsed")
  assert.equal(resumed.release, refused.release)
  assert.equal(resumed.rehearsalProbes?.upload?.outcome, "notDone")
  assert.equal(resumed.rehearsalProbes?.verify?.outcome, "done")
  const history = await app.history()
  assert.equal(history[before.length]?.state, "checkingRehearsalUpload")
  assert.equal(history.some(row => row.mode === "do"), false)
  const shipped = verdict(app.run("ship"), 0, "live")
  assert.equal(shipped.preflight, "reused")
  assert.deepEqual(shipped.rehearsalProbes, resumed.rehearsalProbes)
  assert.ok((await app.history()).slice(history.length).every(row => !row.rehearsal))
})

test("rehearsal accepts pending and done checks and skips an unconfigured migration", async t => {
  const app = await project(t)
  const deploy = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(
    await readFile(join(app.cwd, "deploy.json"), "utf8"),
  )
  assert.ok(deploy.release)
  await app.configure({ steps: { ...deploy.release.steps, migrate: undefined } })
  await app.control({ rehearsalChecks: { upload: "pending", rollback: "done" }, verify: "unknown" })
  const rehearsed = verdict(app.run("rehearse"), 0, "rehearsed")
  const probes = rehearsed.rehearsalProbes
  assert.ok(probes)
  assert.deepEqual(Object.entries(probes).map(([step, probe]) => [step, probe.outcome]), [
    ["upload", "pending"], ["rollback", "done"], ["verify", "done"],
  ])
  assert.ok(Object.values(probes).every(probe => Number.isInteger(probe.durationMs) && probe.durationMs >= 0))
  assert.deepEqual((await app.history()).filter(row => row.rehearsal).map(row => [row.step, row.mode]), [
    ["upload", "check"], ["rollback", "check"], ["verify", "read"],
  ])
  await assert.rejects(readFile(join(app.cwd, "provider.json")), { code: "ENOENT" })
})

for (const [behavior, code, state, reason, outcome, attempts] of [
  ["temporary-diagnostic", 75, "failed", "provider-unavailable", "temporary", 3],
  ["failed", 1, "failed", "upload-exit-1", "failed", 1],
  ["invalid-json", 5, "rehearsalProbeCrashed", "upload-invalid-response", "crash", 1],
  ["timeout", 5, "rehearsalProbeCrashed", "upload-timed-out", "crash", 1],
] as const) {
  test(`inline rehearsal records an upload probe ${behavior} before writes`, async t => {
    const app = await project(t)
    await app.configure({ step_timeout_seconds: 1 })
    await app.control({ behavior: { checkingRehearsalUpload: behavior } })
    const failed = verdict(app.run("ship"), code, state)
    assert.ok(failed.release)
    assert.equal(failed.failedAt, "checkingRehearsalUpload")
    assert.equal(failed.reason, reason)
    assert.equal(failed.next, code === 75 ? "release rehearse" : `release resume ${failed.release}`)
    assert.equal(failed.rehearsalProbes?.upload?.outcome, outcome)
    assert.equal(failed.rehearsalProbes?.rollback, undefined)
    assert.deepEqual(verdict(app.run("status", failed.release), 0, state), failed)
    const history = await app.history()
    assert.equal(history.filter(row => row.step === "upload").length, attempts)
    assert.equal(history.some(row => row.mode === "do"), false)
    if (behavior === "timeout") {
      await app.control({})
      verdict(app.run("resume", failed.release), 0, "live")
      assert.equal((await app.history())[history.length]?.state, "checkingRehearsalUpload")
    }
  })
}

test("a rehearsal saved by an older bundle can resume and must be probed before ship", async t => {
  const app = await project(t)
  const rehearsed = verdict(app.run("rehearse"), 0, "rehearsed")
  assert.ok(rehearsed.release)
  const saved = await app.store.read(rehearsed.release)
  assert.ok(saved)
  const legacy = { ...saved, context: { ...saved.context, rehearsalProbes: undefined } }
  await app.store.write({ ...legacy, seq: saved.seq + 1 }, saved.seq)

  await app.control({ requireUploadEnv: true })
  const refused = verdict(app.run("ship"), 10, "refused")
  assert.notEqual(refused.release, saved.id)
  assert.equal(refused.failedAt, "checkingRehearsalUpload")
  assert.equal((await app.history()).some(row => row.mode === "do"), false)

  await app.configure({ pass_env: ["FIXTURE_STEP_TOKEN"] })
  const resumed = verdict(app.run("resume", saved.id), 0, "rehearsed")
  assert.equal(resumed.release, saved.id)
  assert.equal(resumed.rehearsalProbes?.verify?.outcome, "done")
})

test("the bundle writes its package version and accepts v0.3.0 journals stamped 1.0.0", async t => {
  const directory = await mkdtemp(join(tmpdir(), "release-bundle-"))
  t.after(async () => { await rm(directory, { recursive: true, force: true }) })
  const bundle = join(directory, "release.mjs")
  const version = "1.0.1"
  const packagePath = fileURLToPath(new URL("../package.json", import.meta.url))
  await build({
    entryPoints: [cli], bundle: true, platform: "node", target: "node24", format: "esm", outfile: bundle,
    plugins: [{
      name: "fixture-package-version",
      setup(build) {
        build.onLoad({ filter: /package\.json$/ }, ({ path }) => path === packagePath
          ? { contents: JSON.stringify({ version }), loader: "json" }
          : undefined)
      },
    }],
  })
  const app = await project(t, "github-actions", bundle)
  await app.configure({ machine: "v0.3.0" })
  await app.control({ behavior: { uploading: "failed-readback" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  const saved = await app.store.read(failed.release)
  assert.ok(saved)
  assert.equal(saved.machineVersion, version)
  assert.equal(saved.machineRef, "v0.3.0")
  await app.store.write({ ...saved, machineVersion: "1.0.0", seq: saved.seq + 1 }, saved.seq)

  await app.control({})
  verdict(app.run("resume", saved.id), 0, "live")
  verdict(app.run("verify", saved.id), 0, "verified")
  verdict(app.run("rollback", saved.id), 0, "rolledBack")
})

test("the clock stops at live and unknown verification holds without a rollback write", async t => {
  const app = await project(t)
  await app.control({ verify: "unknown" })
  const live = verdict(app.run("ship", "--instruction-at", "2026-01-01T00:00:00Z"), 0, "live")
  assert.ok(live.release)
  assert.equal(live.overCeiling, true)
  const held = verdict(app.run("verify", live.release), 3, "held")
  assert.equal(held.toLiveMs, live.toLiveMs)
  assert.equal((await app.history()).some(row => row.state === "rollingBack"), false)
  const rolledback = verdict(app.run("rollback", live.release), 0, "rolledBack")
  assert.equal(rolledback.toLiveMs, live.toLiveMs)
})

test("named environments preserve plan refusal fixes and use the saved route for commands by ID", async t => {
  const app = await project(t)
  const path = join(app.cwd, "deploy.json")
  const deploy = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(await readFile(path, "utf8"))
  assert.ok(deploy.release)
  assert.ok(deploy.environment)
  const legacy = verdict(app.run("rehearse"), 0, "rehearsed")
  assert.ok(legacy.release)
  const production = { ...deploy.release, route: "acme/web:production" }
  await writeFile(path, JSON.stringify({
    project: deploy.project,
    environments: {
      [deploy.environment]: deploy.release,
      staging: { ...deploy.release, route: "acme/web:staging", steps: { ...deploy.release.steps, migrate: undefined } },
      production,
    },
  }))
  for (const command of ["plan", "rehearse", "ship", "status", "rollback"]) {
    const refused = verdict(app.run(command), 10, "refused")
    assert.equal(refused.reason, "environment-required")
    assert.match(refused.next ?? "", /production.*staging/)
  }
  assert.equal(verdict(app.run("plan", "--env", "missing"), 10, "refused").reason, "unknown-environment")
  verdict(app.run("plan", "--env=production"), 0, "planned")
  await app.control({ behavior: { planning: "refuse" } })
  const refusedPlan = verdict(app.run("plan", "--env=production"), 10, "refused")
  assert.equal(refusedPlan.reason, "fixture-refusal")
  assert.equal(refusedPlan.next, "release rehearse")
  await app.control({ behavior: { planning: "temporary" } })
  const temporaryPlan = verdict(app.run("plan", "--env=production"), 75, "failed")
  assert.equal(temporaryPlan.next, "release plan --env production")
  await app.control({})
  const staged = verdict(app.run("rehearse", "--env", "staging"), 0, "rehearsed")
  assert.ok(staged.release)
  assert.equal(staged.rehearsalProbes?.migrate, undefined)
  assert.equal((await app.store.read(staged.release))?.route, "acme/web:staging")
  assert.equal((await app.store.read(staged.release))?.env, "staging")
  assert.equal(verdict(app.run("status", "--env", "staging"), 0, "rehearsed").release, staged.release)
  assert.equal(verdict(app.run("status", "--route", "acme/web:staging"), 10, "refused").reason, "environment-required")
  assert.equal(verdict(app.run("status", legacy.release), 0, "rehearsed").release, legacy.release)
  assert.equal(verdict(app.run("resume", legacy.release), 0, "rehearsed").release, legacy.release)

  const live = verdict(app.run("ship", "--env", "staging"), 0, "live")
  assert.equal(live.release, staged.release)
  for (const command of ["status", "resume", "verify", "rollback"]) {
    const refused = verdict(app.run(command, staged.release, "--env", "production"), 10, "refused")
    assert.equal(refused.reason, "release-environment-mismatch")
    assert.equal(refused.next, `release ${command} ${staged.release}`)
  }
  verdict(app.run("verify", staged.release), 0, "verified")
  verdict(app.run("rollback", staged.release), 0, "rolledBack")
  const history = await app.history()
  assert.ok(history.some(row => row.env === "production" && row.state === "plan"))
  assert.ok(history.some(row => row.env === "staging" && row.state === "rollingBack"))
  assert.ok(history.every(row => row.env !== "staging" || row.step !== "migrate"))
})

test("GH_CONFIG_DIR reaches fleet steps only when set", async t => {
  const fleet = await project(t, "fleet")
  await fleet.control({ ghConfigDir: fleet.env.GH_CONFIG_DIR })
  verdict(fleet.run("plan"), 0, "planned")
  delete (fleet.env as NodeJS.ProcessEnv).GH_CONFIG_DIR
  await fleet.control({ ghConfigDir: null })
  verdict(fleet.run("plan"), 0, "planned")

  const actions = await project(t)
  await actions.control({ ghConfigDir: null })
  verdict(actions.run("plan"), 0, "planned")
})

test("LANE_MACHINE_HOME reaches fleet steps unredacted only when set", async t => {
  const fleet = await project(t, "fleet")
  await fleet.control({ laneMachineHome: fleet.env.LANE_MACHINE_HOME, echoLaneMachineHome: true })
  const execution = fleet.run("plan")
  const result = verdict(execution, 0, "planned")
  assert.equal(result.artifact?.location, fleet.env.LANE_MACHINE_HOME)
  assert.match(execution.stderr, /lane-home=\/fixture\/machine-home/)
  assert.doesNotMatch(execution.stderr, /removed the value of LANE_MACHINE_HOME/)

  delete (fleet.env as NodeJS.ProcessEnv).LANE_MACHINE_HOME
  await fleet.control({ laneMachineHome: null })
  verdict(fleet.run("plan"), 0, "planned")

  const actions = await project(t)
  await actions.control({ laneMachineHome: null })
  verdict(actions.run("plan"), 0, "planned")
})

test("LANE_MACHINE session variables reach fleet steps when the session bus points elsewhere", async t => {
  const fleet = await project(t, "fleet")
  // The private audio bus replaces the real session bus on the machine, so
  // the LANE_MACHINE_* values must survive distinct from DBUS/XDG_RUNTIME_DIR.
  fleet.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=/fixture/audio-bus"
  fleet.env.XDG_RUNTIME_DIR = "/fixture/audio-runtime"
  fleet.env.LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS = "unix:path=/fixture/real-bus"
  fleet.env.LANE_MACHINE_XDG_RUNTIME_DIR = "/fixture/real-runtime"
  await fleet.control({
    laneMachineDbusSessionBusAddress: fleet.env.LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS,
    laneMachineXdgRuntimeDir: fleet.env.LANE_MACHINE_XDG_RUNTIME_DIR,
  })
  verdict(fleet.run("plan"), 0, "planned")

  delete (fleet.env as NodeJS.ProcessEnv).LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS
  delete (fleet.env as NodeJS.ProcessEnv).LANE_MACHINE_XDG_RUNTIME_DIR
  await fleet.control({ laneMachineDbusSessionBusAddress: null, laneMachineXdgRuntimeDir: null })
  verdict(fleet.run("plan"), 0, "planned")

  const actions = await project(t)
  actions.env.LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS = "unix:path=/fixture/real-bus"
  actions.env.LANE_MACHINE_XDG_RUNTIME_DIR = "/fixture/real-runtime"
  await actions.control({ laneMachineDbusSessionBusAddress: null, laneMachineXdgRuntimeDir: null })
  verdict(actions.run("plan"), 0, "planned")
})

test("GIT_CONFIG_PARAMETERS reaches fleet steps, stays out of their logs and not into github-actions steps", async t => {
  const fleet = await project(t, "fleet")
  const value = "'credential.https://github.com.helper=!synthetic-lane-helper'"
  fleet.env.GIT_CONFIG_PARAMETERS = value
  await fleet.control({ gitConfigParameters: value, echoGitConfigParameters: true })
  const execution = fleet.run("plan")
  verdict(execution, 0, "planned")
  assert.match(execution.stderr, /git-config=\[redacted\]/)
  assert.doesNotMatch(execution.stderr, /synthetic-lane-helper/)

  const actions = await project(t)
  actions.env.GIT_CONFIG_PARAMETERS = value
  await actions.control({ gitConfigParameters: null })
  verdict(actions.run("plan"), 0, "planned")
})

test("fleet ship returns at live while detached verification keeps working", async t => {
  const app = await project(t, "fleet")
  await app.configure({ pass_env_prefixes: ["FIXTURE_FLEET_"] })
  await app.control({
    behavior: { verifying: "pause" }, verify: "unknown", verifyDiagnostic: true, requireFleetEnv: true,
  })
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  const log = join(app.cwd, ".release-records", `${live.release}.verify.log`)
  assert.equal(live.verifyLog, log)
  assert.equal((await stat(log)).mode & 0o777, 0o600)
  const waitFor = async (finished: () => Promise<boolean>) => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await finished()) return
      await delay(20)
    }
    assert.fail("Detached verification did not progress")
  }
  const id = live.release
  await waitFor(async () => (await app.store.read(id))?.state === "verifying")
  await mkdir(join(app.cwd, "unpause"))
  await waitFor(async () => (await readFile(log, "utf8")).includes('"state":"held"'))
  const [stderr, stdout] = (await readFile(log, "utf8")).trim().split("\n")
  assert.equal(stderr, "Fixture verification explanation")
  assert.ok(stdout)
  assert.equal(output(stdout).state, "held")
  const journal = await readFile(join(app.cwd, ".release-records", `${id}.json`), "utf8")
  assert.ok(!journal.includes(stderr))
})

test("a second command cannot start provider work while the route is owned", async t => {
  const app = await project(t)
  await app.configure({ step_timeout_seconds: 30 })
  await app.control({ behavior: { uploading: "pause" } })
  const child = spawn(process.execPath, [cli, "ship"], {
    cwd: app.cwd, env: app.env, stdio: ["ignore", "ignore", "pipe"], timeout: 45_000,
  })
  let diagnostics = ""
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics += chunk })
  const closed = once(child, "close")
  try {
    let uploading = false
    for await (const line of createInterface({ input: child.stderr })) {
      if (line.startsWith("RELEASE_RECORD_JSON=") && line.includes('"state":"uploading"')) {
        uploading = true
        break
      }
    }
    assert.ok(uploading, diagnostics)
    verdict(app.run("ship"), 75, "busy")
  } finally {
    await mkdir(join(app.cwd, "unpause"))
    const [status] = await closed
    assert.equal(status, 0, diagnostics)
  }
  assert.equal((await app.history()).filter(row => row.step === "upload" && row.mode === "do").length, 1)
})

test("verification does not block a newer ship or roll the newer release back", async t => {
  const app = await project(t)
  const first = verdict(app.run("ship"), 0, "live")
  assert.ok(first.release)
  await app.control({ behavior: { verifying: "pause" }, verify: "failed" })
  const verify = spawn(process.execPath, [cli, "verify", first.release], {
    cwd: app.cwd, env: app.env, stdio: "ignore",
  })
  const closed = once(verify, "close")
  try {
    const deadline = Date.now() + 5000
    while ((await app.store.read(first.release))?.state !== "verifying") {
      assert.ok(Date.now() < deadline, "Verifier never reached its checkpoint")
      await delay(20)
    }
    const newer = verdict(app.run("ship"), 0, "live")
    assert.notEqual(newer.release, first.release)
    assert.equal(verdict(app.run("status", "--route", "acme/web:test"), 0, "live").release, newer.release)
  } finally {
    await mkdir(join(app.cwd, "unpause"))
    const [status] = await closed
    assert.equal(status, 3)
  }
  const held = await app.store.read(first.release)
  assert.equal(held?.context.failure?.reason, "release-superseded")
  assert.equal((await app.history()).some(row => row.state === "rollingBack"), false)
})

test("a failed verification holds rather than rolls back a release with no write sequence", async t => {
  const app = await project(t)
  const first = verdict(app.run("ship"), 0, "live")
  assert.ok(first.release)
  const saved = await app.store.read(first.release)
  assert.equal(saved?.context.writeSeq, 1)
  const context = { ...saved?.context }
  delete context.writeSeq
  await app.store.write({ ...saved!, seq: saved!.seq + 1, context }, saved!.seq)
  await app.control({ verify: "failed" })
  app.run("verify", first.release)
  const held = await app.store.read(first.release)
  assert.equal(held?.state, "held")
  assert.equal(held?.context.failure?.reason, "release-order-unknown")
  assert.equal(held?.context.failure?.next, `release rollback ${first.release}`)
  assert.equal((await app.history()).some(row => row.state === "rollingBack"), false)
})

test("a timed-out write step crashes at its checkpoint and can resume", async t => {
  const app = await project(t)
  await app.configure({ step_timeout_seconds: 1 })
  await app.control({ behavior: { migrating: "timeout" } })
  const crashed = verdict(app.run("ship"), 5, "migrateCrashed")
  assert.equal(crashed.failedAt, "migrating")
  assert.ok(crashed.release)
  await app.control({})
  verdict(app.run("resume", crashed.release), 0, "live")
})

const thirdLive = { commit: "c".repeat(40), deployment: "outside", activatedAt: "2026-01-03T00:00:00.000Z" }

async function putThirdLiveLive(app: Awaited<ReturnType<typeof project>>) {
  const path = join(app.cwd, "provider.json")
  const provider = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>
  await writeFile(path, JSON.stringify({ ...provider, live: thirdLive }))
}

for (const path of ["verify", "rollback"] as const) {
  test(`a third version made live elsewhere is left alone by ${path === "verify" ? "failed verification" : "a typed rollback"}`, async t => {
    const app = await project(t)
    const live = verdict(app.run("ship"), 0, "live")
    assert.ok(live.release)
    const saved = await app.store.read(live.release).catch(() => undefined)
    assert.notEqual(saved?.context.rollbackPoint?.services.web?.commit, thirdLive.commit)
    await putThirdLiveLive(app)
    if (path === "verify") await app.control({ verify: "failed" })
    const before = await app.history()
    // The refusal is asked before anything is saved (t44918): a typed
    // rollback is refused leaving the record unchanged; a failed verify
    // holds with what it found instead of stranding in rollingBack.
    const stopped = path === "verify"
      ? verdict(app.run("verify", live.release), 3, "held")
      : verdict(app.run("rollback", live.release), 10, "refused")
    assert.match(stopped.reason ?? "", /live/)
    assert.ok(stopped.reason?.includes(thirdLive.commit) || stopped.reason?.includes("outside"),
      `reason should say which version is live: ${stopped.reason}`)
    assert.equal(stopped.next, `release status ${live.release}`)
    const added = (await app.history()).slice(before.length)
    assert.ok(added.every(row => row.mode === "read"), JSON.stringify(added))
    if (path === "verify") {
      assert.ok(added.some(row => row.step === "read_live" && row.state === "verifying"), JSON.stringify(added))
    } else {
      // The only ask before the refusal is the read_live that finds the
      // foreign version; it runs from the saved record, saved nowhere.
      assert.equal(added.length, 1, JSON.stringify(added))
      assert.equal(added[0]?.step, "read_live")
      assert.equal(added[0]?.state, "live")
    }
    assert.equal((await app.history()).some(row => row.step === "rollback" && row.mode === "do"), false)
    const provider = JSON.parse(await readFile(join(app.cwd, "provider.json"), "utf8"))
    assert.deepEqual(provider.live, thirdLive)
    if (path === "verify") {
      assert.equal((await app.store.read(live.release))?.context.failure?.reason, stopped.reason)
    } else {
      // A refused typed rollback saves nothing, failure included.
      assert.equal((await app.store.read(live.release))?.context.failure, undefined)
    }
  })
}

test("a partial rollback reports failure and resumes from rollback readback", async t => {
  const app = await project(t)
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  await app.control({ verify: "failed", rollbackMismatch: true })
  const failed = verdict(app.run("verify", live.release), 4, "rollbackFailed")
  assert.equal(failed.failedAt, "rollingBack")
  assert.equal(failed.reason, "rollback-readback-mismatch")
  const before = await app.history()
  await app.control({})
  verdict(app.run("resume", live.release), 2, "rolledBack")
  const history = await app.history()
  assert.ok(history.slice(before.length).every(row => row.step === "rollback" && row.mode === "check"))
  assert.equal(history.filter(row => row.step === "rollback" && row.mode === "do").length, 1)
})

test("verification returns 75 for temporary rollback failure and a refused retry returns 4", async t => {
  const app = await project(t)
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  await app.control({ verify: "failed", behavior: { rollingBack: "temporary" } })
  verdict(app.run("verify", live.release), 75, "rollbackFailed")
  verdict(app.run("status", live.release), 0, "rollbackFailed")
  await app.control({ behavior: { rollingBack: "refuse" } })
  verdict(app.run("resume", live.release), 4, "rollbackFailed")
})

for (const command of ["rollback", "resume"]) {
  test(`${command} continues rollback after its wait deadline without a second write`, async t => {
    const app = await project(t)
    await app.configure({ step_wait_seconds: { rollback: 1 } })
    const live = verdict(app.run("ship"), 0, "live")
    assert.ok(live.release)
    await app.control({ pendingChecks: { rollback: 1000 } })
    const interrupted = verdict(app.run("rollback", live.release), 75, "rollbackFailed")
    assert.equal(interrupted.failedAt, "rollingBack")
    assert.equal(interrupted.next, `release resume ${live.release}`)
    assert.equal((await app.store.read(live.release))?.context.failure?.kind, "temporary")
    const before = await app.history()
    await app.control({})
    verdict(app.run(command, live.release), 0, "rolledBack")
    const history = await app.history()
    assert.equal(history[before.length]?.mode, "check")
    assert.equal(history[before.length]?.state, "rollingBack")
    assert.equal(history.filter(row => row.step === "rollback" && row.mode === "do").length, 1)
  })
}

test("an in-progress upload and live readback are polled without a second write", async t => {
  const app = await project(t)
  await app.control({ pendingChecks: { upload: 4 }, earlyLiveReads: 4 })
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  const history = await app.history()
  assert.deepEqual(history.filter(row => row.state === "uploading").map(row => row.mode), [
    "check", "do", "check", "check", "check", "check", "check",
  ])
  assert.equal(history.filter(row => row.state === "promoting").length, 5)
  assert.deepEqual(await readUploadIssue(app, live.release), { count: 1, evidence: { deploymentId: live.release } })
})

test("pending upload past its deadline resumes from check without issuing do again", async t => {
  const app = await project(t)
  await app.configure({ step_wait_seconds: { upload: 1 } })
  await app.control({ pendingChecks: { upload: 1000 } })
  const failed = verdict(app.run("ship"), 75, "failed")
  assert.ok(failed.release)
  assert.equal(failed.failedAt, "uploading")
  assert.equal(failed.next, `release resume ${failed.release}`)
  const saved = await app.store.read(failed.release)
  assert.equal(saved?.context.failure?.kind, "temporary")
  assert.deepEqual(await readUploadIssue(app, failed.release), { count: 1, evidence: { deploymentId: failed.release } })
  const before = await app.history()
  await app.control({})
  verdict(app.run("resume", failed.release), 0, "live")
  const history = await app.history()
  assert.equal(history[before.length]?.mode, "check")
  assert.equal(history[before.length]?.state, "uploading")
  assert.equal(history.filter(row => row.step === "upload" && row.mode === "do").length, 1)
  assert.deepEqual(await readUploadIssue(app, failed.release), { count: 1, evidence: { deploymentId: failed.release } })
})

test("a check that confirms no write started allows a new durably recorded do", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "lost-before-start" } })
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  const history = (await app.history()).filter(row => row.state === "uploading")
  assert.equal(history[0]?.mode, "check")
  assert.deepEqual(history.filter(row => row.mode === "do").map(row => row.issued), [1, 2])
  const retry = history.findIndex(row => row.mode === "do" && row.issued === 2)
  assert.equal(history[retry - 1]?.mode, "check")
  assert.equal(history[retry - 1]?.issuedInputCount, 1)
  assert.equal(history[retry + 1]?.issuedInputCount, 2)
})

test("listed job secrets and standard run metadata reach steps without entering the journal", async t => {
  const app = await project(t)
  await app.configure({ pass_env: ["FIXTURE_STEP_TOKEN"], pass_env_prefixes: ["FIXTURE_FLEET_"] })
  await app.control({ requireEnv: true })
  const execution = app.run("ship")
  const live = verdict(execution, 0, "live")
  assert.ok(live.release)
  const journal = await readFile(join(app.cwd, ".release-records", `${live.release}.json`), "utf8")
  for (const value of [app.env.FIXTURE_STEP_TOKEN, app.env.FIXTURE_PRIVATE_MARKER, app.env.GITHUB_TOKEN]) {
    assert.ok(!execution.stdout.includes(value))
    assert.ok(!execution.stderr.includes(value))
    assert.ok(!journal.includes(value))
  }
})

test("a step that echoes a listed credential cannot leak it to the journal, result, logs or notify", async t => {
  for (const place of ["github-actions", "fleet"] as const) {
    for (const behavior of [{}, { uploading: "refuse-secret" }]) {
      const app = await project(t, place)
      await writeFile(join(app.cwd, "notify"), "#!/bin/sh\ncat >> notifications.jsonl\n", { mode: 0o700 })
      await app.configure({ pass_env: ["FIXTURE_STEP_TOKEN"], notify: "notify" })
      await app.control({ leakSecret: true, behavior })
      const refusing = "uploading" in behavior
      const execution = app.run("ship")
      const result = verdict(execution, refusing ? 10 : 0, refusing ? "refused" : "live")
      assert.ok(result.release)
      const journal = await readFile(join(app.cwd, ".release-records", `${result.release}.json`), "utf8")
      const notices = await readFile(join(app.cwd, "notifications.jsonl"), "utf8").catch(() => "")
      for (const text of [execution.stdout, execution.stderr, journal, notices]) {
        assert.ok(!text.includes(app.env.FIXTURE_STEP_TOKEN), text)
      }
      assert.match(execution.stderr, /provider accepted token=\[redacted\]/)
      assert.match(execution.stderr, /removed the value of FIXTURE_STEP_TOKEN from the (identify|upload) step's output/)
      if (refusing) {
        assert.equal(result.reason, "token-[redacted]-rejected")
        assert.ok(notices.includes("token-[redacted]-rejected"))
      } else {
        assert.equal(result.artifact?.location, "https://artifacts.example/web.tgz?token=[redacted]")
      }
    }
  }
})

test("encoded credentials stay out of refusal details, workflow records, logs and notifications", async t => {
  const app = await project(t)
  app.env.FIXTURE_STEP_TOKEN = "fake >>>? dummy!!"
  await writeFile(join(app.cwd, "notify"), "#!/bin/sh\ncat > notice.json\n", { mode: 0o700 })
  await app.configure({ pass_env: ["FIXTURE_STEP_TOKEN"], notify: "notify" })
  await app.control({ leakSecret: "encoded", behavior: { uploading: "refuse-secret" } })
  const execution = app.run("ship")
  const result = verdict(execution, 10, "refused")
  const masked = "[redacted] | [redacted] | [redacted] | [redacted] | [redacted] | Basic [redacted]"
  assert.equal(result.reason, `token-${masked}-rejected`)
  const records = execution.stderr.split("\n").filter(line => line.startsWith("RELEASE_RECORD_JSON="))
  const diagnostics = execution.stderr.split("\n").filter(line => line.startsWith("provider accepted"))
  const journal = await readFile(join(app.cwd, ".release-records", `${result.release}.json`), "utf8")
  const notice = await readFile(join(app.cwd, "notice.json"), "utf8")
  for (const text of [execution.stdout, journal, records.join("\n"), diagnostics.join("\n"), notice]) {
    assert.ok(text.includes(masked))
    assert.doesNotMatch(text, /ZmFrZSA|dGVzdC11c2Vy|fake\+/)
  }
})

test("a credential split across two stderr writes is still removed", () => {
  const secrets = secretsFrom({ TOKEN: "abc/def+ghi=" }, ["TOKEN"])
  let written = ""
  const lines = lineRedactor(secrets, text => { written += text })
  for (const chunk of ["one abc/d", "ef+ghi= two\nthree abc%2Fdef", "%2Bghi%3D", " four"]) lines.push(chunk)
  lines.flush()
  assert.equal(written, "one [redacted] two\nthree [redacted] four")
})

test("a JSON-escaped credential in streamed stderr is removed in any escape spelling", () => {
  const secrets = secretsFrom({ TOKEN: "abc/def+ghi=" }, ["TOKEN"])
  let written = ""
  const lines = lineRedactor(secrets, text => { written += text })
  for (const chunk of ["one \\u0061bc\\/def\\u002Bghi\\u003D two\n", "three abc\\/def+ghi= four\n", "five \\u00", "61bc\\u002f\\u0064ef\\u002bghi\\u003d six\n"]) {
    lines.push(chunk)
  }
  lines.flush()
  assert.equal(written, "one [redacted] two\nthree [redacted] four\nfive [redacted] six\n")
})

test("stderr masks split Basic credentials and padding without hiding unrelated messages", () => {
  const value = "dummy\r\ncredential"
  const secrets = secretsFrom({ TOKEN: value }, ["TOKEN"])
  const unrelated = "Basic YXBwOm90aGVy"
  const header = "bAsIc " + Buffer.from("app:" + value).toString("base64")
  const encoded = Buffer.from(value).toString("base64")
  const message = `${header}\n${encoded}\n${value}\n${unrelated}\nBasic %invalid`
  for (let split = 1; split < message.length; split++) {
    let written = ""
    const lines = lineRedactor(secrets, text => { written += text })
    lines.push(message.slice(0, split))
    lines.push(message.slice(split))
    lines.flush()
    assert.equal(written, `bAsIc [redacted]\n[redacted]\n[redacted]\n${unrelated}\nBasic %invalid`)
  }
})

test("Base64 forms at every offset, escaped first, and Authorization headers stay hidden", () => {
  const value = "fake >>>? dummy!!"
  const secrets = secretsFrom({ TOKEN: value }, ["TOKEN"])
  const encode = (text: string) => Buffer.from(text).toString("base64")
  const jsonEscaped = JSON.stringify(value).slice(1, -1)
  const urlForm = new URLSearchParams({ v: value }).toString().slice("v=".length)
  const uriForm = encodeURIComponent(value)
  // Each form alone, and inside "user:<value>" at each byte offset ("", "a:",
  // "aa:", "aaa:" and a named user), stands for the value and must not survive.
  const spellings = [value, jsonEscaped, urlForm, uriForm]
  for (const spelling of spellings) {
    for (const prefix of ["", "a:", "aa:", "aaa:", "test-user:"]) {
      const cleaned = redactOutput(encode(prefix + spelling), secrets).text
      assert.ok(!cleaned.includes(encode(spelling)), `${JSON.stringify(prefix)} ${JSON.stringify(spelling)}: ${cleaned}`)
      assert.ok(!cleaned.includes(spelling), `${JSON.stringify(prefix)}: ${cleaned}`)
    }
  }
  // No window of the encoding at any offset decodes back to six or more
  // characters of the value.
  const windows = (text: string) => Array.from({ length: text.length - 7 }, (_, at) => text.slice(at, at + 8))
  for (const prefix of ["", "a:", "aa:", "aaa:", "test-user:"]) {
    const cleaned = redactOutput(encode(prefix + value), secrets).text.replaceAll("[redacted]", "")
    for (const window of windows(encode(prefix + value))) {
      if (!cleaned.includes(window)) continue
      const decoded = Buffer.from(window, "base64").toString("utf8")
      assert.ok(!decoded.includes(value.slice(0, 6)), `${prefix} window ${window}`)
    }
  }
  // Whatever follows Authorization: is hidden, listed credential or not,
  // as curl -v prints it and as a JSON key carries it.
  const headers: Array<[string, string]> = [
    [`Authorization: Basic ${encode("test-user:" + value)}`, "Authorization: Basic [redacted]"],
    [`> Authorization: Bearer ${value}`, `> Authorization: [redacted]`],
    [`Authorization: Bearer totally-unlisted-token-value`, "Authorization: [redacted]"],
    [`authorization: basic ${encode("someone:unlisted-password")}`, "authorization: [redacted]"],
    [`{"authorization":"Bearer abcdefghijklmnop"}`, `{"authorization":"[redacted]"}`],
  ]
  for (const [input, expected] of headers) {
    assert.equal(redactOutput(input, secrets).text, expected, input)
  }
  // An empty or already hidden Authorization value is left alone.
  for (const untouched of ["Authorization:", "Authorization: [redacted]", "Authorization: Basic [redacted]"]) {
    assert.equal(redactOutput(untouched, secrets).text, untouched, untouched)
  }
})

async function readUploadIssue(app: Awaited<ReturnType<typeof project>>, id: string) {
  const issue = (await app.store.read(id))?.context.doIssued?.upload
  assert.ok(issue && typeof issue === "object")
  return { count: issue.count, evidence: issue.evidence }
}

test("stale checks receive the issued deployment ID and do not repeat the write", async t => {
  const app = await project(t)
  await app.configure({ write_settle_ms: 2000 })
  await app.control({ laggingChecks: 2 })
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  const history = (await app.history()).filter(row => row.state === "uploading")
  assert.deepEqual(history.map(row => row.mode), ["check", "do", "check", "check", "check"])
  assert.deepEqual(history.slice(2).map(row => [row.issuedInputCount, row.issuedDeployment]), [
    [1, live.release], [1, live.release], [1, live.release],
  ])
  assert.deepEqual(await readUploadIssue(app, live.release), { count: 1, evidence: { deploymentId: live.release } })
})

test("an invisible write is spaced by the settle time and capped across resume", async t => {
  const app = await project(t)
  const settleMs = 300
  await app.configure({ write_settle_ms: settleMs })
  await app.control({ hideWrite: true })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  assert.equal(failed.failedAt, "uploading")
  assert.equal(failed.reason, "upload-write-not-visible")
  assert.equal(failed.next, `release resume ${failed.release}`)
  const before = await app.history()
  const writes = before.filter(row => row.step === "upload" && row.mode === "do")
  assert.deepEqual(writes.map(row => row.issued), [1, 2, 3])
  const issueTimes = writes.map(row => Date.parse(row.issuedAt ?? ""))
  for (const [index, time] of issueTimes.slice(1).entries()) {
    assert.ok(time - (issueTimes[index] ?? NaN) >= settleMs)
  }
  assert.deepEqual(await readUploadIssue(app, failed.release), { count: 3, evidence: { deploymentId: failed.release } })

  const resumed = verdict(app.run("resume", failed.release), 1, "failed")
  assert.equal(resumed.reason, failed.reason)
  const after = (await app.history()).slice(before.length)
  assert.deepEqual(after.map(row => [row.step, row.mode, row.issuedInputCount]), [["upload", "check", 3]])

  await app.control({})
  verdict(app.run("resume", failed.release), 0, "live")
  assert.equal((await app.history()).filter(row => row.step === "upload" && row.mode === "do").length, 3)
})

test("a kill after do returned preserves its ID for readback on resume", async t => {
  const app = await project(t)
  await app.configure({ write_settle_ms: 2000 })
  await app.control({ killReadback: true, laggingChecks: 2 })
  const interrupted = app.run("ship")
  assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr)

  const saved = await app.store.latest("acme/web:test")
  assert.ok(saved)
  assert.equal(saved.state, "uploading")
  assert.deepEqual(await readUploadIssue(app, saved.id), { count: 1, evidence: { deploymentId: saved.id } })
  const before = await app.history()
  assert.equal(before.at(-1)?.issuedDeployment, saved.id)

  verdict(app.run("resume", saved.id), 0, "live")
  const history = await app.history()
  assert.equal(history.filter(row => row.step === "upload" && row.mode === "do").length, 1)
  const checks = history.slice(before.length).filter(row => row.step === "upload")
  assert.deepEqual(checks.map(row => [row.mode, row.issuedInputCount, row.issuedDeployment]), [
    ["check", 1, saved.id], ["check", 1, saved.id], ["check", 1, saved.id],
  ])
})

test("ship reruns expired probes before either write and can retry the release", async t => {
  const app = await project(t)
  await app.configure({ rehearsal_max_age_seconds: 900 })
  const rehearsed = verdict(app.run("rehearse"), 0, "rehearsed")
  assert.ok(rehearsed.release)
  const saved = await app.store.read(rehearsed.release)
  assert.ok(saved)
  await app.control({ behavior: { checkingRehearsalRollback: "refuse" } })
  const before = (await app.history()).length

  const expiredAt = "2000-01-01T00:00:00.000Z"
  const expire = (probe: NonNullable<typeof rehearsed.rehearsalProbes>["migrate"]) =>
    probe && { ...probe, checkedAt: expiredAt }
  await app.store.write({
    ...saved, seq: saved.seq + 1,
    context: {
      ...saved.context,
      rehearsalProbes: {
        migrate: expire(rehearsed.rehearsalProbes?.migrate),
        upload: expire(rehearsed.rehearsalProbes?.upload),
        rollback: expire(rehearsed.rehearsalProbes?.rollback),
        verify: expire(rehearsed.rehearsalProbes?.verify),
      },
    },
  }, saved.seq)
  const stopped = verdict(app.run("ship"), 10, "refused")
  assert.equal(stopped.release, saved.id)
  assert.equal(stopped.preflight, "ran")
  assert.equal(stopped.failedAt, "checkingRehearsalRollback")
  assert.equal(stopped.reason, "fixture-refusal")
  assert.equal(stopped.next, "release rehearse")
  await assert.rejects(readFile(join(app.cwd, "provider.json")), { code: "ENOENT" })

  await app.control({})
  const live = verdict(app.run("ship"), 0, "live")
  assert.equal(live.release, saved.id)
  assert.equal(live.preflight, "ran")
  const history = await app.history()
  const firstWrite = history.findIndex(call => call.mode === "do")
  assert.deepEqual(history.slice(before, firstWrite).filter(call => call.rehearsal).map(call => call.step),
    ["migrate", "upload", "rollback", "rollback", "verify"])
})

test("resume probes a pre-write checkpoint created without rehearsal evidence", async t => {
  const app = await project(t)
  await app.control({ behavior: { preparingLive: "failed" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  const saved = await app.store.read(failed.release)
  assert.ok(saved)
  await app.store.write({
    ...saved, seq: saved.seq + 1, state: "prepared",
    context: { ...saved.context, failure: undefined, rehearsalProbes: undefined },
  }, saved.seq)
  await app.control({ behavior: { readingRehearsalVerify: "invalid-json" } })
  const stopped = verdict(app.run("resume", saved.id), 5, "rehearsalProbeCrashed")
  assert.equal(stopped.preflight, "ran")
  assert.equal(stopped.reason, "verify-invalid-response")
  await assert.rejects(readFile(join(app.cwd, "provider.json")), { code: "ENOENT" })
})

test("detached ship survives the original process group and status waits for progress", async t => {
  const app = await project(t)
  await app.control({ behavior: { checkingRehearsalUpload: "pause" } })
  // Keep the original group alive after the CLI exits so it can still be killed.
  const parent = spawn("sh", ["-c", '"$@"; exec sleep 30', "fixture", process.execPath, cli, "ship", "--detach"], {
    cwd: app.cwd, env: app.env, stdio: ["ignore", "pipe", "pipe"], detached: true,
  })
  const closed = once(parent, "close")
  assert.ok(parent.pid)
  const lines = createInterface({ input: parent.stdout })
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(5000) })
    process.kill(-parent.pid, "SIGKILL")
    const started = output(line)
    assert.equal(started.state, "started")
    assert.ok(started.release)
    assert.equal(started.next, `release status ${started.release} --wait 600`)
    const log = join(app.cwd, ".release-records", `${started.release}.run.log`)
    assert.equal(started.log, log)
    assert.equal((await stat(log)).mode & 0o777, 0o600)
    const waiting = app.run("status", started.release, "--wait", "1")
    assert.equal(waiting.status, 75)
    assert.equal(output(waiting.stdout).state, "checkingRehearsalUpload")
    verdict(app.run("resume", started.release), 75, "busy")
    await mkdir(join(app.cwd, "unpause"))
    verdict(app.run("status", started.release, "--wait", "5"), 0, "live")
    for (let i = 0; i < 100; i++) {
      if ((await readFile(log, "utf8")).split("\n").some(row => row.includes('"state":"live","failedAt"'))) return
      await delay(20)
    }
    assert.fail("Detached ship did not write its result to the log")
  } finally {
    lines.close()
    if (parent.exitCode === null && parent.signalCode === null) process.kill(-parent.pid, "SIGKILL")
    await closed
  }
})

test("a detach launcher cannot print a listed credential or a header into the log", async t => {
  const app = await project(t, "fleet")
  const token = "fake >>>? dummy!!"
  app.env.FIXTURE_STEP_TOKEN = token
  // The launcher prints a raw token, a curl -v style header and a Base64 form
  // of user:token before exec'ing the worker, as a careless hook might.
  const header = "dGVzdC11c2VyOmZha2UgPj4+PyBkdW1teSEh"
  await writeFile(join(app.cwd, "detach"), `#!/bin/sh
printf '%s\\n' "hook token=${token}"
printf '%s\\n' "> Authorization: Basic ${header}"
printf '%s\\n' "hook done"
exec "$@"
`, { mode: 0o700 })
  await app.configure({ detach: "detach", pass_env: ["FIXTURE_STEP_TOKEN"] })
  const started = verdict(app.run("ship", "--detach"), 0, "started")
  assert.ok(started.release)
  assert.ok(started.log)
  const settled = output(app.run("status", started.release, "--wait", "10").stdout ?? "")
  assert.ok(settled.state === "live" || settled.state === "verified", settled.state)
  const log = join(app.cwd, ".release-records", `${started.release}.run.log`)
  let text = ""
  for (let i = 0; i < 100; i++) {
    text = await readFile(log, "utf8").catch(() => "")
    if (text.includes("hook done") && text.includes('"state":"live"')) break
    await delay(50)
  }
  assert.ok(text.includes("hook token=[redacted]"), text)
  assert.ok(text.includes("Authorization: Basic [redacted]"), text)
  assert.ok(!text.includes(token), text)
  assert.ok(!text.includes(header), text)
  assert.ok(!text.includes("ZmFrZSA"), text)
})

test("a configured launcher starts the after-live checks and the detached worker", async t => {
  const app = await project(t, "fleet")
  await writeFile(join(app.cwd, "detach"), '#!/bin/sh\necho "$3" >> launched.log\nexec "$@"\n', { mode: 0o700 })
  await app.configure({ detach: "detach" })
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  for (let i = 0; i < 200; i++) {
    if ((await app.store.read(live.release))?.state === "verified") break
    await delay(20)
  }
  verdict(app.run("status", live.release), 0, "verified")
  verdict(app.run("rollback", "--detach"), 0, "started")
  verdict(app.run("status", live.release, "--wait", "5"), 0, "rolledBack")
  assert.deepEqual((await readFile(join(app.cwd, "launched.log"), "utf8")).trim().split("\n"), ["verify", "--release-worker"])
})

test("a launcher that fails still starts the after-live checks", async t => {
  const app = await project(t, "fleet")
  await writeFile(join(app.cwd, "detach"), "#!/bin/sh\nexit 1\n", { mode: 0o700 })
  await app.configure({ detach: "detach" })
  const shipped = app.run("ship")
  const live = verdict(shipped, 0, "live")
  assert.ok(live.release)
  assert.match(shipped.stderr, /detach did not start the child/)
  for (let i = 0; i < 200; i++) {
    if ((await app.store.read(live.release))?.state === "verified") break
    await delay(20)
  }
  verdict(app.run("status", live.release), 0, "verified")
  // A release worker is never started twice: a failed launcher stops a detached command.
  assert.notEqual(app.run("rollback", "--detach").status, 0)
  verdict(app.run("status", live.release), 0, "verified")
})

test("notify records failure without replacing the result and notifies again when a resume fails", async t => {
  const app = await project(t)
  await writeFile(join(app.cwd, "notify"), '#!/bin/sh\ncat >> notifications.jsonl\nexit 1\n', { mode: 0o700 })
  await app.configure({ notify: "notify" })
  await app.control({ behavior: { uploading: "failed" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  assert.equal(failed.notify, "failed")
  assert.equal(failed.reason, "upload-exit-1")
  const checkout = await realpath(app.cwd)
  const journal = await realpath(join(app.cwd, ".release-records"))
  const event = {
    ...failed, notify: undefined, event: "failed", command: "ship",
    origin: { host: hostname(), checkout, journal },
    resume: `cd '${checkout}' && RELEASE_JOURNAL_DIR='${journal}' release resume ${failed.release}`,
    log: null,
  }
  const sent = async () => (await readFile(join(app.cwd, "notifications.jsonl"), "utf8")).trim().split("\n")
    .map(line => JSON.parse(line))
  assert.deepEqual(await sent(), [JSON.parse(JSON.stringify(event))])
  // Reading or re-verifying a release that has not moved does not notify again.
  verdict(app.run("status", failed.release), 0, "failed")
  assert.equal((await sent()).length, 1)
  await app.control({ behavior: { promoting: "failed" } })
  const again = verdict(app.run("resume", failed.release), 1, "failed")
  assert.equal(again.notify, "failed")
  assert.deepEqual((await sent()).map(row => row.failedAt), ["uploading", "promoting"])
  await app.control({})
  verdict(app.run("resume", failed.release), 0, "live")
})

test("detached resume and rollback use the saved release and report its log to notify", async t => {
  const app = await project(t)
  await writeFile(join(app.cwd, "notify"), `#!/bin/sh
cat >> notifications.jsonl
printf '%s\\n' '{"done":true,"evidence":{}}'
`, { mode: 0o700 })
  await app.configure({ notify: "notify" })
  await app.control({ behavior: { checkingRehearsalUpload: "refuse" } })
  const stopped = verdict(app.run("ship", "--instruction-at", "2026-01-01T00:00:00Z"), 10, "refused")
  assert.ok(stopped.release)
  await assert.rejects(readFile(join(app.cwd, "notifications.jsonl")), { code: "ENOENT" })
  await app.control({})
  const resumed = verdict(app.run("resume", stopped.release, "--detach"), 0, "started")
  assert.equal(resumed.release, stopped.release)
  assert.ok(resumed.log)
  verdict(app.run("status", stopped.release, "--wait", "5"), 0, "live")
  for (let i = 0; i < 100; i++) {
    if ((await app.store.read(stopped.release))?.context.notifications?.live === "sent") break
    await delay(20)
  }
  const live = verdict(app.run("status", stopped.release), 0, "live")
  assert.equal(live.overCeiling, true)
  assert.equal(live.notify, "sent")
  const payload = JSON.parse(await readFile(join(app.cwd, "notifications.jsonl"), "utf8"))
  assert.equal(payload.event, "live")
  assert.equal(payload.log, resumed.log)

  const rollback = verdict(app.run("rollback", "--detach"), 0, "started")
  assert.equal(rollback.release, stopped.release)
  assert.equal(rollback.log, resumed.log)
  verdict(app.run("status", stopped.release, "--wait", "5"), 0, "rolledBack")
})

test("notify reports a refusal after do and a held verification can resume", async t => {
  const app = await project(t)
  await writeFile(join(app.cwd, "notify"), `#!/bin/sh
cat >> notifications.jsonl
printf '%s\\n' '{"done":true,"evidence":{}}'
`, { mode: 0o700 })
  await app.configure({ notify: "notify" })
  await app.control({ behavior: { uploading: "refuse" } })
  const refused = verdict(app.run("ship"), 10, "refused")
  assert.ok(refused.release)
  assert.equal(refused.notify, "sent")
  await app.control({ verify: "unknown" })
  verdict(app.run("resume", refused.release), 0, "live")
  assert.equal(verdict(app.run("verify", refused.release), 3, "held").notify, "sent")
  await app.control({})
  verdict(app.run("resume", refused.release), 0, "verified")
  const messages = (await readFile(join(app.cwd, "notifications.jsonl"), "utf8")).trim().split("\n")
  assert.deepEqual(messages.map(line => JSON.parse(line).event), ["refused", "held"])
})

test("a notification times out without changing a step crash or retrying its hook", async t => {
  const app = await project(t)
  await writeFile(join(app.cwd, "notify"), '#!/bin/sh\ncat >> notifications.jsonl\nexec sleep 60\n', { mode: 0o700 })
  await app.configure({ notify: "notify" })
  await app.control({ behavior: { checkingRehearsalRollback: "invalid-json" } })
  const stopped = verdict(spawnSync(process.execPath, [cli, "ship"], {
    cwd: app.cwd, env: app.env, encoding: "utf8", timeout: 40_000,
  }), 5, "rehearsalProbeCrashed")
  assert.ok(stopped.release)
  assert.equal(stopped.notify, "failed")
  assert.equal(stopped.reason, "rollback-invalid-response")
  assert.equal(verdict(app.run("status", stopped.release), 0, "rehearsalProbeCrashed").notify, "failed")
  const messages = (await readFile(join(app.cwd, "notifications.jsonl"), "utf8")).trim().split("\n")
  assert.deepEqual(messages.map(line => JSON.parse(line).event), ["rehearsalProbeCrashed"])
})

test("notify locates the release on its host for a failed rehearsal and a failed ship", async t => {
  const app = await project(t)
  await writeFile(join(app.cwd, "notify"), '#!/bin/sh\ncat >> notifications.jsonl\n', { mode: 0o700 })
  await app.configure({ notify: "notify" })
  const bin = join(app.cwd, "bin")
  await mkdir(bin)
  await writeFile(join(bin, "release"), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o700 })

  const checkout = await realpath(app.cwd)
  const notices = async () => (await readFile(join(app.cwd, "notifications.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line))
  const elsewhere = await mkdtemp(join(tmpdir(), "release-elsewhere-"))
  t.after(async () => { await rm(elsewhere, { recursive: true, force: true }) })
  const resumeFrom = (command: string) => spawnSync("sh", ["-c", command], {
    cwd: elsewhere,
    env: { ...app.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: "utf8",
    timeout: 15_000,
  })

  await app.control({ behavior: { checkingRehearsalUpload: "failed" } })
  const rehearsal = verdict(app.run("rehearse"), 1, "failed")
  assert.ok(rehearsal.release)
  const journal = await realpath(join(app.cwd, ".release-records"))
  const [rehearsalNotice] = await notices()
  assert.equal(rehearsalNotice.command, "rehearse")
  assert.equal(rehearsalNotice.event, "failed")
  assert.equal(rehearsalNotice.origin.host, hostname())
  assert.equal(rehearsalNotice.origin.checkout, checkout)
  assert.equal(rehearsalNotice.origin.journal, journal)
  assert.equal(rehearsalNotice.resume,
    `cd '${checkout}' && RELEASE_JOURNAL_DIR='${journal}' release resume ${rehearsal.release}`)
  await app.control({})
  verdict(resumeFrom(rehearsalNotice.resume), 0, "rehearsed")

  await app.control({ behavior: { uploading: "failed" } })
  const ship = verdict(app.run("ship"), 1, "failed")
  assert.ok(ship.release)
  const sent = await notices()
  assert.equal(sent.length, 2)
  const shipNotice = sent.at(-1)
  assert.equal(shipNotice.command, "ship")
  assert.equal(shipNotice.origin.host, hostname())
  assert.equal(shipNotice.origin.checkout, checkout)
  assert.equal(shipNotice.origin.journal, journal)
  await app.control({})
  verdict(resumeFrom(shipNotice.resume), 0, "live")
})

// A failed write blocks every later ship until a newer release has overtaken it.
async function descendant(app: Awaited<ReturnType<typeof project>>) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app.cwd, encoding: "utf8" }).trim()
  git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet",
    "--allow-empty", "-m", "Later commit")
  return git("rev-parse", "HEAD")
}
const served = (commit: string) => JSON.stringify({
  live: { commit, deployment: "later", activatedAt: "2026-02-01T00:00:00.000Z" },
})

test("supersede frees a conclusive write failure that a later live commit has overtaken", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "failed" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  const later = await descendant(app)
  await writeFile(join(app.cwd, "provider.json"), served(later))
  await app.control({})
  assert.equal(verdict(app.run("ship"), 10, "refused").reason, "resume-interrupted-release")
  const superseded = verdict(app.run("supersede", failed.release), 0, "failed")
  assert.equal(superseded.reason, "superseded")
  assert.equal(superseded.retrySafe, false)
  assert.equal(superseded.next, "release ship")
  const kept = await app.store.read(failed.release)
  assert.equal(kept?.state, "failed")
  assert.deepEqual(kept?.context.supersededBy?.services, { web: later })
  const status = verdict(app.run("status", failed.release), 0, "failed")
  assert.equal(status.reason, "superseded")
  assert.equal(status.retrySafe, false)
  assert.equal(status.next, "release ship")
  assert.equal(verdict(app.run("resume", failed.release), 10, "refused").reason, "release-superseded")
  const next = verdict(app.run("ship"), 0, "live")
  assert.notEqual(next.release, failed.release)
  assert.equal((await app.store.read(failed.release))?.state, "failed")
})

test("supersede refuses when live is not a descendant of the failed commit", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "failed" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  assert.equal(verdict(app.run("supersede", failed.release), 10, "refused").reason, "live-not-a-descendant")
  await descendant(app)
  assert.equal(verdict(app.run("supersede", failed.release), 10, "refused").reason, "live-not-a-descendant")
  assert.equal((await app.store.read(failed.release))?.context.supersededBy, undefined)
  await app.control({})
  assert.equal(verdict(app.run("ship"), 10, "refused").reason, "resume-interrupted-release")
})

async function killDuringSlowWrite(app: Awaited<ReturnType<typeof project>>, step: "upload" | "rollback") {
  await app.configure({ step_timeout_seconds: 30 })
  await app.control({ slowWrite: step, verify: step === "rollback" ? "failed" : "ok" })
  const child = spawn(process.execPath, [cli, step === "rollback" ? "rollback" : "ship",
    ...(step === "rollback" ? [verdict(app.run("ship"), 0, "live").release ?? ""] : [])], {
    cwd: app.cwd, env: app.env, stdio: ["ignore", "pipe", "pipe"], detached: true,
  })
  let shown = ""
  child.stdout?.on("data", (chunk: Buffer) => { shown += chunk.toString() })
  child.stderr?.on("data", (chunk: Buffer) => { shown += chunk.toString() })
  const started = join(app.cwd, "slow-started.json")
  for (let i = 0; i < 200; i++) {
    try { await stat(started); break } catch { await delay(100) }
    if (i === 199) assert.fail(`the slow write never started\n${shown.slice(-2000)}`)
  }
  // The worker has confirmed it started. Kill the release and the step separately.
  const stepPid = Number(await readFile(started, "utf8"))
  assert.ok(Number.isInteger(stepPid) && stepPid > 1)
  const closed = once(child, "exit")
  assert.ok(child.kill("SIGKILL"))
  process.kill(stepPid, "SIGKILL")
  assert.equal((await closed)[1], "SIGKILL")
  const saved = await app.store.latest("acme/web:test")
  assert.ok(saved)
  return saved
}

test("a killed slow write resumes once, after the worker it started has ended", async t => {
  const app = await project(t)
  const saved = await killDuringSlowWrite(app, "upload")
  assert.equal(saved.state, "uploading")
  const before = await app.history()
  assert.equal(before.filter(row => row.step === "upload" && row.mode === "do").length, 1)

  // The worker is still writing. Resume waits until it has ended, then carries on without a second write.
  verdict(app.run("resume", saved.id), 0, "live")
  assert.equal((await app.history()).filter(row => row.step === "upload" && row.mode === "do").length, 1)
  const provider = JSON.parse(await readFile(join(app.cwd, "provider.json"), "utf8")) as Record<string, unknown>
  assert.equal(Object.entries(provider).filter(([key, value]) => key.endsWith(":upload") && value === true).length, 1)
})

test("a killed slow rollback resumes once, after the worker it started has ended", async t => {
  const app = await project(t)
  const saved = await killDuringSlowWrite(app, "rollback")
  assert.equal(saved.state, "rollingBack")
  const before = await app.history()
  assert.equal(before.filter(row => row.step === "rollback" && row.mode === "do").length, 1)

  // The worker is still writing. Resume waits until it has ended, then carries on without a second write.
  verdict(app.run("resume", saved.id), 0, "rolledBack")
  assert.equal((await app.history()).filter(row => row.step === "rollback" && row.mode === "do").length, 1)
})

test("rollback waits for an interrupted upload's detached worker before restoring", async t => {
  const app = await project(t)
  const saved = await killDuringSlowWrite(app, "upload")
  verdict(app.run("rollback", saved.id), 0, "rolledBack")
  const provider = JSON.parse(await readFile(join(app.cwd, "provider.json"), "utf8"))
  assert.equal(provider[saved.id + ":upload"], true)
  assert.equal(provider.live.deployment, "first")
})

test("resume can confirm a finished upload while its helper remains open", async t => {
  const app = await project(t)
  await app.configure({ step_wait_seconds: { upload: 3 } })
  await app.control({ leaveHelper: "upload", killReadback: true })
  const interrupted = app.run("ship")
  const helper = Number(await readFile(join(app.cwd, "helper-started.json"), "utf8"))
  assert.ok(Number.isInteger(helper) && helper > 1)
  t.after(() => { process.kill(helper, "SIGKILL") })
  assert.equal(interrupted.signal, "SIGKILL")
  const saved = await app.store.latest("acme/web:test")
  assert.ok(saved)
  verdict(app.run("resume", saved.id), 0, "live")
  assert.equal((await app.history()).filter(row => row.step === "upload" && row.mode === "do").length, 1)
  process.kill(helper, 0)
  // The refusal is asked before the move to rollingBack is saved (t44918),
  // so the release stays live and blocks nobody.
  const seqBefore = (await app.store.read(saved.id))?.seq
  const blocked = verdict(app.run("rollback", saved.id), 10, "refused")
  assert.equal(blocked.reason, "previous-write-not-cleared")
  assert.match(blocked.next ?? "", /helpers.*release resume/)
  assert.equal((await app.store.read(saved.id))?.seq, seqBefore)
  assert.equal((await app.store.read(saved.id))?.state, "live")
  assert.ok(!(await app.history()).some(row => row.step === "rollback" && row.mode === "do"))
})

test("supersede refuses a write whose outcome is uncertain or still pending", async t => {
  for (const behavior of ["lost-reply", "crash", "temporary"]) {
    const app = await project(t)
    await app.control({ behavior: { uploading: behavior } })
    const first = app.run("ship")
    const outcome = output(first.stdout)
    assert.ok(outcome.release, first.stdout)
    const later = await descendant(app)
    await writeFile(join(app.cwd, "provider.json"), served(later))
    await app.control({})
    const refused = verdict(app.run("supersede", outcome.release), 10, "refused")
    assert.equal(refused.reason, "not-a-conclusive-write-failure", behavior)
    assert.equal((await app.store.read(outcome.release))?.context.supersededBy, undefined)
  }
})

test("pre-write resume re-reads the whole plan, stops on approval or schema change, and refreshes rollback point", async t => {
  const app = await project(t)
  await app.control({ behavior: { migrating: "temporary" } })
  const stopped = verdict(app.run("ship"), 75, "failed")
  assert.ok(stopped.release)
  assert.equal((await app.history()).some(row => row.mode === "do"), false)

  await app.control({ planChange: "needs-approval" })
  const needsApproval = verdict(app.run("resume", stopped.release), 10, "refused")
  assert.equal(needsApproval.reason, "plan-changed")
  assert.equal((await app.history()).some(row => row.mode === "do"), false)

  await app.control({ planSchema: "breaking" })
  const schemaChanged = verdict(app.run("resume", stopped.release), 10, "refused")
  assert.equal(schemaChanged.reason, "plan-changed")
  assert.equal((await app.history()).some(row => row.mode === "do"), false)

  const liveOverride = { commit: "c".repeat(40), deployment: "intervening", activatedAt: "2026-01-02T00:00:00.000Z" }
  await app.control({ liveOverride })
  const resumed = verdict(app.run("resume", stopped.release), 0, "live")
  assert.equal(resumed.release, stopped.release)
  assert.deepEqual((await app.store.read(stopped.release))?.context.rollbackPoint?.services.web, liveOverride)

  // Also cover resuming from uploading with no migrate step configured (no write issued yet).
  const noMigrate = await project(t)
  const deploy = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(
    await readFile(join(noMigrate.cwd, "deploy.json"), "utf8"),
  )
  assert.ok(deploy.release)
  await noMigrate.configure({ steps: { ...deploy.release.steps, migrate: undefined } })
  await noMigrate.control({ behavior: { uploading: "temporary" } })
  const stoppedUpload = verdict(noMigrate.run("ship"), 75, "failed")
  assert.ok(stoppedUpload.release)
  assert.equal((await noMigrate.history()).some(row => row.mode === "do"), false)

  await noMigrate.control({ planChange: "needs-approval" })
  const refusedUpload = verdict(noMigrate.run("resume", stoppedUpload.release), 10, "refused")
  assert.equal(refusedUpload.reason, "plan-changed")
  assert.equal((await noMigrate.history()).some(row => row.mode === "do"), false)
})

test("post-write resume keeps the original rollback point and settles the write first", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "failed-readback" } })
  const failed = verdict(app.run("ship"), 1, "failed")
  assert.ok(failed.release)
  const original = (await app.store.read(failed.release))?.context.rollbackPoint
  assert.ok(original)
  const before = await app.history()

  const liveOverride = { commit: "c".repeat(40), deployment: "intervening", activatedAt: "2026-01-02T00:00:00.000Z" }
  await app.control({ planChange: "needs-approval", liveOverride })
  verdict(app.run("resume", failed.release), 0, "live")
  const after = (await app.history()).slice(before.length)
  assert.equal(after[0]?.state, "uploading")
  assert.equal(after[0]?.mode, "check")
  assert.equal(after.some(row => row.state === "preparingPlan" || row.state === "preparingLive"), false)
  assert.equal(after.some(row => row.step === "upload" && row.mode === "do"), false)
  assert.deepEqual((await app.store.read(failed.release))?.context.rollbackPoint, original)
})

test("redactOutput decodes independent JSON encodings before cleaning strings and keys", () => {
  const secret = `dummy-"q"\\s/é-marker`
  const secrets = secretsFrom({ TOKEN: secret }, ["TOKEN"])
  const payload = {
    done: true,
    evidence: {
      [`key-${secret}`]: { nested: [`val-${secret}`] },
      location: `https://example.invalid/${secret}`,
    },
  }
  const py = spawnSync("python3", [
    "-c",
    "import json, sys; print(json.dumps(json.loads(sys.stdin.read()), ensure_ascii=True))",
  ], { input: JSON.stringify(payload), encoding: "utf8" })
  assert.equal(py.status, 0, py.stderr)
  const slashAndUpperHex = JSON.stringify(payload)
    .replaceAll("/", "\\/")
    .replaceAll('\\"', "\\u0022")
    .replaceAll("\\\\", "\\u005C")
    .replaceAll("é", "\\u00E9")

  for (const encoded of [py.stdout.trim(), slashAndUpperHex]) {
    const cleaned = redactOutput(encoded, secrets)
    assert.deepEqual(cleaned.found, ["TOKEN"])
    assert.ok(!cleaned.text.includes(secret), cleaned.text)
    assert.ok(!cleaned.text.includes("\\u00e9") && !cleaned.text.includes("\\u00E9"), cleaned.text)
    const decoded = JSON.parse(cleaned.text) as { evidence: Record<string, unknown> }
    assert.equal(decoded.evidence.location, "https://example.invalid/[redacted]")
    assert.deepEqual(decoded.evidence["key-[redacted]"], { nested: ["val-[redacted]"] })
  }
})

test("redactOutput removes a credential returned as a JSON number or a JSON document", () => {
  const digits = "4827159360"
  const long = "91827364550918273645"
  const document = '{"type": "dummy", "key": "fixture-only-inner-value"}'
  const secrets = secretsFrom({ PIN: digits, LONG: long, ACCOUNT: document }, ["PIN", "LONG", "ACCOUNT"])
  const { text, found } = redactOutput(
    `{"done":true,"evidence":{"pin":${digits},"exponent":4.82715936e9,"minus":-${digits},"long":${long},`
      + '"account":{"key":"fixture-only-inner-value","type":"dummy"},"list":[{"type":"other"}],"size":48271593,"zero":0}}\n',
    secrets,
  )
  assert.deepEqual(JSON.parse(text), {
    done: true,
    evidence: {
      pin: "[redacted]", exponent: "[redacted]", minus: "[redacted]", long: "[redacted]", account: "[redacted]",
      list: [{ type: "other" }], size: 48271593, zero: 0,
    },
  })
  assert.deepEqual(found.toSorted(), ["ACCOUNT", "LONG", "PIN"])
})

test("escaped credentials in step output values and keys never reach result, journal, artifact or notify", async t => {
  const secret = `dummy-"q"\\s/é-marker`
  const encoders = {
    python: (path: string) => [
      "#!/usr/bin/env python3",
      "import json, os, sys",
      "token = os.environ['FIXTURE_STEP_TOKEN']",
      "inp = json.loads(sys.stdin.read())",
      `if sys.argv[1] == 'do':`,
      `    print(json.dumps({'done': True, 'evidence': {'deploymentId': inp['release'], f'k-{token}': f'v-{token}'}}, ensure_ascii=True))`,
      `elif '${path}' == 'refuse':`,
      `    print(json.dumps({'reason': f'bad-{token}', 'fix': 'release rehearse'}, ensure_ascii=True))`,
      `    sys.exit(10)`,
      `else:`,
      `    print(json.dumps({'done': True, 'evidence': {'deployments': {f'svc-{token}': inp['release']}}}, ensure_ascii=True))`,
      "",
    ].join("\n"),
    slashUpperHex: (path: string) => [
      "#!/usr/bin/env node",
      "const fs = require('node:fs')",
      "const token = process.env.FIXTURE_STEP_TOKEN",
      "const inp = JSON.parse(fs.readFileSync(0, 'utf8'))",
      "const enc = (obj) => JSON.stringify(obj).replaceAll('/', '\\\\/').replaceAll('\\\\\"', '\\\\u0022').replaceAll('\\\\\\\\', '\\\\u005C').replaceAll('é', '\\\\u00E9')",
      "if (process.argv[2] === 'do') {",
      "  console.log(enc({ done: true, evidence: { deploymentId: inp.release, ['k-' + token]: 'v-' + token } }))",
      `} else if ('${path}' === 'refuse') {`,
      "  console.log(enc({ reason: 'bad-' + token, fix: 'release rehearse' }))",
      "  process.exit(10)",
      "} else {",
      "  console.log(enc({ done: true, evidence: { deployments: { ['svc-' + token]: inp.release } } }))",
      "}",
      "",
    ].join("\n"),
  }

  for (const [name, makeScript] of Object.entries(encoders)) {
    const app = await project(t)
    app.env.FIXTURE_STEP_TOKEN = secret
    await writeFile(join(app.cwd, "notify"), "#!/bin/sh\ncat > notice.json\n", { mode: 0o700 })
    await writeFile(join(app.cwd, "escaped-upload"), makeScript("refuse"), { mode: 0o700 })
    const deploy = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(
      await readFile(join(app.cwd, "deploy.json"), "utf8"),
    )
    assert.ok(deploy.release)
    await app.configure({
      pass_env: ["FIXTURE_STEP_TOKEN"],
      notify: "notify",
      steps: { ...deploy.release.steps, upload: "escaped-upload" },
    })
    await app.control({ behavior: { uploading: "ok" } })
    // Run ship: upload check during rehearsal refuses with encoded secret in reason.
    const execution = app.run("ship")
    const result = verdict(execution, 10, "refused")
    assert.ok(result.release, name)
    assert.equal(result.reason, "bad-[redacted]", name)
    const journal = await readFile(join(app.cwd, ".release-records", `${result.release}.json`), "utf8")
    const artifacts = execution.stderr.split("\n").filter(line => line.startsWith("RELEASE_RECORD_JSON=")).join("\n")
    for (const text of [execution.stdout, journal, artifacts]) {
      assert.ok(!text.includes(secret), `${name}: leaked plain secret`)
      assert.ok(!text.includes("\\u00e9") && !text.includes("\\u00E9"), `${name}: leaked escaped non-ASCII`)
    }
    assert.ok(execution.stdout.includes("bad-[redacted]"), name)
    assert.ok(journal.includes("bad-[redacted]"), name)
    assert.ok(artifacts.includes("bad-[redacted]"), name)
    assert.match(execution.stderr, /removed the value of FIXTURE_STEP_TOKEN/)

    // Also test a live upload that returns the secret in both a key and a nested value (triggering notify via overCeiling).
    const app2 = await project(t)
    app2.env.FIXTURE_STEP_TOKEN = secret
    await writeFile(join(app2.cwd, "notify"), "#!/bin/sh\ncat > notice.json\n", { mode: 0o700 })
    const uploadScript = name === "python"
      ? [
          "#!/usr/bin/env python3",
          "import json, os, sys",
          "token = os.environ['FIXTURE_STEP_TOKEN']",
          "inp = json.loads(sys.stdin.read())",
          "if inp.get('rehearsal'):",
          "    print(json.dumps({'done': False, 'evidence': {}}, ensure_ascii=True))",
          "elif sys.argv[1] == 'do':",
          "    open('provider.json', 'w').write(json.dumps({'live': {'commit': inp['commit'], 'deployment': inp['release'], 'activatedAt': '2026-01-02T00:00:00.000Z'}}))",
          "    print(json.dumps({'done': True, 'evidence': {'deploymentId': inp['release'], f'k-{token}': f'v-{token}', 'nested': {f'svc-{token}': f'val-{token}'}}}, ensure_ascii=True))",
          "elif inp.get('issued'):",
          "    print(json.dumps({'done': True, 'evidence': {'deployments': {'web': inp['release']}}}, ensure_ascii=True))",
          "else:",
          "    print(json.dumps({'done': False, 'evidence': {}}, ensure_ascii=True))",
          "",
        ].join("\n")
      : [
          "#!/usr/bin/env node",
          "const fs = require('node:fs')",
          "const token = process.env.FIXTURE_STEP_TOKEN",
          "const inp = JSON.parse(fs.readFileSync(0, 'utf8'))",
          "const enc = (obj) => JSON.stringify(obj).replaceAll('/', '\\\\/').replaceAll('\\\\\"', '\\\\u0022').replaceAll('\\\\\\\\', '\\\\u005C').replaceAll('é', '\\\\u00E9')",
          "if (inp.rehearsal) console.log(enc({ done: false, evidence: {} }))",
          "else if (process.argv[2] === 'do') { fs.writeFileSync('provider.json', JSON.stringify({ live: { commit: inp.commit, deployment: inp.release, activatedAt: '2026-01-02T00:00:00.000Z' } })); console.log(enc({ done: true, evidence: { deploymentId: inp.release, ['k-' + token]: 'v-' + token, nested: { ['svc-' + token]: 'val-' + token } } })) }",
          "else if (inp.issued) console.log(enc({ done: true, evidence: { deployments: { web: inp.release } } }))",
          "else console.log(enc({ done: false, evidence: {} }))",
          "",
        ].join("\n")
    const identifyScript = name === "python"
      ? [
          "#!/usr/bin/env python3",
          "import json, os, sys",
          "token = os.environ['FIXTURE_STEP_TOKEN']",
          "inp = json.loads(sys.stdin.read())",
          "print(json.dumps({'done': True, 'evidence': {'commit': inp['commit'], 'digest': 'sha256:fixture', 'location': f'https://artifacts.example/{token}'}}, ensure_ascii=True))",
          "",
        ].join("\n")
      : [
          "#!/usr/bin/env node",
          "const fs = require('node:fs')",
          "const token = process.env.FIXTURE_STEP_TOKEN",
          "const inp = JSON.parse(fs.readFileSync(0, 'utf8'))",
          "const enc = (obj) => JSON.stringify(obj).replaceAll('/', '\\\\/').replaceAll('\\\\\"', '\\\\u0022').replaceAll('\\\\\\\\', '\\\\u005C').replaceAll('é', '\\\\u00E9')",
          "console.log(enc({ done: true, evidence: { commit: inp.commit, digest: 'sha256:fixture', location: 'https://artifacts.example/' + token } }))",
          "",
        ].join("\n")
    await writeFile(join(app2.cwd, "escaped-upload"), uploadScript, { mode: 0o700 })
    await writeFile(join(app2.cwd, "escaped-identify"), identifyScript, { mode: 0o700 })
    const deploy2 = Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(
      await readFile(join(app2.cwd, "deploy.json"), "utf8"),
    )
    assert.ok(deploy2.release)
    await app2.configure({
      pass_env: ["FIXTURE_STEP_TOKEN"],
      notify: "notify",
      steps: { ...deploy2.release.steps, identify: "escaped-identify", upload: "escaped-upload" },
    })
    const exec2 = app2.run("ship", "--instruction-at", "2026-01-01T00:00:00Z")
    const live = verdict(exec2, 0, "live")
    assert.ok(live.release, name)
    const journal2 = await readFile(join(app2.cwd, ".release-records", `${live.release}.json`), "utf8")
    const artifacts2 = exec2.stderr.split("\n").filter(line => line.startsWith("RELEASE_RECORD_JSON=")).join("\n")
    const notice2 = await readFile(join(app2.cwd, "notice.json"), "utf8")
    for (const text of [exec2.stdout, journal2, artifacts2, notice2]) {
      assert.ok(!text.includes(secret), `${name}: leaked plain secret`)
      assert.ok(!text.includes("\\u00e9") && !text.includes("\\u00E9"), `${name}: leaked escaped non-ASCII`)
      assert.ok(text.includes("https://artifacts.example/[redacted]"), `${name}: missing redacted location`)
    }
    assert.ok(journal2.includes("k-[redacted]") && journal2.includes("v-[redacted]"), name)
    assert.ok(artifacts2.includes("k-[redacted]") && artifacts2.includes("v-[redacted]"), name)
    assert.ok(journal2.includes("svc-[redacted]") && journal2.includes("val-[redacted]"), name)
    assert.match(exec2.stderr, /removed the value of FIXTURE_STEP_TOKEN/)
  }
})

test("a listed JSON key file is hidden by what it means, its string values and its lines, on stderr and in the answer", () => {
  // Every value here is made up. The private-key marker stands in for key material.
  const marker = "MADEUPMADEUPMADEUPMADEUPMADEUP"
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${marker}\n-----END PRIVATE KEY-----\n`
  const keyFile = { type: "service_account", project_id: "made-up", private_key: privateKey }
  const digits = "12345678901234567890123"
  const turned = { private_key: privateKey, project_id: keyFile.project_id, type: keyFile.type }
  const ways: Record<string, string> = {
    "as listed": JSON.stringify(keyFile),
    "keys in another order": JSON.stringify(turned),
    "laid out over several lines": JSON.stringify(keyFile, null, 2),
    "keys in another order, over several lines": JSON.stringify(turned, null, 2),
    "the private key alone": privateKey,
    "the private key with Windows line breaks": privateKey.replaceAll("\n", "\r\n"),
    "the private key without its last line break": privateKey.replace(/\n$/, ""),
    "the private key, indented": privateKey.replaceAll("\n", "\n   "),
    "the private key with its breaks written out": privateKey.replaceAll("\n", "\\n"),
    "one line of the private key alone": marker,
    "the private key in an error": `unable to load key: ${privateKey} (made up)`,
    "the key file as Python prints it": `{'type': 'service_account', 'project_id': 'made-up', 'private_key': '${privateKey.replaceAll("\n", "\\n")}' }`,
    "the key file inside a string": JSON.stringify({ note: JSON.stringify(keyFile, null, 2) }),
    "a long number, rounded, as JSON": JSON.stringify({ n: Number(digits) }),
    "a long number, rounded, as text": String(Number(digits)),
  }
  for (const [listedName, listed] of [["KEYFILE", JSON.stringify(keyFile)], ["KEY", privateKey]] as const) {
    const secrets = secretsFrom({ [listedName]: listed, DIGITS: digits }, [listedName, "DIGITS"])
    for (const [name, said] of Object.entries(ways)) {
      for (const text of [said, `prefix ${said} suffix`]) {
        const { text: answer } = redactOutput(text, secrets)
        assert.ok(!answer.includes(marker) && !answer.includes("1.2345678901234568e+22"), `${listedName}, ${name} (answer)`)
        // The same text arriving in pieces, as a step writes it to stderr.
        for (const size of [1, 7]) {
          let streamed = ""
          const lines = lineRedactor(secrets, chunk => { streamed += chunk })
          for (let at = 0; at < text.length; at += size) lines.push(text.slice(at, at + size))
          lines.push("\n")
          lines.flush()
          assert.ok(!streamed.includes(marker) && !streamed.includes("1.2345678901234568e+22"), `${listedName}, ${name} (stderr, pieces of ${size})`)
        }
      }
    }
    // A document that only looks like the listed one is somebody else's and stays.
    const unrelated = JSON.stringify({ type: "other", project_id: "made-up", private_key: "another value altogether" }, null, 2)
    assert.match(lineRedactorStream(secrets, unrelated), /another value altogether/)
    assert.match(redactOutput(unrelated, secrets).text, /another value altogether/)
  }
})

function lineRedactorStream(secrets: ReturnType<typeof secretsFrom>, text: string) {
  let streamed = ""
  const lines = lineRedactor(secrets, chunk => { streamed += chunk })
  lines.push(text)
  lines.flush()
  return streamed
}

test("consecutive ships assign monotonic writeSeq", async t => {
  const app = await project(t)
  const first = verdict(app.run("ship"), 0, "live")
  assert.ok(first.release)
  const second = verdict(app.run("ship"), 0, "live")
  assert.ok(second.release)
  assert.equal((await app.store.read(first.release))?.context.writeSeq, 1)
  assert.equal((await app.store.read(second.release))?.context.writeSeq, 2)
})

// A refusal found before the first save leaves the record byte-for-byte
// unchanged, and the next release starts. Before the mend, rollback, resume
// and ship each saved their way into a write phase and then discovered
// `previous-write-not-cleared` (or a foreign live version) inside the drive,
// stranding the record at rollingBack/uploading with no other release able
// to start (t44918). A failed verify holds instead, keeping what it found.

async function journalBytes(app: Awaited<ReturnType<typeof project>>) {
  const { readdir } = await import("node:fs/promises")
  const dir = join(app.cwd, ".release-records")
  const out = new Map<string, string>()
  for (const name of (await readdir(dir)).sort()) {
    if (name.endsWith(".json")) out.set(name, await readFile(join(dir, name), "utf8"))
  }
  return out
}

async function leftWithGuard(app: Awaited<ReturnType<typeof project>>) {
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  const id = live.release
  // The old write's marker, long after its step answered: nothing is running,
  // but the file remains, so a write must stop and say so.
  await writeFile(join(app.cwd, ".release-records", `.${id}.writing`), "upload", { mode: 0o600 })
  return id
}

test("a refusal saves nothing: rollback, resume and ship stay live, and the next release starts", async t => {
  for (const words of [
    ["rollback"], ["resume"], ["ship"],
  ] as const) {
    const app = await project(t)
    const id = await leftWithGuard(app)
    if (words[0] === "ship") {
      const later = await descendant(app)
      assert.ok(later)
    }
    const before = await journalBytes(app)
    const historyBefore = (await app.history()).length
    const args = words[0] === "ship" ? ["ship"] : [words[0], id]
    const refused = verdict(app.run(...args), 10, "refused")
    assert.equal(refused.reason, "previous-write-not-cleared", words[0])
    assert.ok(refused.next?.includes(`.${id}.writing`), words[0])
    // Nothing saved: every record file is byte-for-byte as it was.
    assert.deepEqual(await journalBytes(app), before, words[0])
    assert.equal((await app.store.read(id))?.state, "live", words[0])
    // No step ran, and in particular no rollback write.
    assert.equal((await app.history()).length, historyBefore, words[0])
    // The next release starts once the guard is gone.
    await rm(join(app.cwd, ".release-records", `.${id}.writing`))
    if (words[0] === "ship") {
      verdict(app.run("ship"), 0, "live")
    } else if (words[0] === "rollback") {
      verdict(app.run("rollback", id), 0, "rolledBack")
    } else {
      // resume of a live release retries verification and settles live.
      verdict(app.run("resume", id), 0, "live")
    }
  }
})

test("a refusal saves nothing: an in-flight upload resume stays put, and the next release starts after", async t => {
  const app = await project(t)
  await app.control({ behavior: { uploading: "temporary" } })
  const failed = verdict(app.run("ship"), 75, "failed")
  assert.ok(failed.release)
  const id = failed.release
  await app.control({})
  await writeFile(join(app.cwd, ".release-records", `.${id}.writing`), "upload", { mode: 0o600 })
  const before = await journalBytes(app)
  const refusedResume = verdict(app.run("resume", id), 10, "refused")
  assert.equal(refusedResume.reason, "previous-write-not-cleared")
  assert.deepEqual(await journalBytes(app), before)
  assert.equal((await app.store.read(id))?.state, "failed")
  await rm(join(app.cwd, ".release-records", `.${id}.writing`))
  verdict(app.run("resume", id), 0, "live")
})

test("a rollback refused for a foreign live version saves nothing, and a later ship goes over it", async t => {
  const app = await project(t)
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  await putThirdLiveLive(app)
  const before = await journalBytes(app)
  const refused = verdict(app.run("rollback", live.release), 10, "refused")
  assert.match(refused.reason ?? "", /live-version-changed-elsewhere/)
  assert.ok(refused.reason?.includes(thirdLive.commit) || refused.reason?.includes("outside"))
  assert.equal(refused.next, `release status ${live.release}`)
  assert.deepEqual(await journalBytes(app), before)
  assert.equal((await app.store.read(live.release))?.state, "live")
  assert.equal((await app.history()).some(row => row.step === "rollback" && row.mode === "do"), false)
  const provider = JSON.parse(await readFile(join(app.cwd, "provider.json"), "utf8"))
  assert.deepEqual(provider.live, thirdLive)
  // Ours is no longer live, so the next release goes over the foreign version.
  const later = await descendant(app)
  assert.ok(later)
  await app.control({ liveOverride: undefined })
  verdict(app.run("ship"), 0, "live")
})

test("a failed verify whose rollback may not begin holds with what it found, and goes back later", async t => {
  const app = await project(t)
  const id = await leftWithGuard(app)
  await app.control({ verify: "failed" })
  const held = verdict(app.run("verify", id), 3, "held")
  assert.equal(held.reason, "previous-write-not-cleared")
  assert.ok(held.next?.includes(`.${id}.writing`))
  const saved = await app.store.read(id)
  assert.equal(saved?.state, "held")
  assert.ok(saved?.context.verify)
  assert.equal(saved?.context.failure?.kind, "held")
  assert.equal(saved?.context.failure?.at, "verifying")
  // Held is not an interrupted write: a newer ship is not blocked by it.
  assert.equal((await app.history()).some(row => row.step === "rollback" && row.mode === "do"), false)
  await rm(join(app.cwd, ".release-records", `.${id}.writing`))
  verdict(app.run("resume", id), 2, "rolledBack")
})

test("a failed verify over a foreign live version holds with what it found", async t => {
  const app = await project(t)
  const live = verdict(app.run("ship"), 0, "live")
  assert.ok(live.release)
  await putThirdLiveLive(app)
  await app.control({ verify: "failed" })
  const held = verdict(app.run("verify", live.release), 3, "held")
  assert.match(held.reason ?? "", /live-version-changed-elsewhere/)
  assert.ok(held.reason?.includes(thirdLive.commit) || held.reason?.includes("outside"))
  const saved = await app.store.read(live.release)
  assert.equal(saved?.state, "held")
  assert.ok(saved?.context.verify)
  assert.equal((await app.history()).some(row => row.step === "rollback" && row.mode === "do"), false)
  const provider = JSON.parse(await readFile(join(app.cwd, "provider.json"), "utf8"))
  assert.deepEqual(provider.live, thirdLive)
})
