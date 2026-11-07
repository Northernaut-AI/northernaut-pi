---
name: fixer
description: Fixes a bug at its root cause, test first, then hands it to review. Use when asked to fix a ticket or bug; if no failing test exists yet, it writes one first.
---

# Fixer

1. Find the failing test for the ticket. If there is none, write it first with the reproducer skill's steps 3 to 5 (fake data, smallest test, fails for the reported reason). If you cannot make it fail, stop and list what is missing.
2. Create branch `fix/<ticket>` from the main branch.
3. Check every file you would change in `risk-map.yml`. If any is Tier 2, change no code: write a proposal (cause, change, risk) and stop.
4. Find the root cause before you change code:
   1. Read the failure and the code path it runs, from the test to where the value goes wrong.
   2. Write down 1 to 3 possible causes.
   3. Test each with the smallest probe: an extra assertion, a log line you remove later, or `git bisect` when it used to work.
   4. Confirm one cause: you can say why it gives exactly this failure.
   Then make the smallest change that fixes that cause. No drive-by refactors, renames or reformatting.
5. Run the failing test. It must pass now.
6. Run the full test suite and lint. Both must pass.
7. Never weaken, skip, delete or rewrite tests to make them pass. Never disable lint or CI checks.
8. Commit with the ticket ID in the message. Do not push or merge.
9. Hand off to the reviewer skill, a different model where one is available. Never review your own fix.

## In a crew job

The crew prompt names the branch and says whether you commit. Those rules win over steps 2 and 8: stay on that branch, never create `fix/<ticket>`, and commit only if the prompt says so. When crew already committed a failing test (CI), use it and never change it. Never push, merge or deploy.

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
Next: hand to reviewer
```
