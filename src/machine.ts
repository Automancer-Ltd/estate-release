import { createEffectActor, createEffectLogic, join, setupEffect } from "@xstate/effect"
import { Effect, Schema } from "effect"
import { transition, types } from "xstate"
import {
  Context, crashes, LIVE_CEILING_MS, Phase, ReleaseConfig, ReleaseRecord, State,
  type IssuedWrite, type RehearsalProbe, type ReleaseRecord as Record, type WritingStep,
} from "./contract.ts"
import { ProbeCrash, projectSteps, Refusal, StepFailure, Temporary, type StepError } from "./steps.ts"

type StepEvent = {
  type: "complete" | "refuse" | "fail" | "crash" | "hold" | "verificationFailed"
  patch: Partial<Context>
}

type Event =
  | { type: "advance" | "retry" | "recheck" | "verify" | "rollback" }
  | StepEvent

function applied({ context, event }: { context: Context; event: Event }): Context {
  return { ...context, failure: undefined, ...("patch" in event && event.patch) }
}


function work(phase: Phase, target: State) {
  return {
    complete: { target, context: applied },
    refuse: { target: "refused", context: applied },
    fail: ({ context, event }: { context: Context; event: { type: "fail"; patch: Partial<Context> } }) => ({
      target: phase === "rollingBack" && event.patch.failure?.kind !== "temporary" ? "rollbackFailed" : "failed",
      context: applied({ context, event }),
    }),
    crash: { target: crashes[phase], context: applied },
  }
}

const start = (target: State) => ({ target, context: applied })
const retryPhase = ({ context }: { context: Context }) =>
  context.failure ? { target: context.failure.at, context: { failure: undefined } } : undefined
const rollbackAfterPreparation = ({ context }: { context: Context }) =>
  context.rollbackPoint ? { target: "rollingBack", context: { failure: undefined } } : undefined

export const releaseMachine = setupEffect({
  schemas: {
    context: Context,
    input: Context,
    events: {
      advance: types<void>(),
      retry: types<void>(),
      recheck: types<void>(),
      verify: types<void>(),
      rollback: types<void>(),
      complete: types<{ patch: Partial<Context> }>(),
      refuse: types<{ patch: Partial<Context> }>(),
      fail: types<{ patch: Partial<Context> }>(),
      crash: types<{ patch: Partial<Context> }>(),
      hold: types<{ patch: Partial<Context> }>(),
      verificationFailed: types<{ patch: Partial<Context> }>(),
    },
  },
}).createMachine({
  initial: "candidate",
  context: ({ input }) => input,
  states: {
    candidate: { on: { advance: start("identifying") } },
    identifying: { on: work("identifying", "planning") },
    planning: { on: work("planning", "readingRehearsalLive") },
    readingRehearsalLive: { on: work("readingRehearsalLive", "checkingRehearsalMigrate") },
    checkingRehearsalMigrate: { on: work("checkingRehearsalMigrate", "checkingRehearsalUpload") },
    checkingRehearsalUpload: { on: work("checkingRehearsalUpload", "checkingRehearsalRollback") },
    checkingRehearsalRollback: { on: work("checkingRehearsalRollback", "readingRehearsalVerify") },
    readingRehearsalVerify: { on: work("readingRehearsalVerify", "rehearsed") },
    rehearsed: {
      on: {
        recheck: {
          target: "readingRehearsalLive",
          context: ({ context }) => ({ ...context, rehearsalProbes: undefined }),
        },
        advance: {
          target: "admitted",
          context: ({ context }) => ({ ...context, admission: "file-only" }),
        },
      },
    },
    admitted: { on: { advance: start("preparingPlan") } },
    preparingPlan: { on: work("preparingPlan", "preparingLive") },
    preparingLive: { on: work("preparingLive", "prepared") },
    prepared: { on: { advance: start("migrating"), recheck: start("preparingPlan") } },
    migrating: { on: work("migrating", "migrated") },
    migrated: { on: { advance: start("uploading"), rollback: rollbackAfterPreparation } },
    uploading: { on: { ...work("uploading", "uploaded"), rollback: rollbackAfterPreparation } },
    uploaded: { on: { advance: start("promoting"), rollback: rollbackAfterPreparation } },
    promoting: { on: { ...work("promoting", "live"), rollback: rollbackAfterPreparation } },
    live: { on: { verify: start("verifying"), rollback: start("rollingBack") } },
    verifying: {
      on: {
        ...work("verifying", "verified"),
        hold: { target: "held", context: applied },
        rollback: rollbackAfterPreparation,
        verificationFailed: { target: "rollingBack", context: applied },
      },
    },
    verified: { on: { rollback: start("rollingBack") } },
    held: { on: { verify: start("verifying"), rollback: start("rollingBack") } },
    rollingBack: {
      on: { ...work("rollingBack", "rolledBack"), refuse: { target: "rollbackFailed", context: applied } },
    },
    rolledBack: {},
    failed: {
      on: {
        retry: retryPhase,
        rollback: rollbackAfterPreparation,
      },
    },
    refused: {
      on: {
        retry: retryPhase,
        rollback: rollbackAfterPreparation,
      },
    },
    rollbackFailed: { on: { retry: start("rollingBack"), rollback: start("rollingBack") } },
    identifyCrashed: { on: { retry: start("identifying") } },
    planCrashed: { on: { retry: start("planning") } },
    rehearsalReadLiveCrashed: { on: { retry: start("readingRehearsalLive") } },
    rehearsalProbeCrashed: { on: { retry: retryPhase } },
    preparePlanCrashed: { on: { retry: start("preparingPlan") } },
    prepareReadLiveCrashed: { on: { retry: start("preparingLive") } },
    migrateCrashed: { on: { retry: start("migrating") } },
    uploadCrashed: { on: { retry: start("uploading"), rollback: rollbackAfterPreparation } },
    promotionReadLiveCrashed: { on: { retry: start("promoting"), rollback: rollbackAfterPreparation } },
    verifyCrashed: { on: { retry: start("verifying"), rollback: start("rollingBack") } },
    rollbackCrashed: { on: { retry: start("rollingBack"), rollback: start("rollingBack") } },
  },
})

