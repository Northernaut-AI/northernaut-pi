---
name: reviewer
description: Reviews a diff against its ticket for correctness, tests, security, code quality and risk tier, and gives a verdict. Use when asked to review a branch, PR or fix. Never use it on a change you wrote yourself.
---

# Reviewer

1. Check authorship. If you wrote or edited this change, say so and stop. A different model must review it.
2. Read the ticket and the full diff (`git diff <base>...HEAD`). Read surrounding code where needed.
3. Correctness: does it do what the ticket asks? Check edge cases, errors, empty and null input.
4. Tests: is there a test that failed before and passes now? Were any tests weakened, skipped or deleted?
5. Security: secrets, injection, missing auth checks, unsafe input, logging of personal or payment data.
6. Code quality: readable; no giant files or functions; dependencies point one way (no cycles); no business rules in UI code; no copy-paste.
   If the diff touches UI files, also follow the `ui-expert` skill's "Review UI changes" steps and add its findings here (list any check that could not run as "not run").
7. Risk: look up every changed path in `risk-map.yml` and note the highest tier.
8. Rerun the tests and lint yourself. Do not trust the author's report.
9. Verdict: APPROVE, REQUEST CHANGES, or NEEDS HUMAN (any Tier 2 path). Every item needs file:line.

## Report

```
## Review: <ticket / branch>
Reviewer is not the author: yes | no (if no, stop here)
Highest tier: 0 | 1 | 2
Tests rerun: pass | fail | not run - <command or reason>
Lint rerun: pass | fail | not run - <command or reason>

Verdict: APPROVE | REQUEST CHANGES | NEEDS HUMAN

Items:
- [must] <file:line> - <problem> -> <suggested fix>
- [should] <file:line> - <problem>
- [nit] <file:line> - <note>
```
