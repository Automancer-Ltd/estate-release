# Estate Release

Before a push, run every proof: `blood build trial.main --dev -o dist/trial && dist/trial prove`. A pull request skips a
slow proof only when `trial/prove.blood` can tell that nothing it protects has changed. When unsure whether a file
matters to a proof, leave it out of that list, so that the proof runs. [README.md](README.md#develop) holds the step
protocol and the single commands, and [DESIGN.md](docs/blood/DESIGN.md) says why a write is made the way it is.

This is Blood, by Waseem's campaign, 23 Dec 2026. A line that asks for TypeScript here describes an earlier version.

The repository is public, so keep client details and credentials out of it.

- `release/write.blood` decides every write, and `release/watch.blood` what may be known of an earlier one. The model in
  `write_model_tests.blood` runs both. A guard belongs in one of them, or needs a test of its own: remove it, and see
  something fail.
- Projects rely on `contract/`. `expected.jsonl` is what v1.3.5 answered, and v1.3.8 answers the same: a difference is a
  break, unless DESIGN.md says that it is meant.
- A saved intent comes before its `do`, and evidence comes from the step's `check`. Resume depends on both.
- Records stay readable by v1.3.5 throughout major version 1. New fields must be optional, and safe to lose.

## Production

Moving `v1` changes the production releases of every project that pins it. A merge to `main` publishes nothing; pushing a
`vX.Y.Z` tag publishes a release, and numbered tags cannot be moved afterwards.

## Publish and move v1

The version is in the three `package.blood` files and in `VERSION`. A test holds them together.

1. Build and drive the candidate on every platform, and use its action across two jobs, alongside candidate CI:
   `gh workflow run ci.yml --ref main -f candidate=<full-sha>`. Both pass before anything is tagged or moved. This run
   only reads: it holds no secret and cannot publish.
2. Record the current `v1` SHA for rollback: `git ls-remote --tags origin refs/tags/v1`.
3. Push a lightweight numbered tag at the candidate. When the publish workflow finishes, check the three programs,
   `release.mjs` and `SHA256SUMS` with `gh release view <tag>`, and verify a download with
   `gh attestation verify <file> --repo Automancer-Ltd/estate-release --source-ref refs/tags/<tag>`.
4. Move `v1` with `git push --force origin <candidate-sha>:refs/tags/v1`, read it back, then run
   `gh workflow run ci.yml --ref main -f published=v1`.

To roll back, push the recorded SHA to `v1` the same way, read it back and repeat the `published=v1` check.

`SHA256SUMS` must hold only the line for `release.mjs`: installed launchers compare the whole file.

## What to delete, and when

`bridge/`, `release.mjs`, `SHA256SUMS`, the Node path in `release/pin.blood`, the Node version's route lock
(`node_lock` in `keep/`) and the reading of `.ID.writing` in `release/call.blood` go together, in 2.0.0, once no project
pins a version before 1.4.0 and no machine still has the shell launcher.
