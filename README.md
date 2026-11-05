# northernaut-pi

Shared Pi package for every Northernaut project: skills, prompt templates and extensions. Improve something here once and every project gets it.

## Requirements
- Node.js 24 (see `.node-version`; minimum 22.19)
- Pi 1.5.0 (tested; peers `~1.5.0`): `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.0`
- Git Bash on Windows
- Docker (optional): only needed when crew runs with a sandbox (`CREW_SANDBOX`); `extensions/sandbox-bash.ts` spawns `docker`

## Install (personal, all projects)

    pi install git:github.com/Northernaut-AI/northernaut-pi

## Develop

    sh scripts/setup.sh    # hooks (no direct pushes to main) + tests
    npm test               # unit tests; e2e tests need NPI_E2E_PI

## Permission gate in crew CI

For crew roles (`CREW_ROLE` set) the gate always blocks outbound commands (`git push`, `gh` writes, POST requests, publish and deploy tools), crew's person-only commands (`crew merge`, `crew approve`, `crew run` and the rest, also through `node .../crew/src/cli.ts` or `npx`), and any tool call on crew's own state (`~/.crew/panel`, `~/.crew/settings.json`, `~/.crew/jobs`, or the same under `CREW_HOME`).

In headless CI nobody can answer the gate and Jev may be unavailable, so it fails closed. crew passes the product's own commands (`product-pack.yml` `commands.*`, plus the test command it resolved) as `CREW_ALLOWED_COMMANDS`, a JSON array. With `CREW_ROLE` set, the gate allows a command that exactly equals one of them (trimmed), or one followed by plain arguments: whitespace-separated words of `A-Z a-z 0-9 _ . , : = / + -` only (no quotes, `$`, `%`, `@`, globs, backslashes or operators), e.g. `npm test -- tests/totals.test.ts`. Outbound, dangerous and Tier 2 path checks run first and still block. Absent or malformed JSON means no allowlist; without `CREW_ROLE` the variable is ignored. `product-pack.yml` is always Tier 2, and so is anything inside a `.git` folder (or a worktree's `.git` file), at any depth.

## Sandbox

With `CREW_SANDBOX` (name of a running Docker container) and `CREW_SANDBOX_ROOT` (the host folder mounted at `/work`) set, the `sandbox-bash` extension makes Pi's `bash` tool run each command as `docker exec -i -w /work/<subfolder> <container> bash -c <command>` inside that container. crew sets both for local `crew run`, `crew board` and `crew improve`. Only `bash` moves: Pi, its logins, the gate and the `read`, `edit` and `write` tools stay on the host. A working folder outside `CREW_SANDBOX_ROOT` is refused. Without `CREW_SANDBOX` the extension does nothing. See `docs/adr/0002-sandbox-bash.md`.

## Contents

| Folder | What | Phase |
| --- | --- | --- |
| `skills/` | planner, researcher, reproducer, fixer, reviewer, release, writer, doc-adr | 1 (done) |
| `prompts/` | /plan, /research, /reproduce, /fix, /review, /release | 1 (done) |
| `extensions/` | `permission-gate`, `jev-router` (`northernaut/auto`), `sandbox-bash`; pure logic in `extensions/lib/` | 2 (done) |
| `evals/` | 50-example Jev test and results | 2 (done) |
| `skills/quality`, `prompts/quality.md` | /quality: 12-point checklist score (max 60) | 3 (done) |

Self-improvement lives in crew (`crew improve`).

Decisions: `docs/adr/`. How to contribute: `CONTRIBUTING.md`. Security: `SECURITY.md`.
