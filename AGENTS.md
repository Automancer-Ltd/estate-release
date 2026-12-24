# Estate Release

Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test` and `pnpm build`.
`pnpm dev plan` runs the source CLI in a configured project.
[README.md](README.md) holds the step protocol.

The repository is public, so keep client details and credentials out of it.

A checkpoint is saved before its step runs, and write evidence comes from the
step's `check`. Resume depends on both.

## Production

Moving `v1` changes the production releases of every project that pins it. A merge to `main` publishes nothing; pushing a
`vX.Y.Z` tag publishes a release, and numbered tags cannot be moved afterwards.
GitHub refuses a numbered tag until `check` and `self-test` have passed on its
commit (tag ruleset "numbered release tags never move").

## Publish and move v1

Raise the version in `package.json`, merge, then run one command from a clean,
current checkout with the merge commit:

```
node scripts/publish.ts <full-sha>
```

It waits for main's `check` and `self-test` on that exact commit, pushes the
numbered tag, checks the published bundle and its provenance, writes the previous
`v1` into the release notes, moves `v1` and runs the published pin check. Every
step reads GitHub first, so after any interruption, or exit 75, run the same
command again. Don't push a numbered tag by hand.

Before running it, start your release clock at the merge commit's time, which the
command prints, and note the command on your task so another session can finish.

To roll back, take the SHA from the `Rollback: v1 was` line in the release notes,
push it with `git push --force origin <sha>:refs/tags/v1`, read it back, then run
`gh workflow run ci.yml --ref main -f published=v1 -f expected=<sha>`.

## Watching local writes

Keep the CLI and step protocol in TypeScript with Effect and XState. On Linux
the bundled CLI uses the system Python 3 standard library when present to call
`prctl(PR_SET_CHILD_SUBREAPER)` and wait for orphaned workers. Node 24 has no
public binding for these operations. A process group alone misses detached
workers. Do not install packages or require a writable cgroup. On Node-only
hosts keep the journal marker after interruption and require manual clearance.
