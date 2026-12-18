# Estate Release

A release command runs a project's deployment steps and records enough evidence to
resume after a process dies. The first version uses a local file journal. It runs on
Linux with Node.js 24 or later.

## Run a release

Run the bundle from the project's checkout. The examples call it `release`, short
for `node /path/to/dist/release.mjs`.

| Command | What it does |
| --- | --- |
| `release plan` | Reads the artifact and plan. Prints the plan without creating a journal. |
| `release rehearse` | Records the artifact, plan and current live versions. A project may rehearse its plan on a copy. |
| `release ship [--instruction-ref REF --instruction-at TIME]` | Uses the saved rehearsal or rehearses inline. Checks the saved plan and refreshes the rollback point before writes. Returns once the expected versions are live. |
| `release status [ID \| --route ROUTE]` | Reads a saved release. Without an argument it reads the latest record for the configured route. |
| `release resume ID` | Continues from the saved checkpoint. A writing step starts with `check` again. If the checkpoint is `prepared`, it refreshes the plan and rollback point. |
| `release rollback [ID]` | Restores the rollback point for the most recently started deployment. It checks what was restored before reporting success. |
| `release verify ID` | Runs post-deploy checks. Measured failure triggers rollback while this release still owns the route. An unknown result holds the release. |

Pass the original request timestamp as ISO 8601 with a timezone if queue time
should count. Otherwise the clock starts when `ship` starts. `toLiveMs` stops
when live versions are read back. Going over 600 seconds sets `overCeiling`
and keeps the command successful. Rehearsal time before the request and
verification after live do not count.

Commands print one JSON line. The result includes `state`, `release`, `commit`,
`project`, `failedAt`, `reason`, `retrySafe`, `toLiveMs`, `overCeiling`,
`store` and `next`. Plan and artifact evidence are included when available.
`status` exits 0 when it reads a record, regardless of the saved outcome.

| Exit | Meaning |
| --- | --- |
| 0 | The command reached its goal. |
| 1 | A named step failed. Fix it and resume. |
| 2 | Verification measured a failure and rollback succeeded. |
| 3 | Verification held the release. |
| 4 | Rollback failed or readback showed a partial rollback. |
| 5 | The machine or a named step crashed. |
| 10 | The command or step refused. Read `reason` and run the command in `next`. |
| 75 | The journal is busy or a step exhausted its temporary retries. |

A command rejected before execution leaves the journal untouched. A project step
that refuses leaves the provider unchanged for that call. Its refusal is recorded
so the operator can see where the release stopped.

## Configure a project

Add a `release` block to your project's `deploy.json`. Use a stable `route` for
each target. The machine reads the commit from Git. It reads `project` from
`deploy.json` or infers `owner/repo` from Git's `origin`. It uses
`environment` from `deploy.json`, or defaults to `production`.

```json
{
  "project": "acme/web",
  "environment": "production",
  "release": {
    "machine": "v1",
    "route": "acme/web:production",
    "runs_in": "fleet",
    "verify_minutes": 10,
    "steps": {
      "identify": "scripts/release/identify",
      "plan": "scripts/release/plan",
      "migrate": "scripts/release/migrate",
      "upload": "scripts/release/upload",
      "read_live": "scripts/release/read-live",
      "verify": "scripts/release/verify",
      "rollback": "scripts/release/rollback"
    }
  }
}
```

`runs_in` accepts `fleet` or `github-actions`. Each step path points to an
executable relative to the checkout. Set a shebang for a script. The machine
starts it directly and adds one argument. The optional `migrate` step can be
omitted. `verify_minutes` is 1 to 30. Optional `step_timeout_seconds` is 1 to
600 and defaults to 120 seconds for each non-verification attempt.

### Step commands

The argument is `read`, `check` or `do`. Every call receives one JSON object
on stdin, followed by a newline.

```json
{
  "release": "rel_00000000-0000-4000-8000-000000000001",
  "project": "acme/web",
  "env": "production",
  "commit": "0123456789abcdef0123456789abcdef01234567",
  "artifact": null,
  "evidence": {},
  "attempt": 1
}
```

- `identify`, `plan`, `read_live`, and `verify` receive only `read`.
  They can download or build locally and read provider state. They must leave
  the live target untouched.