export function moveRelease(record: Record, event: Event, now = Date.now()): Record {
  const saved = releaseMachine.resolveState({ value: record.state, context: record.context })
  const [moved] = transition(releaseMachine, saved, event)
  const state = Schema.decodeUnknownSync(State)(moved.value)
  if (state === record.state) return record
  const nowIso = new Date(now).toISOString()
  const toLiveMs = state === "live" && moved.context.instructionAt
    ? Math.max(0, now - Date.parse(moved.context.instructionAt))
    : record.toLiveMs
  let context = moved.context
  if (state === "admitted") context = { ...context, admittedAt: nowIso }
  if (state === "migrating" && !context.writeStartedAt) context = { ...context, writeStartedAt: nowIso }
  return {
    ...record,
    seq: record.seq + 1,
    state,
    context,
    stateAt: nowIso,
    updatedAt: nowIso,
    timingsMs: {
      ...record.timingsMs,
      [record.state]: (record.timingsMs[record.state] ?? 0)
        + Math.max(0, now - Date.parse(record.stateAt)),
    },
    toLiveMs,
    overCeiling: toLiveMs !== null && toLiveMs > LIVE_CEILING_MS,
  }
}

const ActorInput = Schema.Struct({ cwd: Schema.NonEmptyString, config: ReleaseConfig, record: ReleaseRecord, phase: Phase })

