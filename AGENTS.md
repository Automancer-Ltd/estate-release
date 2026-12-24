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

## Publish and move v1

The tag must match the version in `package.json`.

1. Run the candidate self-test alongside candidate CI:
   `gh workflow run ci.yml --ref main -f candidate=<full-sha>`. Both pass before
   anything is tagged or moved.
2. Record the current `v1` SHA for rollback:
   `git ls-remote --tags origin refs/tags/v1`.
3. Push a lightweight numbered tag at the candidate. When the publish workflow
   finishes, check `release.mjs` and `SHA256SUMS` with `gh release view <tag>`,
   and verify the download with `gh attestation verify release.mjs --repo
   Automancer-Ltd/estate-release --source-ref refs/tags/<tag>`.
4. Move `v1` with `git push --force origin <candidate-sha>:refs/tags/v1`, read it
   back, then run `gh workflow run ci.yml --ref main -f published=v1`.

To roll back, push the recorded SHA to `v1` the same way, read it back and repeat
the `published=v1` check.

## Watching local writes

Keep the CLI and step protocol in TypeScript with Effect and XState. On Linux
the bundled CLI uses the system Python 3 standard library when present to call
`prctl(PR_SET_CHILD_SUBREAPER)` and wait for orphaned workers. Node 24 has no
public binding for these operations. A process group alone misses detached
workers. Do not install packages or require a writable cgroup. On Node-only
hosts keep the journal marker after interruption and require manual clearance.
