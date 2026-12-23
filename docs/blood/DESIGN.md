# Estate Release in Blood

One small program with no Node, that can say for certain whether the last write is still running, and whose rules are
checked against every order of events rather than a list of remembered accidents.

Status: designed, with the risky parts tried. Nothing here is built into the product yet.

## What it can do that the old one could not

1. **Know that the last `do` has ended.** Every `do` process holds a lock that only its own end releases. A resume
   waits for it instead of guessing from a clock. This closes the double write described in
   [PRODUCT.md](PRODUCT.md#faults-found-in-v135-while-writing-this).
2. **Prove the write rules.** The code that decides the next move is a pure function. A model check drives that same
   function through every order of kills, power cuts, failed saves, lost replies and late requests.
3. **Survive a cut at every disk operation**, tested on a simulated disk, not assumed.
4. **Run on a Mac and on Arm Linux**, and lock properly across containers that share a journal.
5. **Start at once and need nothing installed**: a half-megabyte file instead of Node 24 and a 1.29 MB script.
6. **Test in seconds.** Waits run on simulated time, so CI stops sleeping for two minutes.

## What can be promised

A write has two halves: the provider applies it, and the journal records it. No program can make those one step. A
crash can always land between them. So the promise is about what happens next.

> The release never calls `do` a second time unless a `check`, made after the previous `do` process has ended and the
> settle time has passed, says that nothing was started.

If `check` tells the truth, the provider applies each write once. The order is always:

1. Take the route lock.
2. Take the lock of the last `do`, if its reply was never saved. Busy means it is still running: wait, then exit 75.
3. Ask `check`. Done: adopt it. Pending: wait, then exit 75.
4. "Nothing started": if there was an earlier `do`, wait the settle time, counted from when it was seen to have
   ended, and ask again.
5. Save the intent and flush it to disk. If that save fails in any way, stop: `do` is not called.
6. Start `do` holding a new lock. Save its reply. Ask `check` again before moving on.

### What settles a crash after the write

Strongest first. Each row is used only when the ones above it do not answer.

| Evidence | What it proves | What happens |
|---|---|---|
| The journal holds no intent | `do` was never called | Write |
| The step's result is saved | It was applied | Move on |
| The `do` lock is held | The old process may still write | Wait; exit 75 |
| `check` finds it, by the saved provider ID or the release ID | It was applied | Adopt it, never repeat it |
| `check` says pending | It is under way, or the provider cannot tell | Wait; exit 75 |
| `check` says nothing started, lock free, settle time passed | It was lost | Write again, up to the limit |
| The same, at the limit | Nobody can tell from here | Stop: `upload-write-not-visible`, exit 1 |

**When the evidence is unclear, it does not write.** The route stays taken, and `next` names the command. The way out
is `resume` once the provider can answer, or `rollback`, which has its own check.

### What cannot be promised

- **A `check` that is wrong.** If it says "nothing started" about a write that was, there will be two. A step that
  cannot tell must answer pending. This is the existing contract, and the README will say it first.
- **A request that arrives after the settle time.** The provider received it late and `check` could not see it. A
  provider request key made from the release ID closes this, and the README will ask for one.
- **Work handed to something else.** If `do` asks a remote machine or a container service to act and then dies, the
  lock shows that the process ended, not that the work did. `check` has to answer.
- **A lost journal.** The rules need the record. A GitHub runner that dies before its artifact upload takes the
  journal with it. The log lines remain, but a fresh `ship` gets a new release ID and has only `check` to go on.
- **Issues written by the Node version** have no lock file, so for those it falls back to `check` and settle time.

## Parts

One package for the program, and one tiny package for the C calls.

| Part | Job | Touches the world |
|---|---|---|
| `release.record` | The record and result as types, with the saved names and JSON | No |
| `release.journey` | Where a release is, what may happen next, and what each result means | No |
| `release.write` | The six rules above, as one function from what is known to the next move | No |
| `release.config` | `deploy.json`, its limits and which environment applies | No |
| `release.redact` | Removing credentials from text and streams | No |
| `release.Journal` | Service: read, newest for a route, save | Files |
| `release.Steps` | Service: run one step call and return a typed reply | Processes |
| `release.Checkout` | Service: commit, project, is-this-a-descendant | Runs `git` |
| `release.drive` | Joins them: ask `journey`, do it, save, repeat | Only through services |
| `release.pin` | Find, fetch, check and become the pinned version | Runs `git` and `gh` |
| `release.action` | The GitHub action's restore, naming and outputs | Runs `gh` |
| `hold` | Route lock and `do` lock | Three C calls: `fcntl`, `socket`, `bind` |

- **Wrong states cannot be written.** The Node version has 38 state names and a bag of optional fields. Here a stage
  carries what it needs: `RollingBack` holds its rollback point, `Stopped` holds where and why, `Live` holds the
  versions seen. The 38 names exist only where a record is read or written.
- **Failures are typed.** `Refused`, `Failed`, `Temporary`, `Crashed` and `Held` are cases, and exit codes come from
  one exhaustive `match`.
- **A held lock is a linear value**, so forgetting to release one does not compile. The compiler caught exactly that
  mistake twice while the experiment was being written.
- **Time is a service.** Settle, backoff, deadlines and `--wait` use `std.sys.Clock` and `pkg/schedule`.
- **Git is asked, not reimplemented.** `pkg/git` cannot read every repository format yet, and naming the wrong
  commit would be worse than starting a process.

## Reaching people

| Platform | Built as | Tried |
|---|---|---|
| Linux x86-64 | Static, any processor (`BLOOD_CPU=generic`) | Ran on Ubuntu |
| Linux arm64 | Static, `BLOOD_CPU=generic` | Ran on Debian and Alpine |
| macOS arm64 | macOS 15 or later | Ran on macOS 27 |
| macOS Intel | Not offered | Blood 0.0.20 fails to link it, even for "hello" |

Static means no C library to match: one Linux file runs on any distribution. macOS is new; the Node version is Linux
only.

### Each numbered release carries

- `release-linux-x64`, `release-linux-arm64`, `release-darwin-arm64`: the program.
- `release.mjs`: a bridge of about 40 lines with all three programs packed inside it.
- `SHA256SUMS`: the single line for `release.mjs`. Installed launchers compare the whole file, so it must stay so.

Every file except `SHA256SUMS` has signed build provenance. Each program is built and tested on its own kind of runner,
then one job signs and publishes.

### Three ways in

1. **A launcher that is already installed.** Nothing changes. It downloads `release.mjs`, checks its sum and
   provenance, and runs it with Node 24 as today. The bridge unpacks the program for this machine, checks it, keeps it
   in the same cache, and is replaced by it: same process, same arguments, no Node left running.
2. **The new launcher is the program itself.** `release` reads the pin, and if it is another version, finds it, checks
   it with `gh attestation verify`, keeps it and becomes it. This replaces 195 lines of shell. A pin older than 1.4.0
   has only `release.mjs`, so for that it still uses Node.
3. **The GitHub action.** Its checkout already says which version it is. A few lines of shell download that program
   with `gh release download`, check it with `gh attestation verify`, and run it with its token removed. Workflows no
   longer need `setup-node` for this.

## What stays outside Blood, and what forces it

| Piece | Why |
|---|---|
| `action.yml` and its few lines of shell | GitHub only runs composite actions this way, and something must fetch the first program |
| `actions/upload-artifact` | GitHub gives the upload token to JavaScript actions only |
| `release.mjs`, the bridge | Installed launchers run exactly that file with Node. It goes when no pin needs it |
| `gh` for provenance and GitHub calls | It is GitHub's own verifier with the user's own sign-in. A copy would have to track Sigstore's changing trust roots |
| The projects' steps | They belong to the projects |

## What a pinned project has to do

**Nothing.** `deploy.json`, the step protocol, commands, exit codes, result fields, reasons and saved records stay. The
version is 1.4.0, not 2.0.0, because both versions accept each other's records only within major version 1.

Four things behave differently on purpose:

| Change | Why |
|---|---|
| `resume` straight after a kill can exit 75 with `upload-still-running` | It used to risk a second write |
| Settle time counts from when the last `do` was seen to end, not from when it began | A long `do` used up the whole wait |
| The journal folder gains hidden lock files | They are what makes the wait certain |
| A saved write gains an optional `ended` time | So a tidy end does not depend on the lock. Node ignores it |

## Going back

- **One project:** set `machine` to `v1.3.5` (for the action, `uses: ...@v1.3.5`).
- **Everybody:** the owner moves `v1` back to its recorded commit.
- **Part-way through a release:** stop the command, wait until `release status ID` no longer reports a `do` running, then
  `RELEASE_MACHINE_REF=v1.3.5 release resume ID`. The Node version cannot see the `do` lock, so that wait matters.
- **Both at once on one journal** exclude each other: on Linux the new program also takes the Node version's lock.

The same moves work forwards. A test will stop a release at every saved point with one version and finish it with the
other, in both directions.

## Proof

| Promise | How |
|---|---|
| P1 | Model check over `release.write` itself, plus a planted mistake for each rule |
| P1, D1 | Simulated disk cut before and after every operation, with full disks and failed flushes |
| P2 to P5 | Model check over `release.journey` with a second release competing for the route |
| P6, B9 | Properties: no listed value survives in any form, split at any byte |
| D2 | Real records in every state, byte for byte, and hand-made ones from older versions |
| Commands, B1 to B14 | The same scripted runs through v1.3.5 and the new program, comparing results, records and step calls |
| Processes and locks | A few real kills on Linux and macOS; everything else on simulated time |

A model pass covers the function it drives. The real kills are there to show that the processes behave as modelled.

## What the experiments showed

Everything is in [experiments](experiments). It is evidence, and goes when the product replaces it.

| Question | Answer |
|---|---|
| Do the write rules hold for every order of events? | Yes: all 128 states and 302 moves, with two crashes and two writes allowed |
| Would the check notice a mistake? | Yes: five planted, five caught. "Settle time only", today's rule, fails: a second `do` starts while the first is alive |
| Does that really happen in v1.3.5? | Yes: killed mid-`do` and resumed, it wrote twice |
| Can a lock follow the step process? | Yes, on Linux x86-64, Linux arm64 and macOS: refused while the orphan lived, went ahead when it ended |
| Can it exclude the Node version? | Yes, on Linux |
| Is a save safe under power loss? | Yes: 5 cut points, 176 simulated power losses, always the old record or the new |
| Can it read today's records? | Yes: real records in 24 states, written back byte for byte. A planted slip was caught |
| Can Node resume a record with new fields? | Yes. It ignores and drops them |
| Do installed launchers work unchanged? | Yes: the real `launcher/release` started a Blood program through the bridge |

To run them again, with Blood 0.0.20:

```sh
cd docs/blood/experiments/proof && blood test --show-output
cd ../hold && blood build hold.main --release -o /tmp/hold && bash hold.sh /tmp/hold
cd .. && python3 orphan.py '["node", "/path/to/v1.3.5/release.mjs"]'
```

**Not shown yet:** a kill between the provider's answer and the save in the real product; the action on GitHub; a
`detach` hook that keeps the locks; the full program's own size and speed.

The simulated disk treats a new folder as safe at once, so it cannot test the loss of the journal folder itself. The
program will flush the parent folder anyway, because POSIX does not promise it.

## Expected figures

Measured on small stand-in programs, so these are aims, not results. Today's figures are in
[PRODUCT.md](PRODUCT.md#figures-today).

| | Today | Stand-in | Aim |
|---|---|---|---|
| Start-up | 95 ms | 0.5 ms alone, 59 ms through the bridge | under 5 ms alone |
| Memory | 67 to 84 MB | 14 MB | under 20 MB |
| Program | 1.29 MB and Node | 0.42 to 0.49 MB | under 2 MB |
| Bridge with three programs | | 0.90 MB | under 5 MB |
| CI per pull request | 209 job-seconds | | one job, about 60 s |

**CI** becomes one job: secret scan, `blood check`, `blood lint`, `blood test`, a release build, then the action itself
against the test project. The Node, pnpm, duplicate-code and separate self-test jobs go. Builds for the other platforms
run only when a version is published.

## Dropped

- The separate shell launcher, `restore-record.sh`, `record-name.sh` and their tests: the program does this.
- `pnpm`, TypeScript, Effect, XState, esbuild and oxlint.
- The `"launcher": "outdated"` warning for the new launcher. It stays for old ones that come through the bridge.
- No command to declare by hand that a write did or did not happen. `rollback` is the way out, and a wrong answer typed
  under pressure is how a double write happens.
