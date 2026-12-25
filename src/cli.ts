import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, open, readFile, realpath } from "node:fs/promises"
import { hostname } from "node:os"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { Schema } from "effect"
import packageJson from "../package.json" with { type: "json" }
import {
  Commit, crashes, DeployConfig, Project, ReleaseId, ReleaseOutput, ReleaseRecord, Timestamp,
  type ReleaseConfig,
} from "./contract.ts"
import { driveRelease, hasIssuedWrite, moveRelease, runReleaseStep } from "./machine.ts"
import { listedSecretValues, notifyRelease, readLiveNow, Refusal } from "./steps.ts"
import { lineRedactor, secretsFrom } from "./redact.ts"
import { Busy, fileStore, Stale, withLocalLock, type ReleaseStore } from "./store.ts"
import { marker, waitForWriteClear, writeMarkerState } from "./watch.ts"

const Commands = Schema.Literals(["plan", "rehearse", "ship", "status", "resume", "rollback", "verify", "supersede"])
const Arguments = Schema.Struct({
  command: Commands,
  id: Schema.optional(ReleaseId),
  env: Schema.optional(Schema.NonEmptyString),
  route: Schema.optional(Schema.NonEmptyString),
  instructionRef: Schema.optional(Schema.NonEmptyString),
  instructionAt: Schema.optional(Timestamp),
  detach: Schema.optional(Schema.Boolean),
  wait: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
type Arguments = typeof Arguments.Type
type Config = typeof ReleaseConfig.Type

const Runtime = Schema.Struct({
  GITHUB_ACTIONS: Schema.optional(Schema.Literals(["true", "false"])),
  RELEASE_JOURNAL_DIR: Schema.optional(Schema.NonEmptyString),
})
const MACHINE_VERSION = packageJson.version
// Only the launcher caches bundles here. One that does not say it checks its cache
// may have started a copy whose build provenance was never checked.
const outdatedLauncher = fileURLToPath(import.meta.url).includes("/.cache/estate-release/")
  && !(Number(process.env.ESTATE_RELEASE_LAUNCHER) >= 2)
const LAUNCHER_URL = "https://github.com/Automancer-Ltd/estate-release/blob/v1/launcher/release"
const usage = "release plan"
const refuse = (reason: string, next = usage): never => { throw new Refusal({ reason, next }) }

function argumentsFrom(argv: string[]): Arguments {
  try {
    const { positionals: [command, id, ...extra], values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: "string" },
        route: { type: "string" },
        "instruction-at": { type: "string" },
        "instruction-ref": { type: "string" },
        detach: { type: "boolean" },
        wait: { type: "string" },
      },
    })
    if (values.wait !== undefined && !/^\d+$/.test(values.wait)) return refuse("invalid-arguments")
    const args = Schema.decodeUnknownSync(Arguments)({
      command, id, env: values.env, route: values.route,
      instructionAt: values["instruction-at"], instructionRef: values["instruction-ref"],
      detach: values.detach, wait: values.wait === undefined ? undefined : Number(values.wait),
    })
    if (extra.length > 0 || (id && !["status", "resume", "rollback", "verify", "supersede"].includes(args.command))
      || (!id && ["resume", "verify", "supersede"].includes(args.command))
      || (args.detach && !["ship", "resume", "rollback"].includes(args.command))
      || (args.wait !== undefined && args.command !== "status")
      || (args.route && (args.command !== "status" || id))
      || ((args.instructionAt || args.instructionRef) && args.command !== "ship")) {
      return refuse("invalid-arguments")
    }
    return args
  } catch {
    return refuse("invalid-arguments")
  }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim()
}

async function deployAt(cwd: string) {
  try {
    return Schema.decodeUnknownSync(Schema.fromJsonString(DeployConfig))(await readFile(resolve(cwd, "deploy.json"), "utf8"))
  } catch {
    return undefined
  }
}

