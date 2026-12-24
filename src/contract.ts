import { Schema } from "effect"

const Text = Schema.NonEmptyString
const Natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
export const ReleaseId = Text.check(Schema.isPattern(/^rel_[0-9a-f-]{36}$/))
export const Project = Text.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/))
export const Commit = Text.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/))
export const Timestamp = Text.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/),
  Schema.makeFilter(value => Number.isFinite(Date.parse(value)) || "Expected a timestamp"),
)
const Command = Text.check(Schema.makeFilter(path =>
  !path.startsWith("/") && !path.split("/").includes("..")
    && !path.includes("\0") && !path.includes("\n") && !path.includes("\r")
    || "Expected a repository-relative executable path",
))
const RunPlace = Schema.Literals(["fleet", "github-actions"])
const Seconds = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))
const EnvName = Text.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_]*$/))
export type WritingStep = "migrate" | "upload" | "rollback"

export const ReleaseConfig = Schema.Struct({
  machine: Text,
  route: Text,
  runs_in: RunPlace,
  verify_minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  rehearsal_max_age_seconds: Schema.optional(Natural),
  notify: Schema.optional(Command),
  detach: Schema.optional(Command),
  step_timeout_seconds: Schema.optional(Seconds),
  step_wait_seconds: Schema.optional(Schema.Struct({
    migrate: Schema.optional(Seconds),
    upload: Schema.optional(Seconds),
    promoting: Schema.optional(Seconds),
    rollback: Schema.optional(Seconds),
  })),
  write_settle_ms: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 }))),
  write_attempt_limit: Schema.optional(Positive),
  retry_delay_ms: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 5000 }))),
  pass_env: Schema.optional(Schema.Array(EnvName)),
  pass_env_prefixes: Schema.optional(Schema.Array(EnvName)),
  steps: Schema.Struct({
    identify: Command,
    plan: Command,
    migrate: Schema.optional(Command),
    upload: Command,
    read_live: Command,
    verify: Command,
    rollback: Command,
  }),
})

export const DeployConfig = Schema.Struct({
  project: Schema.optional(Project),
  environment: Schema.optional(Text),
  release: Schema.optional(ReleaseConfig),
  environments: Schema.optional(Schema.Record(Text, ReleaseConfig)),
}).check(Schema.makeFilter(config => config.environments !== undefined
  ? Object.keys(config.environments).length > 0 || "Expected at least one environment"
  : config.release !== undefined || "Expected release or environments"))

export const Artifact = Schema.Struct({ commit: Commit, digest: Text, location: Text })
export const PlanEvidence = Schema.Struct({
  hash: Text,
  change: Schema.Literals(["no-op", "update", "needs-approval"]),
  schema: Schema.Literals(["none", "additive", "breaking"]),
})
const ServiceIds = Schema.Record(Schema.String, Text)
export const UploadEvidence = Schema.Struct({ deployments: ServiceIds })
const LiveService = Schema.Struct({
  commit: Commit,
  deployment: Text,
  activatedAt: Timestamp,
})
export const LiveEvidence = Schema.Struct({ services: Schema.Record(Schema.String, LiveService) })
export const MigrationEvidence = Schema.Struct({ migrations: Schema.Array(Text) })
export const RollbackEvidence = Schema.Struct({ restored: ServiceIds })
export const VerifyEvidence = Schema.Struct({
  checks: Schema.Record(Schema.String, Schema.Literals(["ok", "failed", "unknown"])),
})

const EvidenceObject = Schema.Record(Schema.String, Schema.Json)
const IssuedWrite = Schema.Struct({
  count: Positive,
  at: Timestamp,
  evidence: Schema.optional(EvidenceObject),
})
export type IssuedWrite = typeof IssuedWrite.Type
export const StepInput = Schema.Struct({
  release: ReleaseId,
  project: Project,
  env: Text,
  commit: Commit,
  artifact: Schema.NullOr(Artifact),
  evidence: Schema.Record(Schema.String, EvidenceObject),
  issued: Schema.optional(IssuedWrite),
  rehearsal: Schema.optional(Schema.Literal(true)),
  attempt: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
})
export const StepOutput = Schema.Union([
  Schema.Struct({ done: Schema.Literal(true), pending: Schema.optional(Schema.Literal(false)), evidence: EvidenceObject }),
  Schema.Struct({ done: Schema.Literal(false), pending: Schema.optional(Schema.Boolean), evidence: EvidenceObject }),
])
export const StepRefusal = Schema.Struct({ reason: Text, fix: Text })

export const phases = [
  "identifying", "planning", "readingRehearsalLive",
  "checkingRehearsalMigrate", "checkingRehearsalUpload", "checkingRehearsalRollback", "readingRehearsalVerify",
  "preparingPlan", "preparingLive",
  "migrating", "uploading", "promoting", "verifying", "rollingBack",
] as const
export const Phase = Schema.Literals(phases)
export type Phase = typeof Phase.Type
export const crashes = {
  identifying: "identifyCrashed",
  planning: "planCrashed",
  readingRehearsalLive: "rehearsalReadLiveCrashed",
  checkingRehearsalMigrate: "rehearsalProbeCrashed",
  checkingRehearsalUpload: "rehearsalProbeCrashed",
  checkingRehearsalRollback: "rehearsalProbeCrashed",
  readingRehearsalVerify: "rehearsalProbeCrashed",
  preparingPlan: "preparePlanCrashed",
  preparingLive: "prepareReadLiveCrashed",
  migrating: "migrateCrashed",
  uploading: "uploadCrashed",
  promoting: "promotionReadLiveCrashed",
  verifying: "verifyCrashed",
  rollingBack: "rollbackCrashed",
} as const satisfies Record<Phase, string>

