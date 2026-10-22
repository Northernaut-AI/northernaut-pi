---
name: quality
description: Scores a repository 1-5 on each of the 12 points of the Software Quality Checklist, with evidence for every score, and lists the gaps as tasks. Use when asked for a quality check, a quality score, a release-readiness review, or "how good is this repo".
---

# Quality check (12 points, max 60)

Score only on evidence you found in the repo. No evidence = 1. Never guess or round up.

1. Read `references/checklist.md` (in this skill's folder) for what counts as evidence at each level.
2. Inspect the repo read-only: file tree, `package.json`, README, `docs/`, `.github/`, tests, CI config, lockfiles, git log and tags. Run the test and lint commands if they exist; do not install global tools or change files.
3. For each of the 12 points, give a score 1-5, the evidence (file paths, commands and their results), and the one change that would raise the score most.
4. Mark CRITICAL points (1-8) that score 1 or 2 as blockers.
5. Write the report to `docs/quality/YYYY-MM-DD.md` only if the user asked to save it; otherwise show it.

Report:

```
Quality: <repo> @ <short sha> — <total>/60 (<date>)
Blockers: <CRITICAL points scoring 1-2, or "none">

| # | Point | Score | Evidence | Next step |
|---|---|---|---|---|
| 1 | Clean code | x/5 | ... | ... |
... (all 12)

Top 3 tasks (biggest gain first):
1. ...
Not checked: <anything you could not verify, and why>
```
