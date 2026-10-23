# Changelog

All notable changes. Newest first. Versions follow SemVer.

## [0.3.0] - unreleased
### Added
- Phase 3: `quality` skill and `/quality` prompt (12-point checklist, max 60).
- CI workflow (`npm test`), pre-push guard against direct pushes to `main`, `scripts/setup.sh`.
### Changed
- `northernaut/auto` routes to Anthropic models directly (`anthropic/claude-*-5-5`), no longer GitHub Copilot.

## [0.2.0] - 2026-10-22
### Added
- Phase 2: `permission-gate` and `jev-router` (`northernaut/auto`) extensions, 50-example Jev eval, 58 unit tests.

## [0.1.0] - 2026-10-22
### Added
- Phase 1: 8 skills and 6 prompt templates.