export const State = Schema.Union([
  Phase,
  Schema.Literals([...new Set(Object.values(crashes))]),
  Schema.Literals([
    "candidate", "rehearsed", "admitted", "prepared", "migrated", "uploaded", "live",
    "verified", "held", "rolledBack", "failed", "refused", "rollbackFailed",
  ]),
])
export type State = typeof State.Type
const Failure = Schema.Struct({
  kind: Schema.Literals(["failed", "temporary", "refused", "crash", "held"]),
  at: Phase,
  reason: Text,
  next: Text,
})
const RehearsalProbe = Schema.Struct({
  durationMs: Natural,
  checkedAt: Schema.optional(Timestamp),
  outcome: Schema.Literals(["done", "notDone", "pending", "refused", "temporary", "failed", "crash"]),
})
export type RehearsalProbe = typeof RehearsalProbe.Type
const RehearsalProbes = Schema.Struct({
  migrate: Schema.optional(RehearsalProbe),
  upload: Schema.optional(RehearsalProbe),
  rollback: Schema.optional(RehearsalProbe),
  verify: Schema.optional(RehearsalProbe),
})
const Preflight = Schema.Literals(["ran", "reused"])
const Notification = Schema.Literals(["sent", "failed"])

export const Context = Schema.Struct({
  goal: Schema.Literals(["rehearse", "ship"]),
  instructionRef: Schema.NullOr(Text),
  instructionAt: Schema.NullOr(Timestamp),
  admittedAt: Schema.optional(Timestamp),
  writeStartedAt: Schema.optional(Timestamp),
  writeSeq: Schema.optional(Positive),
  admission: Schema.NullOr(Schema.Literal("file-only")),
  artifact: Schema.optional(Artifact),
  plan: Schema.optional(PlanEvidence),
  rehearsalLive: Schema.optional(LiveEvidence),
  rehearsalProbes: Schema.optional(RehearsalProbes),
  preflight: Schema.optional(Preflight),
  preflightRollback: Schema.optional(Schema.Literal(true)),
  notifications: Schema.optional(Schema.Record(Text, Notification)),
  rollbackPoint: Schema.optional(LiveEvidence),
  doIssued: Schema.optional(Schema.Struct({
    migrate: Schema.optional(Schema.Union([IssuedWrite, Positive])),
    upload: Schema.optional(Schema.Union([IssuedWrite, Positive])),
    rollback: Schema.optional(Schema.Union([IssuedWrite, Positive])),
  })),
  migrate: Schema.optional(MigrationEvidence),
  upload: Schema.optional(UploadEvidence),
  live: Schema.optional(LiveEvidence),
  verify: Schema.optional(VerifyEvidence),
  rollback: Schema.optional(RollbackEvidence),
  verificationFailed: Schema.Boolean,
  failure: Schema.optional(Failure),
  // A failed write that a later, proven-live descendant release has overtaken.
  // The record stays as it was; this only stops it blocking new releases.
  supersededBy: Schema.optional(Schema.Struct({
    at: Timestamp,
    services: Schema.Record(Schema.String, Commit),
  })),
})
export type Context = typeof Context.Type

export const ReleaseRecord = Schema.Struct({
  id: ReleaseId,
  route: Text,
  project: Project,
  env: Text,
  commit: Commit,
  machineVersion: Text,
  machineRef: Text,
  runPlace: RunPlace,
  seq: Natural,
  state: State,
  context: Context,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  stateAt: Timestamp,
  timingsMs: Schema.Record(Schema.String, Natural),
  toLiveMs: Schema.NullOr(Natural),
  overCeiling: Schema.Boolean,
})
export type ReleaseRecord = typeof ReleaseRecord.Type

export const ReleaseOutput = Schema.Struct({
  release: Schema.NullOr(ReleaseId),
  project: Schema.NullOr(Project),
  commit: Schema.NullOr(Commit),
  state: Schema.Union([State, Schema.Literals(["planned", "busy", "crash", "started"])]),
  failedAt: Schema.NullOr(Phase),
  reason: Schema.NullOr(Text),
  retrySafe: Schema.Boolean,
  toLiveMs: Schema.NullOr(Natural),
  overCeiling: Schema.Boolean,
  store: Schema.Literals(["file", "github"]),
  next: Schema.NullOr(Text),
  log: Schema.optional(Text),
  verifyLog: Schema.optional(Text),
  preflight: Schema.optional(Preflight),
  notify: Schema.optional(Notification),
  plan: Schema.optional(PlanEvidence),
  artifact: Schema.optional(Artifact),
  rehearsalProbes: Schema.optional(RehearsalProbes),
  launcher: Schema.optional(Schema.Literal("outdated")),
})
export type ReleaseOutput = typeof ReleaseOutput.Type
export const LIVE_CEILING_MS = 600_000
