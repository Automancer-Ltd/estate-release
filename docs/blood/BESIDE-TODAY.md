# Beside today's version

Everything that a person, a project or a workflow can use or see in v1.3.14, taken from its source: `src/cli.ts`,
`contract.ts`, `steps.ts`, `store.ts`, `launcher/release`, `action.yml`, `scripts/` and the workflows. A line counts only if
something reaches it in the built program. The last column says what: `check`, `front` and `kill` are the three trials of
`trial prove`, with the names of their cases; a test is one that `blood test -k` finds; a job is one of `ci.yml`.
"Same" means that the scenarios in [contract/](../../contract/) compare it. **Poorer** marks what this version does less
well. One line is left, with its reason: how deep JSON may be nested.

## Commands and options

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `plan`, `rehearse`, `status`, `supersede ID` | Same | Same | `check`: "plan prints the plan", "rehearse, and resume it", "ship, status and verify", "supersede" |
| `ship` | Same. The approval is read once more right before the first write | Better | `front`: "an approval is withdrawn" |
| `resume ID` | Same. Before the first write it also rehearses again if the system, the checkout or a step's file has changed | Better | `front`: "a rehearsal of another checkout"; `check`: "migration: crash, then mended" |
| `verify ID` | Same. A failed check does not take away a version that somebody else made live | Same | `check`: "a newer release takes over"; `front`: "somebody else's version is live" |
| `rollback [ID]` | Same. It looks at what is live first, as there, and once more right before the write. If it would take away somebody else's version, the reason is the same (`live-version-changed-elsewhere: ...`) and names only that version. The release is held (exit 3), holds up nobody, and can go on later; there it is `rollbackFailed` (exit 4), and refuses every new release. It is that here as well only while something of a release that never got to live is still there | Better | `beside`; `front`: "somebody else's version is live" |
| A rollback after an upload that nobody confirmed stops, because it takes its own deployment for somebody else's | Its own is what its upload named, or what appeared since, and is taken back | Better | `beside`: "upload named", "upload silent" |
| Somebody else deploys while a rollback runs: `rolledBack`, and that version may be gone | Named, and never taken away without being asked | Better | `beside`: "asking to go back", "going back" |
| A rollback is `rolledBack` as soon as the step says so and names the old commits, whatever is live | Only if `read_live` shows it, by commit and by deployment. Otherwise `rollbackFailed`: exit 4 with `still-live-after-rollback`, or exit 75 with `live-state-unreadable`. A project whose `rollback` says done too early gets this where it got `rolledBack` | Different on purpose | `front`: "a change of settings only"; README, "What counts as back" |
| A release of the commit that is live already, as for a change of settings, and its rollback | Same | Same | `check`: "the same commit again, ..."; `kill`: "the same commit again", also with v1.3.14 first and second |
| A step file that changes between its rehearsal and the write does the write | Refused as `step-changed`, exit 10; `resume` rehearses it before it writes, also after the first write. A `rollback` is checked again and goes on, and one whose file is missing for a moment is looked for again | Better | Test "what writes is what was rehearsed" |
| None | `rollback ID --take-away DEPLOYMENT`: replaces somebody else's version, by name | Better | `front`: "somebody else's version is live" |
| `--env NAME`, `--route`, `--wait SECONDS`, `--instruction-ref`, `--instruction-at`, `--detach` | Same | Same | `check`: "options in any order", "one environment, named", "instruction reference and time", "fleet: detached ship" |
| `--wait` with a whole number of up to 9007199254740991 seconds; more is refused | Same (`trial front`) | Same | `front`: "the longest wait there is" |
| `--instruction-at` with a day that there is not, such as 30 February: taken for another day | Refused as `invalid-arguments` | Better | `front`: "what only this version has" |
| None: refused as `invalid-arguments` | `--help`, `--version` | Better | `front`: "what only this version has" |

