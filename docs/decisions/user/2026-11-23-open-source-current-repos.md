# Open source the current repos, not a new one

## Context

Two ways were considered to publish the repo: make a new public repo with a clean history, or prepare the current repo and make it public.

## Decision

Prepare the current repo for public release on the branch `oss/public-release`. The owner reviews that branch before anything goes public.

## Alternatives rejected

- A new public repo with a fresh history, kept in sync with this private repo. Rejected for now: two copies need a sync tool, double reviews and double CI, and contributor PRs would have to be copied back.

## Why

The review of 2026-11-22 found no secrets in the git history, and only noreply emails. One repo needs no sync.

## Consequences

- The old issues, pull requests and Actions logs become public with the repo. The owner handles the issues.
- The trusted gate repo name in crew (`src/gate-proof.ts`) does not change, because this repo does not move.
