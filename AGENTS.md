# Estate Release

**Mandatory, before you read, write or review any `.blood` file, subagents included:** read [.agents/skills/blood/SKILL.md](.agents/skills/blood/SKILL.md) in full, then the page in its `references/` for what you touch. It is the official Blood skill for the version pinned here; never edit it. Tell every subagent you start to read it too. When the pin moves, replace it in the same commit with `scripts/blood-skill.sh` from `Automancer-Ltd/automancer-ops`.

Before a push, run every trial: `blood pkg fetch && blood build trial.main --dev -o dist/trial && dist/trial prove`. GitHub runs nothing by
itself, neither for a push nor for a pull request. What a commit needs before it is merged is the one line in `.proved`, run on a machine of our
own from a clean copy of the pushed commit; the status `proved` on the commit says that it passed. It is the shorter proof, so what
you skip here may be noticed only before a release. A guard that you change or add needs its
mistake in `contract/mistakes.jsonl`. [README.md](README.md#develop) holds the step protocol and the single commands, and [DESIGN.md](docs/blood/DESIGN.md) says why a write is made the way it is.

This is Blood, by Waseem's campaign, 23 Dec 2026. A line that asks for TypeScript here describes an earlier version.

The repository is public, so keep client details and credentials out of it.

- A record never permits a write. Only `release/permit` can make a permit, from what this command has read.
- `release/write.blood` decides every write, and `release/watch.blood` what may be known of an earlier one. The model in
  `write_model_tests.blood` runs both. A guard belongs in one of them, or needs a test of its own: remove it, and see
  something fail.
- Projects rely on `contract/`. `expected.jsonl` is what v1.3.5 answered, and v1.3.8 answers the same: a difference is a
  break, unless `contract/meant.json` says why it is meant.
- A saved intent comes before its `do`, and evidence comes from the step's `check`. Resume depends on both.
- What a rollback may take away, and what counts as taken back, is decided by one function, `whose` in `release/whose.blood`. Ask it, and
  compare no commits or deployments anywhere else. `contract/beside.jsonl` holds what v1.3.15 answers in 1,392 mixtures.
- Records stay readable by v1.3.5 throughout major version 1. New fields must be optional, and safe to lose.

## Production

Moving `v1` changes the production releases of every project that pins it. A merge to `main` publishes nothing; pushing a
`vX.Y.Z` tag publishes a release, and numbered tags cannot be moved afterwards.

## Publish and move v1

Nothing is tagged until a candidate with the same files has passed on macOS, Linux arm64 and Linux x86-64 on GitHub.
`trial publish` looks for that run itself. It never looks at the status `proved`: whoever can write to the repository can write that
word. The version is in the three `package.blood` files and in `VERSION`; a test holds them together.

1. Raise the version, run the long proof ([README.md](README.md#develop)) and merge.
2. Build and drive the merge commit on every platform, and use its action across two jobs:
   `gh workflow run ci.yml --ref main -f candidate=<full-sha>`. This run only reads: it holds no secret and cannot
   publish. A build that is broken on one platform is found here, before its number is used up.
3. From a clean, current checkout: `blood pkg fetch && blood build trial.main --dev -o dist/trial && dist/trial publish <full-sha>`. It looks
   for the run of step 2 on `main`, for a commit with exactly the same files, and if there is none it stops with the command that starts it. Then it pushes the numbered tag, checks what was published and who built it, writes
   the previous `v1` into the release notes, moves `v1` and runs the published check. Every step reads GitHub first, so
   after an interruption, or exit 75, run the same command again. Do not push a numbered tag by hand: its receipt,
   `refs/release/from/vX.Y.Z`, comes with it. If the command stops with exit 1 it names each reference, what it is and
   what it should be. [Publishing](docs/blood/DESIGN.md#publishing) says why.

Before step 3, start your release clock at the merge time, which the command prints, and note the command on your task so
that another session can finish it.

To roll back, take the commit from the `Rollback: v1 was` line in the release notes, or from
`git ls-remote origin refs/release/from/vX.Y.Z`, push it with
`git push --force-with-lease=refs/tags/v1:<the commit it has> origin <sha>:refs/tags/v1`, read it back, then run
`gh workflow run ci.yml --ref main -f published=v1 -f expected=<sha>`.

`SHA256SUMS` must hold only the line for `release.mjs`: installed launchers compare the whole file.

## What to delete, and when

`bridge/`, `release.mjs`, `SHA256SUMS`, the Node path in `release/pin.blood`, the Node version's route lock
(`node_lock` in `keep/`) and the reading of `.ID.writing` in `release/call.blood` go together, in 2.0.0, once no project
pins a version before 1.4.0 and no machine still has the shell launcher.