## Results

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| One line of JSON with its 19 fields, in their order | Same | Same | every one of the 118 in `check` |
| Exit codes 0, 1, 2, 3, 4, 5, 10, 75 | Same | Same | `check`: 0, 1, 2, 3, 5, 10 and 75; 4 in "rollback that restores something else" |
| 38 state names | Same | Same | `check` compares each logged state |
| Reasons of a refusal, a stop or a crash | Same, but for the lines below | Same | `check`: by name of the reason |
| `release-order-unknown` when two releases cannot be ordered: a failed `verify` holds | Same, and it is far rarer, because this version keeps the order in a file. A `rollback` of the release that is live still works | Better | `front`: "the clock went back between two releases" |
| `previous-write-not-cleared`: a person has to remove a file | Only for a release that v1.3.8 to v1.3.14 began. Otherwise `STEP-still-running`, and the wait ends by itself | Better | `kill`: with v1.3.14 first |
| That refusal is saved in the release: a `rollback` of a live release leaves it `rollbackFailed`, and no other release may start | It comes before anything is saved. The release stays `live`, and exit is 10. A `ship` is refused before it rehearses, and leaves no release. A `verify` that finds the release unhealthy holds it, with what it found | Better | Tests "a refusal saves nothing", "a release whose rollback may not begin" |
| `required-tools-missing`: `timeout` or `sha256sum` is not there | Never: neither is needed | Better | `front`: "what only this version has", with an empty path |
| `node-24-required` | Only for a pin before 1.4.0 | Better | tests "without Node 24 or a writable cache", "Node is new enough" |
| None | `release-record-inconsistent`, `unsupported-platform` | Better | `front`: "what only this version has"; `unsupported-platform` by hand on such a machine |
| `release-machine-crashed` for a damaged journal file, with `release status` as `next` | `journal-file-unreadable`: names the file and says what to do with it (test "a damaged file of the journal") | Better | `front`: "the order of writers is damaged", "a record is damaged" |
| Evidence is kept as it was written | Same, to the byte; a credential in it is replaced. The form of the answer stays (`trial front`) | Same | `front`: each credential, with evidence that must arrive to the byte |
| Exit code when nobody reads the result any more | Same. If the result cannot be written for another reason, such as a full disk, exit 5 | Better | `front`: "a result that nobody reads" |
| `next` | Same. For the new reasons it says what to check and what to run | Same | `check`: every refusal; `front`: the damaged files and the foreign version follow the advice |

## What goes to stderr

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `RELEASE_RECORD_JSON=` for each save on GitHub | Same | Same | `check`: compares each logged record |
| What a step writes, without listed values | Same | Same | `check`: "a credential in every output" |
| A listed value in any JSON spelling is hidden, in a step's answer and on stderr | Any JSON, address, form or Base64 spelling, up to three of them one inside another (`trial front`) | Better | `front`: "a credential in every spelling", eight times |
| A credential that a step gives back as a JSON number, rounded or not, or as a JSON document in another layout is hidden, in the answer and on stderr | Same, and in Base64 as well | Better | `front`: "a credential comes back as a number" |
| A credential that was escaped before it was put into Base64, such as a login with a URL-encoded password, is hidden for one escape of three kinds | Hidden, in every nesting of three | Better | Test "a value is found in every nesting" |
| A listed variable whose value holds bytes that are no letters reaches the step, and is hidden | Same | Same | `front`: "letters of one to four bytes, and bytes that are no letter" |
| Whatever follows `Authorization:` is hidden, listed or not, once any variable is listed | Same. The word for its kind stays, such as `Bearer`, and stderr says that it was a header | Same | Test "whatever follows Authorization is hidden" |
| What the `detach` hook writes is cleaned before it is in the log; a variable in `--instruction-ref` goes into the record as it is | Both are cleaned | Better | `front`: "a detach hook writes a credential"; test "a listed value that somebody typed" |
| A credential of which a stopped step had written all but the end is readable | Hidden from 8 characters on | Better | Test "a value that a stopped step had begun to write" |
| A setting in `deploy.json` that does not exist is ignored in silence | Ignored, and named on stderr. It is not refused, because a project that has one today must still release | Better | Test "a setting that nobody reads is named" |
| A listed private key, or one in a listed key file: each whole line of it is hidden. Broken into other lines, in part, or in Base64, it stays readable | Any 16 letters in a row of it are hidden, also in Base64, and each whole line | Better | `front`: "a private key in every layout", with the key listed and with its file listed |
| Every text in a listed JSON document is hidden wherever it stands alone, so a project's name or an account's e-mail is lost from the evidence | All of that is hidden as well, but for an identifier under 8 harmless names, such as `project_id`, and an ordinary word or an open address under 11 others, such as `region` | Better | `front`: "a listed document with odd names, against what v1.3.14 hides of it" |
| Every hidden name or ID reads `[redacted]`, so two services or two deployments with listed IDs look like one | Which variable it was, and where in it: `[redacted] SETTINGS.API_KEY`. It is the same after a restart, elsewhere, and with other secrets | Better | `front`: "a release knows its own version after a restart, elsewhere, and with other secrets" |
| The secret alone is readable if it is a part of the listed value: a line `TOKEN=...` in a settings file, a password in an address, a document with a comma too many, a name | Hidden | Better | `front`: "a secret alone, listed in settings, an address or a damaged document" |
| A listed value that is a name of the protocol, such as `location`, or a commit, breaks the answer: the release crashes, or cannot go back | No listed value changes the form of an answer | Better | `front`: "listed values that are pieces of an answer" |
| Which variable was removed from a step's answer | Same | Same | `check`: "a credential in a refusal" |
| That a `detach` hook did not start the child | Same | Same | `check`: "fleet: a detach hook that starts nothing" |
| That the machine's launcher is outdated | Same | Same | `front`: "what only this version has" |
| Nothing when a version or a journal cannot be had | Which thing GitHub did not give, and why, without its address | Better | the job `candidate-fetch`; test "why a version cannot be had is said" |

