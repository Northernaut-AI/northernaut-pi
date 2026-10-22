# Contributing

1. Branch from `main` (`phase-N-...`, `fix/...`). Direct pushes to `main` are blocked by `.githooks/pre-push`; run `scripts/setup.sh` once.
2. Plan first (`/plan`), tests first, small commits.
3. Run `npm test` before pushing.
4. Open a PR. A different model reviews it (`/review`); Furkan or his friend approves, whoever sees it first. Tier 2 paths (`risk-map.yml`) always need that human approval.
5. Squash-merge. Record significant decisions as ADRs (`/skill:doc-adr`).
