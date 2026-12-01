# 0011. The rm rows, and PowerShell lists in read-only commands

Date: 2026-11-30
Status: Accepted
Deciders: Furkan Kaya (owner)

## Context
Three gaps in the gate's command rules were filed after the open-source review.

- #112: the `danger:rm-rf` pattern was `\brm\s+-[a-z]*[rf]`. `\b` matches between `git ` and `rm`, so `git rm -r --cached -- a b` was refused as a delete. That command only stops tracking files; it deletes nothing on disk. crew jobs that untrack a folder were stuck.
- #114: the same pattern needs the flag right after `rm`. `rm --recursive x`, `rm --force x`, an abbreviation (`rm --rec x`) and a flag after the operands (`rm x -rf`) were not dangerous and went to Jev.
- #115: the PowerShell branch of `isReadOnly` did not know two PowerShell operators. A bare `,` makes an array and `@` splats one, and PowerShell gives a native program each item as its own word. `rg x a, --pre=prog` passed as read-only, but rg got `--pre=prog` and ran that program. Windows PowerShell 5.1 passes `a,--pre=prog` (no space) as typed; the form with a space and PowerShell 7 split it.

crew keeps a verbatim copy of `gate-rules.ts` and pins the `DANGEROUS` list, so the rows must stay one to one with it.

## Decision
- The rm row matches the command word `rm` only: not after `git `, and not inside a longer word such as `--rm`. A path before it (`/bin/rm`) or a `\` (`\rm`) still counts. Its flag may stand anywhere after `rm`, and a long flag counts by its start (`--r`, `--f`), which also covers every abbreviation GNU rm takes.
- A new row, `danger:git-rm`, matches `git rm` with `-r`, `-f`, `--recursive` or `--force`, unless `--cached` stands before any `--`. Words after `--` are paths, so `git rm -r -- --cached` stays dangerous. It is unlocked, as `danger:rm-rf` is: it deletes only what a checkout brings back (ADR 0008 decision 4.4).
- In PowerShell (`bash = false`), a command with `,` or `@` outside quotes is not read-only.
- `GATE_RULES_SCHEMA` stays 6. crew reads the rows from the installed gate (`GATE_ROWS`), and every crew check is "schema N or later", so a new row needs no new schema.

## Options considered
- Keep one rm row and add `(?!.*--cached)`: `git rm -rf a; echo --cached` and `git rm -r -- --cached` would pass. Rejected.
- Parse `rm` and `git rm` words in code, not in a pattern: exact, but crew pins `DANGEROUS` as patterns, and `isDangerous` must stay a list of patterns.
- In PowerShell, refuse only `, ` (with a space) and `@` at the start of a word: PowerShell 7 and every cmdlet also read `a,b` as an array, so it fails open. Rejected.
- Do nothing: crew jobs stay stuck on `git rm --cached`, long rm flags skip the danger rows, and a PowerShell `,` runs a program as a read.

## Consequences
- Each pattern is also tested on the command as typed. A quoted `'--cached'` is not seen there, so that form stays dangerous (fails closed). For the same reason, `rm a; ls -r` and `git rm a; ls -r` are dangerous: the flag of a later command on the same line is read as rm's. Both are false positives that ask, never false negatives.
- `rm --recursive --force build` in crew's job worktree now reaches `worktreeDelete` and runs there with rule `worktree-delete`, as `rm -rf build` does. An abbreviation (`rm --rec build`) is not one of its plain options and stays dangerous.
- PowerShell commands such as `git log --format=%an,%ae` are no longer read-only; they go to Jev.
- crew must refresh its copy of `gate-rules.ts` (`tests/fixtures/gate-rules.ts`) and the npi pin in its CI.
