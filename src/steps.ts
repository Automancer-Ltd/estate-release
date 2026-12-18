import { spawn } from "node:child_process"
import { resolve } from "node:path"
import { Effect, Schedule, Schema } from "effect"
import {
  Artifact, LiveEvidence, MigrationEvidence, PlanEvidence, RollbackEvidence,
  StepInput, StepOutput, StepRefusal, UploadEvidence, VerifyEvidence,
  type ReleaseConfig, type ReleaseRecord,
} from "./contract.ts"

export class Refusal extends Schema.TaggedError<Refusal>()("Refusal", {
  reason: Schema.NonEmptyString,
  next: Schema.NonEmptyString,
}) {}
export class StepFailure extends Schema.TaggedError<StepFailure>()("StepFailure", {
  reason: Schema.NonEmptyString,
}) {}
export class Temporary extends Schema.TaggedError<Temporary>()("Temporary", {
  reason: Schema.NonEmptyString,
}) {}

type Config = typeof ReleaseConfig.Type
type Step = keyof Config["steps"]
type WritingStep = "migrate" | "upload" | "rollback"
type Mode = "read" | "check" | "do"

const evidenceSchemas = {
  identify: Artifact, plan: PlanEvidence, read_live: LiveEvidence, verify: VerifyEvidence,
  migrate: MigrationEvidence, upload: UploadEvidence, rollback: RollbackEvidence,
}

const maxOutput = 65_536
const parseOutput = Schema.decodeUnknownSync(Schema.fromJsonString(StepOutput))
const parseRefusal = Schema.decodeUnknownSync(Schema.fromJsonString(StepRefusal))

function runCommand(cwd: string, command: string, mode: Mode, input: string, timeoutMs: number) {
  return Effect.promise(signal => new Promise<{ code: number | null; output: string }>((resolveResult, reject) => {
    const child = spawn(resolve(cwd, command), [mode], {
      cwd,
      detached: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        LANG: process.env.LANG,
        SYSTEMROOT: process.env.SYSTEMROOT,
      },
      stdio: ["pipe", "pipe", "ignore"],
    })
    let bytes = 0
    let output = ""
    let problem: Error | undefined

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
    const timer = setTimeout(() => stop(Error("Step timed out")), timeoutMs)
    signal.addEventListener("abort", onAbort, { once: true })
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
    child.on("close", code => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      if (problem) reject(problem)
      else resolveResult({ code, output })
    })
    child.stdin.end(input)
  }))
}

export function projectSteps(cwd: string, config: Config, record: ReleaseRecord) {
  const context = record.context
  const retry = Schedule.recurs(2).pipe(Schedule.addDelay(() => Effect.succeed("100 millis")))
  const call = Effect.fn("release.step")(function* (
    step: Step, mode: Mode, attempt: number, deadline: number,
  ) {
    const command = config.steps[step]
    if (!command) return yield* Effect.die(Error("Step command is absent"))
    const live = step === "verify" ? context.live : context.rollbackPoint ?? context.rehearsalLive
    const input = yield* Schema.encodeEffect(Schema.fromJsonString(StepInput))({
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
    }).pipe(Effect.orDie)
    const remaining = deadline - Date.now()
    if (remaining <= 0) return yield* new Temporary({ reason: `${step}-deadline-expired` })
    const { code, output } = yield* runCommand(cwd, command, mode, `${input}\n`, remaining)
    if (code === 75) return yield* new Temporary({ reason: `${step}-temporary` })

    const line = output.replace(/\r?\n$/, "")
    if (line.includes("\n") || line.includes("\r")) {
      return yield* Effect.die(Error("Step wrote more than one output line"))
    }
    if (code === 10) {
      const refusal = parseRefusal(line)
      return yield* new Refusal({ reason: refusal.reason, next: refusal.fix })
    }
    if (code === 0) return parseOutput(line)
    // A failing process must speak the protocol. Signals and malformed output are crashes.
    if (code === null) return yield* Effect.die(Error("Step terminated by signal"))
    parseOutput(line)
    return yield* new StepFailure({ reason: `${step}-exit-${code}` })
  })

  const attemptStep = <A>(
    step: Step, action: (attempt: number, deadline: number) => Effect.Effect<A, Refusal | Temporary | StepFailure>,
  ) => Effect.suspend(() => {
    let attempt = 0
    const timeoutMs = step === "verify" ? config.verify_minutes * 60_000 : (config.step_timeout_seconds ?? 120) * 1000
    // Verification has one deadline across all attempts. Each other attempt gets a fresh bound.
    const verifyDeadline = Date.now() + timeoutMs
    return Effect.suspend(() => action(++attempt, step === "verify" ? verifyDeadline : Date.now() + timeoutMs))
      .pipe(Effect.retry({ schedule: retry, while: Schema.is(Temporary) }))
  })

  function read<K extends Exclude<Step, WritingStep>>(step: K) {
    return attemptStep(step, (attempt, deadline) => Effect.gen(function* () {
      const result = yield* call(step, "read", attempt, deadline)
      if (!result.done) return yield* new Temporary({ reason: `${step}-not-ready` })
      return Schema.decodeUnknownSync(evidenceSchemas[step])(result.evidence)
    }))
  }

  function write<K extends WritingStep>(step: K) {
    return attemptStep(step, (attempt, deadline) => Effect.gen(function* () {
      const before = yield* call(step, "check", attempt, deadline)
      if (before.done) return Schema.decodeUnknownSync(evidenceSchemas[step])(before.evidence)
      yield* call(step, "do", attempt, deadline)
      const after = yield* call(step, "check", attempt, deadline)
      if (!after.done) return yield* new Temporary({ reason: `${step}-readback-pending` })
      return Schema.decodeUnknownSync(evidenceSchemas[step])(after.evidence)
    }))
  }

  return { read, write }
}