## `deploy.json`

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `project`, `environment`, `release`, `environments` | Same | Same | `check`: "named environments", "deploy.json: ..." |
| `machine`, `route`, `runs_in`, `verify_minutes`, `rehearsal_max_age_seconds`, `notify`, `detach`, `step_timeout_seconds`, `step_wait_seconds`, `write_settle_ms`, `write_attempt_limit`, `retry_delay_ms`, `pass_env`, `pass_env_prefixes`, `steps` | Same names, limits and defaults. A number may be written `20`, `20.0` or `2e1`, and up to 9007199254740991 where it has no limit of its own | Same | `check`: "deploy.json: ..."; tests "each number is taken", "a whole number may be written" |

## Steps and hooks

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `read`, `check`, `do`; one JSON object in, one out, also over several lines if a credential is listed; 64 KiB; exits 0, 10, 75 and others | Same, and over several lines in any case | Same | `check`: "two lines", "too much output", and four endings of every step; `front`: "what only this version has" |
| JSON nested as deep as fits in 64 KiB | At most 100 levels; a deeper answer counts as malformed, and stderr says so. A record holds the answer a few levels down and is read to 128 | Poorer, on purpose: every level is a call on the stack, and a limit that is known is safer than one that depends on the machine. Nothing that a provider answers comes near it | Test "what is no line with an object" |
| A check that `verify` names twice: the last one counts, so `failed` and then `ok` goes live | Neither counts. It is no answer: the release ends as crashed with exit 5 and does not roll back, because a contradiction is no measured failure | Different on purpose | `front`: "a check that is named twice counts for nothing" |
| `step_wait_seconds` limits a whole phase | Same. It covers the last look at the plan and at what is live as well, which v1.3.14 does not take right before a write | Same | Test "a writing phase ends when its time is up" |
| A step that does not read its input can hold the command past its time limit | It is inside the time limit like everything else (test "the time limit counts from the start") | Better | `front`: "what only this version has" |
| The variables a step sees | Same, and `do` sees `ESTATE_RELEASE_CALL` instead of `ESTATE_RELEASE_OWNER` and `LC_CTYPE` | Same | `check`: "ship, status and verify", "fleet: ship, then checks after live" |
| Files that the caller had open do not reach a step | Same | Same | `kill`: each step says what it was given |
| `notify`: once for each stop, with `event`, `resume`, `log`, `origin`, `command` | Same | Same | `check`: "notify tells of each stop once" |
| `detach`: starts the child somewhere that lasts | Same | Same | `check`: "fleet: a detach hook" |

## Environment

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `RELEASE_JOURNAL_DIR`, `RELEASE_MACHINE_REF`, `GITHUB_ACTIONS` | Same | Same | `check`: all; "a bad environment is refused"; `trial check --pin v1` |
| `ESTATE_RELEASE_GH_TOKEN`, `GH_TOKEN` for `gh` | Same | Same | `front`: "the action goes on"; the job `candidate-fetch` |
| `ESTATE_RELEASE_TEST_ASSETS`: a folder instead of GitHub, for the launcher's own test | Not needed: the tests have a made-up GitHub inside | Same | test "a pin becomes" |
| `ESTATE_RELEASE_LAUNCHER`, `_CHILD_LOG`, `_CHILD_ACK`: between its own processes | Same | Same | `check`: "fleet: detached ship" |

