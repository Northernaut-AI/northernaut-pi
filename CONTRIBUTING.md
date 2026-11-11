# Contributing

1. Branch from `main` (`phase-N-...`, `fix/...`). Direct pushes to `main` are blocked by `.githooks/pre-push`; run `scripts/setup.sh` once.
2. Plan first (`/plan`), tests first, small commits.
3. Run `npm test` before pushing. CI runs by hand only (Actions, CI, Run workflow): the Actions minutes are limited. The ruleset `protect-main` requires the status `test` on the PR head, up to date with `main`; it is posted (`gh api repos/Northernaut-AI/northernaut-pi/statuses/<sha> -f state=success -f context=test -f description="..."`) only after the local gate passed on that exact commit: Linux `npx tsc -p tsconfig.json` and `npm test` with `NPI_E2E_PI` (Pi as pinned in `ci.yml`) and `CREW_E2E_REQUIRED=1`, and `npm test` on Windows. The description names the counts. To bring the PR run back, add `pull_request:` to `ci.yml`.
4. Open a PR. A different model reviews it (`/review`); Furkan or his friend approves, whoever sees it first. Tier 2 paths (`risk-map.yml`) always need that human approval.
5. Squash-merge. Record significant decisions as ADRs (`/skill:doc-adr`).

## How we decide

The tier of the paths a PR touches sets who must approve it. The tiers are in `risk-map.yml`.

- Tier 0 (`**/*.md`, `evals/**`): any reviewer model can approve.
- Tier 1 (`skills/**`, `prompts/**`, `tests/**`): one human approval.
- Tier 2 (`extensions/**`, `package.json`, `risk-map.yml`; `.github/**` is also owned in `CODEOWNERS`): one code owner approves, Furkan or oecer, whoever answers first. Say `Tier 2: <files>` in the commit body.

Write an ADR first when a change adds a dependency, or changes the gate, the router, the sandbox or the approval rules. Copy `docs/adr/template.md` to `docs/adr/NNNN-short-title.md` and fill in Context, Decision, Options considered, Consequences, Deciders, Date and Status. The PR that makes the change links the ADR.

## Releasing

Change the `## [x.y.z] - unreleased` heading of `CHANGELOG.md` to `## [x.y.z] - YYYY-MM-DD`, set the same version in `package.json`, merge, then push the tag `vx.y.z`. The Release workflow checks that the tag equals `v` plus the `package.json` version, runs the tests (including e2e with Pi 1.5.2), and creates a GitHub release from that CHANGELOG section. A missing, empty or undated section stops the release. To roll back, reinstall the previous tag (`git checkout vX.Y.Z`); fix-runner pins this package by ref.
