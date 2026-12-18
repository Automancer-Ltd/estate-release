# Estate Release

Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test`, and `pnpm build`
from this checkout. `pnpm dev plan` runs the source CLI in a configured project.
See [README.md](README.md) for the step protocol and release procedure.

- Change external data shapes in `src/contract.ts`.
- Add legal moves in `src/machine.ts` and prove them in the model tests.
- Save a checkpoint before running its step. Save write evidence from `check`.
- Exercise the CLI with the fake project. Its steps only write fixture files.
- Keep client details and credentials out of this public-facing repository.