## Files

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `ID.json`, private, replaced whole, numbered | Same, with a few more optional fields | Same | `check`: compares every final record and its rights |
| `ID.run.log`, `ID.verify.log` | Same | Same | `check`: "fleet: detached ship" |
| `.ID.writing` while a write may run | Hidden files for each call, which nobody has to remove | Better | `kill`: all 65, which leave no hidden file behind |
| `writeSeq` in the record | Same, and `writers-….json` with the order of a route | Better | `front`: "the clock went back"; `kill`: with v1.3.14 second |
| `~/.cache/estate-release/TAG/` with a checked copy | Same place, and it is checked against its hash each time | Same | the job `candidate-fetch`, with a changed copy |

## On a machine

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| Needs Node 24, Bash, `timeout`, `sha256sum`, `git`, `gh` | `gh` for the first run of a version. `git` only for repositories that `pkg/git` cannot read | Better | `front`: "what only this version has", with an empty path; test "what is checked out" |
| Linux | Linux on x86-64 and arm64, macOS on Apple silicon | Better | `trial prove` on each. Linux arm64 and macOS: see [Not shown](DESIGN.md#not-shown) |
| A pin of `v1`, a number or a commit | Same | Same | the job `candidate-fetch`; test "a pin becomes" |
| Python 3, to see what a killed write left running | Not needed | Better | `front`: "what only this version has", with an empty path |

## The GitHub action

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| Its nine inputs | Same | Same | the jobs `action-ship`, `action-continue` |
| Outputs `json`, `exit-code` | Same | Same | `front`: "the action goes on" |
| Restoring a journal has no time limit of its own | It ends after five minutes in all, and says why | Better | Test "taking a journal over ends after five minutes" |
| Restores the newest record of a run: `live` for `verify`, `failed` for `resume` and `rollback` | Any state that the command can start from. It never deletes or replaces a newer record that is already there, and says why it found none | Better | `front`: "the action goes on"; the job `action-continue` |
| Uploads the journal under a name of its own, and tries again | Same, with the order of writers | Same | the jobs `action-ship` and `action-continue` |
| A journal that is missing where one should be: the upload only warns, and the job stays green | The program says so on stderr and exits 5, or with its own code, and the upload fails. A `plan`, or a release refused before it had a journal, uploads nothing and fails nothing | Better | `front`: "the action goes on"; test "an upload is asked for only if" |
| The runner's own `gh` reads the journal with the token | The runner's own `curl` does. The token is not in the list of processes and does not go to another host | Same | `front`: "the action goes on", which reads what `curl` was told |
| Rights: `contents: read`, and `actions: read` to restore | Same | Same | the job `action-continue` |

## For maintainers

| v1.3.14 | 1.4.0 | | Reached by |
|---|---|---|---|
| `node scripts/publish.ts SHA [--wait SECONDS]`, exits 0, 1, 75 | `trial publish SHA [--wait SECONDS]`, the same exits | Same | `front`: "a commit is published with real git" |
| What is published is downloaded for the check into a new folder for each run | Same, so two runs at the same moment do not check each other's files | Same | `front`: "a commit is published with real git" |
| A retry does not move `v1` again after a rollback, but for one case: the answer to the move was lost | Not in that case either, because the move and its receipt are one push (`trial front`, with real git) | Better | `front`: "a commit is published with real git" |
| `candidate=SHA`: the action against a made-up project | On three platforms, with 118 scenarios, 1,392 mixtures and 81 kills, and the action across two jobs. A tag needs such a run first | Better | itself |
| CI for a pull request: two jobs on GitHub with every test, 209 job seconds and 176 s of waiting (median of 15 runs) | No job on GitHub, 0 job seconds. One line on a machine of our own, 78 s from nothing and 35 s after a change, on 4 processors; `proved` on the commit tells the result. If every machine of ours is busy, that wait comes on top. The long proof runs once before a release, and [DESIGN.md](DESIGN.md#where-each-proof-runs) says what a merged commit does not show by itself | Better | `.proved`; test "nothing on GitHub starts by itself" |
| A push to `main` runs the tests again | Nothing runs. A tag needs a candidate run that a person starts | Different on purpose | test "nothing is tagged until a candidate with the same files" |
| `published=REF`, `expected=SHA` | Same inputs. It tries the published file itself, with every scenario, and never a local build (`release --fetch REF`) | Better | itself, once something of this version is published; until then `candidate-fetch` |
