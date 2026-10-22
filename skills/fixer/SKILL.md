---
name: fixer
description: Fixes a bug at its root cause, starting from an existing failing test, then hands it to review. Use when asked to fix a ticket or bug that already has a failing test from the reproducer.
---

# Fixer

1. Require a failing test for the ticket. If there is none, stop and ask for the reproducer to run first.
2. Create branch `fix/<ticket>` from the main branch.
3. Check every file you would change in `risk-map.yml`. If any is Tier 2, change no code: write a proposal (cause, change, risk) and stop.
4. Find the root cause. Make the smallest change that fixes it. No drive-by refactors, renames or reformatting.
5. Run the failing test. It must pass now.
6. Run the full test suite and lint. Both must pass.
7. Never weaken, skip, delete or rewrite tests to make them pass. Never disable lint or CI checks.
8. Commit with the ticket ID in the message. Do not push or merge.
9. Hand off to the reviewer skill, run by a different model. Never review your own fix.

## Report

```
## Fix: <ticket>
Branch: fix/<ticket>
Highest tier touched: 0 | 1 | 2 (Tier 2 = proposal only, no code changed)
Root cause: <file:line + one sentence>
Change: <what changed and why it is the smallest fix>
Files: <list>
Failing test now passes: yes | no - <command>
Full suite: pass | fail - <command>
Lint: pass | fail - <command>
Next: hand to reviewer (different model)
```
