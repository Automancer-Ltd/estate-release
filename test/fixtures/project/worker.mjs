import { readFileSync, renameSync, writeFileSync } from "node:fs"

// Writes a moment after the step that started it, then ends. The release can be killed in between.
const [flag, commit, release] = process.argv.slice(2)
writeFileSync("worker-ready", String(process.ppid))
renameSync("worker-ready", "slow-started.json")
setTimeout(() => {
  const provider = JSON.parse(readFileSync("provider.json", "utf8"))
  provider[flag] = true
  if (flag.endsWith(":upload")) {
    provider.live = { commit, deployment: release, activatedAt: new Date().toISOString() }
  }
  writeFileSync("provider.json", JSON.stringify(provider))
  process.exit(0)
}, 1500)