const releaseStep = (saveIssue: (step: WritingStep, issue: IssuedWrite) => Promise<void>) => createEffectLogic({
  id: "releaseStep",
  schemas: { input: ActorInput },
  effect: ({ input: { cwd, config, record, phase } }) => {
    const steps = projectSteps(cwd, config, record, saveIssue)
    const complete = (patch: Partial<Context>): StepEvent => ({ type: "complete", patch })
    const resume = `release resume ${record.id}`
    const probeResult = (step: WritingStep | "verify", outcome: RehearsalProbe["outcome"], started: number) => ({
      ...record.context.rehearsalProbes,
      [step]: { outcome, durationMs: Math.round(performance.now() - started) },
    })
    const failure = (error: StepError, probe?: { step: WritingStep | "verify"; started: number }): StepEvent => {
      const kind = Schema.is(Refusal)(error) ? "refused" : Schema.is(ProbeCrash)(error) ? "crash"
        : Schema.is(Temporary)(error) ? "temporary" : "failed"
      const next = ("next" in error ? error.next : undefined) ?? resume
      return {
        type: kind === "refused" ? "refuse" : kind === "crash" ? "crash" : "fail",
        patch: {
          failure: { kind, at: phase, reason: error.reason, next },
          ...(probe && { rehearsalProbes: probeResult(probe.step, kind, probe.started) }),
        },
      }
    }
    const probe = (step: WritingStep | "verify") => {
      const started = performance.now()
      return steps.probe(step).pipe(
        Effect.catchDefect(() => Effect.fail(new ProbeCrash({ reason: `${step}-probe-crashed` }))),
        Effect.match({
          onSuccess: outcome => complete({ rehearsalProbes: probeResult(step, outcome, started) }),
          onFailure: error => failure(error, { step, started }),
        }),
      )
    }
    const operation = Effect.gen(function* (): Effect.fn.Return<StepEvent, StepError> {
      switch (phase) {
        case "identifying": {
          const artifact = yield* steps.read("identify")
          if (artifact.commit !== record.commit) {
            return yield* new Refusal({ reason: "artifact-commit-mismatch", next: "release rehearse" })
          }
          return complete({ artifact })
        }
        case "planning":
          return complete({ plan: yield* steps.read("plan") })
        case "readingRehearsalLive":
          return complete({ rehearsalLive: yield* steps.read("read_live") })
        case "checkingRehearsalMigrate":
          return config.steps.migrate ? yield* probe("migrate") : complete({})
        case "checkingRehearsalUpload":
          return yield* probe("upload")
        case "checkingRehearsalRollback":
          return yield* probe("rollback")
        case "readingRehearsalVerify":
          return yield* probe("verify")
        case "preparingPlan": {
          const plan = yield* steps.read("plan")
          if (!record.context.plan || plan.hash !== record.context.plan.hash
            || plan.change !== record.context.plan.change || plan.schema !== record.context.plan.schema) {
            return yield* new Refusal({ reason: "plan-changed", next: "release rehearse" })
          }
          if (plan.change === "needs-approval") {
            return yield* new Refusal({ reason: "plan-needs-approval", next: "release rehearse" })
          }
          return complete({})
        }
        case "preparingLive":
          return complete({ rollbackPoint: yield* steps.read("read_live") })
        case "migrating":
          return complete({ migrate: config.steps.migrate ? yield* steps.write("migrate") : { migrations: [] } })
        case "uploading":
          return complete({ upload: yield* steps.write("upload") })
        case "promoting": {
          const expected = Object.entries(record.context.upload?.deployments ?? {})
          if (expected.length === 0) return yield* new StepFailure({ reason: "no-deployments-to-promote" })
          const live = yield* steps.read("read_live", {
            seconds: config.step_wait_seconds?.promoting ?? 300,
            ready: evidence => expected.every(([service, id]) =>
              evidence.services[service]?.deployment === id && evidence.services[service]?.commit === record.commit),
          })
          return complete({ live })
        }
        case "verifying": {
          const verify = yield* steps.read("verify")
          const checks = Object.values(verify.checks)
          if (checks.includes("failed")) {
            return { type: "verificationFailed", patch: { verify, verificationFailed: true } }
          }
          if (checks.length === 0 || checks.includes("unknown")) {
            return {
              type: "hold",
              patch: {
                verify,
                failure: { kind: "held", at: phase, reason: "verification-unknown", next: `release verify ${record.id}` },
              },
            }
          }
          return complete({ verify })
        }
        case "rollingBack": {
          const prior = record.context.rollbackPoint
          if (!prior) return yield* Effect.die(Error("Rollback requires a saved rollback point"))
          const rollback = yield* steps.write("rollback")
          const targets = Object.entries(prior.services)
          if (targets.length !== Object.keys(rollback.restored).length
            || targets.some(([service, version]) => rollback.restored[service] !== version.commit)) {
            return yield* new StepFailure({ reason: "rollback-readback-mismatch" })
          }
          return complete({ rollback })
        }
      }
    })
    return operation.pipe(Effect.match({
      onSuccess: event => event,
      onFailure: (error): Event => {
        if (phase === "verifying" && !Schema.is(Refusal)(error)) {
          return {
            type: "hold",
            patch: { failure: { kind: "held", at: phase, reason: error.reason, next: `release verify ${record.id}` } },
          }
        }
        return failure(error)
      },
    }))
  },
})

export type Save = (record: Record) => Promise<void>

export async function runReleaseStep(
  cwd: string, config: typeof ReleaseConfig.Type, record: Record, phase: Phase, save: Save,
) {
  const actor = releaseStep(async (step, issue) => {
    const checkpoint: Record = {
      ...record,
      seq: record.seq + 1,
      updatedAt: new Date().toISOString(),
      context: {
        ...record.context,
        doIssued: { ...record.context.doIssued, [step]: issue },
      },
    }
    await save(checkpoint)
    record = checkpoint
  })
  const event = await Effect.runPromise(
    createEffectActor(actor, { input: { cwd, config, record, phase } }).pipe(
      Effect.flatMap(join),
      Effect.catchCause(() => Effect.succeed<Event>({
        type: "crash",
        patch: {
          failure: {
            kind: "crash", at: phase, reason: `${phase}-crashed`, next: `release resume ${record.id}`,
          },
        },
      })),
      Effect.scoped,
    ),
  )
  return { record, event }
}

export async function driveRelease(
  cwd: string, config: typeof ReleaseConfig.Type, record: Record, goal: "plan" | "rehearsed" | "live" | "settled", save: Save,
): Promise<Record> {
  while (true) {
    const phase = record.state
    if (phase === goal || phase === "verifying" || (goal === "plan" && phase === "readingRehearsalLive")) {
      return record
    }
    const step = Schema.is(Phase)(phase) ? await runReleaseStep(cwd, config, record, phase, save) : undefined
    record = step?.record ?? record
    const next = moveRelease(record, step?.event ?? { type: "advance" })
    if (next === record) return record
    await save(next)
    record = next
  }
}
