# Changelog

All notable changes. Newest first. Versions follow SemVer.

## [Unreleased]
### Added
- `evals/jev-commands.json` (50 labelled commands) and `evals/run-jev-commands.js`: the gate's own Jev question, with false alarms and misses at thresholds 0.1 to 0.5. A test keeps the question equal to the gate's (#38).
- Permission gate: a command that reads the process environment (`env`, `printenv`, `set`, `export -p`, `declare -x`, `compgen -e`, `ps e`, `cat /proc/self/environ`, `jq env`, PowerShell `env:`, `node -p process.env`, `python -c 'import os; print(os.environ)'`, a shell fed on stdin, and the same after `sudo`, `xargs`, `sh -c` and other wrappers) never goes to Jev, which rates printing a secret as safe. It is asked about after the exact grants and the allowed list: with no UI (crew steps) that is the plain `Unchecked command` refusal, which crew's park-and-ask can grant. `readsEnvironment` in `gate-rules.ts` is crew's `readsEnv` (crew #205), so both repos share one rule; commands over 20 000 characters and commands it cannot read count as readers (ADR 0007, #41).
- Crew roles may not run `crew bench` (it replays past jobs and spends against the person's cap) or `crew precedents` (it removes a person's earlier answers), the same person-only rule as `crew improve`, also through `npx` and `node .../crew/src/cli.ts` (#45). crew keeps the same list in `refusedInStep`; its copy of `gate-rules.ts` moves with this version.
- `evals/jev-crew.json`: 20 prompts from real crew issue titles. `run-jev-50.js` scores both sets and reports each set apart (#39).
### Changed
- Permission gate: a wrapper option's value is no longer read as the command (`env -u CREW_ROLE crew improve`, `env -C /x crew run`, `sudo -u x crew merge`, `nice -n 5 ...`, `exec -a x ...`). Before, `env -u CREW_ROLE` made `CREW_ROLE` the command word, so a crew role could run `env -u CREW_ROLE crew improve` (and `run`, `board`, `panel`...); only the fallback's rare words (`merge`, `approve`...) were caught (#45).
- Permission gate: `npm view` is no longer read-only: it goes to the registry, and a planted `.npmrc` (`registry=` and `_authToken=${VAR}`) would send that variable's secret there. `npm ls` and `npm --version` stay. `.npmrc` and `**/.npmrc` join the built-in Tier 2 defaults; like the others, `CREW_TIER2_EXCLUDE` can remove them in a repo with no `risk-map.yml` (ADR 0007).
- Permission gate: a read-only compound command is read-only. For the `bash` tool, `isReadOnly(command, cwd?, bash?)` accepts parts joined by `&&`, `||`, `;` or `|` that are each read-only by the single-command rules, or `cd <path>` to the project root itself: the word (quotes removed, nothing else) is `.`, `./` or the project folder exactly as the gate gets it; on Windows also with either slash, the drive letter in either case, or in git-bash's `/c/...` form (the rest must match in case: NTFS can make a folder case-sensitive). A word with `@`, a leading `~` or `-` (a `~` inside, as in a Windows 8.3 name `FURKAN~1`, is literal), `file:`, a glob, `$`, non-ASCII, `..` or a segment ending in a dot or space never is, since Pi's path rules (`@`, `file://`, `~`) are not bash's: `cd @ && git status` goes into a folder named `@`. Any other `cd` makes the command not read-only: a subfolder may hold a planted git repository whose config runs a program at `git status` (`core.fsmonitor`). `2>&1` and `2>/dev/null` are allowed; outside single quotes, `$`, backticks, subshells, braces, `&`, `|&`, here-documents, backslashes and every other redirection are not, and nor is a newline or any character outside printable ASCII and tab, quoted or not. The `powershell` tool keeps one plain command only, quotes not special, since PowerShell reads quotes and operators its own way; and for every tool a command with a character outside printable ASCII and tab is never read-only: PowerShell reads U+2018-U+201E as quotes (`echo 'x’; node evil.js; ‘y'`), and bash does not split words on `\v`, `\f`, U+00A0 and the like (`cd .\v` enters a folder named `.\v`). `shellWords` and `shellSegments` now split only on bash's blanks (space, tab, newline), not on every JavaScript `\s`, and `\r` no longer ends a command. The path scanners (`crewStateHit`, `outsidePathsInCommand`, `tier2PathsInCommand`) also read the command with every blank PowerShell reads as whitespace (JS `\s` and U+0085) as a space, and with every `\r` dropped (Git Bash's igncr), and merge the hits, so `gc<U+3000>../../panel/token` in PowerShell and `echo x >pack\rage.json` are still caught. So `cd "<project>" && ls && cat package.json` is allowed without the Tier 2 check, as a single read is, and no longer parks as a Tier 2 change. `printf -v` (it sets a shell variable a later part would use: `printf -v PATH bin; ls`) is never read-only, and text inside single quotes is literal, `$` and backticks included (`printf '%s\n' a && cat b`). `rg -z` and `rg --search-zip` (also `z` among combined short flags) are never read-only: they run a decompressor on each file. A writing option in quotes (`git diff '--output=package.json'`) is a writing option too: before, it was read-only and skipped the Tier 2 check. `wc` joins the read-only list, and `outsidePathsInCommand` and `tier2PathsInCommand` no longer count `2>/dev/null` as a path outside the project, so `npm test 2>/dev/null` goes to Jev (ADR 0007, #42).
- `tests/repo-hygiene.test.ts`: `gate-rules.ts` may have up to 1216 lines (was 1209) for the wrapper option values (#45).
- `tests/repo-hygiene.test.ts`: `gate-rules.ts` may have up to 1209 lines (was 930) for `readsEnvironment` and the read-only compound rule, which must live in that file because crew copies it alone into a Claude Code step (ADR 0007).
- `northernaut/auto` rates every new user message, not only the first, and only ever moves up a level. Once Jev calls a message risky, the session thinks at least at `high` (ADR 0006, #37).

## [0.4.0] - 2026-11-07
### Added
- `implementer` skill and `/implement` prompt: builds an approved plan step by step, test first, with the command and result for each step. For feature work; the fixer stays for bugs (#25).
- An "In a crew job" section in the planner, fixer, implementer and reviewer skills: the crew prompt's branch, commit and approval rules win, so a step no longer stops or leaves the job branch because a skill told it to (#24).
- Planner: a "Done when" column (last, so crew still reads Files and Tier by position), an "Out of scope" line and a "Verify" line (#26).
- Reviewer: what a `[must]` item is, the plan scope rule, and REQUEST CHANGES only with a `[must]` item, the same rules crew applies (#27).
- Test: every prompt template names a skill that exists.
- `npm run typecheck` in CI: strict `tsc` on `extensions/**` and `tests/**`, tools installed pinned with `--no-save`, not in `package.json` (ADR 0005, #29).
- Test: no source file over 400 lines; `extensions/lib/gate-rules.ts` may not grow past 930 until it is split with crew (#30).
- `AGENTS.md` and `product-pack.yml` (`commands.test`, `commands.typecheck`) for agents working on this repo (#31).
- Crew roles (`CREW_ROLE` set) may not run crew's person-only commands: `crew merge`, `crew pr-ready`, `crew approve`, `crew reject`, `crew resume`, `crew delete`, `crew publish`, `crew run`, `crew board`, `crew fix-pr`, `crew improve`, `crew panel` and `crew issues --file`, also through `node .../crew/src/cli.ts`, `npx` and wrappers. A step steered by issue text could otherwise merge a PR or approve its own job (Northernaut-AI/crew#78).
- Crew roles may not read or change crew's own state with any tool: `~/.crew/panel` (the panel token), `~/.crew/settings.json` and `~/.crew/jobs`, or the same under `CREW_HOME`. Worktrees under it stay usable (Northernaut-AI/crew#78, #36).
- `CREW_GRANTED_COMMANDS` (JSON array, crew roles only): a command that exactly equals an entry (trimmed, no extra words) is allowed, after the crew state, outbound, dangerous and Tier 2 checks. For crew's park-and-ask grants (Northernaut-AI/crew ADR 0014).
- `CREW_TIER2_GLOBS` (JSON array, crew roles only): crew's settings `tier2Paths`, added to the Tier 2 list, never removing one (Northernaut-AI/crew#145).
- `CREW_TIER2_EXCLUDE` (JSON array, crew roles only, repos with no `risk-map.yml`): removes the built-in Tier 2 defaults it names exactly (`package.json` and `**/package.json` are two entries). It never removes `risk-map.yml`, `.pi/**`, `**/product-pack.yml` or `.git`, and `CREW_TIER2_GLOBS` adds back on top. An agent can then change those paths with no person approving (ADR 0004, Northernaut-AI/crew#143).
### Changed
- Fixer: with no failing test it writes one first (reproducer steps 3 to 5) instead of stopping, and step 4 has a root-cause method: trace, 1 to 3 causes, smallest probe, confirm (#25).
- Fixer and reviewer: a different model reviews "where one is available", since crew ADR 0019 allows the same model for worker and reviewer (#24).
- `sandbox-bash` no longer passes `ctx` to `AgentTool.execute`, which takes 4 arguments in Pi 1.5; the gate reads `file_path` through an untyped view. No change in behaviour (#29).
- README: the crew gate section is a table and lists, no longer one long paragraph; ADR 0003 is Accepted (#32).
### Removed
- Sphinx: `.sphinxconfig` and `.sphinxignore` are gone, as in crew (crew ADR 0007). Pushes use plain `git push`. The gate still blocks `git spush` for crew roles, since an alias left on a machine would push (#34).
- `isTier2Path`, `tier2PathsInCommand` and `tier2Globs` take `{ add, exclude }` as well as an array of added globs; an array keeps its meaning.
- `globMatcher` compiles with `tsc --strict` on TypeScript 5.7 and later (`skipStars` is generic). No change in behaviour.
- Crew state is now all of the crew home (`CREW_HOME`, and `~/.crew`) except `worktrees/` and `trials/`, so also `lists/`, `git-pins/`, `push-urls.json`, `proposals.json` and job caps. Paths are resolved, not only matched as text: `../../panel/token` from a worktree, a symlink into the crew home, or `cd ../.. && cat panel/token` is blocked for every tool (ADR 0003).
- For crew roles a read-only command that names a path outside the project (`cat ../x`, `ls ~`) is no longer allowed outright; with no UI it is blocked.
- Crew state in shell commands also follows `cd` after shell keywords (`{ cd; }`, `if :; then cd; fi`, `builtin cd`), expands braces and globs, walks `..` after a symlink as the kernel does, and blocks what it cannot follow: `~user`, `~+`, `~-`, `~N`, `eval`, `source`, `.`, a `cd` it cannot place or whose target it cannot know, commands over 50 000 characters, `CDPATH`, `alias`, `shopt`, `trap`, `enable`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, and a `cd` in a loop or function.
- The gate resolves paths through one cache per tool call (each folder listed once, each link resolved once). A crew tool call that needs more than 500 file-system calls blocks as too large to check. A 3 500-path command went from about 68 000 file-system calls to 7, which matters on Windows.
- Read-only commands may not use `find -ok/-okdir/-fprint0/-fprintf`, `rg --pre/--pre-glob/--hostname-bin`, or a shortened long option git would read as `--output`, `--ext-diff`, `--textconv` or `--exec`.
- The Tier 2 check expands braces (`{package.json,x}`), the one intended change for person sessions (a person's word with more than 64 expansions stays as it is). `CREW_TIER2_GLOBS` entries are at most 200 characters and 100 entries. Globs are matched in linear time (`globMatcher`, which replaces `globToRegex`), so no glob can stall the gate.
- Pi 1.5.0: peers `~1.5.0` (`pi-coding-agent`, `pi-ai`), CI and Release install 1.5.0. `normalizePath` and `resolveToCwd`, which the gate mirrors, are unchanged in 1.5.0; all gate and sandbox end-to-end tests pass on it.

## [0.3.0] - 2026-11-02
### Added
- Phase 3: `quality` skill and `/quality` prompt (12-point checklist, max 60).
- CI workflow (`npm test`), pre-push guard against direct pushes to `main`, `scripts/setup.sh`.
- `permission-gate`: crew CI allowlist. With `CREW_ROLE` set and `CREW_ALLOWED_COMMANDS` a JSON array of strings (crew sets it from the target repo's `product-pack.yml` `commands.*`), a command that exactly equals one of them, or one followed by plain arguments (words of `A-Z a-z 0-9 _ . , : = / + -` only), is allowed without Jev. Checked after the outbound, dangerous, read-only and Tier 2 path checks, which still apply. Absent or malformed = no allowlist.
- `sandbox-bash` extension: with `CREW_SANDBOX` (container name) and `CREW_SANDBOX_ROOT` (host folder mounted at `/work`) set, the `bash` tool runs via `docker exec` in that container. Does nothing when `CREW_SANDBOX` is absent.
- Decision process in `CONTRIBUTING.md`, ADR template, tag-triggered Release workflow (`scripts/release-notes.mjs`), Jev latency (`summary.latencyMs`) in the eval.
### Changed
- `permission-gate`: `.git` (a folder or a worktree's file, at any depth) is always Tier 2, whatever `risk-map.yml` says, so the host `edit`/`write` tools cannot plant a hook or config that git would run. `.gitignore` and `.github` are not affected by this rule.
- `permission-gate`: paths are normalised the way Pi 1.4.0 resolves them before any check: unicode spaces, one leading `@`, `~`, `file://` URLs and Windows shell drive paths (`/c/...`). So `@.git/hooks/x` is caught like `.git/hooks/x`. The names Windows opens as `.git` (`.git.`, `.git `, `GIT~1`, `.git::$INDEX_ALLOCATION`) are Tier 2 too.
- `permission-gate`: `product-pack.yml` (any folder) is always Tier 2, so an agent cannot widen its own allowlist.
- `northernaut/auto` routes to Anthropic models directly (`anthropic/claude-*-5-5`), no longer GitHub Copilot.

## [0.2.0] - 2026-10-22
### Added
- Phase 2: `permission-gate` and `jev-router` (`northernaut/auto`) extensions, 50-example Jev eval, 58 unit tests.

## [0.1.0] - 2026-10-22
### Added
- Phase 1: 8 skills and 6 prompt templates.
