# What Estate Release is

A command that takes one commit of a project from "ready" to "live and checked", by running steps the project wrote.
If the machine, terminal or process dies at any point, the same release carries on from where it stopped, and nothing
is sent to the provider twice.

It knows nothing about any provider. The project supplies up to seven small programs; the release supplies the order,
the memory, the waiting and the rules about when it may write.

This list was taken from the running v1.3.5, its README, its source and its tests. Each line has a number so that the
rebuild can be checked against it.

**The exact contract is data:** [contract.json](../../contract/contract.json) has every result field, state, reason with
its exit code and `next`, configuration key with its limits, and variable passed to a step. The scenario tests run
v1.3.5 and the new program against it, so it cannot drift into a description.

## Promises

| # | Promise |
|---|---|
| P1 | One write step is applied once, whatever is killed and whenever. [DESIGN.md](DESIGN.md#what-can-be-promised) gives the exact terms |
| P2 | Nothing is written before every configured step has been tried in rehearsal, on this machine, recently, and a forward write is made only by the step files that the command began with |
| P3 | The plan is read again at the last moment before the first write of a release. Nothing is written if it changed since the rehearsal, or needs approval. After the first write the release goes on with the plan that was approved: stopping between the migration and the upload would leave a migrated database with the old program |
| P4 | The rollback point is read just before the first write, and a rollback is proved by asking the provider afterwards, by commit and by deployment |
| P5 | One release at a time owns a route. A newer release is never rolled back by an older one |
| P6 | A listed credential never reaches the journal, the result, the logs, the artifact or the notify hook |
| P7 | A command that comes to its end prints exactly one line of JSON and ends with a documented exit code. One that is ended by a signal prints none, and its release can be resumed |
| P8 | Unless somebody changes the cache in the user's own folder, only a program built by this repository's own publish workflow, from a numbered tag, is ever run |

## Commands

| # | Command | What it does |
|---|---|---|
| C1 | `plan` | Reads the artifact and plan; keeps no record |
| C2 | `rehearse` | Runs every read and check with `rehearsal: true`; never calls `do` |
| C3 | `ship` | Rehearses or reuses a fresh rehearsal, checks the plan, refreshes the rollback point, migrates, uploads, waits until live |
| C4 | `status [ID \| --route R] [--wait S]` | Reads a record; can wait for it to stop moving |
| C5 | `resume ID` | Carries on from the saved point |
| C6 | `rollback [ID]` | Restores the rollback point of the newest deployment |
| C7 | `verify ID` | Checks after live; a measured failure rolls back, an unknown holds |
| C8 | `supersede ID` | Frees a route from a failed write that newer live code has overtaken |
| C9 | Options | `--env NAME` on all; `--detach` on ship, resume and rollback; `--instruction-ref` and `--instruction-at` on ship |

Exit codes: 0 done, 1 step failed, 2 verified bad and rolled back, 3 held, 4 rollback failed, 5 crash, 10 refused,
75 busy or temporary.

## Behaviour projects rely on

| # | Behaviour |
|---|---|
| B1 | `deploy.json`: one `release` block, or several under `environments`, with every key in the README and its limits and defaults |
| B2 | Project and commit come from `deploy.json` and Git; `environment` defaults to `production` |
| B3 | Step protocol: argument `read`, `check` or `do`; one JSON object in; one out; exits 0, 10, 75 or other |
| B4 | Seven steps: `identify`, `plan`, `migrate` (optional), `upload`, `read_live`, `verify`, `rollback`, each with checked evidence |
| B5 | Step limits: 64 KiB of output, a time limit per call, the whole process group killed when it passes |
| B6 | Waiting: three tries for a temporary error, doubling waits up to 15 s, a total per phase, pending polls that do not spend a try |
| B7 | Writes: a settle time before writing again, and a limit on the number of `do` calls that survives resumes |
| B8 | Steps see only listed variables, prefixes and standard run metadata; fleet and GitHub sets differ |
| B9 | Credentials are removed in plain, URL, form, JSON, Base64 and HTTP Basic forms, in any spelling, one inside another, and even split across writes; the variable is named on stderr |
| B10 | `notify` hook: once per stop, with where to resume; a failing hook never changes the result |
| B11 | `detach` hook: starts checks after live, and `--detach` workers, somewhere that outlives the caller |
| B12 | Time to live counts from the request; over 600 s is flagged, not failed |
| B13 | A command is refused in the wrong place (`runs_in`), route, commit, environment or major version, with the command that fixes it |
| B14 | `identify` must name the checked-out commit; an empty deployment list is an error |

## Stored data

| # | Data |
|---|---|
| D1 | One JSON file per release in `.release-records/` or `RELEASE_JOURNAL_DIR`, private to the user, replaced whole, numbered by every save |
| D2 | Records written by every version since v0.3.0 can be read and resumed, including bare issue counts |
| D3 | `<id>.run.log` and `<id>.verify.log`, private, appended |
| D4 | On GitHub, each save is also a `RELEASE_RECORD_JSON=` log line, and the journal is a `release-record-*` artifact |

## Ways in

| # | Way in |
|---|---|
| W1 | The launcher on a machine: finds the pinned version, checks it, keeps it, works offline afterwards |
| W2 | The GitHub action: `uses: ...@v1`, its nine inputs, `json` and `exit-code` outputs |
| W3 | The action restores the newest matching record from a run, waiting for the artifact list to catch up, and uploads the new one with retries |
| W4 | `v1`, a numbered tag or a full commit as the pin; `RELEASE_MACHINE_REF` overrides it |
| W5 | Maintainers, by manual dispatch: a self-test of an unpublished candidate, and a check of a published pin, against a throwaway project. One command publishes a merged commit, and can be run again after an interruption |

## Faults found in v1.3.5 while writing this

- **P1 is not fully kept.** If the release is killed while a `do` step is running, the step carries on alone. A
  resume then sees nothing at the provider, waits out the settle time (20 s from the *start* of the write) and
  writes again beside the first. `trial kill` shows it with real processes and a
  short settle time. At the default, it takes a `do` that runs for over 20 s.
- **The same orphan can undo a rollback.** Nothing makes `rollback` wait for an `upload` that is still running, so the
  upload can land afterwards.
- The route lock is a Linux abstract socket. It does not exist on macOS, and two containers sharing one journal do
  not see each other's lock.

v1.3.8, made at the same time as this rewrite, closes the first two on Linux with Python 3: a file in the journal holds up
the next write until the step and everything it started have ended.

## How each line is proved in 1.4.0

"Scenario" is a name in [scenarios.json](../../contract/scenarios.json), run by `trial check` against the answers of v1.3.5.
"Test" is a name that `blood test -k` finds.

| Line | Proof |
|---|---|
| P1 | Tests "no write lands twice", "a ship cut at any disk operation", "a full disk", "a keeper says that it starts", "an answer counts from", "a new release writes only once", "a rollback writes only once"; `trial kill` |
| P2 | Tests "what writes is what was rehearsed", "a rehearsal is reused", "the product permits exactly", "whatever changes while"; scenarios "rehearsal ..." |
| P3 | Tests "a plan that changed", "the product permits exactly", "whatever changes while"; scenarios "plan changed", "plan needs approval" |
| P4 | Tests "a change of settings only", "a release is taken back only if", "every mixture of old", "a measured failure rolls back", "the product permits exactly", "whatever changes while", "what a first write rests on", "a rollback restored what was live"; scenario "rollback that restores something else" |
| P5 | Tests "no write lands twice", "a verification that fails after", "a verification that fails while", "only one of two commands", "nothing is written while the Node version"; scenario "a newer release takes over" |
| P6, B9 | Tests "a value is found in every nesting", "a value that a stopped step", "a listed value is hidden", "whatever program spelled a value", "a value behind other letters", "a value split", "a value of several lines", "a value across the cut", "a Basic token is looked into", "an answer with nothing to hide", "no listed value changes the form", "a secret alone is hidden"; scenarios "a credential ..."; `trial front`, which reads what the built program left with `jq` |
| P7 | Tests "only the documented forms", "the result's fields"; every scenario compares exit code and line |
| P8, W1, W4 | Tests "a pin becomes", "a program somebody else built", "gh is asked for exactly", "a bridge that does not match", "only a whole commit", "offline"; `trial check --pin v1` |
| C1 to C9 | Scenarios, by command name |
| B1, B2 | Scenarios "deploy.json: ...", "named environments"; tests "each number is taken", "every program is inside", "names of variables", "what is left out", "a command chooses", "a project is read" |
| B3, B4, B5, B14 | Scenarios "identify: ..." to "rollback: ...", "two lines", "too much output", "a step out of time"; tests "each exit code", "a rehearsal names", "evidence with a part missing", "65,536 bytes", "the time limit counts from the start" |
| B6, B7 | Scenarios "pending checks", "a late check", "late live reads", "an invisible write"; `trial kill` |
| B8 | Test "a step sees the documented names"; scenarios "ship, status and verify" and "fleet: ship, then checks after live" list the variables; `trial kill` lists open files |
| B10 | Scenarios "notify ..."; test "the hook hears of a stop once" |
| B11 | Scenarios "fleet: a detach hook", "fleet: detached ship" |
| B12 | Scenario "instruction reference and time" |
| B13 | Scenarios "wrong place", "resume from another commit", "a bad environment", "options in any order" |
| D1, D3, D4 | Scenarios compare the final records and every logged state; test "a ship cut at any disk operation" |
| D2 | Tests "every state the Node version saves", "the oldest records", "every record that an earlier version can save" |
| W2, W3 | Tests "no input can add an output", "a journal path or run ID", "a journal is kept under", "a lagging list", "the newest journal", "an artifact that cannot be had"; `trial front`, where the action takes over a journal through `curl`. On GitHub, one job has shipped with it and another has gone on from the uploaded journal |
| W5 | A candidate has been built and tried on GitHub for Linux x86-64. Publishing: tests "publishing that is cut off at any call", "nothing is tagged until", "v1 moves only", "a rollback is not undone", "a retry after a lost answer", "a push that GitHub refuses", "when only a part of a push", "when neither reference", "v1 is moved only from", against a made-up GitHub; `trial front`, with real `git`. It has published nothing yet |

## Figures before the rebuild

Measured on 23 December 2026 with v1.3.5, on a shared 20-core x86-64 Linux machine, against the test project.

| | Today |
|---|---|
| CI per pull request, median of 15 green runs | 209 job-seconds, 176 s waiting |
| of which the tests that sleep on a real clock | 134 s in a typical run |
| Full local suite | 152 s; 99 tests |
| `plan` / `ship` / `status ID` | 211 ms / 1,009 ms / 99 ms, most of it Node starting the release and the test steps |
| `status` over 1,000 records | 325 ms |
| Memory | 67 to 84 MB |
| Program | 1.29 MB, and needs Node 24 |
| Source / tests / scripts, lines | 1,936 / 1,681 / 519 |
| Installed to develop | 498 MB |
