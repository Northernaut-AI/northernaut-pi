# northernaut-pi

Shared Pi package for every Northernaut project: skills, prompt templates and extensions. Improve something here once and every project gets it.

## Requirements
- Node.js 24 (see `.node-version`; minimum 22.19)
- Pi 1.4+ (`npm install -g --ignore-scripts @earendil-works/pi-coding-agent`)
- Git Bash on Windows

## Install (personal, all projects)

    pi install git:github.com/Northernaut-AI/northernaut-pi

## Develop

    sh scripts/setup.sh    # hooks (no direct pushes to main) + tests
    npm test               # 58 unit tests

## Contents

| Folder | What | Phase |
| --- | --- | --- |
| `skills/` | planner, researcher, reproducer, fixer, reviewer, release, writer, doc-adr | 1 ? |
| `prompts/` | /plan, /research, /reproduce, /fix, /review, /release | 1 ? |
| `extensions/` | `permission-gate`, `jev-router` (`northernaut/auto`); pure logic in `extensions/lib/` | 2 ? |
| `evals/` | 50-example Jev test and results | 2 ? |
| `skills/quality`, `prompts/quality.md` | /quality: 12-point checklist score (max 60) | 3 |
| `extensions/` | /improve (Harness2-style self-improvement, opens PRs only) | 5 |

Decisions: `docs/adr/`. How to contribute: `CONTRIBUTING.md`. Security: `SECURITY.md`.
