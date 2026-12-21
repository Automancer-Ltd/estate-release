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
import { notifyRelease, readLiveNow, Refusal } from "./steps.ts"
import { Busy, fileStore, Stale, withLocalLock, type ReleaseStore } from "./store.ts"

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
async function spawnLogged(
  path: string, cwd: string, directory: string, argv: string[], launcher?: string, expect: "reply" | "started" = "started",
): Promise<typeof WorkerReply.Type | undefined> {
  const log = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try {
    await log.chmod(0o600)
    const command = [process.execPath, fileURLToPath(import.meta.url), ...argv]
    const start = async (via?: string) => {
      const [file, ...rest] = via ? [resolve(cwd, via), ...command] : command
      const child = spawn(file ?? process.execPath, rest, {
        cwd,
        env: {
          ...process.env, RELEASE_JOURNAL_DIR: directory, ESTATE_RELEASE_CHILD_LOG: path,
          ESTATE_RELEASE_CHILD_ACK: expect,
        },
        detached: true,
        stdio: ["ignore", log.fd, log.fd, "ipc"],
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
    if (!launcher) return await start()
    try {
      return await start(launcher)
    } catch (error) {
      // A release worker may already hold the release, so only a read-only child starts again.
      if (expect === "reply") throw error
      process.stderr.write(`release: ${launcher} did not start the child; starting it here\n`)
      return await start()
    }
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

async function main() {
  const invokedAt = new Date().toISOString()
  const argv = process.argv.slice(2)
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
  let latest: ReleaseRecord | undefined
  let args: Arguments | undefined
  let code = 0
  let activeConfig: Config | undefined
  let started = false
  let result: ReleaseOutput
  const save = async (record: ReleaseRecord) => {
    await store.write(record, record.seq === 0 ? null : record.seq - 1)
    latest = record
  }
  const acknowledge = (record: ReleaseRecord) => {
    if (!worker || !log) return
    started = true
    replyToLauncher({
      ...output(store.name, record, "started"), log, next: `release status ${record.id} --wait 600`,
    }, 0)
  }
  const notifyFinal = async (record: ReleaseRecord, cfg: Config, final = output(store.name, record)) => {
    const event = final.state
    if (event === "live" && !github && (args?.command === "ship" || args?.command === "resume")) {
      final = { ...final, verifyLog: resolve(directory, `${record.id}.verify.log`) }
    }
    if (!cfg.notify || record.context.notifications?.[event]
      || !(["failed", "held", "rollbackFailed", "crash"].includes(event) || crashedStates.has(event)
        || (event === "refused" && hasIssuedWrite(record)) || (event === "live" && record.overCeiling))) return
    const saveNotification = async (status: "sent" | "failed") => {
      record = {
        ...record, seq: record.seq + 1, updatedAt: new Date().toISOString(),
        context: { ...record.context, notifications: { ...record.context.notifications, [event]: status } },
      }
      await save(record)
    }
    // Claim before calling out so an interrupted hook cannot file another task on resume.
    try {
      await saveNotification("failed")
      const journal = await realpath(directory).catch(() => directory)
      const resume = `cd ${shellArg(checkout)} && RELEASE_JOURNAL_DIR=${shellArg(journal)} release resume ${record.id}`
      const origin = { host: hostname(), checkout, journal }
      if (await notifyRelease(cwd, cfg, cfg.notify, final, resume, log, origin, args?.command ?? "unknown")) {
        await saveNotification("sent")
      }
    } catch {
      // A journal conflict or hook error must not replace the release result.
    }
  }
  try {
    if (!env) refuse("invalid-release-environment", "release status")
    args = argumentsFrom(argv)
    const command = args.command
    const id = worker?.[1] ?? args.id
    const saved = id ? (await store.read(id)) ?? refuse("release-not-found", "release status") : undefined
    if (saved) assertEnvironment(saved, args)
    const deploy = command === "status" && saved ? undefined : await deployAt(cwd)
    if (command === "status") {
      const selected = deploy && (!args.route || deploy.environments)
        ? selectEnvironment(deploy, command, args.env)
        : undefined
      if (saved) latest = saved
      else if (args.route) latest = await store.latest(args.route)
      else if (deploy && selected) latest = await store.latest(projectAt(cwd, deploy, selected).config.route)
      else return refuse("invalid-or-missing-deploy.json")
      if (!latest) return refuse("release-not-found", "release status")
      assertEnvironment(latest, args, selected?.env)
      if (args.wait !== undefined) {
        latest = await waitForStatus(store, latest, args.wait)
        if (!settled(latest)) code = 75
      }
      result = output(store.name, latest)
    } else {
      if (!deploy) return refuse("invalid-or-missing-deploy.json")
      const name = saved ? (deploy.environments ? saved.env : undefined) : args.env
      const project = projectAt(cwd, deploy, selectEnvironment(deploy, command, name))
      const config: Config = project.config
      if (command === "plan") {
        const next = deploy.environments ? `release plan --env ${shellArg(project.env)}` : "release plan"
        latest = await driveRelease(cwd, config, candidate(project, args, invokedAt), "plan", async () => {}, next)
        result = { ...output(store.name, latest, latest.state === "readingRehearsalLive" ? "planned" : undefined), release: null }
        code = exitCode(latest, command)
      } else {
        if (github !== (config.runs_in === "github-actions")) {
          refuse("wrong-run-place", config.runs_in === "github-actions"
            ? `gh workflow run --repo ${project.project}` : "release status")
        }
        activeConfig = config
        const goal = command === "rehearse" ? "rehearsed" : "live"
        await mkdir(directory, { recursive: true, mode: 0o700 })
        const root = await realpath(directory)
        const routeLock = `${root}/route/${config.route}`
        const lastWriter = () => store.latest(config.route, record => record.context.writeStartedAt !== undefined, "started")
        const detach = args.detach
        await withLocalLock(routeLock, async () => {
          if (!args) throw Error("Arguments were not parsed")
          if (worker && (!id || String((await store.read(id))?.seq) !== worker[2])) throw new Stale()
          const writer = await lastWriter()
          if (command === "ship" && writer && hasInterruptedWrite(writer)) {
            latest = writer
            refuse("resume-interrupted-release", `release resume ${writer.id}`)
          }
          if (command === "supersede") {
            const record = saved ?? refuse("release-not-found", "release status")
            latest = record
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
            const live = (await readLiveNow(cwd, config, record)) ?? refuse("live-state-unreadable", `release status ${record.id}`)
            if (Object.keys(live.services).length === 0) refuse("live-state-unreadable", `release status ${record.id}`)
            const services: Record<string, string> = {}
            for (const [name, service] of Object.entries(live.services)) {
              let ancestor = false
              try {
                git(cwd, "merge-base", "--is-ancestor", record.commit, service.commit)
                ancestor = true
              } catch { /* not an ancestor, or commit unknown here */ }
              if (!ancestor || service.commit === record.commit) refuse("live-not-a-descendant", `release status ${record.id}`)
              services[name] = service.commit
            }
            latest = {
              ...record, seq: record.seq + 1, updatedAt: new Date().toISOString(),
              context: { ...record.context, supersededBy: { at: new Date().toISOString(), services } },
            }
            await save(latest)
            return
          }
          if (command === "ship" || command === "rehearse") {
            if (worker && saved) {
              assertBinding(saved, project)
              latest = saved
            } else {
              const staged = command === "ship"
                ? await store.latest(config.route, record =>
                  record.commit === project.commit && record.env === project.env && (
                    (record.state === "rehearsed" && hasRehearsalProbes(record, config))
                    || (record.context.goal === "ship" && !hasIssuedWrite(record)
                      && /^(checkingRehearsal|readingRehearsalVerify)/.test(record.context.failure?.at ?? ""))
                  ))
                : undefined
              const fresh = candidate(project, args, invokedAt)
              if (staged) {
                assertBinding(staged, project)
                latest = {
                  ...staged,
                  seq: staged.seq + 1,
                  updatedAt: invokedAt,
                  context: {
                    ...staged.context, goal: "ship", instructionAt: fresh.context.instructionAt,
                    instructionRef: fresh.context.instructionRef,
                  },
                }
              } else {
                latest = fresh
              }
              await save(latest)
            }
            if (detach) return
            const retry = moveRelease(latest, { type: "retry" })
            if (retry !== latest) await save(retry)
            acknowledge(retry)
            latest = await driveRelease(cwd, config, retry, goal, save)
            await notifyFinal(latest, config)
            return
          }
          const record = id ? await store.read(id) : writer
          if (!record) return refuse("release-not-found", "release status")
          latest = record
          if (record.context.supersededBy) refuse("release-superseded", "release status")
          assertBinding(record, project)
          if (record.context.writeStartedAt && writer?.id !== record.id) {
            refuse("release-superseded", "release status")
          }
          if (writer && writer.id !== record.id && hasInterruptedWrite(writer) && record.context.goal === "ship") {
            refuse("resume-interrupted-release", `release resume ${writer.id}`)
          }
          if (command === "resume") {
            const recheck = record.state === "prepared"
              || (record.state === "rehearsed" && !hasRehearsalProbes(record, config))
            const event = recheck ? "recheck" : "retry"
            latest = moveRelease(record, { type: event })
          } else {
            const alreadyRunning = command === "verify" ? record.state === "verifying" : record.state === "rollingBack"
            const alreadyDone = command === "verify" ? record.state === "verified" : record.state === "rolledBack"
            latest = moveRelease(record, { type: command })
            if (latest === record && !alreadyRunning && !alreadyDone) {
              refuse(`cannot-${command}-from-${record.state}`, `release resume ${record.id}`)
            }
          }
          if (detach) {
            latest = record
            return
          }
          if (latest !== record) await save(latest)
          acknowledge(latest)
          const resumeGoal = record.context.goal === "rehearse" ? "rehearsed" : "live"
          latest = await driveRelease(cwd, config, latest, command === "resume" ? resumeGoal : "settled", save)
          if (latest.state !== "verifying") await notifyFinal(latest, config)
        })
        if (!latest) throw Error("Release did not produce a record")
        if (detach) {
          const path = resolve(directory, `${latest.id}.run.log`)
          const reply = await spawnLogged(path, cwd, directory, [
            "--release-worker", latest.id, String(latest.seq), ...argv.filter(arg => arg !== "--detach"),
          ], activeConfig?.detach, "reply")
          if (!reply) throw Error("Missing detached release result")
          return printResult(reply.result, reply.code)
        }
        if (latest.state === "verifying") {
          const verifying = latest
          await withLocalLock(`${root}/verify/${verifying.id}`, async () => {
            const current = await store.read(verifying.id)
            if (!current || current.seq !== verifying.seq) throw new Stale()
            const { event } = await runReleaseStep(cwd, config, verifying, "verifying", save)
            if (event.type !== "verificationFailed") {
              const final = moveRelease(verifying, event)
              await save(final)
              await notifyFinal(final, config)
              return
            }
            try {
              await withLocalLock(routeLock, async () => {
                if ((await lastWriter())?.id !== verifying.id) {
                  await save(moveRelease(verifying, {
                    type: "hold",
                    patch: {
                      verify: event.patch.verify,
                      failure: {
                        kind: "held", at: "verifying", reason: "release-superseded", next: "release status",
                      },
                    },
                  }))
                  return
                }
                const rollback = moveRelease(verifying, event)
                await save(rollback)
                latest = await driveRelease(cwd, config, rollback, "settled", save)
                await notifyFinal(latest, config)
              })
            } catch (error) {
              if (!Schema.is(Busy)(error)) throw error
              await save(moveRelease(verifying, {
                type: "hold",
                patch: {
                  verify: event.patch.verify,
                  failure: {
                    kind: "held", at: "verifying", reason: "route-busy", next: `release verify ${verifying.id}`,
                  },
                },
              }))
            }
            if (latest?.state === "held") await notifyFinal(latest, config)
          })
        }
        if (!latest) throw Error("Missing verification result")
        code = exitCode(latest, command)
        result = output(store.name, latest)
        if (command === "supersede" && latest.context.supersededBy) {
          // The record keeps its failed state; the command itself succeeded.
          code = 0
          result = { ...result, reason: "superseded", retrySafe: false, next: "release ship" }
        }
        if (!github && latest.state === "live" && (command === "ship" || command === "resume")) {
          const verifyLog = resolve(directory, `${latest.id}.verify.log`)
          await spawnLogged(verifyLog, cwd, directory, ["verify", latest.id], activeConfig?.detach)
          result = { ...result, verifyLog }
        }
      }
    }
  } catch (error) {
    if (Schema.is(Refusal)(error)) {
      result = { ...output(store.name, latest, "refused"), reason: error.reason, next: error.next }
      code = 10
    } else if (Schema.is(Busy)(error) || Schema.is(Stale)(error)) {
      const next = latest ? `release resume ${latest.id}` : args?.id ? `release resume ${args.id}` : "release status"
      result = { ...output(store.name, latest, "busy"), reason: "release-journal-busy", next, retrySafe: true }
      code = 75
    } else {
      result = {
        ...output(store.name, latest, "crash"), reason: "release-machine-crashed",
        next: latest ? `release resume ${latest.id}` : "release status",
      }
      code = 5
      if (latest && activeConfig) {
        await notifyFinal(latest, activeConfig, result)
        if (latest.context.notifications?.crash) result = { ...result, notify: latest.context.notifications.crash }
      }
    }
  }
  if (worker && !started) replyToLauncher(result, code)
  printResult(result, code)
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
