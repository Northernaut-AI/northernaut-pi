# Changelog

All notable changes. Newest first. Versions follow SemVer.

## [Unreleased]
### Changed
- Pi 1.5.0: peers `~1.5.0` (`pi-coding-agent`, `pi-ai`), CI and Release install 1.5.0. `normalizePath` and `resolveToCwd`, which the gate mirrors, are unchanged in 1.5.0; all gate and sandbox end-to-end tests pass on it.

## [0.3.0] - 2026-11-02
### Added
- Phase 3: `quality` skill and `/quality` prompt (12-point checklist, max 60).
- CI workflow (`npm test`), pre-push guard against direct pushes to `main`, `scripts/setup.sh`.
- `permission-gate`: crew CI allowlist. With `CREW_ROLE` set and `CREW_ALLOWED_COMMANDS` a JSON array of strings (crew sets it from the target repo's `product-pack.yml` `commands.*`), a command that exactly equals one of them, or one followed by plain arguments (words of `A-Z a-z 0-9 _ . , : = / + -` only), is allowed without Jev. Checked after the outbound, dangerous, read-only and Tier 2 path checks, which still apply. Absent or malformed = no allowlist.
- `sandbox-bash` extension: with `CREW_SANDBOX` (container name) and `CREW_SANDBOX_ROOT` (host folder mounted at `/work`) set, the `bash` tool runs via `docker exec` in that container. Does nothing when `CREW_SANDBOX` is absent.
- Decision process in `CONTRIBUTING.md`, ADR template, tag-triggered Release workflow (`scripts/release-notes.mjs`), Jev latency (`summary.latencyMs`) in the eval.
### Changed
- `permission-gate`: `.git` (a folder or a worktree's file, at any depth) is always Tier 2, whatever `risk-map.yml` says, so the host `edit`/`write` tools cannot plant a hook or config that git would run. `.gitignore` and `.github` are not affected by this rule.
- `permission-gate`: paths are normalised the way Pi 1.4.0 resolves them before any check: unicode spaces, one leading `@`, `~`, `file://` URLs and Windows shell drive paths (`/c/...`). So `@.git/hooks/x` is caught like `.git/hooks/x`. The names Windows opens as `.git` (`.git.`, `.git `, `GIT~1`, `.git::$INDEX_ALLOCATION`) are Tier 2 too.
- `permission-gate`: `product-pack.yml` (any folder) is always Tier 2, so an agent cannot widen its own allowlist.
- `northernaut/auto` routes to Anthropic models directly (`anthropic/claude-*-5-5`), no longer GitHub Copilot.

## [0.2.0] - 2026-10-22
### Added
- Phase 2: `permission-gate` and `jev-router` (`northernaut/auto`) extensions, 50-example Jev eval, 58 unit tests.

## [0.1.0] - 2026-10-22
### Added
- Phase 1: 8 skills and 6 prompt templates.
