# 0007. Environment readers never reach Jev; read-only compound commands skip the Tier 2 check

Date: 2026-11-08
Status: Proposed
Deciders: Furkan

## Context
- Jev's question asks only whether a command does damage. A command that prints the process environment (`env`, `printenv`, `export -p`, `cat /proc/self/environ`, `node -p process.env`) does none, so Jev can rate it safe and the gate allows it for a crew role. Its output carries the Pi process's keys into the transcript and to the model provider (#41). crew #205 refuses these commands before Jev in its Claude Code and durable engines, with its own reader (`readsEnv`, crew `src/engines/env-readers.ts`).
- `isReadOnly` refuses any shell syntax. Claude Code steps (crew #172) start almost every command with `cd "<project>" &&`, and workers start most jobs by reading `package.json`. So `cd "<project>" && ls && cat package.json` went to the Tier 2 check and parked as "Command touches Tier 2 or unchecked path(s): package.json", which told the person the worker tried to change a Tier 2 file (#42).
- crew copies `extensions/lib/gate-rules.ts` alone into a Claude Code step's folder and loads it there, so the file may import nothing of its own.

## Decision
- `readsEnvironment(command)` in `gate-rules.ts` is crew's `readsEnv`, ported as it is: a small shell lexer, words that count only where a command starts (also after wrappers such as `sudo`, `exec`, `xargs`, after find's `-exec`, and inside `sh -c`), `ps` with an `e` option, a shell or interpreter fed on stdin, `/proc/.../environ`, `jq env`, PowerShell `env:`, interpreter one-liners (`process.env`, `os.environ`, `getenv`, `ENV`, `$_ENV`, `Deno.env`). A command over 20 000 characters, or one the reader throws on, counts as a reader (fails closed).
- The gate checks it after the exact grants and the allowed list and before Jev, the same order as crew's engines, so an exact grant still runs it. A match gets `ask("Unchecked command", ...)`: with no UI (crew steps) that is the plain unchecked refusal, which crew's park-and-ask can grant; a person with a UI is asked.
- For the `bash` tool, `isReadOnly(command, cwd?, fsr?, bash?)` also accepts parts joined by `&&`, `||`, `;` or `|` when each part is read-only by the single-command rules, or is `cd <path>` with one target that is the project root itself (by real path, case-insensitive on Windows, either slash): Claude Code's `cd "<project>" &&` prefix. Any other `cd` makes the whole command not read-only, because a subfolder may hold a git repository a worker planted (`sub/HEAD`, `sub/objects/`, `sub/refs/`, `sub/config` with `core.fsmonitor`) and `cd sub && git status` would run its program. Only `2>&1` and `2>/dev/null` may redirect. Outside single quotes, `$`, backticks, `(`, `)`, `{`, `}`, `<`, other redirections, `&`, `|&`, here-documents, backslashes and newlines keep failing. Without `cwd` a `cd` part fails. No part may change shell state a later part uses: `printf -v` is never read-only, and a part that starts with `NAME=value` or a builtin (`export`, `alias`, `hash`, `read`, `set`...) never matches the read-only list. Text inside single quotes is literal and is not checked for syntax, newlines and `$` included. The `powershell` tool gets none of this: one plain command with no shell syntax, quotes not special, as before, because PowerShell reads quotes and operators its own way. For every tool, a command with a Unicode quote mark (U+2018-U+201F, U+2032-U+2037, U+FF02, U+FF07) is never read-only: PowerShell reads U+2018-U+201B as single and U+201C-U+201E as double quotes, so `echo 'x’; node evil.js; ‘y'` runs node there. `rg -z` and `--search-zip` are never read-only (they run a decompressor). `wc` joins the read-only list.
- A read-only compound command then skips the Tier 2 check and Jev, as a single read does. For crew roles the outside check on the whole command still runs first. That check, and the Tier 2 check, no longer count `2>/dev/null` as a path outside the project; `/dev/null` as a word, or after `>`, still counts.

## Options considered
- Ask Jev a second question about secrets: one more classifier call per command, and Jev's answer is a rating, not a rule a test can pin.
- Put the reader in a new `lib/` file: keeps `gate-rules.ts` under its size cap, but crew copies only `gate-rules.ts` into a Claude Code step, so the import would fail there.
- Port crew's reader into `gate-rules.ts` (chosen): one rule for both repos, tested here; the file's size cap goes up until the file is split together with crew.
- For #42, strip a leading `cd "<project>" &&` only: fixes the one form crew sends, but `ls && cat package.json` or `git status; git diff --stat` would still park.
- Split read-only compounds (chosen): each part keeps today's rules, and only the joining operators are new.
- Do nothing: env readers reach Jev, and read-only Claude Code steps park with a wrong Tier 2 note.

## Consequences
- An environment reader no longer runs for a crew role without a person's grant; a person session is asked. The reader is wider than needed on purpose (`grep -r ENV .` is refused for a crew role). A name built at run time (`'e'+'nv'`) still passes it: only the sandbox and an environment with no secrets close that (crew ADR 0022).
- Only a `cd` to the project root is read-only, so `cd src && cat x` goes to the Tier 2 check and Jev like any other command. Since the folder never changes, every part is read from the project root, as the outside check reads it.
- crew must move its fixture (`tests/fixtures/gate-rules.ts`) and pin to this version, call `isReadOnly(command, cwd, fsr)` to get the `cd` form, and may then use `readsEnvironment` from the rules instead of its own copy.
- `gate-rules.ts` grows past its 930-line cap; the cap in `tests/repo-hygiene.test.ts` moves with it, and the split with crew stays open.
