# 0005. Typecheck in CI without dependencies in package.json

Date: 2026-11-07
Status: Proposed
Deciders: Furkan

## Context
Node runs our TypeScript by type stripping, so nothing checked the types. crew added `tsc --noEmit` in its ADR 0016 and found real errors. Here a first strict run found six: `sandbox-bash` passed a fifth argument (`ctx`) that Pi 1.5's `AgentTool.execute` does not take, the gate read `file_path` that Pi 1.5's edit and write types do not have, two possibly undefined values in a test, a test import of a `.mjs` script with no types, and the faux provider's loose JSON. None changed behaviour. The package has no dependencies and no lockfile; Pi's types come from its peers, which it does not install.

## Decision
CI installs the tools pinned, with `--no-save`: `typescript` 7.0.2 and `@types/node` 24.19.2 (as crew), and the peers at the versions `package.json` pins (`@earendil-works/pi-coding-agent` and `pi-ai` 1.5.2, `typebox` 1.3.27). Then `npm run typecheck` runs `tsc -p tsconfig.json` (strict, crew's options) on `extensions/**` and `tests/**`, except the faux provider. `package.json` gets only the script. No lockfile.

## Options considered
- Dev dependencies in `package.json` with a lockfile (crew's way): exact installs and Dependabot updates, but the Pi package pulls 125 packages into a repo that users install with `pi install`.
- `--no-save` install in CI (chosen): no change for users; versions live in the workflow, and transitive versions float (with `skipLibCheck` this matters little).
- No typecheck: the six errors above stay hidden.

## Consequences
CI fails on a type error. To run it locally, use the same install line as `.github/workflows/ci.yml`. A Pi upgrade bumps the versions there and in `peerDependencies` together. A future change to the Pi types can turn CI red with no change of ours: that is the point. Release does not run the typecheck; CI on `main` does.
