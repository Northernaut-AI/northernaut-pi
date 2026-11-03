# 0001. Permission gate and Jev router design

Date: 2026-10-22
Status: Accepted
Deciders: Furkan

## Context
Agents run shell commands and edit files on our machines, and each task should use the cheapest model that can do it. We need a guard against damage and a way to choose models automatically, both shared by every project.

## Decision
Two Pi extensions in this package. `permission-gate` asks before dangerous commands (pattern list, then Jev rating >= 30% destructive; only plainly read-only commands skip Jev) and before edits to Tier 2 paths from each project's `risk-map.yml` (defaults when absent; real paths, so junctions cannot bypass it). It fails closed. `jev-router` (`northernaut/auto`) asks Jev for difficulty and risk once per session: trivial -> Haiku, standard -> Sonnet, hard -> Opus to plan then Sonnet; risky, unsure or incomplete answers are never trivial.

## Options considered
- Pattern list only: fast, but misses new or disguised commands (`cp /dev/null file`).
- A full model as the gate: accurate, but slow and costly on every tool call.
- Patterns + Jev classifier (chosen): about 0.1 s and near-zero cost per check; 50-example eval: risky 88%, no risky item missed. Measured 2026-11-02 (Pi 1.4.0, jev-latest): p50 78 ms, p95 115 ms, max 141 ms per call.

## Consequences
Every bash call that is not plainly read-only costs one Jev call. False positives ask the user more often than strictly needed. Changes to `extensions/**` are Tier 2.
