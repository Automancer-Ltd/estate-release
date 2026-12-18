import type { ReleaseRecord } from "../../src/contract.ts"

export function releaseRecord(overrides: Partial<ReleaseRecord> = {}): ReleaseRecord {
  const start = "2026-01-01T00:00:00.000Z"
  return {
    id: "rel_00000000-0000-4000-8000-000000000001",
    project: "acme/web",
    route: "acme/web:test",
    env: "test",
    commit: "b".repeat(40),
    machineVersion: "1.0.0",
    machineRef: "v1",
    runPlace: "fleet",
    seq: 0,
    state: "candidate",
    context: {
      goal: "ship",
      instructionRef: null,
      instructionAt: start,
      admission: null,
      verificationFailed: false,
    },
    createdAt: start,
    updatedAt: start,
    stateAt: start,
    timingsMs: {},
    toLiveMs: null,
    overCeiling: false,
    ...overrides,
  }
}
