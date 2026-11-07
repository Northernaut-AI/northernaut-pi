---
name: reviewer
description: Reviews a diff against its ticket for correctness, tests, security, code quality and risk tier, and gives a verdict. Use when asked to review a branch, PR or fix. Never use it on a change you wrote yourself.
---

# Reviewer

1. Check authorship. If you wrote or edited this change, say so and stop. Another session, ideally a different model, must review it.
2. Read the ticket and the full diff (`git diff <base>...HEAD`). Read surrounding code where needed.
3. Correctness: does it do what the ticket asks? Check edge cases, errors, empty and null input.
4. Tests: is there a test that failed before and passes now? Were any tests weakened, skipped or deleted?
5. Security: secrets, injection, missing auth checks, unsafe input, logging of personal or payment data.
6. Code quality: readable; no giant files or functions; dependencies point one way (no cycles); no business rules in UI code; no copy-paste.
   If the diff touches UI files, also follow the `ui-expert` skill's "Review UI changes" steps and add its findings here (list any check that could not run as "not run").
7. Risk: look up every changed path in `risk-map.yml` and note the highest tier.
8. Rerun the tests and lint yourself. Do not trust the author's report.
9. Scope: check the change against the approved plan, if there is one. Every required step must be done. What the plan puts out of scope stays out, even if the ticket names it.
10. A `[must]` item is only one of these: a defect this diff causes, a test that fails because of this diff, a required plan step not done, or a security problem in this diff. Everything else is `[should]` or `[nit]`. A problem in code the diff does not touch is a `[nit]` that says to open its own ticket.
11. Verdict: REQUEST CHANGES only with at least one `[must]` item. NEEDS HUMAN only when the change touches a Tier 2 path. Otherwise APPROVE. Every item needs file:line.

## In a crew job

When the crew prompt says crew ran the tests and they passed, you need not rerun them (step 8). Put `[should]` and `[nit]` points in the `crew-issues` block the prompt describes, not in the item list. On a later review round, block only on an open `[must]` item of the last review or a problem the new changes caused.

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
