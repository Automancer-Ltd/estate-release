# Hand-over

**Estate Release in Blood, version 1.4.0, is finished on the branch `blood`, and nothing of it is live.** A project gets it
by changing its number, once a person has published it: README.md, "Move from v1.1.0 or v1.3.4 to 1.4.0", says what it notices.
The full run on GitHub for macOS, Linux arm64 and the action was green on commit `99302b0`. What came after it was proved on Linux
x86-64: a time limit that a resumed release could outlive, and v1.3.15's rule that a rollback over somebody else's version is
refused before anything is saved.

What it does beside today's version, line by line, is in [BESIDE-TODAY.md](BESIDE-TODAY.md). How it is built, and why, is in
[DESIGN.md](DESIGN.md). What is known and was left is in [KNOWN.md](KNOWN.md).

## Try it

```sh
sh -c "$(cat .proved)"                         # the short check of each commit
dist/trial prove --old release.mjs            # everything, also mixed with a published v1.3.15
```

## The five points of the second grading

| Asked for | Done | The test that holds it |
|---|---|---|
| A run that picked its cases must not count as a whole suite | Only a run of every case can make the proof of a suite (`trial/tally.blood`). Remembered results of whole suites are gone. A lock that cannot be had fails the proof, and lint tells how much advice it gave | "only a run of every case can say that it was whole", "a run of blood test proves only what it picked and passed", "a task counts only for what it shows" |
| The last read must not outlast its phase | One end for the whole phase goes through every read, try and pause in it (`release/drive.blood`). The made-up steps keep to the limit they are given | "a writing phase ends when its time is up, whatever it is reading then, and writes nothing late": migrate, upload and rollback with one second each. "a changed step that is tried before a write is tried in the time of the phase" |
| The trial of many commands at once must see how each release ended | It reads each record and the exact list at the provider, for all eight commands, and for four releases on one route. A refused start has to be missed by name (`trial/together.blood`). Each of the 946 shapes of old records has its expected end | `trial front`, "every command at the same moment, in one checkout with one journal"; "every record that an earlier version can save has a place, and resumes without a write it may not make" |
| The pause between tries must be held at 15 seconds | The whole series is written down, with a last pause that is cut short | "pauses double up to 15 seconds, the last is what is left, and waiting spends no attempt" |
| The history of a route must not keep the answers of old writes | It keeps when and where a call was made, and no answer (`release/past.blood`). What is live now is asked without copying the record | "the history of a route keeps nothing of what the steps had answered" |

## For the day of the merge

1. On `main` and on numbered tags, GitHub requires the checks `check` and `self-test`. Neither runs on a pull request any more, so
   they have to become `proved`, or go.
2. The candidate run before a tag needs `ci.yml` on `main`.
3. Publishing 1.4.0 is started by a person, as [AGENTS.md](../../AGENTS.md#publish-and-move-v1) says. It moves `v1` only after the published files
   have been checked.

## What each layer of tests found that the compiler had not

- **Tests on a made-up world, seconds:** two different ideas of what a release's own version is, and a text cut inside a letter.
- **`trial beside`, a minute or more:** 1,392 mixtures of who deployed what, played with v1.3.15 beside. Somebody else's version was called our failed
  rollback. The 118 scenarios and 81 kills had not seen it.
- **Kills mixed with v1.3.15:** what is saved when that version left its guard behind.
- **Strangers who used it for an afternoon:** the outside world: lost replies, lists that are late, files that go away for a moment.
- **Planted mistakes:** guards that nobody would have missed. The planting itself had a fault: the test that compares the list with the source
  failed for each of them, and counted as noticing.
