# AGENTS.md

Shared Pi package: skills (`skills/`), prompt templates (`prompts/`) and extensions (`extensions/`) for every Northernaut project. See `README.md`.

## Commands

| What | Command |
| --- | --- |
| Setup (hooks + tests) | `sh scripts/setup.sh` |
| Unit tests | `npm test` |
| End-to-end tests | `NPI_E2E_PI=<path to pi> npm test` |
| Typecheck | the install line in `.github/workflows/ci.yml`, then `npm run typecheck` |

## Layout

- `extensions/*.ts`: what Pi loads. Pure logic lives in `extensions/lib/` and is unit-tested.
- `tests/*.test.ts`: `node --test`. A test for each rule; e2e tests in `tests/e2e/`.
- `evals/`: the Jev eval set and its results.
- `docs/adr/`: decisions. Copy `template.md`.

## Rules

- Tiers are in `risk-map.yml`. Tier 2 (`extensions/**`, `package.json`, `risk-map.yml`, `.github/**`) needs a code owner. Say `Tier 2: <files>` in the commit body.
- Write an ADR first when a change adds a dependency, or changes the gate, the router, the sandbox or the approval rules.
- crew keeps a verbatim copy of `extensions/lib/gate-rules.ts` and passes the gate its `CREW_*` variables: a change there needs a matching crew change.
- crew reads the planner table by position (`#`, Step, Files, Test, Tier, then anything else): keep that order.
- Every change gets a line under `## [Unreleased]` in `CHANGELOG.md`.
- No source file over 400 lines (`tests/repo-hygiene.test.ts`).
- Branch from `main`; no direct pushes to `main`.
