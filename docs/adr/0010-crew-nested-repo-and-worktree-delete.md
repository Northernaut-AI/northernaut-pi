# 0010. Nested repositories and deletes in crew's job worktree

Date: 2026-11-21
Status: Accepted
Deciders: Furkan Kaya (owner)

## Context
Two gate rules left crew jobs stuck with no person able to help.

- crew#335: `git worktree add .review-base <sha>` went to Jev, which rated it low, so it ran. The step's `git worktree remove` was then refused by crew's stop list, which parks every `git worktree` write. The job failed with a nested worktree in the repo.
- crew#389: the worker prompt tells a step to delete stray files, and a reviewer can ask for a folder to be removed. But every `rm -r` is `danger:rm-rf`, which a crew step cannot pass and no person can grant. A job could not pass review until a person deleted the folder by hand.

crew's own engines (Claude Code and durable) call this file's functions directly and not `commandVerdict`, so a fix must be a function that both sides call.

## Decision
For crew roles, `nestedRepoCommand` refuses `git clone`, `git init`, `git worktree add` and `git submodule add` before the dangerous patterns, with rule `nested-repo` (a grantable ask). `worktreeDelete` lets a plain `rm` through the dangerous check, with rule `worktree-delete`, only when all of these hold: the session folder is a linked worktree (its `.git` is a file) under `<CREW_HOME>/worktrees/`; the command is one `rm` with only `-r`, `-R`, `-f`, `--recursive`, `--force` and `--`, and plain relative operands with no glob, quote, `~`, `$` or trailing `/`; each operand's folders resolve inside the worktree through every link, and the operand is not the worktree itself; and neither the operand nor anything below it (walked without following links, at most 2000 entries) is `.git`, a credential file or a Tier 2 path for the step. Anything the check cannot read fails closed and stays `danger:rm-rf`. Owner block rows still apply first. `GATE_RULES_SCHEMA` moves to 6.

## Options considered
- Make the `danger:rm-rf` refusal grantable: a person still has to answer, which a headless job cannot.
- Stop the job for a person when a review's [must] item needs a refused command: it still needs a person for a delete git can undo.
- Allow `rm -r` inside the worktree with the checks above (chosen): git restores tracked files, crew's checkpoint restores the worktree, and `.git`, credential files and Tier 2 paths stay out of reach.
- Do nothing: jobs keep failing or waiting for a person on a harmless delete or a nested worktree.

## Consequences
A step can delete untracked files inside its own worktree; the checkpoint is what restores them. A person's Pi session and a crew job in a plain checkout (not under `<CREW_HOME>/worktrees/`) keep the old asks. `rm --recursive` (long options) is still not matched by `danger:rm-rf` at all; that older gap is filed separately. crew must refresh its fixture and pin, and call both functions from its own gate (crew ADR 0048).