const shellArg = (value: string) => /^[\w.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'"

function selectEnvironment(deploy: typeof DeployConfig.Type, command: Arguments["command"], name?: string) {
  const environments = deploy.environments
  if (environments) {
    const available = Object.keys(environments).sort()
    const next = "Choose an environment: " + available.map(env => `release ${command} --env ${shellArg(env)}`).join(" or ")
    if (name === undefined) return refuse("environment-required", next)
    const config = Object.hasOwn(environments, name) ? environments[name] : undefined
    if (!config) return refuse("unknown-environment", next)
    return { env: name, config }
  }
  const env = deploy.environment ?? "production"
  if (name !== undefined && name !== env) return refuse("unknown-environment", `release ${command} --env ${shellArg(env)}`)
  return { env, config: deploy.release ?? refuse("invalid-or-missing-deploy.json") }
}

function assertEnvironment(record: ReleaseRecord, args: Arguments, env = args.env) {
  if (env !== undefined && env !== record.env) {
    refuse("release-environment-mismatch", `release ${args.command} ${record.id}`)
  }
}

function projectAt(cwd: string, deploy: typeof DeployConfig.Type, selected: ReturnType<typeof selectEnvironment>) {
  let project: string
  let commit: string
  try {
    project = deploy.project ?? Schema.decodeUnknownSync(Project)(
      git(cwd, "remote", "get-url", "origin").match(/[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1],
    )
    commit = Schema.decodeUnknownSync(Commit)(git(cwd, "rev-parse", "HEAD"))
  } catch {
    return refuse("cannot-identify-project-or-commit")
  }
  return { project, commit, ...selected }
}

function candidate(
  project: Awaited<ReturnType<typeof projectAt>>, args: Arguments, invokedAt: string,
): ReleaseRecord {
  return {
    id: `rel_${randomUUID()}`, route: project.config.route, project: project.project,
    commit: project.commit, env: project.env, runPlace: project.config.runs_in,
    machineRef: project.config.machine, machineVersion: MACHINE_VERSION,
    state: "candidate", seq: 0,
    context: {
      goal: args.command === "ship" ? "ship" : "rehearse",
      instructionRef: args.instructionRef ?? null,
      instructionAt: args.command === "ship" ? args.instructionAt ?? invokedAt : null,
      admission: null, verificationFailed: false,
    },
    createdAt: invokedAt, updatedAt: invokedAt, stateAt: invokedAt, timingsMs: {},
    toLiveMs: null, overCeiling: false,
  }
}

function output(store: ReleaseStore["name"], record?: ReleaseRecord, state?: ReleaseOutput["state"]): ReleaseOutput {
  const failure = record?.context.failure
  const superseded = record?.context.supersededBy !== undefined
  const notify = record?.context.notifications?.[state ?? record.state]
  return {
    release: record?.id ?? null,
    project: record?.project ?? null,
    commit: record?.commit ?? null,
    state: state ?? record?.state ?? "refused",
    failedAt: failure?.at ?? null,
    reason: superseded ? "superseded" : failure?.reason ?? null,
    retrySafe: superseded ? false : Boolean(failure && failure.kind !== "refused"),
    toLiveMs: record?.toLiveMs ?? null,
    overCeiling: record?.overCeiling ?? false,
    store,
    next: superseded ? "release ship" : failure?.next ?? (record?.state === "live" ? `release verify ${record.id}` : null),
    ...(notify && { notify }),
    ...(record?.context.preflight && { preflight: record.context.preflight }),
    ...(record?.context.plan && { plan: record.context.plan }),
    ...(record?.context.artifact && { artifact: record.context.artifact }),
    ...(record?.context.rehearsalProbes && { rehearsalProbes: record.context.rehearsalProbes }),
    ...(outdatedLauncher && { launcher: "outdated" as const }),
  }
}

function exitCode(record: ReleaseRecord, command: Arguments["command"]) {
  if (command === "status") return 0
  if (record.context.failure?.kind === "crash") return 5
  if (record.context.failure?.kind === "temporary") return 75
  if (record.state === "rollbackFailed") return 4
  switch (record.state) {
    case "refused": return 10
    case "failed": return 1
    case "held": return 3
    case "rolledBack": return record.context.verificationFailed ? 2 : 0
    default: return 0
  }
}

const interruptedWrites = new Set([
  "migrating", "migrated", "uploading", "uploaded", "promoting", "rollingBack",
])
function hasInterruptedWrite(record: ReleaseRecord) {
  if (record.context.supersededBy) return false
  return interruptedWrites.has(record.state)
    || (record.context.failure !== undefined && interruptedWrites.has(record.context.failure.at))
}

function hasRehearsalProbes(record: ReleaseRecord, config: Config) {
  const probes = record.context.rehearsalProbes
  return probes?.verify?.outcome === "done" && probes.upload !== undefined && probes.rollback !== undefined
    && (!config.steps.migrate || probes.migrate !== undefined)
}

function assertBinding(record: ReleaseRecord, project: Awaited<ReturnType<typeof projectAt>>, anyCommit = false) {
  if (record.route !== project.config.route || record.project !== project.project || record.env !== project.env
    || record.runPlace !== project.config.runs_in) refuse("release-route-mismatch", "release status")
  if (record.machineVersion.split(".")[0] !== MACHINE_VERSION.split(".")[0]) {
    refuse("incompatible-machine-version", `release@${record.machineVersion} resume ${record.id}`)
  }
  if (!anyCommit && record.commit !== project.commit) {
    refuse("release-commit-mismatch", `git switch --detach ${record.commit}`)
  }
}

const crashedStates = new Set<string>(Object.values(crashes))
const settledStates = new Set(["live", "verified", "held", "failed", "refused", "rolledBack", "rollbackFailed"])

function settled(record: ReleaseRecord) {
  return settledStates.has(record.state) || crashedStates.has(record.state)
    || (record.state === "rehearsed" && record.context.goal === "rehearse")
}

async function waitForStatus(store: ReleaseStore, record: ReleaseRecord, seconds: number) {
  const deadline = performance.now() + seconds * 1000
  while (!settled(record) && performance.now() < deadline) {
    await delay(Math.min(100, Math.max(0, deadline - performance.now())))
    record = await store.read(record.id) ?? record
  }
  return record
}

const WorkerReply = Schema.Struct({ result: ReleaseOutput, code: Schema.Int })

const ChildStarted = Schema.Struct({ started: Schema.Literal(true) })

// The child runs apart from this process. `launcher` is the project's own way to
// start it somewhere that outlives the caller; it must exec the command it is given.
// Its stdout and stderr reach the log through a relay process of this same CLI
// (`--redact-relay`), which removes listed credentials line by line, so what
// the child and its detach hook print cannot carry a credential into the log.
// Where a relay cannot be started, the log file is used directly, as before.
async function spawnLogged(
  path: string, cwd: string, directory: string, argv: string[], launcher?: string, expect: "reply" | "started" = "started",
  secretValues?: Record<string, string>,
): Promise<typeof WorkerReply.Type | undefined> {
  const log = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try {
    await log.chmod(0o600)
    const command = [process.execPath, fileURLToPath(import.meta.url), ...argv]
    // Start the relay first; the child then writes its output to the relay's
    // stdin pipe. The parent's copy of that pipe is closed once the child is
    // spawned, so the relay sees the child's end of stream and the log is
    // complete before this function returns a finished reply.
    let relayDone: Promise<void> | undefined
    let relayStdin: { destroy(): void } | undefined
    let outFd = log.fd
    if (secretValues && Object.keys(secretValues).length > 0) {
      try {
        const relay = spawn(process.execPath, [fileURLToPath(import.meta.url), "--redact-relay"], {
          cwd,
          env: { ...process.env, ESTATE_RELEASE_RELAY_SECRETS: JSON.stringify(secretValues) },
          detached: true,
          stdio: ["pipe", log.fd, log.fd],
        })
        relay.unref()
        relayDone = new Promise<void>(ready => relay.once("close", () => ready()))
        await new Promise<void>((ready, reject) => {
          relay.once("spawn", ready)
          relay.once("error", reject)
        })
        const writeFd = (relay.stdin as unknown as { _handle?: { fd?: number } } | null)?._handle?.fd
        if (typeof writeFd !== "number") throw Error("relay pipe unavailable")
        outFd = writeFd
        relayStdin = relay.stdin as unknown as { destroy(): void }
      } catch {
        relayDone = undefined
        outFd = log.fd
      }
    }
    const start = async (via?: string) => {
      const [file, ...rest] = via ? [resolve(cwd, via), ...command] : command
      const child = spawn(file ?? process.execPath, rest, {
        cwd,
        env: {
          ...process.env, RELEASE_JOURNAL_DIR: directory, ESTATE_RELEASE_CHILD_LOG: path,
          ESTATE_RELEASE_CHILD_ACK: expect,
        },
        detached: true,
        stdio: ["ignore", outFd, outFd, "ipc"],
      })
      await new Promise<void>((ready, reject) => {
        child.once("spawn", () => { child.unref(); ready() })
        child.once("error", reject)
      })
      return await new Promise<typeof WorkerReply.Type | undefined>((ready, reject) => {
        child.once("disconnect", () => reject(Error("Detached release did not start")))
        child.once("message", message => {
          try {
            if (expect === "reply") return ready(Schema.decodeUnknownSync(WorkerReply)(message))
            Schema.decodeUnknownSync(ChildStarted)(message)
            child.disconnect()
            ready(undefined)
          } catch (error) {
            reject(error)
          }
        })
      })
    }
    let result: typeof WorkerReply.Type | undefined
    if (!launcher) {
      result = await start()
    } else {
      try {
        result = await start(launcher)
      } catch (error) {
        // A release worker may already hold the release, so only a read-only child starts again.
        if (expect === "reply") throw error
        process.stderr.write(`release: ${launcher} did not start the child; starting it here\n`)
        result = await start()
      }
    }
    // The child's output ends when it exits; close the parent's copy of the
    // relay pipe so the relay finishes the last line and the log is complete.
    // A "started" child keeps running detached, so only a finished reply waits.
    if (relayDone && outFd !== log.fd) {
      try { relayStdin?.destroy() } catch { /* already closed */ }
      if (expect === "reply") await Promise.race([relayDone, delay(5000)])
    }
    return result
  } finally {
    await log.close()
  }
}

function replyToLauncher(result: ReleaseOutput, code: number) {
  if (process.connected && process.send) {
    process.send({ result, code }, () => {
      if (process.connected) process.disconnect?.()
    })
  }
}

type Outcome = { code: number; result: ReleaseOutput }
type ProjectAt = ReturnType<typeof projectAt>
type ReleaseCommand = Exclude<Arguments["command"], "status" | "plan">
type Target = {
  command: ReleaseCommand
  args: Arguments
  saved: ReleaseRecord | undefined
  id: string | undefined
  project: ProjectAt
}

// What one invocation shares between its steps. `latest` is the record the command
// last read or wrote; a refusal or a crash reports it.
type Session = {
  readonly store: ReleaseStore
  readonly directory: string
  readonly cwd: string
  readonly checkout: string
  readonly github: boolean
  readonly worker: string[] | undefined
  readonly log: string | null
  readonly invokedAt: string
  readonly argv: string[]
  latest: ReleaseRecord | undefined
  args: Arguments | undefined
  activeConfig: Config | undefined
  started: boolean
}

async function saveRecord(s: Session, record: ReleaseRecord) {
  await s.store.write(record, record.seq === 0 ? null : record.seq - 1)
  s.latest = record
}

function acknowledge(s: Session, record: ReleaseRecord) {
  if (!s.worker || !s.log) return
  s.started = true
  replyToLauncher({
    ...output(s.store.name, record, "started"), log: s.log, next: `release status ${record.id} --wait 600`,
  }, 0)
}

async function notifyFinal(s: Session, record: ReleaseRecord, cfg: Config, final = output(s.store.name, record)) {
  const event = final.state
  const args = s.args
  if (event === "live" && !s.github && (args?.command === "ship" || args?.command === "resume")) {
    final = { ...final, verifyLog: resolve(s.directory, `${record.id}.verify.log`) }
  }
  if (!cfg.notify || record.context.notifications?.[event]
    || !(["failed", "held", "rollbackFailed", "crash"].includes(event) || crashedStates.has(event)
      || (event === "refused" && hasIssuedWrite(record)) || (event === "live" && record.overCeiling))) return
  const saveNotification = async (status: "sent" | "failed") => {
    record = {
      ...record, seq: record.seq + 1, updatedAt: new Date().toISOString(),
      context: { ...record.context, notifications: { ...record.context.notifications, [event]: status } },
    }
    await saveRecord(s, record)
  }
  // Claim before calling out so an interrupted hook cannot file another task on resume.
  try {
    await saveNotification("failed")
    const journal = await realpath(s.directory).catch(() => s.directory)
    const resume = `cd ${shellArg(s.checkout)} && RELEASE_JOURNAL_DIR=${shellArg(journal)} release resume ${record.id}`
    const origin = { host: hostname(), checkout: s.checkout, journal }
    if (await notifyRelease(s.cwd, cfg, cfg.notify, final, resume, s.log, origin, args?.command ?? "unknown")) {
      await saveNotification("sent")
    }
  } catch {
    // A journal conflict or hook error must not replace the release result.
  }
}

const latestWriter = (store: ReleaseStore, config: Config) =>
  store.latest(config.route, record => record.context.writeStartedAt !== undefined, "started")

function findStaged(store: ReleaseStore, config: Config, project: ProjectAt) {
  return store.latest(config.route, record =>
    record.commit === project.commit && record.env === project.env && (
      (record.state === "rehearsed" && hasRehearsalProbes(record, config))
      || (record.context.goal === "ship" && !hasIssuedWrite(record)
        && /^(checkingRehearsal|readingRehearsalVerify)/.test(record.context.failure?.at ?? ""))
    ))
}

async function runCommand(s: Session, argv: string[]): Promise<Outcome> {
  const args = argumentsFrom(argv)
  s.args = args
  const command = args.command
  const id = s.worker?.[1] ?? args.id
  const saved = id ? (await s.store.read(id)) ?? refuse("release-not-found", "release status") : undefined
  if (saved) assertEnvironment(saved, args)
  const deploy = command === "status" && saved ? undefined : await deployAt(s.cwd)
  if (command === "status") return readStatus(s, args, saved, deploy)
  if (!deploy) return refuse("invalid-or-missing-deploy.json")
  const name = saved ? (deploy.environments ? saved.env : undefined) : args.env
  const project = projectAt(s.cwd, deploy, selectEnvironment(deploy, command, name))
  if (command === "plan") {
    return planRelease(s, args, project, deploy.environments ? `release plan --env ${shellArg(project.env)}` : "release plan")
  }
  return runRelease(s, { command, args, saved, id, project })
}

async function readStatus(
  s: Session, args: Arguments, saved: ReleaseRecord | undefined, deploy: typeof DeployConfig.Type | undefined,
): Promise<Outcome> {
  const selected = deploy && (!args.route || deploy.environments) ? selectEnvironment(deploy, "status", args.env) : undefined
  if (saved) s.latest = saved
  else if (args.route) s.latest = await s.store.latest(args.route)
  else if (deploy && selected) s.latest = await s.store.latest(projectAt(s.cwd, deploy, selected).config.route)
  else return refuse("invalid-or-missing-deploy.json")
  const latest = s.latest
  if (!latest) return refuse("release-not-found", "release status")
  assertEnvironment(latest, args, selected?.env)
  let record = latest
  let code = 0
  if (args.wait !== undefined) {
    record = await waitForStatus(s.store, latest, args.wait)
    if (!settled(record)) code = 75
  }
  s.latest = record
  return { code, result: output(s.store.name, record) }
}

async function planRelease(s: Session, args: Arguments, project: ProjectAt, next: string): Promise<Outcome> {
  const latest = await driveRelease(s.cwd, project.config, candidate(project, args, s.invokedAt), "plan", async () => {}, next)
  s.latest = latest
  return {
    code: exitCode(latest, "plan"),
    result: { ...output(s.store.name, latest, latest.state === "readingRehearsalLive" ? "planned" : undefined), release: null },
  }
}

async function runRelease(s: Session, target: Target): Promise<Outcome> {
  const { command, args, project } = target
  const config = project.config
  if (s.github !== (config.runs_in === "github-actions")) {
    refuse("wrong-run-place", config.runs_in === "github-actions"
      ? `gh workflow run --repo ${project.project}` : "release status")
  }
  s.activeConfig = config
  await mkdir(s.directory, { recursive: true, mode: 0o700 })
  const root = await realpath(s.directory)
  const routeLock = `${root}/route/${config.route}`
  await withLocalLock(routeLock, () => lockedRelease(s, target))
  const latest = s.latest
  if (!latest) throw Error("Release did not produce a record")
  if (args.detach) {
    const path = resolve(s.directory, `${latest.id}.run.log`)
    const reply = await spawnLogged(path, s.cwd, s.directory, [
      "--release-worker", latest.id, String(latest.seq), ...s.argv.filter(arg => arg !== "--detach"),
    ], config.detach, "reply", listedSecretValues(config))
    if (!reply) throw Error("Missing detached release result")
    return reply
  }
  if (latest.state === "verifying") await verifyRelease(s, config, root, routeLock, latest)
  const final = s.latest
  if (!final) throw Error("Missing verification result")
  let code = exitCode(final, command)
  let result = output(s.store.name, final)
  if (command === "supersede" && final.context.supersededBy) {
    // The record keeps its failed state; the command itself succeeded.
    code = 0
    result = { ...result, reason: "superseded", retrySafe: false, next: "release ship" }
  }
  if (!s.github && final.state === "live" && (command === "ship" || command === "resume")) {
    const verifyLog = resolve(s.directory, `${final.id}.verify.log`)
    await spawnLogged(verifyLog, s.cwd, s.directory, ["verify", final.id], config.detach, "started", listedSecretValues(config))
    result = { ...result, verifyLog }
  }
  return { code, result }
}

// Runs under the route lock. Each command either writes a record or returns early
// with `s.latest` set to the record it read.
async function lockedRelease(s: Session, target: Target) {
  const { command, args, saved, id, project } = target
  const config = project.config
  if (s.worker && (!id || String((await s.store.read(id))?.seq) !== s.worker[2])) throw new Stale()
  const writer = await latestWriter(s.store, config)
  const nextWriteSeq = (writer?.context.writeSeq ?? 0) + 1
  if (command === "ship" && writer && hasInterruptedWrite(writer)) {
    s.latest = writer
    refuse("resume-interrupted-release", `release resume ${writer.id}`)
  }
  // A new ship must not write over a live marker of the latest writer: its
  // first write would refuse only after the new candidate was saved, and
  // that candidate would then block the route. Refuse before any save.
  // A staged pre-write record of the same commit takes this path in
  // startRelease; a fresh ship is refused here instead.
  if (command === "ship" && writer && writer.id !== saved?.id) {
    const staged = await findStaged(s.store, config, project)
    if (!staged) await assertWriteGuardClear(s, writer, project, true)
  }
  if (command === "supersede") return supersedeRelease(s, saved, project, writer)
  if (command === "ship" || command === "rehearse") return startRelease(s, command, args, saved, project, nextWriteSeq)
  return continueRelease(s, command, args, id, project, writer, nextWriteSeq)
}

async function supersedeRelease(
  s: Session, saved: ReleaseRecord | undefined, project: ProjectAt, writer: ReleaseRecord | undefined,
) {
  const config = project.config
  const record = saved ?? refuse("release-not-found", "release status")
  s.latest = record
  // The checkout has moved on to the newer commit; that is the point.
  assertBinding(record, project, true)
  if (record.context.supersededBy) return
  // Only a conclusive failure at a write phase. A write that is still
  // running, crashed, held or whose dispatch is uncertain stays blocking.
  if (record.state !== "failed" || record.context.failure?.kind !== "failed"
    || !interruptedWrites.has(record.context.failure.at)) {
    refuse("not-a-conclusive-write-failure", `release status ${record.id}`)
  }
  if (writer?.id !== record.id) refuse("not-the-latest-writer", "release status")
  const live = (await readLiveNow(s.cwd, config, record)) ?? refuse("live-state-unreadable", `release status ${record.id}`)
  if (Object.keys(live.services).length === 0) refuse("live-state-unreadable", `release status ${record.id}`)
  const services: Record<string, string> = {}
  for (const [name, service] of Object.entries(live.services)) {
    let ancestor = false
    try {
      git(s.cwd, "merge-base", "--is-ancestor", record.commit, service.commit)
      ancestor = true
    } catch { /* not an ancestor, or commit unknown here */ }
    if (!ancestor || service.commit === record.commit) refuse("live-not-a-descendant", `release status ${record.id}`)
    services[name] = service.commit
  }
  const superseded: ReleaseRecord = {
    ...record, seq: record.seq + 1, updatedAt: new Date().toISOString(),
    context: { ...record.context, supersededBy: { at: new Date().toISOString(), services } },
  }
  s.latest = superseded
  await saveRecord(s, superseded)
}

// Ask everything that can refuse before the first save, so a refused command
// leaves the saved record exactly as it was and blocks no later release.
// `previous-write-not-cleared` is the refusal that used to be discovered
// inside the step write, after the record had already been moved to a write
// phase (rollingBack, uploading, ...) that then read as an interrupted write.
// A marker that is not answered still guards a write that may be running;
// an answered marker only guards a helper, so readback may proceed but no
// new write may start.
async function assertWriteGuardClear(
  s: Session, record: ReleaseRecord, project: ProjectAt, needWrite: boolean,
) {
  const path = marker(s.directory, record.id)
  const state = await writeMarkerState(path)
  if (state === "clear") return
  if (state === "answered" && !needWrite) return
  const waited = await waitForWriteClear(path)
  if (waited === "clear") return
  if (waited === "answered" && !needWrite) return
  refuse("previous-write-not-cleared",
    `Wait for or stop the previous step, workers and helpers. Only if all have exited and the guard remains, remove ${path}. Then run release resume ${record.id}`)
}

// Whether this command will issue a new write (as opposed to only reading
// back a write already issued). Mirrors steps.ts write(): a check that is
// already done, or an issued write still settling / pending, needs no write.
function willIssueWrite(record: ReleaseRecord, config: Config) {
  if (!config.steps.migrate && record.state === "migrating") return false
  void config
  return !hasIssuedWrite(record)
}

async function assertForeignLiveLeftAlone(
  s: Session, record: ReleaseRecord, config: Config,
) {
  // The rollback phase refuses, before any write, when live holds a version
  // this release did not make live and not the rollback point. Ask the same
  // question here, read-only, so the refusal lands before the move to
  // rollingBack is saved. An already-issued rollback is never re-judged.
  const prior = record.context.rollbackPoint
  if (!prior) return
  const alreadyIssued = !!(record.context.doIssued?.rollback && Object.values(record.context.doIssued.rollback).some(issue => issue !== undefined))
  if (alreadyIssued) return
  const nowLive = await readLiveNow(s.cwd, config, record)
  if (!nowLive) return
  const thisRelease = (service: string) => {
    const deployment = record.context.upload?.deployments?.[service]
      ?? record.context.live?.services[service]?.deployment
    return deployment !== undefined && { commit: record.commit, deployment }
  }
  const ownOrPrior = (service: string) => {
    const liveService = nowLive.services[service]
    if (!liveService) return false
    const matches = (version: { commit: string; deployment: string } | false) =>
      version !== false && liveService.commit === version.commit && liveService.deployment === version.deployment
    return matches(thisRelease(service)) || matches(prior.services[service] ?? false)
  }
  const services = new Set([
    ...Object.keys(prior.services), ...Object.keys(nowLive.services),
    ...Object.keys(record.context.upload?.deployments ?? {}),
  ])
  const foreign = [...services].filter(service => !ownOrPrior(service))
  if (foreign.length > 0) {
    const describe = foreign.map(service => {
      const liveService = nowLive.services[service]
      return liveService
        ? `${service}=${liveService.commit} (${liveService.deployment})`
        : `${service}=missing`
    }).join(", ")
    s.latest = record
    refuse(`live-version-changed-elsewhere: ${describe}`, `release status ${record.id}`)
  }
}

async function startRelease(
  s: Session, command: "ship" | "rehearse", args: Arguments, saved: ReleaseRecord | undefined, project: ProjectAt,
  nextWriteSeq: number,
) {
  const config = project.config
  let record: ReleaseRecord
  if (s.worker && saved) {
    assertBinding(saved, project)
    record = saved
    // A detached worker re-checks the write guard before its first save:
    // the parent asked, but the world may have moved, and this worker must
    // not save its way into a write phase and then discover the refusal.
    if (command === "ship") {
      await assertWriteGuardClear(s, record, project, true)
      // Resume path from a staged pre-write record: still foreign-live safe.
    }
  } else {
    const staged = command === "ship" ? await findStaged(s.store, config, project) : undefined
    const fresh = candidate(project, args, s.invokedAt)
    if (staged) {
      assertBinding(staged, project)
      if (command === "ship") await assertWriteGuardClear(s, staged, project, true)
      record = {
        ...staged,
        seq: staged.seq + 1,
        updatedAt: s.invokedAt,
        context: {
          ...staged.context, goal: "ship", instructionAt: fresh.context.instructionAt,
          instructionRef: fresh.context.instructionRef,
        },
      }
    } else {
      record = fresh
    }
    s.latest = record
    await saveRecord(s, record)
  }
  s.latest = record
  if (args.detach) return
  const retry = moveRelease(record, { type: "retry" })
  if (retry !== record) await saveRecord(s, retry)
  acknowledge(s, retry)
  const driven = await driveRelease(s.cwd, config, retry, command === "rehearse" ? "rehearsed" : "live", next => saveRecord(s, next), undefined, s.directory, nextWriteSeq)
  s.latest = driven
  await notifyFinal(s, driven, config)
}

async function continueRelease(
  s: Session, command: "resume" | "rollback" | "verify", args: Arguments, id: string | undefined,
  project: ProjectAt, writer: ReleaseRecord | undefined, nextWriteSeq: number,
) {
  const config = project.config
  const record = id ? await s.store.read(id) : writer
  if (!record) return refuse("release-not-found", "release status")
  s.latest = record
  assertContinuable(record, project, writer)
  // Ask before the first save. A refused command must leave the record
  // unchanged and block no later release, so the write-marker and
  // foreign-live questions are settled here, not inside the drive.
  // verify asks nothing: it only reads, and its failed-verification
  // rollback re-asks under the route lock in verifyRelease.
  // An interrupted write is not asked here: resume and rollback settle it
  // first (read back / wait, never a second write), exactly as before.
  if (command !== "verify" && !(record.context.writeStartedAt && interruptedWrites.has(record.state))) {
    const needWrite = command === "rollback" ? !Object.values(record.context.doIssued?.rollback ?? {}).some(issue => issue !== undefined)
      : willIssueWrite(record, config)
    await assertWriteGuardClear(s, record, project, needWrite)
    if (command === "rollback") await assertForeignLiveLeftAlone(s, record, config)
  }
  const moved = moveForCommand(record, command, config)
  s.latest = moved
  if (args.detach) {
    s.latest = record
    return
  }
  if (moved !== record) await saveRecord(s, moved)
  acknowledge(s, moved)
  const resumeGoal = record.context.goal === "rehearse" ? "rehearsed" : "live"
  const driven = await driveRelease(s.cwd, config, moved, command === "resume" ? resumeGoal : "settled", next => saveRecord(s, next), undefined, s.directory, nextWriteSeq)
  s.latest = driven
  if (driven.state !== "verifying") await notifyFinal(s, driven, config)
}

// Refuses a record that a newer release has taken over, or that an interrupted write blocks.
function assertContinuable(record: ReleaseRecord, project: ProjectAt, writer: ReleaseRecord | undefined) {
  if (record.context.supersededBy) refuse("release-superseded", "release status")
  assertBinding(record, project)
  if (record.context.writeStartedAt && writer?.id !== record.id) refuse("release-superseded", "release status")
  if (writer && writer.id !== record.id && hasInterruptedWrite(writer) && record.context.goal === "ship") {
    refuse("resume-interrupted-release", `release resume ${writer.id}`)
  }
}

const preWriteResumeStates = new Set([
  "prepared", "preparingLive", "migrating", "migrated", "uploading",
  "prepareReadLiveCrashed", "migrateCrashed", "uploadCrashed",
])
const preWriteFailurePhases = new Set(["preparingLive", "migrating", "uploading"])

function shouldRecheckBeforeWrite(record: ReleaseRecord, config: Config) {
  if (record.state === "rehearsed" && !hasRehearsalProbes(record, config)) return true
  if (record.context.goal !== "ship" || hasIssuedWrite(record)) return false
  if (preWriteResumeStates.has(record.state)) return true
  return (record.state === "failed" || record.state === "refused")
    && record.context.failure !== undefined
    && preWriteFailurePhases.has(record.context.failure.at)
}

// Moves the record to the state the command asks for, or refuses when it cannot move.
function moveForCommand(record: ReleaseRecord, command: "resume" | "rollback" | "verify", config: Config) {
  if (command === "resume") {
    const event = shouldRecheckBeforeWrite(record, config) ? "recheck" : "retry"
    return moveRelease(record, { type: event })
  }
  const alreadyRunning = command === "verify" ? record.state === "verifying" : record.state === "rollingBack"
  const alreadyDone = command === "verify" ? record.state === "verified" : record.state === "rolledBack"
  const moved = moveRelease(record, { type: command })
  if (moved === record && !alreadyRunning && !alreadyDone) {
    refuse(`cannot-${command}-from-${record.state}`, `release resume ${record.id}`)
  }
  return moved
}

// Runs the verify step and, when it measures a failure, rolls back while this
// release still owns the route. Holds the release when that cannot be done safely.
async function verifyRelease(
  s: Session, config: Config, root: string, routeLock: string, verifying: ReleaseRecord,
) {
  await withLocalLock(`${root}/verify/${verifying.id}`, async () => {
    const current = await s.store.read(verifying.id)
    if (!current || current.seq !== verifying.seq) throw new Stale()
    const { event } = await runReleaseStep(s.cwd, config, verifying, "verifying", next => saveRecord(s, next))
    if (event.type !== "verificationFailed") {
      const final = moveRelease(verifying, event)
      await saveRecord(s, final)
      await notifyFinal(s, final, config)
      return
    }
    try {
      await withLocalLock(routeLock, async () => {
        const writer = await latestWriter(s.store, config)
        // A record without a write sequence number cannot be ordered against the others
        // by the machine, so an older release must not roll back a newer one. Refuse and
        // leave the rollback to a person, who checks the live route first.
        if (verifying.context.writeSeq === undefined || writer?.context.writeSeq === undefined) {
          await saveRecord(s, moveRelease(verifying, {
            type: "hold",
            patch: {
              verify: event.patch.verify,
              failure: {
                kind: "held", at: "verifying", reason: "release-order-unknown",
                next: `release rollback ${verifying.id}`,
              },
            },
          }))
          return
        }
        if (writer?.id !== verifying.id) {
          await saveRecord(s, moveRelease(verifying, {
            type: "hold",
            patch: {
              verify: event.patch.verify,
              failure: { kind: "held", at: "verifying", reason: "release-superseded", next: "release status" },
            },
          }))
          return
        }
        // The verification's measured failure is kept even when its rollback
        // may not begin: ask before the move to rollingBack is saved, and
        // hold (exit 3) rather than strand the release in rollingBack.
        let refused: { reason: string; next: string } | undefined
        try {
          const path = marker(s.directory, verifying.id)
          const state = await writeMarkerState(path)
          const needWrite = !Object.values(verifying.context.doIssued?.rollback ?? {}).some(issue => issue !== undefined)
          if (state !== "clear" && !(state === "answered" && !needWrite)) {
            const waited = await waitForWriteClear(path)
            if (!(waited === "clear" || (waited === "answered" && !needWrite))) {
              refused = {
                reason: "previous-write-not-cleared",
                next: `Wait for or stop the previous step, workers and helpers. Only if all have exited and the guard remains, remove ${path}. Then run release resume ${verifying.id}`,
              }
            }
          }
          if (!refused) {
            const prior = verifying.context.rollbackPoint
            // A write this release already issued means its own version may
            // legitimately be live by now; only a not-yet-written rollback
            // is judged against foreign live versions.
            const alreadyIssued = !!(verifying.context.doIssued?.rollback && Object.values(verifying.context.doIssued.rollback).some(issue => issue !== undefined))
            if (prior && !alreadyIssued) {
              const nowLive = await readLiveNow(s.cwd, config, verifying)
              if (nowLive) {
                const thisRelease = (service: string) => {
                  const deployment = verifying.context.upload?.deployments?.[service]
                    ?? verifying.context.live?.services[service]?.deployment
                  return deployment !== undefined && { commit: verifying.commit, deployment }
                }
                const ownOrPrior = (service: string) => {
                  const liveService = nowLive.services[service]
                  if (!liveService) return false
                  const matches = (version: { commit: string; deployment: string } | false) =>
                    version !== false && liveService.commit === version.commit && liveService.deployment === version.deployment
                  return matches(thisRelease(service)) || matches(prior.services[service] ?? false)
                }
                const services = new Set([
                  ...Object.keys(prior.services), ...Object.keys(nowLive.services),
                  ...Object.keys(verifying.context.upload?.deployments ?? {}),
                ])
                const foreign = [...services].filter(service => !ownOrPrior(service))
                if (foreign.length > 0) {
                  const describe = foreign.map(service => {
                    const liveService = nowLive.services[service]
                    return liveService
                      ? `${service}=${liveService.commit} (${liveService.deployment})`
                      : `${service}=missing`
                  }).join(", ")
                  refused = {
                    reason: `live-version-changed-elsewhere: ${describe}`,
                    next: `release status ${verifying.id}`,
                  }
                }
              }
            }
          }
        } catch {
          refused = undefined
        }
        if (refused) {
          await saveRecord(s, moveRelease(verifying, {
            type: "hold",
            patch: {
              verify: event.patch.verify,
              verificationFailed: true,
              failure: { kind: "held", at: "verifying", reason: refused.reason, next: refused.next },
            },
          }))
          return
        }
        const rollback = moveRelease(verifying, event)
        await saveRecord(s, rollback)
        const driven = await driveRelease(s.cwd, config, rollback, "settled", next => saveRecord(s, next), undefined, s.directory)
        s.latest = driven
        await notifyFinal(s, driven, config)
      })
    } catch (error) {
      if (!Schema.is(Busy)(error)) throw error
      await saveRecord(s, moveRelease(verifying, {
        type: "hold",
        patch: {
          verify: event.patch.verify,
          failure: { kind: "held", at: "verifying", reason: "route-busy", next: `release verify ${verifying.id}` },
        },
      }))
    }
    if (s.latest?.state === "held") await notifyFinal(s, s.latest, config)
  })
}

// Turns a thrown error into the exit code and JSON the command prints.
async function failureOutcome(s: Session, error: unknown): Promise<Outcome> {
  const args = s.args
  if (Schema.is(Refusal)(error)) {
    return { code: 10, result: { ...output(s.store.name, s.latest, "refused"), reason: error.reason, next: error.next } }
  }
  if (Schema.is(Busy)(error) || Schema.is(Stale)(error)) {
    const next = s.latest ? `release resume ${s.latest.id}` : args?.id ? `release resume ${args.id}` : "release status"
    return {
      code: 75,
      result: { ...output(s.store.name, s.latest, "busy"), reason: "release-journal-busy", next, retrySafe: true },
    }
  }
  let result: ReleaseOutput = {
    ...output(s.store.name, s.latest, "crash"), reason: "release-machine-crashed",
    next: s.latest ? `release resume ${s.latest.id}` : "release status",
  }
  const latest = s.latest
  if (latest && s.activeConfig) {
    await notifyFinal(s, latest, s.activeConfig, result)
    // notifyFinal may have saved a newer copy of the record, so read the current one.
    const crash = s.latest?.context.notifications?.crash
    if (crash) result = { ...result, notify: crash }
  }
  return { code: 5, result }
}

async function main() {
  const invokedAt = new Date().toISOString()
  const argv = process.argv.slice(2)
  // Relay mode: copy stdin to stdout with listed credentials removed, line by
  // line. spawnLogged starts this for a detached child's log.
  if (argv[0] === "--redact-relay") {
    let values: Record<string, string> = {}
    try { values = JSON.parse(process.env.ESTATE_RELEASE_RELAY_SECRETS ?? "{}") as Record<string, string> } catch { values = {} }
    const secrets = secretsFrom(values, Object.keys(values))
    const relay = lineRedactor(secrets, text => { process.stdout.write(text) })
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", chunk => relay.push(chunk as string))
    await new Promise<void>(ready => process.stdin.on("end", () => { relay.flush(); ready() }))
    return
  }
  const worker = process.send && argv[0] === "--release-worker" ? argv.splice(0, 3) : undefined
  const log = process.env.ESTATE_RELEASE_CHILD_LOG ?? null
  if (process.send && process.env.ESTATE_RELEASE_CHILD_ACK === "started") {
    process.send({ started: true }, () => { if (process.connected) process.disconnect?.() })
  }
  const cwd = process.cwd()
  const runtime = Schema.decodeUnknownOption(Runtime)(process.env)
  const env = runtime.valueOrUndefined
  const github = env?.GITHUB_ACTIONS === "true"
  const directory = resolve(cwd, env?.RELEASE_JOURNAL_DIR ?? ".release-records")
  const store = fileStore(directory, github ? line => { process.stderr.write(`${line}\n`) } : undefined)
  const checkout = await realpath(cwd).catch(() => cwd)
  const session: Session = {
    store, directory, cwd, checkout, github, worker, log, invokedAt, argv,
    latest: undefined, args: undefined, activeConfig: undefined, started: false,
  }
  let outcome: Outcome
  try {
    if (!env) refuse("invalid-release-environment", "release status")
    outcome = await runCommand(session, argv)
  } catch (error) {
    outcome = await failureOutcome(session, error)
  }
  if (worker && !session.started) replyToLauncher(outcome.result, outcome.code)
  printResult(outcome.result, outcome.code)
}

function printResult(result: ReleaseOutput, code: number) {
  if (outdatedLauncher) {
    process.stderr.write("release: this machine's release launcher runs cached bundles without checking "
      + `their build provenance. Replace it with ${LAUNCHER_URL}\n`)
  }
  process.stdout.write(`${Schema.encodeSync(Schema.fromJsonString(ReleaseOutput))(result)}\n`)
  process.exitCode = code
}

await main()
