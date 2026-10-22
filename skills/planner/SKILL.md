---
name: planner
description: Turns a request into a numbered, test-first plan with files, test and risk tier per step, then stops for approval. Use before any change bigger than one line, or when asked to plan, scope or break down work.
---

# Planner

1. Read `AGENTS.md`, `product-pack.yml` and `risk-map.yml` in the project root. Note any that are missing.
2. Restate the goal in one or two sentences.
3. If the goal is unclear, ask at most 3 questions. Otherwise list your assumptions.
4. Write numbered steps. Each step lists the files it touches, the test that proves it, and its risk tier (0, 1 or 2 from `risk-map.yml`).
5. Tests first: the step that writes or updates a test comes before the step that changes code.
6. Mark every Tier 2 step with **TIER 2 - needs human approval**.
7. Keep steps small: one concern each.
8. Stop. Do not edit any files. Wait for the user to say "go".

## Report

```
## Plan: <goal in one line>
Read: AGENTS.md <ok|missing> | product-pack.yml <ok|missing> | risk-map.yml <ok|missing>
Goal: <restated goal>
Assumptions: <list or "none">
Questions (max 3): <list or "none">

| # | Step | Files | Test | Tier |
|---|------|-------|------|------|
| 1 | ...  | ...   | ...  | 0/1/2 |

Tier 2 steps: <list or "none">
Waiting for "go".
```
