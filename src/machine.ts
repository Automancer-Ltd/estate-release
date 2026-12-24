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
  | { type: "advance" | "retry" | "recheck" | "refreshProbes" | "verify" | "rollback" }
  | StepEvent

function applied({ context, event }: { context: Context; event: Event }): Context {
  return { ...context, failure: undefined, ...("patch" in event && event.patch) }
}


function work(phase: Phase, target: State) {
  return {
    complete: { target, context: applied },
    refuse: { target: "refused", context: applied },
    fail: { target: phase === "rollingBack" ? "rollbackFailed" : "failed", context: applied },
    crash: { target: crashes[phase], context: applied },
  }
}

const start = (target: State) => ({ target, context: applied })
const refreshProbes = {
  target: "readingRehearsalLive",
  context: ({ context }: { context: Context }) => ({
    ...context, rehearsalProbes: undefined, failure: undefined,
  }),
}
const hasIssuedWriteContext = (context: Context) =>
  Object.values(context.doIssued ?? {}).some(issue => issue !== undefined)
const recheckBeforeWrite = ({ context }: { context: Context }) =>
  context.goal === "ship" && !hasIssuedWriteContext(context)
    ? { target: "preparingPlan" as const, context: { failure: undefined } }
    : undefined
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
      refreshProbes: types<void>(),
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
    checkingRehearsalUpload: { on: { ...work("checkingRehearsalUpload", "checkingRehearsalRollback"), refreshProbes } },
    checkingRehearsalRollback: { on: { ...work("checkingRehearsalRollback", "readingRehearsalVerify"), refreshProbes } },
    readingRehearsalVerify: { on: { ...work("readingRehearsalVerify", "rehearsed"), refreshProbes } },
    rehearsed: {
      on: {
        recheck: refreshProbes,
        refreshProbes,
        advance: ({ context }) => context.preflightRollback
          ? { target: "rollingBack", context: { preflightRollback: undefined } }
          : { target: "admitted", context: { admission: "file-only" } },
      },
    },
    admitted: { on: { advance: start("preparingPlan") } },
    preparingPlan: { on: work("preparingPlan", "preparingLive") },
    preparingLive: { on: { ...work("preparingLive", "prepared"), recheck: recheckBeforeWrite } },
    prepared: { on: { advance: start("migrating"), refreshProbes, recheck: start("preparingPlan") } },
    migrating: { on: { ...work("migrating", "migrated"), refreshProbes, recheck: recheckBeforeWrite } },
    migrated: { on: { advance: start("uploading"), refreshProbes, recheck: recheckBeforeWrite, rollback: rollbackAfterPreparation } },
    uploading: { on: { ...work("uploading", "uploaded"), refreshProbes, recheck: recheckBeforeWrite, rollback: rollbackAfterPreparation } },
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
    held: { on: { retry: start("verifying"), verify: start("verifying"), rollback: start("rollingBack") } },
    rollingBack: {
      on: {
        ...work("rollingBack", "rolledBack"),
        refuse: { target: "rollbackFailed", context: applied },
        refreshProbes: {
          ...refreshProbes,
          context: ({ context }) => ({ ...refreshProbes.context({ context }), preflightRollback: true }),
        },
      },
    },
    rolledBack: {},
    failed: {
      on: {
        retry: retryPhase,
        recheck: recheckBeforeWrite,
        rollback: rollbackAfterPreparation,
      },
    },
    refused: {
      on: {
        retry: retryPhase,
        recheck: recheckBeforeWrite,
        rollback: rollbackAfterPreparation,
      },
    },
    rollbackFailed: { on: { retry: start("rollingBack"), rollback: start("rollingBack") } },
    identifyCrashed: { on: { retry: start("identifying") } },
    planCrashed: { on: { retry: start("planning") } },
    rehearsalReadLiveCrashed: { on: { retry: start("readingRehearsalLive") } },
    rehearsalProbeCrashed: { on: { retry: retryPhase } },
    preparePlanCrashed: { on: { retry: start("preparingPlan") } },
    prepareReadLiveCrashed: { on: { retry: start("preparingLive"), recheck: recheckBeforeWrite } },
    migrateCrashed: { on: { retry: start("migrating"), recheck: recheckBeforeWrite } },
    uploadCrashed: { on: { retry: start("uploading"), recheck: recheckBeforeWrite, rollback: rollbackAfterPreparation } },
    promotionReadLiveCrashed: { on: { retry: start("promoting"), rollback: rollbackAfterPreparation } },
    verifyCrashed: { on: { retry: start("verifying"), rollback: start("rollingBack") } },
    rollbackCrashed: { on: { retry: start("rollingBack"), rollback: start("rollingBack") } },
  },
})

