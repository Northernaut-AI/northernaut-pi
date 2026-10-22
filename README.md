# northernaut-pi

Shared Pi package for every Northernaut project. Improve a skill here once and every project gets it.

Install (personal, all projects):

    pi install git:github.com/Northernaut-AI/northernaut-pi

## Contents (built in phases)

| Folder | What goes here | Phase |
| --- | --- | --- |
| `skills/` | planner, researcher, reproducer, fixer, reviewer, release, writer, doc-adr | 1 ✅ |
| `prompts/` | /plan, /reproduce, /fix, /review, /release, /research | 1 ✅ |
| `extensions/` | jev-router, permission-gate | 2 |
| `extensions/` | /quality (12-point checklist scorer) | 3 |
| `extensions/` | /improve (Harness2-style self-improvement, opens PRs only) | 5 |

## Rules for changes
- Every change goes through a PR; Furkan or his friend approves (whoever sees it first).
- `/improve` may propose changes but never merges them.
