# Estate Release

`release` takes one commit of a project from ready to live and checked, by running steps the project wrote. If the
machine, the terminal or the process dies at any point, the same release carries on from where it stopped, and nothing is
sent to the provider twice.

It is one small program for Linux (x86-64 and arm64) and macOS on Apple silicon. It needs nothing installed.

**What it promises.** It calls a step's `do` only when that step's `check`, asked after every earlier `do` on the route
can no longer have any effect, says that nothing was started. So two things are up to your steps: a `check` that cannot
tell must answer pending, and a `do` should send the release ID to the provider as a request key when the provider takes
one. [What it can and cannot know](docs/blood/DESIGN.md#what-can-be-promised) has the exact terms.

**Built the same everywhere.** [compiler/](compiler/README.md) is a thing of its own beside the program: one compiler in one folder, and one
script that builds a commit of a Blood project so that every machine gets the same bytes. A release can refuse any other than those that were proved.

## Use it in a project

Add the [release block](#configure-a-project) to `deploy.json` and make each
configured step an executable. Start with `identify` and `plan`. Run
`release plan` to confirm that it can read your checkout and the steps
return valid JSON. Then wire the remaining five [steps](#step-commands),
including your rollback and live readback, and try the route on a test
target. The migration step is optional.

### On a machine

Download the program for the machine from a [release](https://github.com/Automancer-Ltd/estate-release/releases), check
who built it, and put it on your `PATH`:

```sh
tag=v1.4.0 platform=linux-x64   # or linux-arm64, darwin-arm64
curl -fsSLO "https://github.com/Automancer-Ltd/estate-release/releases/download/$tag/release-$platform"
gh attestation verify "release-$platform" --repo Automancer-Ltd/estate-release \
  --signer-workflow Automancer-Ltd/estate-release/.github/workflows/release.yml --source-ref "refs/tags/$tag"
install -m 755 "release-$platform" ~/.local/bin/release
```

Then run `release plan` from the project checkout. Whichever version is installed, it runs the one the project pins in
`machine`: `v1` for the current release, a numbered tag, or a full commit SHA. `RELEASE_MACHINE_REF` overrides the pin.
`v1` is looked up each time, and when GitHub cannot be reached the last version it stood for is used.

A pinned version is downloaded once to `~/.cache/estate-release/`. It is kept only if `gh attestation verify` says that
this repository's publish workflow built it from its tag on a GitHub-hosted runner; otherwise the command is refused with
`release-provenance-unverified`. That check needs `gh` signed in with `gh auth login`, or a `GH_TOKEN`. A kept copy runs
only while it still matches the digest that was checked. The digest is kept beside it, so whoever can write in that folder
can change both.

Versions before 1.4.0 are Node programs, so a project that pins one needs Node.js 24 or later. **The older shell launcher
still works.** It runs the same program through `release.mjs`, with Node, and can be replaced at any time. A result with
`"launcher": "outdated"` came through a launcher that does not check its cache: replace that one now.

### In a workflow

Set `runs_in` to `github-actions`. The action uses the program that belongs to the
ref after `@`. Use the same ref in `release.machine`.
It checks who built the program with the job's own token, which the project's steps
never receive.

```yaml
steps:
  - uses: actions/checkout@v7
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
| `release supersede ID` | Frees the route from a failed write that a newer release has overtaken. Only a conclusive failure at `migrating`, `uploading`, `promoting` or `rollingBack` that is the latest writer qualifies, and only when every service `read_live` reports now serves a strict descendant of the failed commit (`git merge-base --is-ancestor`, run in the checkout). After a rollback that has ended and left something live, what is live may be anything, as long as the checkout is on a commit that descends from the failed one: so a mended release can go over it. A write still running, crashed, held, temporary or with an uncertain dispatch is refused, so it keeps blocking `ship`. The record, its dispatch files and logs are kept; it gains `context.supersededBy`, and `resume`, `rollback` and `verify` on it are refused as `release-superseded`. Status on it reports reason `superseded`, `retrySafe: false` and next `release ship`. The checkout may be on any commit. It never writes to the provider. |
| `release rollback [ID] [--detach] [--take-away DEPLOYMENT]` | Restores the rollback point for the most recently started deployment. It first reads what is live. If it would take away what somebody else deployed, it changes nothing and is refused with `live-version-changed-elsewhere`, exit 10. The saved release stays as it was. The answer says what is live; name that deployment with `--take-away` to replace it. Only a release that was interrupted, and of which nothing is live, is held instead, exit 3, so that it does not hold up the next one. It reports success only once `read_live` shows that the old version is back: see [Going back](#what-counts-as-back). |
| `release verify ID` | Runs post-deploy checks. `verified` says how those went, and not whose version is live by now. Measured failure triggers rollback while this release still owns the route. An unknown result holds the release. If that rollback may not begin, because a version of somebody else is live or an earlier write has not cleared, the release is held with what the checks found, exit 3, and blocks no later release. |

Every command accepts `--env NAME`. When a rollback hits its wait deadline or
exhausts temporary retries, the command running it exits 75 and saves
`rollbackFailed`. A named failure, a refusal by the step, or a readback
mismatch during rollback saves `rollbackFailed` and the command exits 4. A
refusal that comes before anything is saved exits 10. This applies to
`rollback`, a resumed rollback, and `verify` when verification triggers rollback.
Both `release rollback ID` and `release resume ID` continue the rollback
from a fresh `check` with the saved write evidence, and look at what is live
once more before they write.

#### What counts as back

A rollback undoes what this release did, and nothing else. For each service it knows four things: what was live before,
what this release deployed, what is live now, and what it does not know. What this release deployed is what the answer of its
`upload` names. Only if that answer never came, or the upload had to be made more than once, a deployment of its commit that
appeared since is taken to be its own, and stderr says that this is a conclusion. When the `rollback` step says that it is done, `read_live` is asked, again and again until
the wait for the phase is over. A commit does not say which deployment is live, so the deployment is compared as well:

| `read_live` shows | The release ends as |
| --- | --- |
| The deployment that was live before, or none where there was none and what this release brought in was seen right before the write | `rolledBack` |
| Another deployment of the old commit, because the provider deploys again to go back | `rolledBack`, and stderr names what is live |
| The same, but the release had that very commit too | `rolledBack`, and stderr says that nobody can tell from this whether the old settings are back |
| Somebody else's version, where nothing was before this release | `rolledBack`, and stderr names what is live |
| Somebody else's version in place of the old one, and nothing of this release anywhere | `held`, exit 3, reason `live-version-changed-elsewhere: SERVICE=COMMIT (DEPLOYMENT)`. The next `release ship` goes over it |
| What this release deployed, at any service, or an old service missing | `rollbackFailed`, exit 4, reason `still-live-after-rollback: SERVICE=COMMIT (DEPLOYMENT)` |
| A service that this release brought in was live, and is missing already before the rollback writes | The same, with `SERVICE=missing`: nobody saw it go, so nobody knows |
| Nothing: the step fails or never answers | `rollbackFailed`, exit 75, reason `live-state-unreadable`. Nobody knows what is live |

A service that this release never touched may change as it likes: it is neither named nor judged.

**What your own script should do with `rollbackFailed`:** treat it as "the bad version may still be live", and call a person.
With exit 75, `release resume ID` asks once more. With exit 4 there are two ways on, and `next` names both:

- **Mend it and ask again.** Take the service away at the provider, or mend the `rollback` step so that its `check` compares
  deployments. Then run `release resume ID`. A step's file may be changed for that at any time: the way back is checked as it
  is now, and never refused because it is not the one that was rehearsed.
- **Ship over it,** for instance if the provider cannot remove a service. Check out a mended commit that descends from this
  one, with its history, run `release supersede ID`, and then `release ship`.

Pass the original request timestamp as ISO 8601 with a timezone if queue time
should count. Otherwise the clock starts when `ship` starts. `toLiveMs` stops
when live versions are read back. Going over 600 seconds sets `overCeiling`
and keeps the command successful. Rehearsal time before the request and
verification after live do not count. Probes run by `ship` or `resume` count
towards the time to live.

#### What a rehearsal proves

A rehearsal counts for the running system, the checkout and the step files it was made with. If one of
them has changed, `ship` and `resume` rehearse again. If a step file changes while a command runs, no forward write is made
with it: the command ends as `step-changed` with exit 10, and `release resume ID` rehearses it first, also after the first
write. A step whose file cannot be read counts as not known, and only that one. They do not look into scripts or tools that a step
calls in turn: after changing one of those, run `release rehearse` again. `rehearsal_max_age_seconds` is
the limit for what nobody notices.

Run rehearsal on the same machine, and with the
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
| 3 | The release is held: verification was not certain, or somebody else's version is live. |
| 4 | Rollback had a named failure, refused, did not match its saved rollback point, or the bad version is still live. |
| 5 | The machine or a named step crashed. |
| 10 | The command or step refused. Read `reason` and run the command in `next`. |
| 75 | The journal is busy, an earlier `do` may still be running, a step exhausted its temporary retries, or a status wait timed out. |

A command that is ended by a signal, such as Ctrl-C, prints no line and has the shell's code for that signal. The
release can be resumed like after any other interruption.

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
`step_wait_seconds` sets the total wait for a phase in one command: every
`check`, `do` and pause, and also the last look at the plan and at what is
live before a write, and the trial of a step that has changed since the
rehearsal. When the time is up before that write, nothing is
written. A `do` that has to be ended may take five more seconds to end. Its
optional keys are `migrate`, `upload`, `promoting`, and `rollback`, each
between 1 and 600 seconds. Upload and promotion default to 300 seconds each.
Migration and rollback default to 120 seconds each. Backoff doubles from
`retry_delay_ms` (default 1,000 ms, allowed 10 to 5,000 ms) and caps at
15 seconds or the remaining time, whichever is shorter. A later resume
gets a fresh wait budget. `write_settle_ms` defaults to 20,000 ms. It sets
the wait, from the end of a `do`, before a check can authorise another one.
`write_attempt_limit` defaults to three `do` calls per writing step and
release ID, including attempts that lost their reply.
`rehearsal_max_age_seconds` defaults to 900. Set it to 0 to run probes again
when starting or resuming a release that has yet to issue a write.

A setting that the machine does not know is ignored, as it always was, but every command that runs steps names it on
stderr. Read that line after a change to `deploy.json`: a misspelled setting does nothing.

### When nobody can say which release wrote last

`release-order-unknown` means that two releases of the route may each be the last. That can happen with
records of versions before 1.3.9, or when an old record was copied or restored into the journal. Nothing goes
back by itself then. `release ship` settles it. To go back instead, name the release: `release rollback ID`
looks at what is live, and holds if that is not its own.

### When a record is refused

`release-record-inconsistent` means that a file in the journal says it is further than what it holds, for
example `uploading` without a plan. No version saves such a file, so it was edited or damaged. Nothing was
run. Check at the provider what that release did, move the file it names out of the journal, and run
`release ship`.

### When a file of the journal is damaged

`journal-file-unreadable` means that a file is there and cannot be read. Nothing was run. `next` names the file
and says what to do, which depends on what the file is for: a record, the order of the route's releases
(`writers-*.json`), or how one write ended.

### After a write is interrupted

Resume or roll back on the original host with the original journal. A keeper
holds an interrupted `do` to its time limit and ends what a failed step left
running, so nothing has to be cleared by hand.

The exception is a release that v1.3.8 began. It can leave
`.<release-id>.writing` in the journal. If that file is still there after the
call's time limit, the machine refuses with `previous-write-not-cleared`, saves
nothing and names it. Remove it only after confirming that the step, its workers and its
helpers have ended, then run the suggested command. Keep the release record.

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
- `do` runs under a keeper, a second process that outlives the release. If the
  release is killed, the keeper still holds the step to its time limit and
  saves its reply, and `resume` takes that reply up. While the call may still
  run, nothing else on the route writes: a command waits, then exits 75 with
  a reason such as `upload-still-running`. The wait always ends, because the
  call is ended at its time limit.
- When a `do` fails or runs out of time, everything it started is ended. When
  it answers with exit 0, helpers it left running are left alone. It can see
  one extra variable, `ESTATE_RELEASE_CALL`, which marks what it starts.
- The machine cannot always know that an earlier `do` has ended: the journal
  came from another machine, the machine restarted, or the keeper was killed.
  Then it waits out that call's full time limit and the settle time before it
  writes again.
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
  replaces the value with `[redacted]`, however it was written: plain,
  URL-encoded, form-encoded, JSON-escaped with any `\uXXXX`, or in either
  kind of Base64, and up to three of these one inside another. A credential
  made of digits is also found as a number that was rounded or written with
  an exponent, and one that is a JSON document, such as a key file, in any
  layout and order. A private key is known by its letters, and a listed
  document also hides the secrets inside it: see
  [what is hidden and what is not](#what-is-hidden-and-what-is-not). If a Base64
  token such as an HTTP Basic credential contains a listed value, the whole
  token is masked. The rest of the evidence is kept as it was written, to the
  byte. An answer stays an answer whatever is listed. When the machine removes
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
JSON nested deeper than 100 levels counts as malformed. The response may be laid
out over several lines, as `jq .` does it; the journal keeps it on one.
Text a step writes to stderr goes to the command's stderr, with listed
credentials redacted, and stays out of the journal and JSON result.

| Step | Evidence fields |
| --- | --- |
| `identify` | `commit`, `digest`, `location` strings. `commit` must match the checkout. |
| `plan` | `hash` string, `change` of `no-op\|update\|needs-approval`, and `schema` of `none\|additive\|breaking`. Include deployment-affecting inputs in the hash. Changed plans or plans needing approval refuse before the first write: see [approval](#when-the-plan-is-read). |
| `migrate` | `migrations`, an array of applied migration names. |
| `upload` | `deployments`, a map from service name to expected live deployment ID. Submit activation here. A no-op can adopt a deployment already serving the expected commit. |
| `read_live` | `services`, a map from service name to `{commit, deployment, activatedAt}`. Activation time is a timestamp. At promotion, return `done:false` while the expected deployment is pending. The machine polls until every expected ID and commit is live or the promotion wait expires. **`deployment` has to be another one after every upload, also after one that only changes settings,** and has to name what serves now. Right before and after a rollback the step is asked without `evidence.upload`, and then answers what is live, whatever that is. |
| `verify` | `checks`, a map from check name to `ok\|failed\|unknown`. Exit 0 with `failed` for measured failure. An empty map or an unknown result holds unless another check measured failure. A name that is there twice is no answer: see below. |
| `rollback` | `restored`, a map from service name to the restored commit. Read provider state and compare it to the rollback point, by deployment and not only by commit, before returning `done:true`. Include any required removal of newly introduced services in that check. |

**A name that is there twice in the answer of `verify`** makes the whole answer worthless, because the two may contradict each
other. The release then ends as crashed with exit 5 and does not roll back: a contradiction is no measured failure. Mend the
step and run `release resume ID`. Versions before 1.4.0 took the last one, so a failure that stood first was lost.

#### When the plan is read

The plan carries the approval. It is read again at the last moment before the first write of a release. If it has changed
or needs approval then, nothing is written. **After the first write it is not read again,** also not by `resume`: the release
goes on with the plan that was approved, and the result shows that one. Stopping between the migration and the upload
would leave a migrated database with the old program. To stop a release there, let the `upload` step refuse, and go back
with `release rollback ID`.

### What is hidden and what is not

This holds for every variable in `pass_env` and `pass_env_prefixes` with at least 8 characters, in stderr, evidence, the
journal, the logs, the result and the notification, in what the `notify` and `detach` hooks write, and in
`--instruction-ref`.

- **Any 16 letters in a row of a private key,** or of another PEM block, wherever its lines are broken, joined or
  indented, and wherever stderr is cut. The key may be listed itself, inside a JSON document, or either of them in Base64.
  Sixteen letters are 96 bits, so no ordinary word is ever taken for a part of a key.
- **The beginning of a listed value** at the very end of what a step writes, from 8 characters on, because a step that is
  stopped at its time limit may be in the middle of it.
- **Whatever follows `Authorization:`,** up to the end of the line or the quotation mark, and a text under that name in JSON,
  whether it is listed or not, as soon as any variable is listed. The word for the kind stays, such as `Bearer`.
- **A listed value of several lines** is hidden whole, and so is each of its lines with at least 8 characters, wherever it
  stands. The `-----BEGIN` and `-----END` lines of a key stay.
- **Every text and long number inside a listed value,** wherever it stands alone: in a JSON document, also one that is
  damaged, or on each line; behind `=` or `: ` in settings; between quotation marks. Only what stands directly under a
  harmless name stays. The names of an identifier are `project_id`, `project_number`, `quota_project_id`, `private_key_id`,
  `client_email`, `client_id`, `tenant_id` and `subscription_id`. Under these a text stays unless it is an address that is
  not open. The names of a word are `type`, `region`, `location`, `zone`, `environment`, `auth_uri`, `token_uri`,
  `auth_provider_x509_cert_url`, `client_x509_cert_url`, `universe_domain` and `storage_bucket`. Under these a text stays only
  if it is open: no user, no query, and no part that looks random. They count in any case, and with or without `_` or `-`.
- **Of a hidden text, each part that looks random, each password in an address, and each user and password packed as one
  word of Base64,** as in a `Basic` header or Docker's `auth`, because an error often names only that. A
  part looks random with 8 digits, with 16 letters and digits in a row that mix cases or have a digit among them, or with 24
  of any kind. A name in a document that looks random is hidden as well.

**Services and deployments stay two.** In the names of services, deployments and checks, and under `deployment`, `digest`,
`location` and `hash`, an ordinary word that was only found inside a listed value stays, because later steps look things up by
it. In the names, and under `deployment` and `hash`, what is hidden says which secret it was: the variable, and the place in
its value if it was only a part, as in `[redacted] SETTINGS.API_KEY`. That says nothing of the secret itself. It stays the
same after a restart, on another machine, and when other secrets are changed, added or listed in another order. So a release
that is resumed or rolled back still knows its own version. Two cases remain, and only for an ID that is itself a secret:

- **That very value is changed, moved to another place, or no longer listed while a release is on its way.** Then nobody can
  tell whether the version is its own. The release does not go live, writes nothing again and says what to run. List the
  value as before, and `resume` goes on. The same holds for a release that v1.3.15 or earlier began with such an ID.
- **Another ID takes its place in the same variable.** The two read the same, and only the commit tells them apart. So do
  not list deployment IDs as credentials.

**An answer keeps its form.** Only its texts, names and numbers are cleaned, each for itself, so no listed value can turn an
answer into none. That is why these stay, even if a listed value is the same: the names of the protocol, its words for
`change`, `schema` and a check, a full commit under `commit` or in `restored`, and the time in `activatedAt`. Two names that
become the same are numbered.

**Do not rely on it for these. They stay readable:**

- A part of a key with fifteen letters or fewer, unless it is a whole line with at least 8. So a last line of `Qw==` stays if
  it is printed alone. After the line before it, it goes.
- A key in another form: its numbers as `openssl rsa -text` prints them, hexadecimal, or its raw bytes.
- A key or a credential that is encrypted, compressed, reversed, in hexadecimal, with HTML entities such as `&amp;`, or in
  Base64 twice.
- Base64 of a credential that is broken into lines of fewer than 20 letters.
- A credential with other text in the middle of it, or inside more than three encodings.
- A text in a listed value with fewer than 8 characters, or an identifier under a harmless name.
- A short word in a file of another form, such as the password after `password` in a `.netrc`, unless it looks random.
- In an answer, a listed value that is only punctuation and names of JSON. On stderr it is hidden.

### Starting work that outlives the caller

The checks after live and every `--detach` worker run as a separate process.
By default the machine starts that process in its own session. Some fleets
wrap each command in a scope and stop everything in it when the command
returns. Set `release.detach` to a repository-relative executable for those.
The machine runs it with the full child command as its arguments and the same
environment and working directory. It must `exec` that command in a
place that outlives the caller. The child opens its log itself. What the hook
writes goes into that log too, without listed credentials:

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
Hidden files beside the records hold locks and the replies of running calls.
Leave them there, and do not copy them to another machine.
Keep the directory on the same host for fleet resumes and use one journal
directory for the same route. Resume from a checkout of the recorded commit.
The file-backed stage records admission as `file-only`. Route ownership is local
to that journal directory. Fleet `ship` and `resume` start a detached verifier
when they return `live`. Their one-line result gives the absolute `verifyLog`
path. The verifier appends stdout and stderr to `<release-id>.verify.log` in
the journal directory with mode `0600`. Use `status ID` to read the saved
verification or rollback result.

In GitHub Actions, use the composite action on a Linux or Apple silicon runner.
The action exposes `json` and `exit-code`, logs each saved move as
`RELEASE_RECORD_JSON=`, and uploads the journal as a uniquely named
`release-record-*` artifact even when the command fails. Set a workflow
concurrency group for each route.

A command that leaves nothing to keep uploads nothing, and the upload does not fail for it: a `plan`, or a release that was
refused before it had a journal. If a record should be there and is not, the action says so on stderr and the job fails.

For `verify` or `resume`, check out the recorded project commit and pass the
`release-id` and `record-run-id` of the run that uploaded the journal. Use
`permissions: { contents: read, actions: read }` in the job so the action
can fetch that run's artifact with the job token. Use `github.run_id` for a
handoff between jobs in the same run. For a later run, take the ID from the
earlier run's URL. The action saves the updated artifact to the current run.
You can also restore a journal yourself and pass its `record-directory`.

The action takes over a journal of up to 64 MB packed, 1 GB unpacked and 100,000 files.
From a larger one it says so on stderr and runs nothing. If GitHub is slow, it keeps trying for up to five minutes in all.
A runner that dies before its artifact is uploaded takes the journal with it.
The log keeps every saved record, but a new `ship` then has only `check` to
tell it what the lost one did.

## Move from v1.1.0 or v1.3.4 to 1.4.0

Finish or roll back what is under way first, then change the number. `deploy.json`, the step protocol, the commands, the
exit codes and the fields of the result are the same, and no setting that those versions take is refused.

**On a machine, with the copied launcher**

| | From v1.1.0 | From v1.3.4 |
| --- | --- | --- |
| Set `machine` to `v1.4.0`, and keep the launcher | Works. Each result says `"launcher": "outdated"`, and stderr says where the new one is, because this launcher runs its cache unchecked: replace it | Works, and says nothing |
| Fetch the launcher at the new number, `contents/launcher/release?ref=v1.4.0` | **Not found. There is no shell launcher from 1.4.0 on.** An install script that does this has to change: leave its `ref` where it is, or [install the program](#on-a-machine) | The same |
| What the machine needs | With the old launcher the same as before: Node.js 24, `gh` signed in, `timeout`, `sha256sum`. With the program itself only `git`, and `gh` to check what it fetches | The same |
| Platforms | Linux on x86-64 and arm64, and macOS on Apple silicon. An Intel Mac is refused with `unsupported-platform` | The same |
| First run | Fetches about 7 MB, where it was 1.3 MB. The old launcher allows 20 seconds for that, then 40 more through `gh` | The same |
| `supersede ID` with several `environments` | The old launcher asks for `--env NAME`. The program itself finds it in the record | The same |

**In a workflow, with `Automancer-Ltd/estate-release@v1.1.0`**

| | What changes at `@v1.4.0` |
| --- | --- |
| Inputs, outputs, exit codes | Nothing |
| The artifact | It is named `release-record-ID-...`, one for each run of a command, and no longer `release-record`. A step of your own that downloads it by name has to change. The action finds both |
| Permissions | `record-run-id` needs `actions: read` in a private repository also for a handoff within one run. That used to work without |
| The runner | Needs no Node.js. Linux arm64 and Apple silicon work as well |

**What becomes of old records:** they stay where they are and are read as they are. A release that went live with v1.1.0 or v1.3.4 can
be verified and rolled back. One that was stopped half-way can be finished too, but a release belongs to its commit, and the new
number is another commit. So check out the old one: `RELEASE_MACHINE_REF=v1.4.0 release resume ID`, or plain `release resume ID`
to finish it with the old version. Until then `ship` is refused with `resume-interrupted-release`, as before.

**What behaves differently, from both:**

| | Now |
| --- | --- |
| `rollback` while somebody else's version is live | Refused with `live-version-changed-elsewhere`, exit 10, and nothing is saved. It used to take that version away. A failed `verify` holds, exit 3 |
| `rolledBack` | Only once `read_live` shows it. A `rollback` step that says done too early now ends as `rollbackFailed`, exit 4 or 75: see [What counts as back](#what-counts-as-back) |
| A step's file changes between its rehearsal and the write | Refused as `step-changed`, exit 10. `next` is `release resume ID`, which rehearses it |
| After a kill, `resume`, `rollback` and the next `ship` | Wait until the write that broke off can no longer land, up to its time limit and `write_settle_ms`. They can exit 75 with `STEP-still-running` |
| Steps | `do` sees one more variable, `ESTATE_RELEASE_CALL`. What a failed `do` left running is ended |
| Credentials in what a step writes | From v1.1.0: the value of each variable in `pass_env` and `pass_env_prefixes` becomes `[redacted]`, also in the evidence that later steps read. So a step has to read a credential from the environment. From v1.3.4: the same in more forms, and whatever follows `Authorization:`: see [What is hidden](#what-is-hidden-and-what-is-not) |
| The notify hook | From v1.1.0: it also gets `command` and `origin`, and `resume` begins with `cd` to the checkout. From v1.3.4: nothing |
| New | `supersede` (from v1.1.0), `rollback --take-away`, `--help`, `--version` |

## Go back to an earlier version

Set `machine` to the earlier tag, or `uses:` in a workflow. Versions within major version 1 read each other's records, so
this works part-way through a release too: stop the command, then
`RELEASE_MACHINE_REF=v1.3.8 release resume ID`. If a `do` is still running, the earlier version answers
`release-journal-busy` until it ends. If its keeper was killed as well,
wait out the step's time limit first.

## Develop

The program is written in [Blood](https://blood-lang.org) and pinned to one compiler in `workspace.blood`.

- **Before a push, run this one command.** It builds the program and runs every trial of it, in under
  four minutes: `blood build trial.main --dev -o dist/trial && dist/trial prove`. A new clone first needs
  `blood pkg fetch`, once. What a commit needs before it is merged is the shorter line in [.proved](.proved): the checks, all
  tests, one release and a scan for secrets.
- **Before a release, run the long proof** with the last published `release.mjs`:
  `dist/trial prove --old release.mjs --mistakes 1/1`. It also mixes the two versions and plants every known mistake, which
  takes one machine a night. `dist/trial mistakes 3/24` plants only the third of 24 shares, for several machines at once.
  [Where each proof runs](docs/blood/DESIGN.md#where-each-proof-runs) lists them all. Start it when the release is being
  prepared, not after the merge: the ten minutes from the merge to live are the candidate, the tag and the published
  check, and this proof is not one of them.
- `blood check`, `blood lint` and `blood test` are the quicker half. The tests hold a model of every order of events
  around a write, and a simulated release that is cut at every disk operation. If the models run out of time on a busy
  machine, set `BLOOD_TEST_TIMEOUT_MS=240000`.
- `blood build release.main --release -o dist/release` builds the program for this machine, and
  `blood build trial.main --dev -o dist/trial` the one that tries it from outside.
- To build what is published, on Linux: install `musl-dev` and `lld`, and run
  `BLOOD_CPU=generic blood build release.main --release --target x86_64-unknown-linux-musl -o dist/release`
  (`aarch64-unknown-linux-musl` on arm64). That is one static file for any distribution and any processor of its kind.
  Without root, unpack the `musl-dev` package anywhere and point `BLOOD_MUSL_SYSROOT` at the folder that holds its
  `usr`. On a Mac, `BLOOD_CPU=generic` with the plain command is the published build.
- `dist/trial check "$PWD/dist/release"` plays the commands in [scenarios.json](contract/scenarios.json) and compares
  every answer with what v1.3.5 gave. `dist/trial check --only verify "$PWD/dist/release"` plays the scenarios
  with that in their names; `front` and `kill` take the same option. Such a selection says that it is one, and `prove` never
  counts it.
- `dist/trial front "$PWD/dist/release"` tries what only counts when the built program uses it: credentials in every
  spelling (it needs `jq`), damaged journals, an approval that is withdrawn or a record that is saved by somebody else in
  the middle of a release, a journal restored through `curl`, and publishing with real `git`.
- `dist/trial beside "$PWD/dist/release"` plays 1,392 rollbacks with several services, in which somebody else deploys at every
  moment and uploads go unconfirmed. It compares each answer with what v1.3.15 gave ([beside.jsonl](contract/beside.jsonl)),
  and each difference needs its reason in [beside-why.json](contract/beside-why.json).
- `dist/trial secrets` looks for credentials in every commit, with a pinned `gitleaks`. In a copy without history it fetches
  the published one, and it fails if there is nothing to scan.
- `dist/trial kill "$PWD/dist/release"` kills real releases, keepers and steps at every stage and carries them on. Add
  `-- node /path/to/v1.3.8/release.mjs` to carry them on with another version.

[contract.json](contract/contract.json) lists every result field, reason, state and limit. See
[AGENTS.md](AGENTS.md#publish-and-move-v1) for how to publish: one command, `dist/trial publish <full-sha>`,
which can be run again after an interruption.