export function moveRelease(record: Record, event: Event, now = Date.now(), writeSeq?: number): Record {
  const saved = releaseMachine.resolveState({ value: record.state, context: record.context })
  const [moved] = transition(releaseMachine, saved, event)
  const state = Schema.decodeUnknownSync(State)(moved.value)
  if (state === record.state) return record
  const nowIso = new Date(now).toISOString()
  const toLiveMs = state === "live" && moved.context.instructionAt
    ? Math.max(0, now - Date.parse(moved.context.instructionAt))
    : record.toLiveMs
  // A notification covers one stop. Once the release moves, the next stop notifies again.
  let context = moved.context.notifications ? { ...moved.context, notifications: undefined } : moved.context
  if (state === "admitted") context = { ...context, admittedAt: nowIso }
  if (state === "migrating" && !context.writeStartedAt) {
    context = { ...context, writeStartedAt: nowIso, ...(writeSeq !== undefined && { writeSeq }) }
  }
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

const releaseStep = (
  saveIssue: (step: WritingStep, issue: IssuedWrite) => Promise<void>, fallbackNext: string, journal?: string,
) => createEffectLogic({
  id: "releaseStep",
  schemas: { input: ActorInput },
  effect: ({ input: { cwd, config, record, phase } }) => {
    const steps = projectSteps(cwd, config, record, saveIssue, journal)
    const complete = (patch: Partial<Context>): StepEvent => ({ type: "complete", patch })
    const probeResult = (step: WritingStep | "verify", outcome: RehearsalProbe["outcome"], started: number) => ({
      ...record.context.rehearsalProbes,
      [step]: { outcome, durationMs: Math.round(performance.now() - started), checkedAt: new Date().toISOString() },
    })
    const failure = (error: StepError, probe?: { step: WritingStep | "verify"; started: number }): StepEvent => {
      const kind = Schema.is(Refusal)(error) ? "refused" : Schema.is(ProbeCrash)(error) ? "crash"
        : Schema.is(Temporary)(error) ? "temporary" : "failed"
      const next = ("next" in error ? error.next : undefined) ?? fallbackNext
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
          // A rollback this release already issued is resumed by readback, never
          // re-judged against live state: its write may be in flight as live
          // already starts to move. Before any rollback write, read live: only
          // the version this release made live, or the rollback point itself,
          // may be rolled back. Anything else was put live after this release
          // (by another journal, or by hand) and must be left alone.
          const alreadyIssued = Object.values(record.context.doIssued?.rollback ?? {})
            .some(issue => issue !== undefined)
          if (!alreadyIssued) {
            const nowLive = yield* steps.read("read_live")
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
              return yield* new Refusal({
                reason: `live-version-changed-elsewhere: ${describe}`,
                next: `release status ${record.id}`,
              })
            }
          }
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
          const next = ("next" in error ? error.next : undefined) ?? `release verify ${record.id}`
          return { type: "hold", patch: { failure: { kind: "held", at: phase, reason: error.reason, next } } }
        }
        return failure(error)
      },
    }))
  },
})

export type Save = (record: Record) => Promise<void>

export async function runReleaseStep(
  cwd: string, config: typeof ReleaseConfig.Type, record: Record, phase: Phase, save: Save,
  fallbackNext = `release resume ${record.id}`, journal?: string,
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
  }, fallbackNext, journal)
  const event = await Effect.runPromise(
    createEffectActor(actor, { input: { cwd, config, record, phase } }).pipe(
      Effect.flatMap(join),
      Effect.catchCause(() => Effect.succeed<Event>({
        type: "crash",
        patch: {
          failure: {
            kind: "crash", at: phase, reason: `${phase}-crashed`, next: fallbackNext,
          },
        },
      })),
      Effect.scoped,
    ),
  )
  return { record, event }
}

const probePhases = ["checkingRehearsalMigrate", "checkingRehearsalUpload",
  "checkingRehearsalRollback", "readingRehearsalVerify"]
const beforeWrite = new Set(["rehearsed", "prepared", "migrating", "migrated", "uploading", "rollingBack"])

export function hasIssuedWrite(record: Record) {
  return hasIssuedWriteContext(record.context)
}

export async function driveRelease(
  cwd: string, config: typeof ReleaseConfig.Type, record: Record, goal: "plan" | "rehearsed" | "live" | "settled", save: Save,
  fallbackNext?: string, journal?: string, writeSeq?: number,
): Promise<Record> {
  const probeSteps: (WritingStep | "verify")[] = ["migrate", "upload", "rollback", "verify"]
  const probed = new Set<WritingStep | "verify">()
  const fresh = (step: WritingStep | "verify") => {
    if (step === "migrate" && !config.steps.migrate) return true
    const probe = record.context.rehearsalProbes?.[step]
    if (!probe || (step === "verify" ? probe.outcome !== "done"
      : !["done", "notDone", "pending"].includes(probe.outcome))) return false
    if (probed.has(step)) return true
    const age = probe.checkedAt ? Date.now() - Date.parse(probe.checkedAt) : -1
    return age >= 0 && age < (config.rehearsal_max_age_seconds ?? 900) * 1000
  }
  while (true) {
    const phase = record.state
    if (phase === goal || phase === "verifying" || (goal === "plan" && phase === "readingRehearsalLive")) {
      return record
    }
    const index = probePhases.indexOf(phase)
    const ship = goal === "live"
    const guard = ship && !hasIssuedWrite(record) && beforeWrite.has(phase)
    if ((guard && !probeSteps.every(fresh)) || (index > 0 && !probeSteps.slice(0, index).every(fresh))) {
      const next = moveRelease(record, { type: "refreshProbes" })
      await save(next)
      record = next
      probed.clear()
      continue
    }
    const preflight = ship && (phase === "readingRehearsalLive" || index >= 0) ? "ran"
      : guard ? (probed.size > 0 ? "ran" : "reused") : undefined
    if (preflight && record.context.preflight !== preflight) {
      record = {
        ...record, seq: record.seq + 1, updatedAt: new Date().toISOString(),
        context: { ...record.context, preflight },
      }
      await save(record)
    }
    const step = Schema.is(Phase)(phase)
      ? await runReleaseStep(cwd, config, record, phase, save, fallbackNext, journal) : undefined
    record = step?.record ?? record
    const probedStep = probeSteps[index]
    if (step?.event.type === "complete" && probedStep) probed.add(probedStep)
    const next = moveRelease(record, step?.event ?? { type: "advance" }, undefined, writeSeq)
    if (next === record) return record
    await save(next)
    record = next
  }
}