- `migrate`, `upload`, and `rollback` receive `check` first. If `done` is
  false, the machine calls `do` and then checks again. If the response is
  lost, the next attempt begins at `check`. Only a successful check supplies
  saved evidence. Use the release ID as a provider request key when supported,
  and account for in-flight operations that could outlive a killed process.
- The machine passes earlier saved evidence under the step names.
  `read_live` contains the rollback point for `rollback` and the newly live
  versions for `verify`. `artifact` becomes the saved `identify` evidence.
  Before applying an artifact from another machine, check the recorded digest.
- Each step obtains its own credentials. The child environment contains only
  `PATH`, `HOME`, `TMPDIR`, `LANG`, and `SYSTEMROOT`, when defined. A step can
  use its project's credential helper or a protected file prepared by its workflow.
  Keep credentials and private data out of step evidence and refusal text.

Exit 0 with one line of `{"done":true,"evidence":{...}}`. A check that still
needs work returns `{"done":false,"evidence":{}}`. A read can return
`done:false` while waiting for evidence. Exit 10 with
`{"reason":"short-reason","fix":"release rehearse"}` to refuse without making a
change. Exit 75 when a retry is safe. The machine makes three attempts in all.
Any other nonzero exit with a valid response is a named failure. Missing or
malformed responses, signals and timeouts are crashes. Use stderr for diagnostics.
The machine leaves those diagnostics out of the journal and command result.
The stdout limit is 64 KiB.

| Step | Evidence fields |
| --- | --- |
| `identify` | `commit`, `digest`, `location` strings. `commit` must match the checkout. |
| `plan` | `hash` string, `change` of `no-op\|update\|needs-approval`, and `schema` of `none\|additive\|breaking`. Include deployment-affecting inputs in the hash. Changed plans or plans needing approval refuse before writes. |
| `migrate` | `migrations`, an array of applied migration names. |
| `upload` | `deployments`, a map from service name to expected live deployment ID. Submit activation here. A no-op can adopt a deployment already serving the expected commit. |
| `read_live` | `services`, a map from service name to `{commit, deployment, activatedAt}`. Activation time is a timestamp. At promotion, return `done:false` while the expected deployment is pending. The machine confirms every expected ID and commit before recording `live`. |
| `verify` | `checks`, a map from check name to `ok\|failed\|unknown`. Exit 0 with `failed` for measured failure. An empty map or an unknown result holds unless another check measured failure. |
| `rollback` | `restored`, a map from service name to the restored commit. Read provider state and compare it to the rollback point before returning `done:true`. Include any required removal of newly introduced services in that check. |

### Journals and GitHub Actions

The machine writes one record per release ID under `.release-records/` or
`RELEASE_JOURNAL_DIR`. The sequence advances with every saved transition.
Keep the directory on the same host for fleet resumes and use one journal
directory for the same route. Resume from a checkout of the recorded commit.
The file-backed stage records admission as `file-only`. Route ownership is local
to that journal directory. Fleet `ship` starts a detached verifier and exits.
Use `status ID` to see its outcome.

In GitHub Actions, use the composite action on a Linux runner with Node 24.
The action exposes `json`, logs every saved move as `RELEASE_RECORD_JSON=`,
and uploads the journal as `release-record` even when the command fails.
Set a workflow concurrency group for each route. Run `verify` in a separate
job after `ship`. Download the `release-record` artifact into the
`record-directory` first, and pass the release ID. The action replaces that
artifact when a later command saves new state. The same handoff applies to
`resume` on a new runner. To run the action from a source checkout, build
`dist/release.mjs` in that checkout before using it.

## Develop and publish

- `pnpm install --frozen-lockfile` installs pinned dependencies.
- `pnpm check` runs the Effect TypeScript checker and lint.
- `pnpm test` runs model, store, and process recovery tests against a fake project.
- `pnpm build` creates the self-contained `dist/release.mjs`.
- `pnpm dev plan` runs the source CLI. For a different project, run
  `node /path/to/estate-release/src/cli.ts plan` from its checkout.

When publishing is enabled, prove the candidate in a disposable consumer
workflow pinned to its commit. The commit used by the composite action must
contain the built bundle. Record the current `v1` SHA, publish an immutable
versioned release, then move `v1` and check the action in the consumer again.
Rollback moves `v1` to the recorded SHA. `deploy.json` points to the live tag
for readback.
