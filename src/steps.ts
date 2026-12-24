import { spawn } from "node:child_process"
import { resolve } from "node:path"
import { Duration, Effect, Schedule, Schema } from "effect"
import {
  Artifact, LiveEvidence, MigrationEvidence, PlanEvidence, RollbackEvidence,
  StepInput, StepOutput, StepRefusal, UploadEvidence, VerifyEvidence,
  type IssuedWrite, type RehearsalProbe, type ReleaseConfig, type ReleaseOutput, type ReleaseRecord, type WritingStep,
} from "./contract.ts"
import { lineRedactor, redactOutput, secretsFrom, type Secret } from "./redact.ts"
import { marker, startWrite, waitForWrite, type Guard } from "./watch.ts"

export class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  reason: Schema.NonEmptyString,
  next: Schema.NonEmptyString,
}) {}
export class StepFailure extends Schema.TaggedError<StepFailure>()("StepFailure", {
  reason: Schema.NonEmptyString,
  next: Schema.optional(Schema.NonEmptyString),
}) {}
export class Temporary extends Schema.TaggedError<Temporary>()("Temporary", {
  reason: Schema.NonEmptyString,
  next: Schema.optional(Schema.NonEmptyString),
  pending: Schema.optional(Schema.Literal(true)),
}) {}
export class ProbeCrash extends Schema.TaggedError<ProbeCrash>()("ProbeCrash", {
  reason: Schema.NonEmptyString,
}) {}
export type StepError = Refusal | Temporary | StepFailure | ProbeCrash

type Config = typeof ReleaseConfig.Type
type Step = keyof Config["steps"]
type Mode = "read" | "check" | "do"

const evidenceSchemas = {
  identify: Artifact, plan: PlanEvidence, read_live: LiveEvidence, verify: VerifyEvidence,
  migrate: MigrationEvidence, upload: UploadEvidence, rollback: RollbackEvidence,
}

const maxOutput = 65_536
const parseOutput = Schema.decodeUnknownSync(Schema.fromJsonString(StepOutput))
const parseRefusal = Schema.decodeUnknownSync(Schema.fromJsonString(StepRefusal))
const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(StepOutput))
const decodeDiagnostic = Schema.decodeUnknownOption(Schema.fromJsonString(StepRefusal))

const standardEnv = [
  "PATH", "HOME", "TMPDIR", "LANG", "SYSTEMROOT", "CI",
  "GITHUB_ACTION", "GITHUB_ACTIONS", "GITHUB_ACTION_PATH", "GITHUB_ACTION_REPOSITORY",
  "GITHUB_ACTOR", "GITHUB_ACTOR_ID", "GITHUB_API_URL", "GITHUB_BASE_REF", "GITHUB_EVENT_NAME",
  "GITHUB_EVENT_PATH", "GITHUB_GRAPHQL_URL", "GITHUB_HEAD_REF", "GITHUB_JOB", "GITHUB_REF",
  "GITHUB_REF_NAME", "GITHUB_REF_PROTECTED", "GITHUB_REF_TYPE", "GITHUB_REPOSITORY",
  "GITHUB_REPOSITORY_ID", "GITHUB_REPOSITORY_OWNER", "GITHUB_REPOSITORY_OWNER_ID",
  "GITHUB_RETENTION_DAYS", "GITHUB_RUN_ATTEMPT", "GITHUB_RUN_ID", "GITHUB_RUN_NUMBER",
  "GITHUB_SERVER_URL", "GITHUB_SHA", "GITHUB_TRIGGERING_ACTOR", "GITHUB_WORKFLOW",
  "GITHUB_WORKFLOW_REF", "GITHUB_WORKFLOW_SHA", "GITHUB_WORKSPACE",
]

type CommandResult = { code: number | null; output: string; redacted: string[] } | { timedOut: true }
type StepEnvironment = { env: NodeJS.ProcessEnv; secrets: Secret[] }

