# 0003. Crew state by resolved path, exact grants, crew's Tier 2 globs

Date: 2026-11-06
Status: Proposed
Deciders: Furkan, oecer

## Context
The gate kept crew steps (`CREW_ROLE` set) out of crew's own state by text only: a tool input that named `.crew/panel`, `.crew/settings.json` or `.crew/jobs` (or the same under `CREW_HOME`). A job runs in `<CREW_HOME>/worktrees/crew-<id>`, so `../../panel/token` names the panel token without that text. Writes there were still blocked (a path outside the project asks, and a crew step has no UI), but reads were not: `cat ../../panel/token` is read-only, and the read, grep, find and ls tools had only the text check. With the token, any local POST (`node -e "fetch(...)"`) drives the panel: approve, merge, change settings. Crew now also keeps approval and money state in `lists/`, `git-pins/`, `push-urls.json`, `proposals.json` and `jobs/<id>.cap`.

Crew's park-and-ask grants (crew ADR 0014) reach the gate through `CREW_ALLOWED_COMMANDS`, which also allows an entry followed by plain words: a grant of `npm test` allows `npm test --watch`. Crew's settings `tier2Paths` (crew ADR 0013, crew#145) stop crew's own checks, but the gate did not read them.

## Decision
- **Crew state is all of the crew home except `worktrees/` and `trials/`**, under `CREW_HOME` and under `~/.crew`. For crew roles, every tool call is checked: the text check first (now any entry but the two work folders), then every string in the input resolved as a path against the working folder (Pi's rules: `@`, `~`, `file://`), as given and through symlinks/junctions. For bash and powershell also every word of the command, against the folder the command is in by then:
  - Each word, its `x=` value (and the `:` parts of that value, as in `PATH=a:b`), and a value written together with a short option (`-f/x`). A quoted script (`bash -c "..."`, `node -e "..."`) is checked the same way, two levels deep. The command is checked a second time with `\` read as `/`, for Windows paths.
  - Brace expansion as bash does it: `{a,b}` gives both words, `{1..9}` counts as the wildcard `*`. More than 64 words from one word blocks.
  - Globs (`*`, `?`, `[...]`) are matched against the file system, segment by segment, names with a leading dot included. More than 5000 matches blocks. A `**` segment above a crew home blocks, because with `globstar` it reaches any depth.
  - `..` is walked as the kernel does: after a symlink it goes to the parent of the link's target (`src/link/../settings.json`).
  - `cd`, `pushd`, `chdir` and `Set-Location` are followed when they are the command of their segment, also after shell keywords and builtins (`{ cd; }`, `if :; then cd; fi`, `! cd`, `builtin cd`, `command cd`, `time cd`). A `cd` with no target, or with only options and `--`, goes to `~`.
  - These block, because the gate cannot follow them: a `cd`-like word anywhere else in a segment (also `echo cd`); `eval`, `source` and `.`; a `cd` target that is `-` or `+N`, a variable, a glob, a brace or a `~user` form; `popd`; `pushd` with no target; any word that starts with `~` but is not `~` or `~/...` (`~user`, `~+`, `~-`, `~N`).
  - A command longer than 100 000 characters is not checked word by word: it blocks. Checking one just under the limit takes about 0.5 s at most on a developer machine.

  A relative `CREW_HOME`, or an error while checking, blocks. `trials/` is exempt because `crew improve` runs its trial steps in `<CREW_HOME>/trials/<name>` and has them read skill copies there.
- **Read-only commands that leave the project ask, for crew roles.** A read-only command that names a path outside the project (`..`, an absolute path, `~`, a symlink that points out, a brace word that expands to one, a value written together with a short option such as `grep -f/etc/x`), a tilde form other than `~` and `~/` (`~user`, `~+`), or a `cd` with no target, is no longer allowed outright. For crew roles these are added to the Tier 2 and outside-path ask of any command, which a crew step cannot answer. Person sessions keep the old behaviour.
- **Read-only means no program runs.** `isReadOnly` also refuses `find -ok`, `-okdir`, `-fprint0` and `-fprintf`, and any long option that is the start of `--output`, `--ext-diff`, `--textconv`, `--exec`, `--pre`, `--pre-glob` or `--hostname-bin` (git takes an unambiguous start such as `--ext`; `rg --pre` runs a program on each file).
- **Brace words in the Tier 2 check.** `tier2PathsInCommand` expands braces too, so `sed -i s/a/b/ {package.json,x}` is a Tier 2 command, for every session.
- **Exact grants: `CREW_GRANTED_COMMANDS`.** A JSON array of strings, read only with `CREW_ROLE` set. A command whose trimmed text equals a trimmed entry (byte for byte, inner newlines kept) is allowed at the place of `CREW_ALLOWED_COMMANDS`, after the crew state, outbound, dangerous and Tier 2 checks. No plain-words suffix. Bad JSON, not an array or a non-string item: no grants. `CREW_ALLOWED_COMMANDS` keeps its meaning.
- **Crew's Tier 2 globs: `CREW_TIER2_GLOBS`.** A JSON array of globs, read only with `CREW_ROLE` set, added to the gate's Tier 2 list (risk-map.yml and the always-Tier-2 entries, or the defaults when there is no map). It never removes a glob. Each entry is trimmed; an entry that is not a string, is empty, or is longer than 200 characters is dropped and the others still apply, because a dropped glob only lowers protection. Only the first 100 entries are used (crew's own limits). Bad JSON or not an array: no extra globs. `globToRegex` merges `***` and consecutive `**` segments into one `**`, for every glob, so a glob cannot make the match backtrack for ever.

## Options considered
- Only list the new entries (`lists/`, `git-pins/` ...) in the text check: small, but misses relative paths, symlinks and the next file crew adds.
- Block any path outside the project for every crew tool: simplest, but the read tool is used for skills and docs outside the project.
- Everything but `worktrees/` and `trials/`, resolved (chosen): new crew files are covered by default.
- Grants through `CREW_ALLOWED_COMMANDS`: no gate change, but a grant would also allow more words, which crew ADR 0014 refuses for unattended use.
- Do nothing: a crew step can read the panel token and drive the panel.

## Consequences
- A crew step in a worktree cannot name `../..` and anything after it, also as a grep pattern or in a quoted script (`grep -rn "../../lib" .` is blocked). It may not `cd` above its worktree folder's parent. Text that names `.crew/<entry>` in any tool input (also file content) is blocked, as `.crew/panel` was before.
- A crew step cannot `cat ../x` or `ls ~`, nor `cc -I/usr/include x.c` without Jev; the read tool still reads outside the project.
- A crew step cannot run `source`, `.` or `eval`, `echo cd`, `grep -w cd`, `cd src*` or `pushd`. A glob over a folder with more than 5000 matches blocks.
- A path built at run time (`node -e "fs.readFileSync('../'+'../panel/token')"`) is not caught: the check reads words, not programs. Jev or the sandbox (ADR 0002) must stop those. A dangling symlink is not followed.
- crew's durable engine (crew `src/engines/durable-gate.ts`) has its own copy of the order. To get the same protection it must call `crewStateHit`, `outsidePathsInCommand` and pass the grants and globs itself; until then it keeps the text check only.
- Changes to `extensions/**` are Tier 2.
