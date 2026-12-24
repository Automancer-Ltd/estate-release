import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileStore, type ReleaseStore } from "../src/store.ts"
import { releaseRecord } from "./fixtures/record.ts"

function storeContract(name: string, make: (directory: string) => ReleaseStore) {
  test(`${name} persists independently keyed records and enforces sequence`, async t => {
    const directory = await mkdtemp(join(tmpdir(), "release-store-"))
    t.after(async () => { await rm(directory, { force: true, recursive: true }) })
    const first = releaseRecord()
    const other = releaseRecord({
      id: "rel_00000000-0000-4000-8000-000000000002",
      route: "acme/api:test",
      createdAt: "2026-01-02T00:00:00.000Z",
    })
    const later = releaseRecord({
      id: "rel_00000000-0000-4000-8000-000000000003",
      createdAt: "2026-01-03T00:00:00.000Z",
    })
    const store = make(directory)
    assert.equal(await store.read(first.id), undefined)
    assert.equal(await store.latest(first.route), undefined)
    await store.write(first, null)
    await store.write(other, null)
    await store.write(later, null)
    const reopened = make(directory)
    assert.deepEqual(await reopened.read(first.id), first)
    assert.deepEqual(await reopened.latest(first.route), later)
    assert.deepEqual(await reopened.latest(other.route), other)
    const update = { ...first, state: "identifying", seq: 1 } as const
    const competing = { ...update, state: "planning" } as const
    const writes = await Promise.allSettled([store.write(update, 0), reopened.write(competing, 0)])
    assert.equal(writes.filter(write => write.status === "fulfilled").length, 1)
    const winner = await reopened.read(first.id)
    assert.equal(winner?.seq, 1)
    assert.equal(winner?.state, writes[0]?.status === "fulfilled" ? "identifying" : "planning")
    await assert.rejects(store.write(first, null))
    assert.deepEqual(await store.read(first.id), winner)
  })
}

storeContract("file", directory => fileStore(directory))
storeContract("GitHub artifact", directory => fileStore(directory, () => {}))

test("GitHub emits an artifact record only after its journal is readable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "release-artifact-"))
  t.after(async () => { await rm(directory, { force: true, recursive: true }) })
  const initial = releaseRecord()
  const lines: string[] = []
  const store = fileStore(directory, line => { lines.push(line) })
  await store.write(initial, null)
  await assert.rejects(store.write(initial, null))
  assert.deepEqual(await readdir(directory), [`${initial.id}.json`])
  const saved = await readFile(join(directory, `${initial.id}.json`), "utf8")
  assert.deepEqual(lines, [`RELEASE_RECORD_JSON=${saved.trim()}`])
})

test("latest writer breaks same-millisecond ties by writeSeq, not random UUID", async t => {
  const directory = await mkdtemp(join(tmpdir(), "release-same-ms-"))
  t.after(async () => { await rm(directory, { force: true, recursive: true }) })
  const store = fileStore(directory)
  const at = "2026-12-24T02:00:00.000Z"
  const older = releaseRecord({
    id: "rel_ffffffff-ffff-4fff-8fff-ffffffffffff",
    state: "live",
    createdAt: at,
    context: {
      goal: "ship", instructionRef: null, instructionAt: at, writeStartedAt: at, writeSeq: 1,
      admission: "file-only", verificationFailed: false,
    },
  })
  const newer = releaseRecord({
    id: "rel_00000000-0000-4000-8000-000000000001",
    state: "live",
    createdAt: at,
    context: {
      goal: "ship", instructionRef: null, instructionAt: at, writeStartedAt: at, writeSeq: 2,
      admission: "file-only", verificationFailed: false,
    },
  })
  await store.write(older, null)
  await store.write(newer, null)
  const winner = await store.latest(older.route, record => record.context.writeStartedAt !== undefined, "started")
  assert.equal(winner?.id, newer.id)
})

test("latest writer follows writeSeq when the clock has gone back", async t => {
  const directory = await mkdtemp(join(tmpdir(), "release-clock-back-"))
  t.after(async () => { await rm(directory, { force: true, recursive: true }) })
  const store = fileStore(directory)
  // Written second, with the higher sequence number, but its clock reads earlier.
  const before = releaseRecord({
    id: "rel_ffffffff-ffff-4fff-8fff-fffffffffff1",
    state: "live",
    createdAt: "2026-12-24T02:00:00.000Z",
    context: {
      goal: "ship", instructionRef: null, instructionAt: "2026-12-24T02:00:00.000Z",
      writeStartedAt: "2026-12-24T02:00:00.000Z", writeSeq: 1,
      admission: "file-only", verificationFailed: false,
    },
  })
  const after = releaseRecord({
    id: "rel_00000000-0000-4000-8000-0000000000f2",
    state: "live",
    createdAt: "2026-12-24T01:00:00.000Z",
    context: {
      goal: "ship", instructionRef: null, instructionAt: "2026-12-24T01:00:00.000Z",
      writeStartedAt: "2026-12-24T01:00:00.000Z", writeSeq: 2,
      admission: "file-only", verificationFailed: false,
    },
  })
  await store.write(before, null)
  await store.write(after, null)
  const writer = (record: { context: { writeStartedAt?: string } }) => record.context.writeStartedAt !== undefined
  assert.equal((await store.latest(before.route, writer, "started"))?.id, after.id)
  assert.equal((await fileStore(directory).latest(before.route, writer, "started"))?.id, after.id)
})