// Step output reaches the journal, the result and the logs only after listed credentials are removed.
function runCommand(
  cwd: string, command: string, mode: Mode, input: string, timeoutMs: number, { env, secrets }: StepEnvironment, guard?: Guard,
) {
  return Effect.promise(async signal => {
    const watched = guard && await startWrite(guard, resolve(cwd, command), cwd, env, timeoutMs)
    return new Promise<CommandResult>((resolveResult, reject) => {
      const child = watched?.child ?? spawn(resolve(cwd, command), [mode], {
        cwd,
        detached: true,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      })
      const diagnostics = lineRedactor(secrets, text => { process.stderr.write(text) })
      let bytes = 0
      let output = ""
      let problem: Error | undefined
      let timedOut = false

      const stop = (error: Error) => {
        problem ??= error
        try {
          if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL")
          else child.kill("SIGKILL")
        } catch (cause) {
          if (!Schema.is(Schema.Struct({ code: Schema.Literal("ESRCH") }))(cause)) reject(cause)
        }
      }
      const onAbort = () => stop(Error("Step interrupted"))
      const timer = setTimeout(() => {
        timedOut = true
        stop(Error("Step timed out"))
      }, timeoutMs + (watched ? 500 : 0))
      signal.addEventListener("abort", onAbort, { once: true })
      child.stderr.setEncoding("utf8")
      child.stderr.on("data", (chunk: string) => { diagnostics.push(chunk) })
      child.stdout.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        bytes += Buffer.byteLength(chunk)
        if (bytes > maxOutput) stop(Error("Step output exceeded the limit"))
        else output += chunk
      })
      child.stdin.on("error", error => {
        if (!Schema.is(Schema.Struct({ code: Schema.Literals(["EPIPE", "ECONNRESET"]) }))(error)) {
          stop(error)
        }
      })
      child.on("error", (error) => { problem ??= error })
      const finish = (code: number | null) => {
        clearTimeout(timer)
        signal.removeEventListener("abort", onAbort)
        diagnostics.flush()
        if (timedOut) resolveResult({ timedOut: true })
        else if (problem) reject(problem)
        else {
          const { text, found } = redactOutput(output, secrets)
          resolveResult({ code, output: text, redacted: found })
        }
      }
      if (watched) {
        watched.result.then(({ code, helpers }) => {
          if (!helpers) {
            // With no remaining descendants, close drains both output streams.
            if (child.stdout.readableEnded && child.stderr.readableEnded) finish(code)
            else if (child.exitCode !== null && child.stdout.destroyed && child.stderr.destroyed) finish(code)
            else child.once("close", () => finish(code))
            return
          }
          // A helper can inherit stdout/stderr. Drain the step reply without
          // waiting for such a helper to close its copy of the descriptors.
          const done = () => {
            child.stdout.destroy()
            child.stderr.destroy()
            finish(code)
          }
          if (child.stdout.readableEnded && child.stderr.readableEnded) done()
          else setTimeout(done, 25)
        }, reject)
      } else child.on("close", finish)
      child.stdin.end(input)
    })
  })
}

const fleetEnv = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "GH_CONFIG_DIR", "LANE_MACHINE_HOME",
  "LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS", "LANE_MACHINE_XDG_RUNTIME_DIR"]

// A lane points git at its own credential helper through this variable. Without it, git
// falls back to the machine's keyring and a release step's `git fetch` can hang. Its value
// can name a helper, so it is redacted like a listed value rather than passed as run metadata.
const fleetListedEnv = ["GIT_CONFIG_PARAMETERS"]

// The listed credential values a detached log must hide, by name. The same
// names stepEnvironment treats as secrets, without the rest of the step env.
export function listedSecretValues(config: Config): Record<string, string> {
  const { env, secrets } = stepEnvironment(config)
  return Object.fromEntries(secrets.map(secret => [secret.name, env[secret.name] ?? secret.value]))
}

function stepEnvironment(config: Config): StepEnvironment {
  // Project-listed variables carry credentials; the standard ones are run metadata.
  const listed = [...(config.pass_env ?? [])]
  const names = [...standardEnv]
  if (config.runs_in === "fleet") {
    names.push(...fleetEnv)
    listed.push(...fleetListedEnv)
    const prefixes = config.pass_env_prefixes ?? []
    listed.push(...Object.keys(process.env).filter(name => prefixes.some(prefix => name.startsWith(prefix))))
  }
  const env = Object.fromEntries([...names, ...listed].map(name => [name, process.env[name]]))
  return { env, secrets: secretsFrom(env, listed.filter(name => !names.includes(name))) }
}

