# 0012. The rm rows read the words bash passes, not the command as typed

Date: 2026-12-01
Status: Accepted
Deciders: Furkan Kaya (owner)

## Context
`isDangerous` tests every danger row on several forms of a command: the command as typed, and the words bash reads (quotes and `\` removed, one part per line, for the command and each script it runs). ADR 0011 noted false positives of the two rows that read several words, `danger:rm-rf` and `danger:git-rm` (#120):

- On the command as typed, `.*` crosses `;`, `&&` and `|`: `rm a; ls -r` and `git rm a; ls -r` were dangerous.
- On the command as typed, quotes stay: `git rm -r '--cached' a` was dangerous, though bash passes `--cached` to git.
- In the bash-word forms, a redirect target stays a word, so `git rm -rf d > --cached` looks like an untracking. Only the form as typed caught that.

## Decision
The two rows that read several words (`WORD_ROWS`) are tested only on the words bash passes to the program: the bash-word forms with redirect targets dropped (`shellSegments(text, false)`). Every other row still reads every form, as before. One exception, from the review: `shellSegments` ends a part at every `(` and `)` (also inside `$(…)`, `<(…)`, `>(…)` and `$((…))`) and does not read `${…}`, so `-rf` can land in a part of its own (`rm <(true) -rf d`, `rm ${x:-> -rf} d`). Backticks split it too at a `;`, `|` or `&` inside them (``rm `true;` -rf d``, round 2). A command with any of `(`, `)`, a backtick, `$`, `{` or `}` is tested on every form, the command as typed included, as before.

## Options considered
- Anchor the patterns so they do not cross `;`, `&&`, `|` in the form as typed: quotes and redirects still mislead there.
- Drop the form as typed for every row: other rows may depend on it; out of scope.

## Consequences
- `rm a; ls -r`, `git rm a; ls -r`, `rm a | sort -r` and a quoted `--cached` no longer ask. With `(`, `)`, a backtick, `$`, `{` or `}` in the command they still do.
- `git rm -r --cached a > log.txt` is a plain untracking now: the redirect target is not git's word.
- A redirect target or here-document word that looks like an option no longer counts for these rows: bash never passes it.
- `rm${IFS}-rf a` is not dangerous, as on main before this change: no row sees `-rf` as a separate word there. It still goes to Jev, since `$` is never read-only.
- crew must refresh its copy of `gate-rules.ts` and the pin.
