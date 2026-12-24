import assert from "node:assert/strict"
import { test } from "node:test"
import { createEffectActor, createEffectLogic, join, setupEffect } from "@xstate/effect"
import { Deferred, Effect, Schema } from "effect"
import { moveRelease } from "../src/machine.ts"
import { releaseRecord } from "./fixtures/record.ts"

type Event = Parameters<typeof moveRelease>[1]

const beforeLive = [
  ["advance", "identifying"], ["complete", "planning"], ["complete", "readingRehearsalLive"],
  ["complete", "checkingRehearsalMigrate"], ["complete", "checkingRehearsalUpload"],
  ["complete", "checkingRehearsalRollback"], ["complete", "readingRehearsalVerify"],
  ["complete", "rehearsed"], ["advance", "admitted"], ["advance", "preparingPlan"],
  ["complete", "preparingLive"], ["complete", "prepared"], ["advance", "migrating"],
  ["complete", "migrated"], ["advance", "uploading"], ["complete", "uploaded"],
  ["advance", "promoting"], ["complete", "live"],
] as const
const completed: Event = { type: "complete", patch: {} }
const failedVerification: Event = { type: "verificationFailed", patch: { verificationFailed: true } }

for (const history of [
  { name: "verified", events: [{ type: "verify" }, completed], states: ["verifying", "verified"] },
  { name: "unknown", events: [{ type: "verify" }, { type: "hold", patch: {} }], states: ["verifying", "held"] },
  { name: "measured failure", events: [{ type: "verify" }, failedVerification, completed], states: ["verifying", "rollingBack", "rolledBack"] },
  { name: "partial rollback", events: [{ type: "rollback" }, { type: "fail", patch: {} }], states: ["rollingBack", "rollbackFailed"] },
] satisfies { name: string; events: Event[]; states: string[] }[]) {
  test(`legal history through ${history.name}`, () => {
    let record = releaseRecord()
    const request = Date.parse(record.createdAt)
    for (const [index, [type, expected]] of beforeLive.entries()) {
      record = moveRelease(record, type === "complete" ? completed : { type }, request + (index + 1) * 50_000)
      assert.equal(record.state, expected)
      assert.equal(record.seq, index + 1)
    }
    assert.equal(record.toLiveMs, 900_000)
    assert.equal(record.timingsMs.promoting, 50_000)
    assert.equal(record.overCeiling, true)
    const states = history.events.map((event, index) => {
      record = moveRelease(record, event, request + 900_000 + index)
      return record.state
    })
    assert.deepEqual(states, history.states)
    assert.equal(record.toLiveMs, 900_000)
  })
}

for (const [state, event] of [
  ["candidate", { type: "rollback" }],
  ["candidate", completed],
  ["prepared", { type: "verify" }],
  ["checkingRehearsalUpload", { type: "advance" }],
  ["readingRehearsalVerify", { type: "rollback" }],
  ["uploaded", completed],
  ["verifying", { type: "advance" }],
  ["rolledBack", { type: "verify" }],
  ["failed", { type: "advance" }],
] as const) {
  test(`rejects ${event.type} from ${state} without moving or changing sequence`, () => {
    const record = releaseRecord({ state })
    assert.equal(moveRelease(record, event), record)
  })
}

test("rollback and resume repeat a temporary rollback failure from the same checkpoint", () => {
  const record = releaseRecord({ state: "rollingBack" })
  const now = Date.parse(record.updatedAt)
  const failed = moveRelease(record, {
    type: "fail",
    patch: { failure: {
      kind: "temporary", at: "rollingBack", reason: "rollback-deadline-expired", next: "release resume",
    } },
  }, now)
  assert.equal(failed.state, "rollbackFailed")
  const resumed = moveRelease(failed, { type: "retry" }, now)
  assert.equal(resumed.state, "rollingBack")
  assert.equal(resumed.context.failure, undefined)
  assert.deepEqual(moveRelease(failed, { type: "rollback" }, now), resumed)
})

test("beta.5 restores a serialized snapshot and restarts its interrupted invoked Effect", async () => {
  const probe = Effect.gen(function* () {
    const firstStarted = yield* Deferred.make<void>()
    const secondStarted = yield* Deferred.make<void>()
    let invocations = 0
    const step = createEffectLogic({
      effect: () => Effect.gen(function* () {
        invocations++
        if (invocations === 1) {
          yield* Deferred.succeed(firstStarted, undefined)
          return yield* Effect.never
        }
        yield* Deferred.succeed(secondStarted, undefined)
        return "restored"
      }),
    })
    const machine = setupEffect({ actors: { step } }).createMachine({
      initial: "working",
      states: {
        working: { invoke: { src: "step", onDone: { target: "done" } } },
        done: { type: "final" },
      },
    })
    const saved = yield* Effect.scoped(Effect.gen(function* () {
      const actor = yield* createEffectActor(machine)
      yield* Deferred.await(firstStarted)
      return actor.getPersistedSnapshot()
    }))
    // This deliberately probes the library's opaque format, which the release journal never stores.
    const roundTrip = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
      value: Schema.Literal("working"),
      status: Schema.Literal("active"),
      children: Schema.JsonObject,
      context: Schema.JsonObject,
    })))(JSON.stringify(saved))
    const rehydrated = { ...roundTrip, output: undefined, error: undefined }
    yield* Effect.scoped(Effect.gen(function* () {
      const resumed = yield* createEffectActor(machine, { snapshot: rehydrated })
      yield* Deferred.await(secondStarted)
      yield* join(resumed)
      assert.equal(resumed.getSnapshot().value, "done")
      assert.equal(invocations, 2)
    }))
  })
  await Effect.runPromise(probe.pipe(Effect.timeout("4 seconds")))
})

test("a pre-write rollback checkpoint returns to rollback after probes", () => {
  let record = releaseRecord({ state: "rollingBack" })
  record = moveRelease(record, { type: "refreshProbes" })
  assert.equal(record.state, "readingRehearsalLive")
  const states = Array.from({ length: 5 }, () => {
    record = moveRelease(record, completed)
    return record.state
  })
  assert.deepEqual(states, [
    "checkingRehearsalMigrate", "checkingRehearsalUpload", "checkingRehearsalRollback",
    "readingRehearsalVerify", "rehearsed",
  ])
  record = moveRelease(record, { type: "advance" })
  assert.equal(record.state, "rollingBack")
  assert.equal(record.context.preflightRollback, undefined)
})

test("recheck refreshes plan before a write and is rejected once a write is issued", () => {
  for (const state of ["preparingLive", "migrating", "migrated", "uploading", "failed", "refused"] as const) {
    const preWrite = releaseRecord({
      state,
      context: {
        goal: "ship", instructionRef: null, instructionAt: "2026-01-01T00:00:00.000Z",
        admission: "file-only", verificationFailed: false,
        ...(state === "failed" || state === "refused"
          ? { failure: { kind: state, at: "uploading", reason: "temporary", next: "release resume" } }
          : {}),
      },
    })
    assert.equal(moveRelease(preWrite, { type: "recheck" }).state, "preparingPlan", state)

    const postWrite = releaseRecord({
      state,
      context: {
        ...preWrite.context,
        doIssued: { upload: { count: 1, at: "2026-01-01T00:00:00.000Z" } },
      },
    })
    assert.equal(moveRelease(postWrite, { type: "recheck" }), postWrite, `${state} post-write`)
  }
})