export async function notifyRelease(
  cwd: string, config: Config, hook: string, result: ReleaseOutput, resume: string, log: string | null,
  origin: { host: string; checkout: string; journal: string }, command: string,
) {
  return Effect.runPromise(runCommand(cwd, hook, "do", JSON.stringify({
    ...result, event: result.state, resume, log, origin, command,
  }) + "\n", 30_000, stepEnvironment(config)).pipe(
    Effect.map(reply => {
      if ("timedOut" in reply || reply.code !== 0) return false
      const line = reply.output.replace(/\r?\n$/, "")
      return !/[\r\n]/.test(line) && decodeOutput(line).valueOrUndefined?.done === true
    }),
    Effect.catchCause(() => Effect.succeed(false)),
  ))
}

export function projectSteps(
  cwd: string, config: Config, record: ReleaseRecord, saveIssue: (step: WritingStep, issue: IssuedWrite) => Promise<void>, journal?: string,
) {
  const guardPath = journal && marker(journal, record.id)
  const context = record.context
  const env = stepEnvironment(config)
  const callTimeout = (config.step_timeout_seconds ?? 120) * 1000
  const backoff = Schedule.exponential(config.retry_delay_ms ?? 1000)
  const deadlineError = (step: Step) => new Temporary({ reason: `${step}-deadline-expired` })

  function stepInput(
    step: Step, attempt: number, { issued, rehearsal }: { issued?: IssuedWrite; rehearsal?: true } = {},
  ) {
    const live = step === "verify" && !rehearsal ? context.live : context.rollbackPoint ?? context.rehearsalLive
    return Schema.encodeEffect(Schema.fromJsonString(StepInput))({
      release: record.id,
      project: record.project,
      env: record.env,
      commit: record.commit,
      artifact: context.artifact ?? null,
      evidence: {
        ...(context.artifact && { identify: context.artifact }),
        ...(context.plan && { plan: context.plan }),
        ...(context.migrate && { migrate: context.migrate }),
        ...(context.upload && { upload: context.upload }),
        ...(context.verify && { verify: context.verify }),
        ...(live && { read_live: live }),
      },
      attempt,
      issued,
      rehearsal,
    }).pipe(Effect.orDie)
  }

  function timedOutResult(step: Step, rehearsal: true | undefined, invocationTimeout: number) {
    return Effect.gen(function* () {
      if (rehearsal) return yield* new ProbeCrash({ reason: `${step}-timed-out` })
      if (invocationTimeout < callTimeout || step === "verify") return yield* deadlineError(step)
      return yield* Effect.die(Error("Step timed out"))
    })
  }

  type StepResponse = { code: number | null; output: string }

  function responseParts({ code, output }: StepResponse) {
    const line = output.replace(/\r?\n$/, "")
    const multiline = line.includes("\n") || line.includes("\r")
    const diagnostic = code !== 0 && code !== null && !multiline ? decodeDiagnostic(line).valueOrUndefined : undefined
    return { line, multiline, diagnostic }
  }

  function interpretRehearsal(step: Step, response: StepResponse) {
    return Effect.gen(function* () {
      const { code } = response
      if (code === null) return yield* new ProbeCrash({ reason: `${step}-terminated-by-signal` })
      const invalid = new ProbeCrash({ reason: `${step}-invalid-response` })
      const { line, multiline, diagnostic } = responseParts(response)
      if (multiline) return yield* invalid
      const decoded = decodeOutput(line).valueOrUndefined
      if (code === 10) {
        if (!diagnostic) return yield* invalid
        return yield* new Refusal({ reason: diagnostic.reason, next: diagnostic.fix })
      }
      if (code === 75 && (line === "" || diagnostic || decoded)) {
        return yield* new Temporary({ reason: diagnostic?.reason ?? `${step}-temporary`, next: diagnostic?.fix })
      }
      if (code !== 0 && (diagnostic || decoded)) {
        return yield* new StepFailure({ reason: diagnostic?.reason ?? `${step}-exit-${code}`, next: diagnostic?.fix })
      }
      if (code === 0 && decoded) return decoded
      return yield* invalid
    })
  }

  function interpretLive(step: Step, response: StepResponse) {
    return Effect.gen(function* () {
      const { code } = response
      const { line, multiline, diagnostic } = responseParts(response)
      if (code === 75) {
        return yield* new Temporary({ reason: diagnostic?.reason ?? `${step}-temporary`, next: diagnostic?.fix })
      }
      if (multiline) {
        return yield* Effect.die(Error("Step wrote more than one output line"))
      }
      if (code === 10) {
        const refusal = diagnostic ?? parseRefusal(line)
        return yield* new Refusal({ reason: refusal.reason, next: refusal.fix })
      }
      if (code === 0) return parseOutput(line)
      // A failing process must speak the protocol. Signals and malformed output are crashes.
      if (code === null) return yield* Effect.die(Error("Step terminated by signal"))
      if (!diagnostic) parseOutput(line)
      return yield* new StepFailure({ reason: diagnostic?.reason ?? `${step}-exit-${code}`, next: diagnostic?.fix })
    })
  }

  const call = Effect.fn("release.step")(function* (
    step: Step, mode: Mode, attempt: number, deadline: number,
    { issued, rehearsal }: { issued?: IssuedWrite; rehearsal?: true } = {},
  ) {
    const command = config.steps[step]
    if (!command) return yield* Effect.die(Error("Step command is absent"))
    const input = yield* stepInput(step, attempt, { issued, rehearsal })
    const remaining = deadline - performance.now()
    if (remaining <= 0) return yield* deadlineError(step)
    const invocationTimeout = step === "verify" && !rehearsal ? remaining : Math.min(callTimeout, remaining)
    const guard = guardPath && mode === "do" && (step === "migrate" || step === "upload" || step === "rollback")
      ? { path: guardPath, step } satisfies Guard : undefined
    const result = yield* runCommand(cwd, command, mode, `${input}\n`, invocationTimeout, env, guard)
    if (!("timedOut" in result) && result.redacted.length > 0) {
      process.stderr.write(`release: removed the value of ${result.redacted.join(", ")} from the ${step} step's output. `
        + "Keep credentials out of step output.\n")
    }
    if ("timedOut" in result) return yield* timedOutResult(step, rehearsal, invocationTimeout)
    if (rehearsal) return yield* interpretRehearsal(step, result)
    return yield* interpretLive(step, result)
  })

  const attemptStep = <A>(
    waitMs: number, action: (attempt: number, deadline: number) => Effect.Effect<A, StepError>,
  ) => Effect.suspend(() => {
    let attempt = 1
    const deadline = performance.now() + waitMs
    const schedule = backoff.pipe(Schedule.modifyDelay(({ duration }) => Effect.succeed(
      Math.max(0, Math.min(Duration.toMillis(duration), 15_000, deadline - performance.now())),
    )))
    return Effect.suspend(() => action(attempt, deadline)).pipe(Effect.retry({
      schedule,
      while: error => {
        if (!Schema.is(Temporary)(error) || performance.now() >= deadline) return false
        if (error.pending) return true
        if (attempt === 3) return false
        attempt++
        return true
      },
    }))
  })

  function read<K extends Exclude<Step, WritingStep>>(
    step: K,
    poll?: { seconds: number; ready: (value: (typeof evidenceSchemas)[K]["Type"]) => boolean },
  ) {
    const waitMs = poll ? poll.seconds * 1000
      : step === "verify" ? config.verify_minutes * 60_000 : callTimeout * 3 + 30_000
    return attemptStep(waitMs, (attempt, deadline) => Effect.gen(function* () {
      const result = yield* call(step, "read", attempt, deadline)
      if (!result.done) return yield* new Temporary({ reason: `${step}-not-ready`, pending: poll ? true : undefined })
      const evidence = Schema.decodeUnknownSync(evidenceSchemas[step])(result.evidence)
      if (poll && !poll.ready(evidence)) {
        return yield* new Temporary({ reason: `${step}-not-ready`, pending: true })
      }
      return evidence
    }))
  }

  function probe(step: WritingStep | "verify") {
    return attemptStep<RehearsalProbe["outcome"]>(callTimeout * 3 + 30_000, (attempt, deadline) => Effect.gen(function* () {
      const result = yield* call(step, step === "verify" ? "read" : "check", attempt, deadline, { rehearsal: true })
      if (step === "verify") {
        if (!result.done) return yield* new Temporary({ reason: "verify-not-ready" })
        if (!Schema.is(VerifyEvidence)(result.evidence)) {
          return yield* new ProbeCrash({ reason: "verify-invalid-response" })
        }
      }
      return result.done ? "done" : result.pending ? "pending" : "notDone"
    }))
  }

  function lastIssue(step: WritingStep): IssuedWrite | undefined {
    const saved = context.doIssued?.[step]
    // Count-only journals use the last saved checkpoint as a conservative issue time.
    return typeof saved === "number" ? { count: saved, at: record.updatedAt } : saved
  }

  function write<K extends WritingStep>(step: K) {
    let issued = lastIssue(step)
    const settleMs = config.write_settle_ms ?? 20_000
    const attemptLimit = config.write_attempt_limit ?? 3
    const pending = new Temporary({ reason: `${step}-readback-pending`, pending: true })
    const waitMs = (config.step_wait_seconds?.[step] ?? (step === "upload" ? 300 : 120)) * 1000

    return attemptStep(waitMs, (attempt, deadline) => Effect.gen(function* () {
      const previous = guardPath ? yield* Effect.promise(() => waitForWrite(guardPath, deadline)) : "clear"
      const blocked = () => new Refusal({
        reason: "previous-write-not-cleared",
        next: `Wait for or stop the previous step, workers and helpers. Only if all have exited and the guard remains, remove ${guardPath}. Then run release resume ${record.id}`,
      })
      if (previous === "uncertain") return yield* blocked()
      const before = yield* call(step, "check", attempt, deadline, { issued })
      if (before.done) return Schema.decodeUnknownSync(evidenceSchemas[step])(before.evidence)
      if (before.pending || (issued && Date.now() - Date.parse(issued.at) < settleMs)) {
        return yield* pending
      }
      if ((issued?.count ?? 0) >= attemptLimit) {
        return yield* new StepFailure({ reason: `${step}-write-not-visible` })
      }

      if (previous !== "clear") return yield* blocked()
      const request = { count: (issued?.count ?? 0) + 1, at: new Date().toISOString() }
      yield* Effect.promise(() => saveIssue(step, request))
      issued = request
      const reply = yield* call(step, "do", attempt, deadline)

      const accepted = { ...request, evidence: reply.evidence }
      yield* Effect.promise(() => saveIssue(step, accepted))
      issued = accepted

      const after = yield* call(step, "check", attempt, deadline, { issued })
      if (!after.done) return yield* pending
      return Schema.decodeUnknownSync(evidenceSchemas[step])(after.evidence)
    }))
  }

  return { read, probe, write }
}

// Read-only: ask the project's own read_live step what each service serves now.
export async function readLiveNow(cwd: string, config: Config, record: ReleaseRecord) {
  const input = Schema.encodeSync(Schema.fromJsonString(StepInput))({
    release: record.id, project: record.project, env: record.env, commit: record.commit,
    artifact: record.context.artifact ?? null, evidence: {}, attempt: 1,
  })
  const result = await Effect.runPromise(
    runCommand(cwd, config.steps.read_live, "read", `${input}\n`, (config.step_timeout_seconds ?? 120) * 1000,
      stepEnvironment(config)).pipe(Effect.scoped),
  )
  if ("timedOut" in result || result.code !== 0) return undefined
  const output = decodeOutput(result.output.trim())
  if (output._tag === "None" || !output.value.done) return undefined
  return Schema.decodeUnknownOption(LiveEvidence)(output.value.evidence).valueOrUndefined
}
