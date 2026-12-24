import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, opendir, readFile, realpath, rename, unlink } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { Schema } from "effect"
import { ReleaseId, ReleaseRecord } from "./contract.ts"

export interface ReleaseStore {
  readonly name: "file" | "github"
  read(id: string): Promise<ReleaseRecord | undefined>
  latest(route: string, matches?: (record: ReleaseRecord) => boolean, order?: "created" | "started"): Promise<ReleaseRecord | undefined>
  write(record: ReleaseRecord, expectedSeq: number | null): Promise<void>
}

export interface TrackerStore {
  read(key: { id: string } | { route: string }): Promise<ReleaseRecord | undefined>
  put(record: ReleaseRecord, expectedSeq: number | null): Promise<void>
}

export class Busy extends Schema.TaggedError<Busy>()("Busy", {}) {}
export class Stale extends Schema.TaggedError<Stale>()("Stale", {}) {}

const encodeRecord = Schema.encodeSync(Schema.fromJsonString(ReleaseRecord))
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(ReleaseRecord))
const missing = Schema.is(Schema.Struct({ code: Schema.Literal("ENOENT") }))
const addressInUse = Schema.is(Schema.Struct({ code: Schema.Literal("EADDRINUSE") }))

// Linux releases an abstract Unix socket when its owner exits, including SIGKILL.
export async function withLocalLock<A>(key: string, work: () => Promise<A>): Promise<A> {
  const address = "\0estate-release-" + createHash("sha256").update(key).digest("hex")
  const server = createServer(socket => socket.destroy())
  await new Promise<void>((resolve, reject) => {
    server.once("error", error => reject(addressInUse(error) ? new Busy() : error))
    server.listen(address, resolve)
  })
  try {
    return await work()
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve()),
    )
  }
}

// A write's sequence number is assigned by the machine that ships, so it orders writes
// even when the machine's clock has gone back. The start time is only a fallback for
// records that have no sequence number (see `verifyRelease`, which refuses a rollback
// across them).
export function isLater(candidate: ReleaseRecord, current: ReleaseRecord, order: "created" | "started") {
  if (order === "started") {
    const a = candidate.context.writeSeq
    const b = current.context.writeSeq
    if (a !== undefined && b !== undefined && a !== b) return a > b
  }
  const date = (record: ReleaseRecord) => order === "created" ? record.createdAt : record.context.writeStartedAt ?? ""
  const at = date(candidate)
  const bt = date(current)
  if (at !== bt) return at > bt
  if (order === "started") {
    const a = candidate.context.writeSeq
    const b = current.context.writeSeq
    if (a !== b) return a !== undefined
  }
  return candidate.id > current.id
}

export function fileStore(directory: string, report?: (line: string) => void): ReleaseStore {
  const pathFor = (id: string) => join(directory, `${Schema.decodeUnknownSync(ReleaseId)(id)}.json`)

  async function read(id: string) {
    try {
      const record = decodeRecord(await readFile(pathFor(id), "utf8"))
      if (record.id !== id) throw Error("Release record does not match its file name")
      return record
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  }

  return {
    name: report ? "github" : "file",
    read,
    async latest(route, matches = () => true, order = "created") {
      let files
      try {
        files = await opendir(directory)
      } catch (error) {
        if (missing(error)) return undefined
        throw error
      }
      let latest: ReleaseRecord | undefined
      for await (const file of files) {
        const id = file.name.slice(0, -5)
        if (!file.isFile() || !file.name.endsWith(".json") || !Schema.is(ReleaseId)(id)) continue
        const record = await read(id)
        if (!record || record.route !== route || !matches(record)) continue
        if (!latest || isLater(record, latest, order)) latest = record
      }
      return latest
    },
    async write(record, expectedSeq) {
      const path = pathFor(record.id)
      const json = encodeRecord(record)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const root = await realpath(directory)
      await withLocalLock(`${root}/record/${record.id}`, async () => {
        const current = await read(record.id)
        if ((current?.seq ?? null) !== expectedSeq || record.seq !== (expectedSeq ?? -1) + 1) {
          throw new Stale()
        }
        const temp = join(directory, `.${record.id}.${randomUUID()}.tmp`)
        try {
          const handle = await open(temp, "wx", 0o600)
          try {
            await handle.writeFile(`${json}\n`)
            await handle.sync()
          } finally {
            await handle.close()
          }
          await rename(temp, path)
          const parent = await open(directory, "r")
          try {
            await parent.sync()
          } finally {
            await parent.close()
          }
        } finally {
          await unlink(temp).catch(error => {
            if (!missing(error)) throw error
          })
        }
        report?.(`RELEASE_RECORD_JSON=${json}`)
      })
    },
  }
}
