# Estate Release in Blood

One small program with no Node. It keeps watch over a write even after the release that started it has been killed, and
its rules are checked against every order of events, not a list of remembered accidents.

Status: built, as version 1.4.0, and not yet published. The Node version is gone from this branch.

## What it can do that the old one could not

1. **Keep watch over a `do` after the release dies.** A keeper process holds the call's lock, enforces its time limit,
   saves its reply and clears up what a failed step left running. A killed release loses nothing the step said, and
   the double write described in [PRODUCT.md](PRODUCT.md#faults-found-in-v135-while-writing-this) is closed.
2. **Prove the write rules.** The code that decides the next move is a pure function. A model check drives that same
   function through every order of kills, power cuts, failed saves, lost replies and late requests.
3. **Survive a cut at every disk operation**, tested on a simulated disk, not assumed.
4. **Run on a Mac and on Arm Linux**, and lock the route across containers that share a journal.
5. **Start at once and need nothing installed**: one file instead of Node 24 and a script. `status` answers in
   about 1 ms instead of 85.
6. **Test in seconds.** Waits run on simulated time, so CI no longer sleeps for two minutes.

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
| **Running**: its lock is held, by whoever and seen from any container, or something it started is still there, whichever version started it | Not yet. Past its time limit, the release ends it |
| **Unknown**: anything else | The settle time after its time limit, or after a release first looked at it, whichever is later |

"Ended" is proof that nothing the step started is left, if the step failed. If the step answered with exit 0, its
helpers are left alone and its answer is believed.

**Not knowing is not an end.** Only a missing file means that nothing was written about a call. A word or a marker that is
there and cannot be read stops the command, and names the file. A search for processes that fails counts as Unknown, and
is never saved as an end. After a step that failed, its keeper vouches for the end only if it had taken over the orphans,
and then found and ended all of them.

### Exceptions, by name

"Unknown" is weaker: the time limit is a good guess, not a proof. It applies when:

- the record came from **another machine** or a GitHub artifact, or this machine has restarted since;
- the journal folder was **copied or moved**, or the lock file is missing;
- the call was made by the **Node version**, unless v1.3.8 left word of it: see below;
- on **macOS, a step was killed or ran out of time**. Only Linux hands a step's orphans to its keeper, so only there can
  the keeper say that nothing is left;
- the **system would not say** which processes there are;
- the **keeper itself was killed**. What it started is looked for by its lock and its mark, and while any of it is
  found the call is Running. Finding nothing is not proof: a worker can drop both, and macOS does not show the marks
  of Apple's own programs.

v1.3.8 keeps a file, `.ID.writing`, until nothing of its `do` is left, and only its supervisor or a person may remove it.
While it is there the call is Running. After the time limit the command refuses with `previous-write-not-cleared`, as
v1.3.8 does, and names the file. If the file says that the step answered, only a helper is left, and that is no write.

A process of another user cannot be looked into, so it is not seen.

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
7. Start the keeper. It takes the lock and starts `do`, unless a later release has closed the call or its time limit has
   passed. The limit counts from the saved intent, so a machine that stalls here cannot run a step nobody expects.
8. Take the keeper's reply into the record and ask `check` again.

Step 2 is what keeps a killed upload from landing after a rollback. It covers `rollback`, `verify` rolling back, and a
new `ship`. `supersede` writes nothing, but it frees the route, so it refuses while a call is not clear.

**A refusal saves nothing.** Whatever can refuse is asked before the first save of a command (`Site.may_go_on`, and
`Site.may_go_back` for somebody else's version), so
the journal is the same before and after, byte for byte, and the refused release stands in nobody's way. `Site.drive`,
which saves every move, cannot refuse: its type has no refusal. What turns up only on the way, such as a time limit that
passes meanwhile, is a stop. It is saved with its reason, and the next command reads it. Two notes may stay after a
refusal, both about an earlier call and true whatever is asked next: when it was first looked at, and that it is
closed or gone. Every test in `world_tests` that hears a refusal compares the journal.

Every wait has an end. Within a command it is the step's wait limit: then exit 75 with `STEP-still-running` or
`STEP-readback-pending`, and `resume` as `next`. Across commands it is the call's own time limit, 600 seconds at most:
the keeper ends the step then. If the keeper is gone or hangs, the release that is waiting does, or the next one. What
cannot be ended still counts as running, so nothing is written beside it, and every command says `STEP-still-running`.

### Permission to write

**A record never gives permission. It only says where a release stopped.** A name such as `uploading` proves nothing: the
program may have died before it wrote, and the plan or the live version may have changed since. So permission is a value in
memory, made in this command, and the namespace `release.permit` is the only code that can make one:

| Value | Made from | What the compiler refuses |
|---|---|---|
| `Route` (linear) | The route's lock | Forgetting to give it back |
| `Checked`, `Seen` | A plan read now that equals the rehearsed one in every part and needs no approval; then the live version read now | Making one from a record |
| `Proposal` | The route and `Seen` | Saving an intent before the approval is read again |
| `Permit` | A proposal and a `Checked` that is newer, or a record that has already written | A write with no plan, way back or route |
| `Intent` (linear) | A permit, once the record with this call is on the disk | Calling `do` without one, or twice with one |

A `read` or a `check` cannot become a write: `Steps.ask` takes a `Question`, which has only those two values.

- **Before the first write** every restart begins with the plan again, whatever the state is called. First every earlier
  `do` on the route must be clear, then the plan is compared, then the live version becomes the rollback point, and then
  the intent is saved together with that point.
- **The approval is the last thing that is read.** The plan carries it, so right before the first intent the plan is read
  once more, whatever was read before. What is left between its answer and the write is the saving of the intent and the
  start of the keeper: a few milliseconds of this program's own work, and no step of the project. An approval that is
  withdrawn in that moment, or while the plan step is still answering, is missed.
- **What was seen live lasts a minute**, counted from when that reading began. If it is older when the write is due, it is
  read again first, and then the plan. Each is read at most once more for a write, so a project whose steps are slow can
  still release.
- **After the first intent is saved** the old plan and the old rollback point stay, even if a new plan would need approval.
  From then on a write may have begun. If the program died in between, none has, but nobody can know that. Half a
  deployment is finished, or taken back to where it began.
- **Only what this release did is undone.** For each service `whose` (`release/whose.blood`) compares four things: what was
  live before, what this release deployed, what is live now, and what is not known. What it deployed is known only from the
  answer of its own upload. Without such an answer a new deployment of its commit counts as its own, and stderr says that this is a
  conclusion. Every permission to go back and every word about the end is read off that one function. A test walks through
  all its combinations and holds them against a table that is written by hand.
- **A rollback looks first.** Whatever it finds live it would replace, and the journal does not know who else deploys. A
  service may run the very deployment of the rollback point, or what this release deployed; anything else is somebody's, also
  another deployment of the old commit, and the command stops and says what is live. Unless something of this release is still live
  after an upload that nobody confirmed, the release is only held, and holds nobody up. If it cannot be read, it stops as
  well. `--take-away DEPLOYMENT` lets a person replace a version by its name. Whether anything has to be taken back is for the
  step's `check` to say: this look never overrules a `done:false`.
- **What the tool says about the world comes from asking the provider after the act.** The step says that it is done, and then
  `read_live` has to show it, by commit and by deployment (`Record.taken_back`, `Site.see_it_back`). Where two deployments
  read the same, or a third one of the same commit is live, stderr says what nobody can know. Until late in the making of this
  version the look before the write compared only the commit and could answer for the step. So a release that changed only
  settings was "rolled back" without a write, while the version that had failed stayed live. v1.3.13 to v1.3.15 do this right. The
  comparison missed it because every scenario and every kill made a new commit for each release; three scenarios and 16 kills
  now release the same commit again, and every kill compares the end with what the provider serves.
- **Neither the scenarios nor the kills saw five more faults of that kind,** because each had one service, nobody else who
  deployed in the middle, and an upload that was confirmed or never landed. `trial beside` plays what they lacked, in every
  mixture: six sets of services, somebody else deploying the commit from before, ours or a third one at five moments, uploads
  that are confirmed, named or silent, and providers that point back, deploy again or say done too early. Each answer is held against what
  v1.3.15 says and what the made-up provider then serves. In 86 of the 1,392, what v1.3.15 says or does is contradicted by the provider, and here in
  none. Every difference has a written reason (`contract/beside-why.json`).
- **There is always a way on.** A service that this release brought in and that is still live after the rollback is
  `rollbackFailed`, which blocks the route. `next` names two ways out, and a test walks both: mend it and `resume`, or ship a
  mended commit over it and `supersede`. The second one needs nothing removed.
- **What writes is what was rehearsed.** The digest of the step files is taken once more right before each intent, and the
  keeper looks at its own program again before it starts it. A forward write is refused if anything differs from when the
  command began, and `resume` tries the new file with `check` before anything is written, also after the first write. The way back is not refused: a person may be mending it while a bad version is live. If its file changed since the
  `check`, it is checked once more and then taken; if it is missing for a moment it is looked for again, for 10 seconds. That holds by hand and after a failed verification alike, because leaving the bad
  version live is worse than going back by a way that was not rehearsed.
- **A rehearsal counts only where it was made.** The record keeps a digest of the running system, the checkout's path, the
  configured step paths and what is in those files. If anything differs, or an earlier version dropped it, the release
  rehearses again. So it does if a step's file cannot be read, and then stderr names the file. The release goes on, because
  a program may be allowed to run and not to be read. It does not look into what a step calls in turn, so the age limit is still needed.
- **The keeper takes nobody's word.** It is another process, so it reads the record itself, and runs the step only if this
  very intent is there, with the same number and time limit.
- **A record that cannot be true** is refused before any step runs, with what is missing and what to do. No version can save
  such a record: the state machines of v0.1.0 to v1.3.14 were walked through every event, and all 946 kinds of record that
  they can leave are taken up.

### Who wrote last

Only the last writer of a route may go on writing, go back, or be verified into a rollback. No clock decides that: two
releases can begin in one millisecond, and a clock can go backwards.

- `writers-….json` in the journal lists the releases of a route in the order they began to write. A release puts itself at
  the end, under the route's lock, before its first writing phase. The name is a digest of the route, and the file holds the
  route itself, so that a clash would be seen. A release whose record has gone is left out when the next one is added.
- Each also gets the next `writeSeq`, by which v1.3.9 and later go.
- **A writer that the file does not know** wrote with an earlier version. It counts as the last only if its record says so
  too, by a higher number, or by a later time if there is none. One that a restore brought in is marked, and does not count.
  A lower number does not prove that it is older: v1.3.9 looks for the last writer by the clock and counts on from that one.
- **If that does not settle it**, the answer is `release-order-unknown`. Nothing goes back by itself. A new release settles
  it, and a person may name the release to roll back: then only what is live decides, whatever the numbers say.
- If the clock went back between two releases of versions before v1.3.9, their records are wrong and nothing shows it.

**Lock files are named without the folder**, so two containers that mount one journal in different places take the same
lock. Node's own address holds the path, as Node computes it.

### Which process holds what

| Lock | Held by | Never reaches |
|---|---|---|
| Route, a file in the journal | The release | Any child: it closes on exec |
| Route, the Node version's address (Linux) | The release, and the keeper of a running `do`, so Node also waits for an orphan | The step |
| Call, a file for each `do` | The keeper, and the step in case the keeper is killed | Everything else: the release never holds it while starting a child |

The keeper opens the call lock itself and starts one child, the step. The release hands it over by name, not as an open
file, so a notify hook, `git`, a `check` or a detached verifier has nothing to inherit. Nor do they get files that the
caller of `release` had open, as a workflow runner does: the program keeps those back when it starts, as Node did. The
trials always leave two such files open, and every step says which files it was given.

## Parts

| Part | Job | Touches the world |
|---|---|---|
| `release/write` | The rules above: one function from what is known to the next move | No |
| `release/watch` | What may be concluded about an earlier call, and whether a keeper may start its step | No |
| `release/journey` | Where a release may go from where it is | No |
| `release/permit` | Where a saved release really is, and permission to write | Saves the intent |
| `release/whose` | Whose the live version is, for each service, and what is left of a release after its rollback | No |
| `release/record`, `moment` | The record as types, with the saved names and JSON | No |
| `release/protocol` | What a step reads, and what its answer means | No |
| `release/config`, `command` | `deploy.json`, the command line and the result line | No |
| `release/redact`, `relaid`, `key`, `inside` | Removing credentials from text and streams, however they were encoded, rounded or laid out; private keys; and what is secret inside a listed value | No |
| `release/said` | What a step answered, once it is safe to keep. The only way in | No |
| `release/drive` | Runs each phase, saves, and goes on until the goal or a stop | Through services |
| `release/session` | One command: who may touch the route, who is told, what goes on afterwards | Through services |
| `release/journal`, `past`, `order` | The folder of records and its locks; what is kept in mind of old releases; who wrote last | Files |
| `release/steps`, `call` | Runs a step; keeps watch over a `do`. Services `Steps` and `Keeper` | Processes, files |
| `release/checkout` | Commit, project, is-this-a-descendant. Service `Checkout` | Files, through `pkg/git` |
| `release/pin`, `github`, `action` | The launcher and the action. Service `Provenance` | Network, through `pkg/http`; `gh` once |
| `keep` | The C calls, and what the system says about processes. Service `Keep` | `prctl`, `socket`, `bind`, `kill`, `execve`; `/proc`, or `ps` and `lsof` |
| `trial` | The program that tries a built release from outside. Never shipped | Processes |

- **The old names are only names.** The Node version has 38 state names. A record keeps them, and `place_of` turns a record
  into one of seven places, each with the evidence that it must have. A command is one of the eight documented forms, and
  what is known of a call is one of three cases.
- **Each phase has its own outcomes.** Only a verification can measure a failure or hold.
- **What a step says has one way in.** `said.hear` reads the answer as JSON, then cleans every text, name and number for itself,
  and makes a `Said`. Replies, records, results and hooks take only a `Said`, so none of them can hold an answer that was not
  cleaned. Where nothing is hidden, not a byte changes.
- **No listed value can turn an answer into none.** The form of an answer is never cleaned. The names of the protocol, its
  few words, a full commit and the time in `activatedAt` stay as they are, because an answer after a real write must not be
  lost. Names that become the same are numbered.
- **A phase has one end.** Whatever is read inside a writing phase gets what is left of its time (`Site.read`, `by`), and so does
  each download of a journal in the action. A limit of its own for each call would let many calls take many times as long.
- **What is kept in mind of old calls is when and where they were made** (`Made`), and not what they were answered.
- **What answers are compared by stays comparable.** A service's name or a deployment is hidden only if it was listed itself or
  looks random, and then it says which secret it was, by the variable and the place in it. No digest
  of the secret is kept, since a short one could be guessed from it. Two services never become one, and one never becomes another
  because a third one stands beside it.
- **What was said last arrives.** A keeper often ends in the moment in which it passes on its step's last words, so the release
  reads what is left after that.
- **No list of spellings.** `redact` reads a text as its next reader would, through JSON's escapes, percent codes, forms
  and Base64, up to three deep. Each byte remembers where it came from, so whatever spelled a credential is covered.
  Deeper nesting is not read.
- **A credential is also found by what it means as JSON** (`relaid`): digits as a number that was rounded or written with
  an exponent, and a key file as an object with other spaces, order and escapes. Output that may still become a listed key
  file is held back from the line on which it begins.
- **A private key has no lines** (`key`), only letters: any 16 of them in a row are hidden, over whatever breaks the text
  has. A line of stderr waits for the next one only if it ends like something that may go on: four letters of a listed key,
  Base64 that so far is the beginning of a value, or the first lines of a listed value with several.
- **What is secret inside a listed value counts for itself** (`inside`): the texts of a document, the values of settings, a
  password in an address, and whatever looks random in any of them. A name proves only that a text is harmless, never that
  it is secret: 8 names for an identifier, and 11 for a word, which has to look like one. `trial front` prints every text of a
  document with odd names and compares what is left with what v1.3.14 left (`contract/odd-names-v1.3.14.json`, written by
  `trial odd`). The [README](../../README.md#what-is-hidden-and-what-is-not) says what
  is not found.
- **Phases come in six kinds, by the evidence that they need and leave.** `drive` has one function for each kind. A phase of
  the rehearsal cannot reach the route, and one that writes cannot be entered without it.
- **Old releases cost little.** Each record of a route is read whole and refused if it is damaged, but only its name, time,
  place in the order and issued writes stay in memory. The order is worked out in one pass.
- **One time limit covers a whole call**: the input that the step is slow to read, both of its outputs, and its exit.
- **Failures are typed.** `Refused`, `Failed`, `Temporary`, `Crashed` and `Held` are cases, and exit codes come from
  one exhaustive `match`.
- **A held lock is a linear value**, so forgetting to release one does not compile. The compiler caught exactly that
  mistake twice while this was being written.
- **Time is a service.** Settle, backoff, deadlines and `--wait` use `std.sys.Clock` and `pkg/schedule`.
- **A started child says so in a file**, not over an inherited channel, so a `detach` hook may hand the work to a system
  service that inherits nothing.
- **A token never rests on Blood's own encryption.** Whatever opens a project's data on GitHub goes through the runner's
  `curl`: the token on its standard input, only `https`, a time limit, and nothing passed on to another host. What Blood
  fetches itself is public, and its origin or hash is checked afterwards.
- **Git is read by `pkg/git`.** `git` itself is asked only for what that package says it cannot read: the address
  of `origin`, and both the commit and what came before it where the package does not open the repository. Since the move to Blood 0.0.28
  that is reftable and every partial clone (`git clone --filter`). It never reads the index, so split indexes do not matter.

## Reaching people

| Platform | Built as | Tried with |
|---|---|---|
| Linux x86-64 | Static, any processor (`BLOOD_CPU=generic`) | All scenarios and kills, on Ubuntu |
| Linux arm64 | Static, `BLOOD_CPU=generic` | All scenarios and kills, on Debian |
| macOS arm64 | macOS 15 or later | All scenarios and kills, on macOS 27 |
| macOS Intel | Refused by name: `unsupported-platform` | Blood 0.0.20 fails to link it, even for "hello" |

Static means no C library to match: one Linux file runs on any distribution. macOS is new; the Node version is Linux
only.

### Each numbered release carries

- `release-linux-x64`, `release-linux-arm64`, `release-darwin-arm64`: the program.
- `release.mjs`: a bridge of about 50 lines with all three programs packed inside it, about 7 MB in all.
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
   with `curl`, check it with `gh attestation verify`, and run it with its token removed. Workflows no
   longer need `setup-node` for this.

## Publishing

`trial publish SHA` can be cut off anywhere and is run again. What it decided must therefore be where it took effect, so it
goes into the same push, as two references beside the tags:

- With the numbered tag: `refs/release/from/vX.Y.Z`, the commit that `v1` had when this publication was checked. `v1` is
  only ever moved from there. Every later run uses this one and never a newer reading.
- With the move of `v1`: `refs/release/promoted/<commit>`. If it is there, `v1` was moved to this commit once, and is
  never moved there again. That is how a rollback stays, even if the answer to the move was lost.

Both pushes are `git push --atomic` with a lease on each reference. The release notes name the rollback commit for
people, and decide nothing. What GitHub answers is not believed: both references are read back.

| Found | Then |
|---|---|
| Both are as they should be | Go on |
| Neither has changed | Stop. Say what GitHub answered, that `v1` is unchanged, and how to move it by hand. The numbered release can be used |
| Only one, or a third value | Stop. Name both, what each is and what it should be. Touch nothing more, now or in the next run |
| They cannot be read | Stop and say so. The next run reads them again |

**What is known about GitHub:** its server offers `atomic`, and a dry-run push of a `refs/release/` name to this repository
raised no objection. A dry run does not prove that GitHub would accept the name, or that neither reference moves when one
is out of date. Real `git` keeps both promises: `trial front` moves `v1` while such a push is on its way, and neither
changes. If GitHub does not accept the names, publishing stops after its first push with nothing published. Only
`trial/receipt.blood` knows the names, so the receipts can move elsewhere.

**The published check tries the published file.** `release --fetch REF` always fetches what is published, checks who built
it and keeps it, even for its own version, and prints the path. `action.yml` uses a local program only if
`ESTATE_RELEASE_PROGRAM` names one, which only this repository's own workflows do. It used to take one that was lying there.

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
| A release that had not written yet is resumed by reading the plan and the live version again, and rehearsed again if it was rehearsed elsewhere, or a step's file has changed | Both may have changed. v1.3.5 went straight on to write. Two scenarios show it, listed in `contract/meant.json` |
| `rollback` of a release that has not written anything is refused | There is nothing to take back |
| A `resume` after a kill waits for the orphaned `do`, and can exit 75 with `STEP-still-running` | It used to risk a second write |
| A helper left by a step that answered does not hold up the next write, on any system | v1.3.8 refuses the next write until the helper ends |
| After a kill nobody has to clear a file by hand: past its time limit a call is ended | v1.3.8 can leave `.ID.writing` behind, and needs Python to clear it |
| `rollback` and a new `ship` wait until the last unconfirmed `do` is clear | It could land after them |
| Settle time counts from when the `do` ended, not from when it began | A long `do` used up the whole wait |
| After a killed keeper, a restored journal or a Node call, writing again waits out the full time limit | Nobody can say that the old call has ended |
| When a `do` fails or runs out of time, everything it started is ended, not only its process group | A left-over worker could still write |
| `do` sees one more variable, `ESTATE_RELEASE_CALL` | It marks what the call started |
| The journal folder gains hidden files, and a saved write gains `on`, `until` and `ended` | Node ignores them |
| `supersede` waits until the failed write is clear | It frees the route for another write |
| A step that has exited is finished, even if something it left running keeps its output open | v1.3.5 waited out the time limit and called it a crash |
| The action restores any journal that `resume` or `rollback` can start from | v1.3.5 only took one in state `failed`, so a crash could not be resumed from a later run |
| `release --help` and `--version` print text and exit 0 | They were refused as `invalid-arguments` |

## Going back

- **One project:** set `machine` to `v1.3.8` (for the action, `uses: ...@v1.3.8`).
- **Everybody:** the owner moves `v1` back to its recorded commit.
- **Part-way through a release:** stop the command, then `RELEASE_MACHINE_REF=v1.3.8 release resume ID`. If a `do` is
  still running, the Node version answers `release-journal-busy` until it ends, because the keeper holds its lock too.
- **Two exceptions.** If the keeper was killed as well, Node cannot see the orphan. Wait out the step's time limit first.
  And v1.3.11 to v1.3.15 do not roll back a release that was killed during an upload which landed all the same: they take
  it for somebody else's, and stop with `rollbackFailed`. Nothing is lost: run `resume` with them, or `rollback` with 1.4.0.

The same moves work forwards. `trial kill` stops a release at every stage with one version and finishes it with the other,
in both directions.

## Proof

| Promise | How | Result |
|---|---|---|
| P1: no write twice, beside another, or after a later one | Model check of an upload, its rollback and the next release's upload on one route, with kills, power cuts, failed saves, lost and late requests, late and hung keepers, hidden orphans, a moved journal and the Node version | Proved in four worlds, about 3 million states |
| Every release finishes or stops by name | The same model, checked for progress | Proved |
| P1, D1: a crash at any point | A simulated ship cut before and after every one of its 199 disk operations, then resumed. The real keeper runs in it | 796 power cuts, none wrong |
| P1: a failing disk | 250 ships, each with one failed disk operation | None wrote unrecorded |
| P1, P5: two releases on one route | Simulated: a new ship, a rollback and a supersede after a call whose end nobody saw; a newer release during a failing verification; a taken route; two commands from one place | Each waits, or stops |
| P2, P3, P4 | A model of the promise that shares no code with the product: plans, live versions and systems that change, a program that dies. The product's own functions are taken through every step of it, and have to refuse every step that it forbids | Proved: 1,300 states, 9,848 moves |
| P5: who wrote last | Every history of up to four writers of this version, v1.3.10 and older ones, restored or copied records, with a clock that goes on, stands still or goes back | The real last one, or unknown |
| P1: what is known of a call | Every combination of its word, its lock, its place and the search: 162 | Only a saved word or a free lock says that it ended |
| W3: restoring | Every way that GitHub can fail to answer; journals that lag, contradict or hold another release; a cut at every disk operation | Nothing here is lost, and each failure is told apart |
| P2, P3, P4: what changes while a release is stopped | A simulated ship, killed after each of its 22 saves. Then the hash, the approval, the schema, the live version, the system, a step's file or the hour changes, and it is resumed | 176 cases: before the first write it reads again, after it keeps its way back |
| P1, P5: real processes | `trial kill`: release, keeper and step killed at every stage, hung, frozen or held back, or not told the truth; workers that let go of the lock; a new release on an old orphan; the Node version's lock while a step still runs | 81 of 81 |
| Going back and forth | `trial kill` with v1.3.15, and before it v1.3.14, v1.3.13, v1.3.12, v1.3.10 and v1.3.8, finishing what this began, and the other way round | 56 of 56, 52 of 52 |
| | The same with v1.3.5 | 40 of 40, 33 of 33 |
| Only what this release did is undone | `trial beside`: 1,392 mixtures of several services, somebody else's deployments and unconfirmed uploads, beside v1.3.15 | 1,392 of 1,392, each difference with its reason |
| The contract | `trial check`: 118 scenarios, compared with what v1.3.5 answered | 118 of 118, two of them on purpose different |
| P6 | Properties: no listed value survives in any form, split at any byte. 288 spellings of 8 values, written by Python, Node, jq, Perl and OpenSSL. Numbers that were rounded or have an exponent. Key files in other layouts, cut at every byte. Values of several lines, longer than what is held back, and across the cut in a very long line | None shown |
| Each part is used | `trial front`: 36 trials, of which most break something from outside while the built program runs. See [below](#each-part-is-joined) | 36 of 36 |
| No text ends the program | Letters of 1 to 4 bytes, and bytes that are no letter, in everything that a step, a provider, a listed secret, `deploy.json`, the command line and an old record can bring; stderr cut at every byte | Always a documented code |
| P8 | The launcher against a made-up GitHub and forged programs. The exact command given to `gh`, written down by a stand-in. Then against the real `v1` | Refused, and 118 of 118 |
| D2 | Real records in 24 states, byte for byte, and records that only hold a count. All 946 kinds of record that the state machines of v0.1.0 to v1.3.14 can leave, each resumed | Same bytes; each ends where its state says that it should, after exactly the writes that were still missing |

v1.3.5 fails five of the 33 kills it can be put through, all of them orphans that write twice or after a rollback.

### What the model drives, and what it does not

It runs three functions of the product: `next` in `release/write`, and `judge` and `may_start` in `release/watch`. So it
covers when a release writes, what it concludes about an earlier call, and whether a late keeper may still start.

It does **not** run the code around them, and its copy of that code proves nothing about it:

| Not in the model | What tests it instead |
|---|---|
| Which earlier calls are asked about (`release/drive`) | The simulated world with two releases, and `trial kill` |
| Gathering the facts: locks, files, processes (`release/call`, `keep`) | Tests on a simulated disk, and `trial kill` |
| Saving in the right order | The simulated power cuts |
| Who may touch the route (`release/session`, `release/journal`) | The simulated world and the scenarios |

Every guard in `write`, `watch`, `call`, `keep`, `steps`, `drive`, `journal`, `session` and `journey` that protects P1 to
P5 has been taken out, one at a time, to see something fail. The same was done with every accepted form, limit and refusal
in `redact`, `key`, `inside`, `said`, `protocol`, `config`, `pin`, `github`, `checkout` and `steps`, and with every rule of `trial publish`. A new
guard needs the same, and a warning from the linter does not count as noticing.

On 25 December 2026 that was 945 mistakes, each planted alone. A test or trial noticed 937 of them on every machine. Two
more show on some machines only: git's part in a reftable repository, where git is 2.45 or later, and the last words of a
write that ends in the moment between two looks. The other six change nothing that can be seen:

- The age of a rehearsal compared in milliseconds and not in seconds: the largest age that `deploy.json` takes still fits.
- `v1` leased from the reading just made and not from the receipt: the line before has found them equal.
- Two answers for a phase that has not read the plan or the live version. No command can enter such a phase that way, and
  the types would stop the write after it.
- A record with the very last number that can be counted on from: it is refused when it is read, or by the next command.
- The stop of a command that would rehearse a third time. Nothing can lead there. It is kept because another mistake then
  ends the command, and does not keep it busy for ever.

On 1 January 2027 all were tried again on v1.4.4, built with Blood 0.0.28: 949. Three were noticed by nothing and have a test since: a `verify` after a
rollback has begun, the last words of a hook, and a job of the action that gets no compiler. One had nothing left to break and is gone.

**Every number in the program** was also made one higher and one lower, each alone: 446 of them, among them the limits, the
defaults, the pauses and the exit codes. A unit such as a thousand was made ten times larger and smaller. What a person can
rely on has a test at its exact edge, or the README names it and a test compares the two. These are the ones that nothing
notices, and why that is no harm:

- How long one look at a pipe or a process lasts before the next, and by how much a program that hangs is outwaited: `curl`,
  `git`, `gh`, `ps`. A nanosecond or a millisecond more is not visible. The limits that a project sets are tested exactly.
- What only macOS runs, in tests on Linux: the exit code of `lsof`.
- Guards that stand before or behind a stricter one, such as the length of a time that is then parsed, or the count of the
  steps that have to be tried, which is asked in two places.
- How much more of a text than needed is held back, covered or looked through. One less still reaches as far as a value does.
- How many letters are looked at before a private key is compared letter by letter. That only decides how fast it is.

The model also assumes three things, which are the exceptions named above: `check` tells the truth, a request lands
within the settle time, and an orphan that nobody can find ends by its time limit.

### Each part is joined

A part that works in its own test may still not be used by the program. So each of these was taken out of the built program,
one at a time, and at least one trial of that program had to say so by its own message:

| Taken out | What failed |
|---|---|
| The approval check before the first intent | `trial front`: "an approval is withdrawn right before the first write"; the calls of 79 scenarios |
| Saving the record | Nearly all of `check`, `front` and `kill` |
| The look at the number of the save that it follows | `front`: "somebody else saves the record while a step runs" |
| Writing down who wrote last, and reading it | `front`: "the clock went back between two releases", "the order of writers is damaged" |
| The look at what is live before a rollback | `front`: "somebody else's version is live at a rollback"; 13 scenarios |
| The keeper's own look at the intent | `kill`: "a keeper without a saved record", "a keeper whose intent was saved with another limit" |
| The end of a release that started in the background, or what the provider got from it | `front`: "every command at the same moment" makes one start fail, and fails itself if that is not seen |
| Cleaning the answers | `front`: eight credentials in every spelling, and "a credential comes back as a number"; two scenarios |
| The letters of a private key, or the texts of a listed document | `front`: "a private key in every layout", for the key and for its file; "a listed document with odd names" |
| The lock of a route for itself, or a folder for each run of `trial` | `front`: "every command at the same moment"; "a commit is published with real git" |
| Settings, and parts that look random | `front`: "a secret alone, listed in settings, an address or a damaged document" |
| Keeping the form of an answer: the names of the protocol, or a commit | `front`: "listed values that are pieces of an answer" |
| Cleaning stderr, and its last line without an end | The same trials of `front` |
| Binding a rehearsal to the system, the checkout or the steps: each, and all | `front`: "a rehearsal of another checkout, system or step does not count" |
| The look at what is live after a rollback, or the deployment in it | `front`: "a change of settings only"; two scenarios; the kills "the same commit again" |
| The function that says whose a live version is | `trial beside`; `front`: "somebody else's version is live at a rollback" |
| Listening to the `detach` hook | `front`: "a detach hook writes a credential" |
| `curl` in the action, and keeping the token from the next host | `front`: "the action goes on with a journal that another job kept" |

The notification has no cleaning of its own: it is made from the record, which holds only cleaned answers. The trials read
what the hook was given as well.

### What the model found while this was being designed

Each of these would have been built in otherwise:

1. A keeper that started late counted its own time limit, and outlived the one in the journal.
2. An overdue orphan was ended, but its settle time had been counted from the old limit.
3. After a restart, a call could be taken as clear although its request had only just left.
4. A release waiting for its own keeper waited for ever if that keeper hung.
5. A `check` that kept answering pending, because its own `do` hung, was never recognised as overdue.

Taking the guards out one at a time found one more: a process that could not be ended was written down as gone. Now it
still counts as running, and the command stops by name.

Saying for each of the 946 old records how it has to end found another. The oldest records hold a bare count, and the time of
the last save stands for when the call was made. Each `resume` saves, so the call seemed new again each time, and a release
that had stopped in the middle of a write was waited for without end. The time is now written down before it is lost.

### Not shown

What is known of the program and was left is in [KNOWN.md](KNOWN.md).

- **This very commit on GitHub, on macOS and on Linux arm64.** Commit `99302b0` of this branch passed every proof on GitHub,
  on Linux x86-64, Linux arm64 and macOS on Apple silicon, and the action shipped in one job and went on in the next. What
  came after it was proved on Linux x86-64 only, on machines of our own. On a Mac with Blood, `git` and `jq`, this
  proves it: `blood pkg fetch && blood build trial.main --dev -o dist/trial && dist/trial prove`. On Linux that takes 1.5 GB
  of memory at its highest.
- The `published` check has not run on GitHub, because there is nothing to check yet.
- Nothing has been published, so the new launcher has fetched v1.3.5 but not a Blood program from GitHub.
- The simulated disk treats a new folder as safe at once, so it cannot test the loss of the journal folder itself. The
  program flushes the parent folder anyway, because POSIX does not promise it.

## Figures

Measured on 24 December 2026 on one rented 8-core x86-64 Linux machine, one after the other, against the test project with
native steps, so that the release's own time shows. This version is the static program that is published. Medians of five,
and one `ship`.

| | v1.3.5 | v1.3.12 | 1.4.0 |
|---|---|---|---|
| `status ID` | 86 ms | 84 ms | 1 ms |
| `plan` | 109 ms | 114 ms | 3 ms |
| `ship` | 213 ms | 310 ms | 70 ms |
| `status` over 1,000 releases | 248 ms | 269 ms | 15 ms |
| `ship` after 1,000 releases | 528 ms | 616 ms | 151 ms |
| `status` over 10,000 releases | | 4,043 ms | 225 ms |
| `ship` after 10,000 releases | | 5,149 to 8,381 ms | 1,353 ms |
| Memory; with 10,000 releases | 70 to 90 MB | 70 to 92 MB | 13 MB; 22 MB |
| Program | 1.29 MB, and Node 24 | 1.3 MB, and Node 24 | 3.9 MB (Linux x86-64), 3.2 MB (Linux arm64) |

The rows with 10,000 releases come from two busier machines. Before old releases were cut down to what a command needs of
them, that `ship` took 2,018 to 2,493 ms and 82 MB here.

What a step writes to stderr is passed on at 22 to 48 MB each second with a listed key file and a listed number, and at 7 MB
when every line is JSON full of escapes. On the same machine v1.3.13 manages 8 to 14 MB in all of them.

HTTP, TLS and Git make up about half of the program. The source holds what shell scripts, `git`, `gh` and four libraries
did.

## Where each proof runs

A commit gets a quick answer, and a release gets the whole proof. Both are one command of the same program. **On GitHub
nothing starts by itself** but the publishing of a numbered tag.

- **`dist/trial quick`**, on each commit before it is merged, on a machine of our own: `blood check`, `blood lint`, all tests of
  Blood with both models, one walk through the built program, which releases, asks for the status and verifies, and the scan
  for secrets. The line in `.proved` is the whole command. It runs in a clean copy of the pushed commit, and the status
  `proved` on the commit tells the result. That status is for people: nothing that publishes looks at it.
- **`dist/trial prove --old release.mjs --mistakes 1/1`**, once before a release, on a machine of our own: everything in
  the third column below, with no cache asked. `--old` mixes it with an earlier version, whose published file is named.
  `--mistakes K/N` plants share K of N of the mistakes in `contract/mistakes.jsonl`, each alone in a copy of the checkout, and
  each has to be noticed by a test or trial that names what failed. One machine needs a night for all of them; N machines
  with a share each need as much less: `dist/trial mistakes K/N`. A trial that fails has to fail again before that counts as noticing,
  because a busy machine can run out of time. The test that every mistake still has its place in the source is left out there:
  it fails for each of them, and that proves nothing. Without the two options it takes about four minutes.
- **A candidate on GitHub**, started by hand once before a tag, builds and drives macOS and Linux arm64 as well, and the
  action. Only GitHub can do that.

The program is built and tried in a folder of its own, and lies in `dist/release` once it has passed. So two proofs in one
checkout do not disturb each other; Blood's own commands take turns.

Each suite ends with a line that says whether all of it was played, and a whole proof counts nothing else
(`trial/tally.blood`). A selection with `--only` ends well and says that it proves nothing of the rest. A turn that cannot be
had, a warning or a line that is missing makes the proof fail. Both commands end by naming what they did not try.

| Proof | What it protects | Each commit, `trial quick` | `trial prove` | Candidate and tag on GitHub, 3 platforms |
|---|---|---|---|---|
| `blood check`, `blood lint` | Types, effects, linear locks; no warnings | Yes | Yes | The candidate, not the tag |
| Tests on the simulated world, disk and clock | P1 to P8 around the rules: saving, locks, who may write, records, credentials, pins | Yes | Yes | The candidate, not the tag |
| Models of the writes and of the journey | P1, P2, P4, P5 and an end by name, in any order of events | Yes | Yes | The candidate, not the tag |
| Publishing, cut off at every one of its calls to `git` and `gh` | A tag only on a tried commit; no push twice; a rollback stays | Yes | Yes | The candidate, not the tag |
| `trial check`, 118 scenarios | The contract: every answer projects rely on | One of them | Yes | The candidate, not the tag: the tag builds and signs, and the candidate already played them for these files |
| `trial beside`, 1,392 mixtures | That a rollback undoes only its own release, and says what is so | | Yes | The candidate, on Linux x86-64: these are rules, and no matter of the system |
| `trial front`, 36 trials | That the built program uses each of its parts: credentials, permission, order, restoring, publishing | | Yes | The candidate, not the tag |
| `trial kill`, 81 kills | P1, P5 with real processes | | Yes | The candidate, not the tag |
| Mixed with v1.3.15, 56 and 52 kills | Going back and forth | | `--old` | |
| 943 planted mistakes | That the proofs would notice | | `--mistakes` | |
| `trial secrets` | Nothing private in a public repository | Yes | Yes | |
| The action: ship, then verify and resume in another job from the uploaded journals | W2, W3 | | No, only GitHub can | The candidate, not the tag: the tag only builds and signs, and the candidate already drove the action for these files |
| `published=REF` | The published file, how it is fetched and checked, and `v1` | | `release --fetch v1`, then `trial check` with that file | After publishing |

**What a merged commit does not show by itself:** that the other 117 scenarios answer as before, the mixtures, that the built program
uses each of its parts, that a real kill is survived, that an earlier version can carry on, that the optimised build
behaves like the quick one, that the action works on GitHub at all, and anything about macOS and Linux arm64. Until now a pull request tried the
action in a job on GitHub; this is the one thing that moved to the candidate. Such a fault can reach `main`. It cannot be published:

- `trial publish` tags a commit only if a candidate run on `main` has passed for exactly the same files. It asks GitHub for that
  run, and does not believe a status.
- The tag starts `release.yml`, which builds on all three platforms again and signs what that very run has built. It
  does not play the trials again, and it does not drive the action again. On the release of 1.4.2 the trials were most
  of the five minutes the tag took, and the action drive beside them made the rest, so the release went live 755 seconds
  after the merge. The candidate has already played every scenario, mixture, front trial and kill for these files, on
  every platform, and driven the action across its two jobs. A candidate can stand in for that drive, which tries the
  action and not the programs the tag signs. It cannot stand in for the build: what is signed must come from the tag.
  `trial publish` reads the candidate's own drive, and moves `v1` only once that drive and the tag's build have both
  passed. This is the one workflow that starts without a person, because a tag is a person's decision already.
- `trial publish` then moves `v1` only to a release that holds all three programs, and only once the candidate's own drive
  of the action has passed. Tests keep the workflows that way.

A person runs `gh workflow run ci.yml` for the rest. All of it only reads and holds no secret:

- `candidate=SHA` builds that commit on Linux x86-64, Linux arm64 and macOS arm64, and drives each program through the trials above. Then the action ships in one job, and another job verifies and resumes from the uploaded journals alone.
- `published=REF` fetches and checks the published file, proves that a changed copy is replaced, and plays every
  scenario against it.

Measured on 24 December 2026 on a rented Linux machine, held to 4 processors, as many as GitHub's machine has: the line in
`.proved` takes 78 s from nothing and 35 s after a change to `release/write.blood`, with the scan for secrets in it. Nothing is asked of GitHub
for it. A pull request of version 1.3.14 takes 3.6 job minutes in two jobs, and about three minutes of waiting.

## Dropped

- The separate shell launcher, `restore-record.sh`, `record-name.sh` and their tests: the program does this. The installed
  copies of the launcher keep working.
- `pnpm`, TypeScript, Effect, XState, esbuild and oxlint.
- No command to declare by hand that a write did or did not happen. `rollback` is the way out, and a wrong answer typed
  under pressure is how a double write happens.
