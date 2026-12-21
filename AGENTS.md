# Estate Release

Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test`, and `pnpm build`
from this checkout. `pnpm dev plan` runs the source CLI in a configured project.
See [README.md](README.md) for the step protocol and release procedure.

- Change external data shapes in `src/contract.ts`.
- Add legal moves in `src/machine.ts` and prove them in the model tests.
- Save a checkpoint before running its step. Save write evidence from `check`.
- Exercise the CLI with the fake project. Its steps only write fixture files.
- Keep client details and credentials out of this public-facing repository.

## Publish and move v1

1. As soon as the candidate commit exists, run the disposable consumer in
   parallel with candidate CI: `gh workflow run ci.yml --ref main -f
   candidate=<full-candidate-sha>`. The dispatched self-test checks out that
   exact SHA, builds it locally and proves plan, ship, verify and resume on a
   separate fake project. Confirm both the candidate's CI and the dispatched
   self-test pass before moving `v1`. See [the consumer setup](README.md#journals-and-github-actions).
2. Record the current `v1` SHA with `git ls-remote --tags origin refs/tags/v1`.
   An empty result before the first release means there is no previous version.
3. Once candidate CI passes, create a lightweight numbered tag such as `v1.0.0` at the candidate and push
   it. The publish workflow checks, tests and builds the tag, then publishes
   `release.mjs` and `SHA256SUMS` and attests the bundle. Read back both
   assets with `gh release view <tag>`, verify the downloaded bundle with
   `gh attestation verify release.mjs --repo Automancer-Ltd/estate-release
   --source-ref refs/tags/<tag>`, and use the numbered pin in the disposable
   consumer.
4. Move `v1` with `git push --force origin <candidate-sha>:refs/tags/v1`. Read
   the tag back and run the published-pin consumer:
   `gh workflow run ci.yml --ref main -f published=v1`. It checks out the
   published ref, runs its launcher against a disposable fake project, and
   verifies the cached bundle against the attested release assets. Do not
   create a throwaway `consumer/*` branch for this. Keep the numbered
   tag and its release fixed. `deploy.json` points to the live `v1` revision.

To roll back, use the same push with the previous SHA and read `v1` back.
Repeat the consumer check. Online launchers follow the restored tag.
