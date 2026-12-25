# Estate Release

A release command runs a project's deployment steps and records enough evidence to
resume after a process dies. The first version uses a local file journal. It runs on
Linux with Node.js 24 or later.

## Use it in a project

Add the [release block](#configure-a-project) to `deploy.json` and make each
configured step an executable. Start with `identify` and `plan`. Run
`release plan` to confirm the bundle can read your checkout and the steps
return valid JSON. Then wire the remaining five [steps](#step-commands),
including your rollback and live readback, and try the route on a test
target. The migration step is optional.

### On a machine

Install Node.js 24 or later. Copy [launcher/release](launcher/release) to a
directory on your `PATH`, make it executable, and run `release plan` from the
project checkout. A numbered tag or full commit SHA pins a published release.
`v1` follows the current release when online and uses the last downloaded
version when offline. Set `RELEASE_MACHINE_REF` to override the project's pin.

Before it caches a new bundle under `~/.cache/estate-release/<ref>/`, the
launcher checks `SHA256SUMS` and the bundle's signed build provenance with
`gh attestation verify`. It runs only a bundle that this repository's publish
workflow built from the numbered tag on a GitHub-hosted runner. A bundle
anyone else uploaded is refused with `release-provenance-unverified`, even
when its checksum file matches. The check needs `gh` signed in with
`gh auth login` or a `GH_TOKEN`; it runs once per version. Releases
`v0.1.0` to `v0.3.0` predate attestations and are pinned to their known
hashes in the launcher instead.

After the check passes, the launcher records the bundle's digest beside it.
It runs a cached bundle only while the bundle still matches that digest. A
copy cached by an older launcher has no record, so the launcher fetches and
checks it again before running it. Offline, such a copy is refused with
`release-assets-unavailable`; run once online to record it. A bundle started
by an older launcher from the cache adds `"launcher": "outdated"` to its
result and says on stderr where to get the current launcher. Replace that
launcher with [launcher/release](launcher/release).

### In a workflow

Set `runs_in` to `github-actions` and install Node.js 24 in the job. The action
uses the ref after `@` for its bundle. Use the same ref in `release.machine`.
It checks the bundle's provenance with the job's own token, which the bundle
and the project steps never receive.

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v6
    with:
      node-version: 24
  - uses: Automancer-Ltd/estate-release@v1
    id: plan
    with:
      command: plan
```

Change `command` to `ship` to deploy. Put `verify` in a following job and pass
the release ID from the ship step's `json` output. See
[artifact handoff](#journals-and-github-actions) for verification and resume.

### Commands

| Command | What it does |
| --- | --- |
| `release plan` | Reads the artifact and plan. Prints the plan without creating a journal. |
| `release rehearse` | Records the artifact, plan and current live versions. Checks each configured write step and reads verify without calling `do`. |
| `release ship [--detach] [--instruction-ref REF --instruction-at TIME]` | Probes the route or uses a fresh rehearsal. Checks the saved plan and refreshes the rollback point before writes. Returns once the expected versions are live. |
| `release status [ID \| --route ROUTE] [--wait SECONDS]` | Reads a saved release. Without an argument it reads the latest record for the configured route. |
| `release resume ID [--detach]` | Continues from the saved checkpoint. A writing step starts with `check` again. If the checkpoint is `prepared`, it refreshes the plan and rollback point. |
| `release supersede ID` | Frees the route from a failed write that a newer release has overtaken. Only a conclusive failure at `migrating`, `uploading`, `promoting` or `rollingBack` that is the latest writer qualifies, and only when every service `read_live` reports now serves a strict descendant of the failed commit (`git merge-base --is-ancestor`, run in the checkout). A write still running, crashed, held, temporary or with an uncertain dispatch is refused, so it keeps blocking `ship`. The record, its dispatch files and logs are kept; it gains `context.supersededBy`, and `resume`, `rollback` and `verify` on it are refused as `release-superseded`. Status on it reports reason `superseded`, `retrySafe: false` and next `release ship`. The checkout may be on any commit. It never writes to the provider. |
| `release rollback [ID] [--detach]` | Restores the rollback point for the most recently started deployment. It checks what was restored before reporting success. Before writing, it reads live state: only the version this release made live, or the rollback point itself, is rolled back. If a third version is live (put there outside this journal), it changes nothing, names the live version in `reason`, and exits 10 as `refused`, leaving the saved record unchanged; a person decides what to do. |
| `release verify ID` | Runs post-deploy checks. Measured failure triggers rollback while this release still owns the route. An unknown result holds the release. If that rollback may not begin (a third version is live, or a previous write has not cleared), the release is held with the verification evidence and exits 3 instead, so it blocks no later release. |

Every command accepts `--env NAME`. When a rollback hits its wait deadline or
exhausts temporary retries, the command running it exits 75 and saves
`rollbackFailed`. A named failure or readback mismatch during rollback
saves `rollbackFailed` and the command exits 4. A refusal found before
any save (a previous write not cleared, or a third version live) exits 10
as `refused` and saves nothing, so the release stays where it was and no
later release is blocked. This applies to
`rollback`, a resumed rollback, and `verify` when verification triggers rollback.
Both `release rollback ID` and `release resume ID` continue the rollback
from a fresh `check` with the saved write evidence. A rollback this release
already issued resumes by readback without re-reading live state; any later
attempt before that write is re-reads live state first, as above.

Pass the original request timestamp as ISO 8601 with a timezone if queue time
should count. Otherwise the clock starts when `ship` starts. `toLiveMs` stops
when live versions are read back. Going over 600 seconds sets `overCeiling`
and keeps the command successful. Rehearsal time before the request and
verification after live do not count. Probes run by `ship` or `resume` count
towards the time to live.

#### What a rehearsal proves

Run rehearsal through the same launcher, on the same machine, and with the
same environment as the real release. The probes prove that the configured
steps can run there and reach their providers with the tools, credentials and
network access available to the release. Run it again if that setup changes.
Before the first `do`, `ship` and a pre-write `resume` require passing
probes for all configured steps that rehearsal checks. They reuse recent
probes from this release or run them inline. A failed probe stops the release
before provider writes. Fix the reported cause and run `release resume ID`
to continue. The record and result report `preflight: "ran"` or `"reused"`.
If the fleet sandboxes interpreters, a project may wrap a step in a small
shell entrypoint that starts the interpreter with the project's setup.

Commands print one JSON line. The result includes `state`, `release`, `commit`,
`project`, `failedAt`, `reason`, `retrySafe`, `toLiveMs`, `overCeiling`,
`store` and `next`. Plan and artifact evidence are included when available.
`rehearsalProbes` lists each probe by step name with its `durationMs` (including
retries), `checkedAt` and `outcome`. The journal saves this map in
`context.rehearsalProbes`. `status` exits 0 when it reads a record, regardless
of the saved outcome. Add `--wait SECONDS` to wait for the selected release
to stop moving. It prints the last saved state and exits 75 if the release is
still in progress at the timeout.

Run `ship`, `resume`, or `rollback` with `--detach` to let the work survive
the caller's terminal or process group closing. The command saves the release
ID and returns `started` with an absolute `log` path and a `status --wait`
command. The worker appends stdout and stderr to `<id>.run.log` in the journal
directory with mode `0600`. The usual journal locks still apply.

| Exit | Meaning |
| --- | --- |
| 0 | The command reached its goal. |
| 1 | A named step failed. Fix it and resume. |
| 2 | Verification measured a failure and rollback succeeded. |
| 3 | Verification held the release. |
| 4 | Rollback had a named failure, refused, or did not match its saved rollback point. |
| 5 | The machine or a named step crashed. |
| 10 | The command or step refused. Read `reason` and run the command in `next`. |
| 75 | The journal is busy, a step exhausted its temporary retries, or a status wait timed out. |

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
    "rehearsal_max_age_seconds": 900,
    "notify": "scripts/release/notify",
    "detach": "scripts/release/detach",
    "step_wait_seconds": { "upload": 300, "promoting": 300 },
    "write_settle_ms": 20000,
    "write_attempt_limit": 3,
    "pass_env": ["DEPLOY_PROVIDER_TOKEN"],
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
600 and defaults to 120 seconds per non-verification command invocation.
`step_wait_seconds` sets the total wait for a phase in one command. Its
optional keys are `migrate`, `upload`, `promoting`, and `rollback`, each
between 1 and 600 seconds. Upload and promotion default to 300 seconds each.
Migration and rollback default to 120 seconds each. Backoff doubles from
`retry_delay_ms` (default 1,000 ms, allowed 10 to 5,000 ms) and caps at
15 seconds or the remaining time, whichever is shorter. A later resume
gets a fresh wait budget. `write_settle_ms` defaults to 20,000 ms. It sets
the minimum wait before a check can authorise another `do`.
`write_attempt_limit` defaults to three `do` calls per writing step and
release ID, including attempts that lost their reply.
`rehearsal_max_age_seconds` defaults to 900. Set it to 0 to run probes again
when starting or resuming a release that has yet to issue a write.

### After a write is interrupted

Resume or roll back on the original host with the original journal. Before
each write the CLI creates `.<release-id>.writing` in that journal. On Linux
with system Python 3 at `/usr/bin/python3`, a separate supervisor waits for
the step and its descendants, including detached workers. A completed step
can leave a helper behind. The CLI can still confirm the result with
`check`, but another write must wait for the helper to exit.

If the previous write cannot be cleared within five seconds or the phase
deadline, the CLI refuses a new write with `previous-write-not-cleared`.
Wait for the step, workers and helpers to finish or stop them safely. If
the supervisor also died or the host has no system Python, the marker can
remain. Only after confirming all those processes have ended, remove the
one marker named in the message and rerun the suggested command. Keep the
release record. A copied journal, an older release without this guard, or
work dispatched to another host needs an independent check that no writer
remains. Provider operations still need the pending check described below.

### Staging and production in one file

Use `environments` in place of the top-level `release` and `environment`.
Each name maps to a full release config with its own route, steps and machine
pin. Steps receive the selected name in `env`.

```json
{
  "project": "acme/web",
  "environments": {
    "staging": {
      "machine": "v1", "route": "acme/web:staging", "runs_in": "fleet", "verify_minutes": 5,
      "steps": {
        "identify": "scripts/identify", "plan": "scripts/plan", "upload": "scripts/upload",
        "read_live": "scripts/read-live", "verify": "scripts/verify", "rollback": "scripts/rollback"
      }
    },
    "production": {
      "machine": "v1", "route": "acme/web:production", "runs_in": "fleet", "verify_minutes": 10,
      "steps": {
        "identify": "scripts/identify", "plan": "scripts/plan", "upload": "scripts/upload",
        "read_live": "scripts/read-live", "verify": "scripts/verify", "rollback": "scripts/rollback"
      }
    }
  }
}
```

Run `release rehearse --env staging` and `release ship --env staging`.
In GitHub Actions, set the action's `environment` input.
With named environments, a command without a release ID requires a name.
It returns `environment-required` and lists the names if the option is missing,
or `unknown-environment` if the name is absent from the configuration.
Commands by ID use the saved `env` and refuse a conflicting `--env` with
`release-environment-mismatch`. The single `release` block still works.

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
- `migrate`, `upload`, and `rollback` receive `check` first. A check returns
  `{"done":true,"evidence":{...}}` when complete,
  `{"done":false,"evidence":{}}` when it can confirm no operation started,
  or `{"done":false,"pending":true,"evidence":{...}}` when an operation is
  in progress or its state is uncertain. While pending, the machine checks
  again with backoff until the deadline, then exits 75 with a resume command.
- During rehearsal, after reading current live versions, the machine calls
  `check` on `migrate` (if configured), `upload`, and `rollback`, then calls
  `read` on `verify`. These calls include `"rehearsal": true` on stdin and
  supply current live versions under `evidence.read_live`. The release has
  not started. Rehearsal is never permission to write. Use the same tools,
  credentials, provider endpoints and release prerequisites that the real
  step requires, and leave provider state untouched.
- A well-formed rehearsal check passes whether its result is `done`,
  `notDone`, or `pending`. The machine does not poll an operation's progress
  during rehearsal. The verify read must return `done:true` with a valid
  `checks` map. Its check values can reflect that the candidate is not live
  yet. Each probe uses the configured step timeout. A refusal, exhausted
  retries, other nonzero exit, timeout or invalid response stops rehearsal
  before any writes. A nonzero probe can return `{"reason":"short-reason","fix":"release rehearse"}`
  to supply the one-line result's `reason` and `next`.
- Return the provider's operation or deployment ID in the `do` response's
  `evidence` object when available. For example, return
  `{"done":true,"evidence":{"deploymentId":"example-42"}}`. The machine
  journals the issue count and time before `do` and saves the returned evidence
  before calling `check` again.
- Later checks for the same step receive `issued`, containing `count`, `at`,
  and `evidence` when a reply was saved. Look up the ID directly in `check`.
  If the reply was lost or the process died before saving it, use the release ID
  as a provider request key when supported. Return pending when the provider
  cannot distinguish a missing write from an in-flight write.
- After issuing `do`, the machine treats a “not started” check as pending
  during the settle window. It can issue another `do` only after that window
  and below the configured limit. If the window has passed and the check still
  reports “not started” at the limit, the step fails with a reason such as
  `upload-write-not-visible`. Resume starts with `check` and can adopt a
  visible write at the limit. There is no command to clear the saved count.
- The machine passes earlier saved evidence under the step names.
  `read_live` contains the rollback point for `rollback` and the newly live
  versions for `verify`. `artifact` becomes the saved `identify` evidence.
  Before applying an artifact from another machine, check the recorded digest.
- Each step obtains its own credentials. Use a project credential helper on
  fleet machines. In GitHub Actions, set secrets in the job environment
  and name the variables in `release.pass_env`. List names only.
  Steps also inherit `PATH`, `HOME`, `TMPDIR`, `LANG`, `SYSTEMROOT`, `CI`,
  and standard GitHub run metadata such as `GITHUB_RUN_ID`, `GITHUB_SHA`,
  and `GITHUB_REPOSITORY`. Fleet steps also inherit `XDG_RUNTIME_DIR`,
  `DBUS_SESSION_BUS_ADDRESS`, `GH_CONFIG_DIR`, `LANE_MACHINE_HOME`,
  `LANE_MACHINE_DBUS_SESSION_BUS_ADDRESS`, and `LANE_MACHINE_XDG_RUNTIME_DIR` when set. Fleet steps also
  inherit `GIT_CONFIG_PARAMETERS` when set, which a lane uses to point git at its own credential helper. Its
  value is redacted like a listed value. Use the optional `pass_env_prefixes` list for fleet wrapper tools that need their own variables, for example
  `"pass_env_prefixes": ["FLEET_WRAPPER_"]`. Each prefix passes every environment
  variable whose name starts with it. In GitHub Actions, additional variables
  such as `GITHUB_TOKEN` require a name in `pass_env`. Keep credentials and
  private data out of step evidence and refusal text. As a backstop, the
  machine removes the value of every `pass_env` and `pass_env_prefixes`
  variable from everything a step writes before it reaches the journal, the
  workflow artifact, the JSON result, the notify payload or the logs. It
  replaces the value and its URL-encoded, form-encoded, JSON-escaped and
  Base64 forms with `[redacted]`. A JSON-escaped form also matches any
  spelling of a character as `\uXXXX` in any case, or `/` as `\/`, in stdout
  and in stderr. In the JSON reply on stdout it also removes a credential
  returned as a number, and a credential that is itself a JSON document
  returned as an object or array in any layout. The same meanings are removed
  from stderr too: a listed JSON document with its members in another order or
  laid out over several lines, the string values inside such a document and
  each line of a multi-line value (a private key, above all) wherever they
  appear alone, indented, with Windows line breaks or with the breaks written
  out as `\n`, and a long number that was rounded or written with an exponent.
  One field taken out of such a document is not recognised: list that field's
  value in its own variable. Both standard and URL-safe Base64 work,
  with or without padding, also when the value stood inside
  "user:value" at any byte offset and when it was escaped (JSON, URL)
  before encoding. Whatever follows "Authorization:" is hidden as a
  credential in its own right, listed or not. If an HTTP Basic credential
  contains a listed value, the machine masks the whole encoded username
  and password. It also checks these forms inside URL query parameters.
  Output from a detached worker and its launcher passes through the same
  removal before it reaches the run log. When it removes
  a value from stdout it names the variable on stderr. Values shorter than
  8 characters and the standard variables above are left alone. Later steps
  receive the redacted evidence, so read a credential from the environment,
  never from saved evidence.

Exit 0 with a single response line. A read can return `done:false` while
waiting for evidence. Exit 10 with
`{"reason":"short-reason","fix":"release rehearse"}` to refuse without making a
change. Exit 75 when a retry is safe. Temporary command errors
allow up to three attempts in all. Polling pending evidence
uses the same backoff without spending those attempts. Any other nonzero exit
with a valid response is a named failure. A diagnostic object on stdout supplies
`reason` and `next` for a nonzero exit. Exit 75 uses a default reason when no
usable diagnostic is supplied. A rehearsal probe exiting 75 must still return
an empty or valid response. Other missing or malformed responses, signals, and
per-command timeouts are crashes. The subprocess stdout limit is 64 KiB.
Text a step writes to stderr goes to the command's stderr, with listed
credentials redacted, and stays out of the journal and JSON result.

| Step | Evidence fields |
| --- | --- |
| `identify` | `commit`, `digest`, `location` strings. `commit` must match the checkout. |
| `plan` | `hash` string, `change` of `no-op\|update\|needs-approval`, and `schema` of `none\|additive\|breaking`. Include deployment-affecting inputs in the hash. Changed plans or plans needing approval refuse before writes. |
| `migrate` | `migrations`, an array of applied migration names. |
| `upload` | `deployments`, a map from service name to expected live deployment ID. Submit activation here. A no-op can adopt a deployment already serving the expected commit. |
| `read_live` | `services`, a map from service name to `{commit, deployment, activatedAt}`. Activation time is a timestamp. At promotion, return `done:false` while the expected deployment is pending. The machine polls until every expected ID and commit is live or the promotion wait expires. |
| `verify` | `checks`, a map from check name to `ok\|failed\|unknown`. Exit 0 with `failed` for measured failure. An empty map or an unknown result holds unless another check measured failure. |
| `rollback` | `restored`, a map from service name to the restored commit. Read provider state and compare it to the rollback point before returning `done:true`. Include any required removal of newly introduced services in that check. |

### Starting work that outlives the caller

The checks after live and every `--detach` worker run as a separate process.
By default the machine starts that process in its own session. Some fleets
wrap each command in a scope and stop everything in it when the command
returns. Set `release.detach` to a repository-relative executable for those.
The machine runs it with the full child command as its arguments and the same
environment, log and working directory. It must `exec` that command in a
place that outlives the caller, keeping the inherited file descriptors:

```sh
#!/bin/sh
exec systemd-run --user --scope --collect --quiet -- "$@"
```

Keep whatever limits the fleet's own wrapper applies in that new scope. If
the launcher does not start the checks after live, the machine starts them
itself and says so on stderr. A `--detach` command stops with an error, since
a release worker is never started twice.

### Failure notifications

Set `release.notify` to a repository-relative executable. Use it to file a
repair task for an agent. The agent fixes the cause and runs
`release resume ID`, which continues from the failed step.

The machine calls the hook with `do` and the final result JSON on stdin. It
adds `event` (the release state), `command` (the command that stopped:
`rehearse`, `ship`, `resume`, `rollback` or `verify`), `origin`, `resume`
(the exact resume command) and `log` (the absolute log path when the command
has one, otherwise null). `origin` carries `host` (the machine's hostname),
`checkout` (the absolute project checkout) and `journal` (the absolute
journal directory). `resume` is
`cd <checkout> && RELEASE_JOURNAL_DIR=<journal> release resume <id>`, so it
works from any directory on `origin.host`, not only inside the checkout.
The hook runs for a failed or held release, a failed rollback, a refusal after
a write was issued, a crash, or a live release over the time ceiling. It uses
the same environment as a step. Return exit 0 with
`{"done":true,"evidence":{}}` to acknowledge it. A failure or 30-second timeout
records `notify: "failed"` and preserves the release state and exit code.
The hook runs once each time a release stops. Reading the release again does
not repeat it. A `resume` that stops again calls it again, so key the task on
`release`, `failedAt` and `reason` if one task per fault is enough.

Pin the repair task to `origin.host`: the journal is local to that host and
checkout, so a repair dispatched to another machine cannot read it. A failed
`rehearse` is lower priority than a failed `ship`: a rehearsal only proves
the steps run, while a ship stop can leave a live target mid-release.

### Write steps so a release is hard to fail

- Use the same credentials, endpoints, working directory and environment in
  `check` and `do`. A check that reads a different path proves nothing.
- Keep monitor silences, release notes and timing records best-effort in the
  step or in `notify`. A bookkeeping failure should never stop a release.
- Prepare the backup and prove it can be restored before the release window.
  During the write pause, switch, check and reopen so users can write again sooner.
- Prefer rolling back code on the upgraded data. A restore loses every write
  made after its recovery point. Rehearse the code rollback before shipping.
- Wait for database dumps to finish before changing the schema. A dump holds
  locks that can block the change.
- Keep the journal accessible to other sessions on the machine. Any session
  with the checkout can run `status`, `resume` and `rollback` for the release
  ID, even after the original session ends.
- Use `--detach` from interruptible agent sessions so the release can finish
  after the caller exits.
- If the fleet runs commands inside a job scope that is torn down when the
  command returns, set `release.detach`. Without it the checks after live, and
  a `--detach` worker, die with that scope and the release stays at `live`.

### Journals and GitHub Actions

The machine writes one record per release ID under `.release-records/` or
`RELEASE_JOURNAL_DIR`. The sequence advances with every saved transition
and every checkpoint around `do`. `status --route ROUTE` reads the newest
created record for that route across release IDs in the directory.
Keep the directory on the same host for fleet resumes and use one journal
directory for the same route. Resume from a checkout of the recorded commit.
The file-backed stage records admission as `file-only`. Route ownership is local
to that journal directory. Fleet `ship` and `resume` start a detached verifier
when they return `live`. Their one-line result gives the absolute `verifyLog`
path. The verifier appends stdout and stderr to `<release-id>.verify.log` in
the journal directory with mode `0600`. Use `status ID` to read the saved
verification or rollback result.

In GitHub Actions, use the composite action on a Linux runner with Node 24.
The action exposes `json` and `exit-code`, logs each saved move as
`RELEASE_RECORD_JSON=`, and uploads the journal as a uniquely named
`release-record-*` artifact even when the command fails. Set a workflow
concurrency group for each route.

For `verify` or `resume`, check out the recorded project commit and pass the
`release-id` and `record-run-id` of the run that uploaded the journal. Use
`permissions: { contents: read, actions: read }` in the job so the action
can fetch that run's artifact with the job token. Use `github.run_id` for a
handoff between jobs in the same run. For a later run, take the ID from the
earlier run's URL. The action saves the updated artifact to the current run.
You can also restore a journal yourself and pass its `record-directory`.

To test a candidate before it has published assets, check out its commit
into the disposable consumer's workspace, build `dist/release.mjs` there,
then point a local `uses: ./path/to/estate-release` step at that checkout.
For this repository's release, `gh workflow run ci.yml --ref main -f
candidate=<full-candidate-sha>` runs the maintained disposable consumer. It
checks out that exact candidate, builds it, and exercises plan, ship, verify
and recovery against a separate fake project. CI on `main` already runs the
same consumer for each merge commit, so a release needs no separate dispatch.
The tagged release publishes an attested bundle.

To check a published pin, dispatch the same workflow with `published=<ref>`
instead of `candidate`, where the ref is `v1`, a numbered tag such as
`v1.3.0`, or the full commit SHA of a published release. A `uses:` step
cannot take an expression for its ref, so the job cannot point the action at
a dispatch input. Instead it checks out that ref and runs its own
`launcher/release` against a disposable fake project pinned to the same ref,
the same fallback the action takes when its checkout has no
`dist/release.mjs`. It exercises plan, ship, verify, a refused ship and
resume, then compares the cached bundle's digest with the published attested
`release.mjs` and `SHA256SUMS` and proves a tampered cache entry is replaced.
Pins whose launcher predates the verified-cache digest (before `v1.3.0`) run
the same release flow but skip the tamper check with a notice. Use this
dispatch instead of a throwaway `consumer/*` branch.

## Develop and publish

- `pnpm install --frozen-lockfile` installs pinned dependencies.
- `pnpm check` runs the Effect TypeScript checker and lint.
- `pnpm test` runs model, store, and process recovery tests against a fake project.
- `pnpm build` creates the self-contained `dist/release.mjs`.
- `pnpm dev plan` runs the source CLI. For a different project, run
  `node /path/to/estate-release/src/cli.ts plan` from its checkout.

- `launcher/test.sh` exercises the launcher without a network. It alone uses
  `ESTATE_RELEASE_TEST_ASSETS` to supply assets from a local directory.
  A stand-in `gh` refuses forged bundles there, so the provenance check
  still runs.
- Workflows and the action pin every external action to a full commit SHA,
  with the version in a comment. The publish job holds release and signing
  permissions, so a moved upstream tag must not change what it runs.

The bundle records the version from `package.json`. The publish workflow
requires the numbered tag to match that version with a `v` prefix. Records
from releases through `v0.3.0` were stamped `1.0.0` and remain compatible
with bundles on major version 1.

`node scripts/publish.ts <full-sha>` publishes a merged commit and moves `v1`.
It tags only after `check` and `self-test` pass on that commit, and can be rerun
after an interruption. See [AGENTS.md](AGENTS.md#publish-and-move-v1).
