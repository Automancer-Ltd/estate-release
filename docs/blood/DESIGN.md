# Estate Release in Blood

One small program with no Node. It keeps watch over a write even after the release that started it has been killed, and
its rules are checked against every order of events, not a list of remembered accidents.

Status: designed, with the risky parts tried. Nothing here is built into the product yet.

## What it can do that the old one could not

1. **Keep watch over a `do` after the release dies.** A keeper process holds the call's lock, enforces its time limit,
   saves its reply and clears up what a failed step left running. A killed release loses nothing the step said, and
   the double write described in [PRODUCT.md](PRODUCT.md#faults-found-in-v135-while-writing-this) is closed.
2. **Prove the write rules.** The code that decides the next move is a pure function. A model check drives that same
   function through every order of kills, power cuts, failed saves, lost replies and late requests.
3. **Survive a cut at every disk operation**, tested on a simulated disk, not assumed.
4. **Run on a Mac and on Arm Linux**, and lock the route across containers that share a journal.
5. **Start at once and need nothing installed**: a half-megabyte file instead of Node 24 and a 1.29 MB script.
6. **Test in seconds.** Waits run on simulated time, so CI stops sleeping for two minutes.

## What can be promised

A write has two halves: the provider applies it, and the journal records it. No program can make those one step. A
crash can always land between them. So the promise is about what happens next.

> The release calls `do` only when a `check`, made after every earlier `do` on the route is **clear**, says that nothing
> was started.

If `check` tells the truth, each write is applied once and no older write lands on top of a newer one. What "clear"
means depends on what this machine can know:

| What is known of the earlier `do` | When it is clear |
|---|---|
| **Ended**: its keeper saved how it ended, or it is proved never to have started | The settle time after it ended. At once, if its own step was confirmed by `check` |
| **Running**: its lock is held, or something it started is still there | Not yet. Past its time limit, the release ends it |
| **Unknown**: anything else | Its full time limit, then the settle time |

"Ended" is proof that nothing the step started is left, if the step failed. If the step answered with exit 0, its
helpers are left alone and its answer is believed.

### Exceptions, by name

"Unknown" is weaker: the time limit is a good guess, not a proof. It applies when:

- the record came from **another machine** or a GitHub artifact, or this machine has restarted since;
- the journal folder was **copied or moved**, or the lock file is missing;
- the call was made by the **Node version**, which keeps no lock and gives its orphans no limit;
- the **keeper itself was killed**. What it started is looked for by its lock and its mark, and while any of it is
  found the call is Running. Finding nothing is not proof: a worker can drop both, and macOS does not show the marks
  of Apple's own programs.

No rule here helps with:

- **A `check` that is wrong.** If it says "nothing started" about a write that was, there will be two. A step that
  cannot tell must answer pending. This is the existing contract, and the README says it first.
- **A request that arrives after the settle time.** A provider request key made from the release ID closes this.
- **Work handed to something else**, such as a remote machine or a system service. The keeper sees processes, not that.
- **A lost journal.** A GitHub runner that dies before its artifact upload takes the journal with it. The log lines
  remain, but a fresh `ship` gets a new release ID and has only `check` to go on.

### The order of a write

1. Take the route lock. If an earlier call is still running, wait for it.
2. Wait until every other step's last `do` on this route is clear: this release's and any earlier one's.
3. Ask `check`. Done: adopt it. Pending: wait and ask again.
4. "Nothing started": wait until this step's own last `do` is clear, and ask again if the answer is older than that.
5. At the write limit, stop: `STEP-write-not-visible`.
6. Make the lock file, then save the intent, with where it runs and its time limit. If a save fails in any way, stop.
7. Start the keeper. It takes the lock, refuses if a later release has closed the call, and only then starts `do`.
8. Take the keeper's reply into the record and ask `check` again.

Step 2 is what keeps a killed upload from landing after a rollback. It covers `rollback`, `verify` rolling back, and a
new `ship`. `supersede` writes nothing, but it frees the route, so it refuses while a call is not clear.

Every wait has an end. Within a command it is the step's wait limit: then exit 75 with `STEP-still-running` or
`STEP-readback-pending`, and `resume` as `next`. Across commands it is the call's own time limit, 600 seconds at most:
the keeper ends the step then, and if the keeper is gone the next release does. If something cannot be ended, the call
becomes Unknown and clears by time. No lock can hold a route for good.

### Which process holds what

| Lock | Held by | Never reaches |
|---|---|---|
| Route, a file in the journal | The release | Any child: it closes on exec |
| Route, the Node version's address (Linux) | The release, and the keeper of a running `do`, so Node also waits for an orphan | The step |
| Call, a file for each `do` | The keeper, and the step in case the keeper is killed | Everything else: the release never holds it while starting a child |

The keeper opens the call lock itself and starts one child, the step. The release hands it over by name, not as an open
file, so a notify hook, `git`, a `check` or a detached verifier has nothing to inherit. A test lists the open files of
every kind of child.

## Parts

One package for the program, and one small package for the C calls.

| Part | Job | Touches the world |
|---|---|---|
| `release.record` | The record and result as types, with the saved names and JSON | No |
| `release.journey` | Where a release is, what may happen next, and what each result means | No |
| `release.write` | The rules above, as one function from what is known to the next move | No |
| `release.config` | `deploy.json`, its limits and which environment applies | No |
| `release.redact` | Removing credentials from text and streams | No |
| `release.Journal` | Service: read, newest for a route, save | Files |
| `release.Steps` | Service: run one step call and return a typed reply | Processes |
| `release.call` | The keeper, its saved reply, and what a later release can know | Files, processes |
| `release.Checkout` | Service: commit, project, is-this-a-descendant | Files, through `pkg/git` |
| `release.drive` | Joins them: ask `journey`, do it, save, repeat | Only through services |
| `release.pin` | Find, fetch, check and become the pinned version | Network, through `pkg/http`; runs `gh` once |
| `release.action` | The GitHub action's restore, naming and outputs | Network, through `pkg/http` |
| `keep` | The few C calls std does not wrap, and what the system says about processes | `prctl`, `socket`, `bind`, `kill`; `/proc`, or `ps` and `lsof` on macOS |

- **Wrong states cannot be written.** The Node version has 38 state names and a bag of optional fields. Here a stage
  carries what it needs: `RollingBack` holds its rollback point, `Stopped` holds where and why, `Live` holds the
  versions seen. The 38 names exist only where a record is read or written.
- **Failures are typed.** `Refused`, `Failed`, `Temporary`, `Crashed` and `Held` are cases, and exit codes come from
  one exhaustive `match`.
- **A held lock is a linear value**, so forgetting to release one does not compile. The compiler caught exactly that
  mistake twice while the experiment was being written.
- **Time is a service.** Settle, backoff, deadlines and `--wait` use `std.sys.Clock` and `pkg/schedule`.
- **Git is read by `pkg/git`.** `git` itself is asked only for what that package says it cannot read: reftable
  repositories, and history whose packs have only a multi-pack index. It never reads the index, so split indexes do
  not matter.

## Reaching people

| Platform | Built as | Tried |
|---|---|---|
| Linux x86-64 | Static, any processor (`BLOOD_CPU=generic`) | Ran on Ubuntu |
| Linux arm64 | Static, `BLOOD_CPU=generic` | Ran on Debian and Alpine |
| macOS arm64 | macOS 15 or later | Ran on macOS 27 |
| macOS Intel | Refused by name: `unsupported-platform` | Blood 0.0.20 fails to link it, even for "hello" |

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
   it with `gh attestation verify`, keeps it and becomes it. This replaces 195 lines of shell. Finding and downloading
   use Blood's own HTTP and TLS. A pin older than 1.4.0 has only `release.mjs`, so for that it still uses Node.
3. **The GitHub action.** Its checkout already says which version it is. A few lines of shell download that program
   with `gh release download`, check it with `gh attestation verify`, and run it with its token removed. Workflows no
   longer need `setup-node` for this.

## What stays outside Blood, and what forces it

| Piece | Why |
|---|---|
| `action.yml` and its few lines of shell | GitHub only runs composite actions this way, and something must fetch the first program |
| `actions/upload-artifact` | GitHub gives the upload token to JavaScript actions only |
| `release.mjs`, the bridge | Installed launchers run exactly that file with Node |
| `gh attestation verify`, and nothing else from `gh` | It is GitHub's own verifier with live trust roots, and something outside the program has to check the first one |
| The projects' steps | They belong to the projects |

**When the bridge goes.** `release.mjs` and the Node version's route lock are deleted together, in 2.0.0, once both are
true: no project pins a version before 1.4.0, and no machine still has the shell launcher. The program helps to find
out: a result that came through an old launcher says `"launcher": "outdated"`.

## What a pinned project has to do

**Nothing.** `deploy.json`, the step protocol, commands, exit codes, result fields, reasons and saved records stay. The
version is 1.4.0, not 2.0.0, because both versions accept each other's records only within major version 1.

These behave differently on purpose:

| Change | Why |
|---|---|
| A `resume` after a kill waits for the orphaned `do`, and can exit 75 with `STEP-still-running` | It used to risk a second write |
| `rollback` and a new `ship` wait until the last unconfirmed `do` is clear | It could land after them |
| Settle time counts from when the `do` ended, not from when it began | A long `do` used up the whole wait |
| After a killed keeper, a restored journal or a Node call, writing again waits out the full time limit | Nobody can say that the old call has ended |
| When a `do` fails or runs out of time, everything it started is ended, not only its process group | A left-over worker could still write |
| `do` sees one more variable, `ESTATE_RELEASE_CALL` | It marks what the call started |
| The journal folder gains hidden files, and a saved write gains `on`, `until` and `ended` | Node ignores them |

## Going back

- **One project:** set `machine` to `v1.3.5` (for the action, `uses: ...@v1.3.5`).
- **Everybody:** the owner moves `v1` back to its recorded commit.
- **Part-way through a release:** stop the command, then `RELEASE_MACHINE_REF=v1.3.5 release resume ID`. If a `do` is
  still running, the Node version answers `release-journal-busy` until it ends, because the keeper holds its lock too.
- **The exception:** if the keeper was killed as well, Node cannot see the orphan. Wait out the step's time limit first.

The same moves work forwards. A test will stop a release at every saved point with one version and finish it with the
other, in both directions.

## Proof

| Promise | How |
|---|---|
| P1 | Model check over `release.write` itself: several steps, a second release and the Node version on one route, with a planted mistake for each rule |
| Every release can finish | The same model: from every reachable state, a finish or a named stop can be reached, and is reached if nobody keeps killing it |
| P1, D1 | Simulated disk cut before and after every operation, with full disks and failed flushes |
| P2 to P5 | Model check over `release.journey` |
| P6, B9 | Properties: no listed value survives in any form, split at any byte |
| D2 | Real records in every state, byte for byte, and hand-made ones from older versions |
| Commands, B1 to B14 | The same scripted runs through v1.3.5 and the new program, comparing results, records and step calls |
| Processes and locks | Real kills of the release, the keeper and the step, on Linux and macOS; everything else on simulated time |

A model pass covers the function it drives. The real kills are there to show that the processes behave as modelled.

## What the experiments showed

Everything is in [experiments](experiments). It is evidence, and goes when the product replaces it.

| Question | Answer |
|---|---|
| Do the write rules hold for every order of events? | Yes: all 128 states and 302 moves, with two crashes and two writes allowed |
| Would the check notice a mistake? | Yes: five planted, five caught. "Settle time only", today's rule, fails: a second `do` starts while the first is alive |
| Does that really happen in v1.3.5? | Yes: killed mid-`do` and resumed, it wrote twice |
| Does a lock on the step prove that a write has ended? | **No.** A worker that closes its files escapes it, and a helper that keeps them holds it for ever |
| Does a keeper? | Yes, in 16 checks on Linux and macOS: release, step and keeper killed in turn, workers with closed files, helpers, a hung step, a late keeper, a copied journal, a missing lock |
| Can it exclude the Node version? | Yes, on Linux |
| Is a save safe under power loss? | Yes: 5 cut points, 176 simulated power losses, always the old record or the new |
| Can it read today's records? | Yes: real records in 24 states, written back byte for byte. A planted slip was caught |
| Can Node resume a record with new fields? | Yes. It ignores and drops them |
| Can Blood's HTTP and TLS do the GitHub work? | Yes: tags, a release download through its redirect, artifact list and zip. The download matched its published digest |
| Do installed launchers work unchanged? | Yes: the real `launcher/release` started a Blood program through the bridge |

To run them again, with Blood 0.0.20:

```sh
cd docs/blood/experiments/proof && blood test --show-output
cd ../hold && blood build hold.main --release -o /tmp/hold && bash hold.sh /tmp/hold
cd .. && python3 orphan.py '["node", "/path/to/v1.3.5/release.mjs"]'
```

**Not shown yet:** the model with several steps and its progress; the action on GitHub; the full program's own size and
speed.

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
against the test project. The Node, pnpm and duplicate-code jobs go.

On **manual dispatch**, and never on a pull request:

- `candidate=SHA` builds that commit on Linux x86-64, Linux arm64 and macOS arm64, and drives each program through the
  scenarios and the real kills. A broken Mac or Arm build is found before a tag.
- `published=REF` runs a published pin through the launcher, compares digests and proves that a changed copy is replaced.

## Dropped

- The separate shell launcher, `restore-record.sh`, `record-name.sh` and their tests: the program does this.
- `pnpm`, TypeScript, Effect, XState, esbuild and oxlint.
- The `"launcher": "outdated"` warning for the new launcher. It stays for old ones that come through the bridge.
- No command to declare by hand that a write did or did not happen. `rollback` is the way out, and a wrong answer typed
  under pressure is how a double write happens.
