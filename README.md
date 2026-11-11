# northernaut-pi

Shared Pi package for every Northernaut project: skills, prompt templates and extensions. Improve something here once and every project gets it.

## Requirements
- Node.js 24 (see `.node-version`; minimum 22.19)
- Pi 1.5.2 (tested; peers `~1.5.0`): `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.2`
- Git Bash on Windows
- Docker (optional): only needed when crew runs with a sandbox (`CREW_SANDBOX`); `extensions/sandbox-bash.ts` spawns `docker`

## Install (personal, all projects)

    pi install git:github.com/Northernaut-AI/northernaut-pi

## Develop

    sh scripts/setup.sh    # hooks (no direct pushes to main) + tests
    npm test               # unit tests; e2e tests need NPI_E2E_PI
    npm run typecheck      # after the install line in .github/workflows/ci.yml (ADR 0005)

Agent rules for this repo: `AGENTS.md`.

## Permission gate in crew CI

For crew roles (`CREW_ROLE` set) the gate always blocks these, by any tool:

| Blocked | Examples |
| --- | --- |
| Outbound commands | `git push`, `gh` writes, POST requests, publish and deploy tools |
| crew's person-only commands | `crew merge`, `crew approve`, `crew run` and the rest, also through `node .../crew/src/cli.ts` or `npx` |
| crew's own state | all of the crew home (`CREW_HOME`, and `~/.crew`) except `worktrees/` and `trials/` |
| A read-only command that names a path outside the project | `cat ../x`, `ls ~`, `grep -f/etc/x`, a `cd` with no target |
| A command that reads the process environment, unless granted exactly or listed in `CREW_ALLOWED_COMMANDS` | `env`, `printenv`, `export -p`, `cat /proc/self/environ`, `node -p process.env`, `echo set \| sh`: the plain `Unchecked command` refusal, never Jev (a person session is asked; ADR 0007) |

How paths are found: each path is resolved against the working folder and through symlinks. Each word of a shell command (and its `x=` and `-x` values) is resolved against the folder it runs in, after brace and glob expansion, with `..` walked as the kernel does and `cd` followed, also after keywords such as `{`, `if`, `then` and `builtin`. So `../../panel/token` from a job worktree, `cd ../.. && cat panel/token` and `cat ~/.cre?/panel/token` are blocked.

What the gate cannot follow, it blocks:

- a `cd` word it cannot place, a `cd` target it cannot know, a `cd` in a loop or function, and (with `CDPATH` set) a `cd` target that does not start with `.`, `/` or `~`
- `eval`, `source`, `.`, `alias`, `shopt`, `trap`, `enable`, and any mention of `CDPATH`, `BASH_ENV`, `ENV` or `PROMPT_COMMAND`
- a `~user`, `~+`, `~-` or `~N` word
- more than 64 brace words or 5000 glob matches, a command over 50 000 characters, or one that needs more than 500 file-system calls (each folder is listed once per tool call)

Read-only commands run with no Tier 2 check and no Jev: `ls`, `cat`, `head`, `tail`, `grep`, `rg`, `wc`, `echo`, listing `git` commands and the like, with no shell syntax or writing option. For the `bash` tool, read-only parts joined by `&&`, `||`, `;` or `|` count too, and so does `cd <path>` to the project root itself (not a subfolder, which could hold a planted git repository), so `cd "<project>" && ls && cat package.json` runs. Only `2>&1` and `2>/dev/null` may redirect; outside single quotes, `$`, backticks, subshells, `&` and here-documents make a command not read-only. The `powershell` tool gets one plain command only, and a command with any character outside printable ASCII and tab (`‘ ’ “ ”`, `\v`, a no-break space...) is never read-only. Nor, in any session, is a command that names a process's environment file (`cat /proc/self/environ`, `/dev/fd/../env*`, `/pro?/*/environ`): it is an environment reader (#43), and so is a command whose file words lead there through a symlink in the project, or a recursive read (`grep -r`, `rg`, `find -exec`...) from `/`, `/proc` or below. See `docs/adr/0007-env-readers-and-compound-reads.md`.

Not caught: paths built at run time; dangling symlinks, except that a read-only file reader or recursive reader that names one is not read-only, and the gate asks about it (#43); and a link that changes between the check and the run, since links are resolved when the gate checks the command. That relies on Jev and the sandbox. See `docs/adr/0003-crew-state-grants-tier2-globs.md` and `docs/adr/0007-env-readers-and-compound-reads.md`.

In headless CI nobody can answer the gate and Jev may be unavailable, so it fails closed. crew passes the product's own commands (`product-pack.yml` `commands.*`, plus the test command it resolved) as `CREW_ALLOWED_COMMANDS`, a JSON array. With `CREW_ROLE` set, the gate allows a command that exactly equals one of them (trimmed), or one followed by plain arguments: whitespace-separated words of `A-Z a-z 0-9 _ . , : = / + -` only (no quotes, `$`, `%`, `@`, globs, backslashes or operators), e.g. `npm test -- tests/totals.test.ts`. Outbound, dangerous and Tier 2 path checks run first and still block. Absent or malformed JSON means no allowlist; without `CREW_ROLE` the variable is ignored. `product-pack.yml` is always Tier 2, and so is anything inside a `.git` folder (or a worktree's `.git` file), at any depth.

Three more variables, all read only with `CREW_ROLE` set:

| Variable | Format | Effect |
| --- | --- | --- |
| `CREW_GRANTED_COMMANDS` | JSON array of strings | A command whose trimmed text equals a trimmed entry, byte for byte (inner newlines kept), is allowed. No extra words. Same place in the order as `CREW_ALLOWED_COMMANDS`, so crew state, outbound, dangerous and Tier 2 checks still win. Bad JSON, not an array or a non-string item: no grants. |
| `CREW_TIER2_GLOBS` | JSON array of globs | Added to the Tier 2 list (the repo's `risk-map.yml` and the always-Tier-2 entries, or the defaults when there is no map). Never removes one. An entry that is not a string, is empty or is over 200 characters is dropped, the others apply; at most 100 entries are used. Bad JSON or not an array: none. |
| `CREW_TIER2_EXCLUDE` | JSON array of strings | Only when the repo has no `risk-map.yml`: removes the built-in default entries it names, exactly as written (after trimming), not as patterns. `package.json` removes the `package.json` entry only; `**/package.json` still matches `package.json` at the root and below, so list both to free the file. An entry that is not a default, or names `risk-map.yml`, `.pi/**` or `**/product-pack.yml`, does nothing; `.git` stays Tier 2. `CREW_TIER2_GLOBS` is added after the removal, so it wins. With a `risk-map.yml`: ignored. Parsed like `CREW_TIER2_GLOBS`; bad JSON, not an array or any error: no excludes. See `docs/adr/0004-crew-tier2-exclude.md`. |
| `CREW_GATE_LOG` | File path | With `CREW_ROLE` set, one JSON line is appended for each `bash` or `powershell` call (ADR 0008 decision 7): `tool_use_id`, `tool`, `decision` (`allow`, `refuse`, `judge-allow`, `judge-ask`), `rule` (the rule id), `parts` (`null` until the compound check), `reason` (a refusal's note, cut to 300 characters), `command` (cut to 120 characters), `tooLong`, `jev` (Jev's rating, or `"unavailable"`, when Jev ran), `input` (SHA-256 of each input value). The file stops at 1 MiB; a write error never changes a decision. No file without the variable. |

Every refusal note ends with ` [rule <id>]` (`readonly`, `grant`, `allowed`, `danger:<row>`, `crew-state`, `outbound`, `outside`, `tier2`, `credential`, `environment`, `unchecked`, `jev`, `bash-not-sandbox`). `GATE_ROWS` in `extensions/lib/gate-rules.ts` lists every built-in row with its id, kind, reason and `locked`; `commandVerdict` is the one function that orders the checks for a `bash` or `powershell` command.

## Sandbox

With `CREW_SANDBOX` (name of a running Docker container) and `CREW_SANDBOX_ROOT` (the host folder mounted at `/work`) set, the `sandbox-bash` extension makes Pi's `bash` tool run each command as `docker exec -i -w /work/<subfolder> <container> bash -c <command>` inside that container. crew sets both for local `crew run`, `crew board` and `crew improve`. Only `bash` moves: Pi, its logins, the gate and the `read`, `edit` and `write` tools stay on the host. A working folder outside `CREW_SANDBOX_ROOT` is refused. Without `CREW_SANDBOX` the extension does nothing. See `docs/adr/0002-sandbox-bash.md`.

**Markers (ADR 0008).** Crew launches a sandboxed step with `--no-extensions -e permission-gate -e sandbox-bash` and reads two hidden messages from the `--mode json` stream: `message_end` events with `message.role` `custom` and `message.customType` `northernaut.sandbox-bash` or `northernaut.gate` (each is also one `message_start`; count `message_end`). Both come at the first agent run, before any `tool_execution_start`. Pi 1.5.2 does not put a message sent at `session_start` in the JSON stream, so the extensions return it from `before_agent_start`.
- `northernaut.sandbox-bash` (only with `CREW_SANDBOX`): `details` is `{active, source, powershell, container, reason?}`. `active` is true only when every tool named `bash` is `sandbox-bash`'s and no extension registered a `powershell` tool. Otherwise `source` is the foreign `bash` tool's extension path, `powershell` the foreign `powershell` tool's, and `reason` one of `bash-not-sandbox`, `no-bash-tool`, `powershell-extension`, or `error: <message>`.
- `northernaut.gate` (only with `CREW_ROLE`): `details` is `{v: 1, version, schema, rules, list, run, exposes, runsCode, path, offIgnored, vars}`. `version` is `package.json`'s, `schema` is `GATE_RULES_SCHEMA` of `gate-rules.ts`. `rules`, `list`, `run`, `exposes`, `runsCode`, `path`, `offIgnored` are the ADR's fields for `CREW_COMMAND_RULES`, which this version does not read: `rules` is `"absent"`, or `"unreadable"` when crew sent it; the rest are `null` (`[]` for `offIgnored`). `vars` has one entry for each variable the gate reads: `{set, sent, accepted}` (entries sent and entries accepted) for `CREW_GRANTED_COMMANDS`, `CREW_ALLOWED_COMMANDS`, `CREW_TIER2_GLOBS`, `CREW_TIER2_EXCLUDE`, and `{set}` for `CREW_HOME`, `CREW_SANDBOX`. No value is ever sent.

With `CREW_SANDBOX` set, the permission gate also blocks a `bash` call when the active `bash` tool is not `sandbox-bash`'s (a second package registered one), and every `powershell` call (`bash-not-sandbox`). A marker is evidence for crew, not a boundary: another extension in Pi's process can send the same message. `active: true` covers only the tool named `bash` (and `powershell`); a host tool an extension registers under another name (`shell`, `exec`, `Bash`) is out of scope, so crew relies on `-ne` (no foreign extension loads) and `--tools` (limits the active set) for `active` to mean "sandboxed" (ADR 0008, decision 6). If building a marker throws, the marker is still sent: the gate's has every field `null` and an `error` reason, the sandbox-bash one has `reason: error: <message>`.

## Contents

| Folder | What | Phase |
| --- | --- | --- |
| `skills/` | planner, researcher, reproducer, fixer, implementer, reviewer, release, writer, doc-adr, ui-expert | 1 (done) |
| `prompts/` | /plan, /research, /reproduce, /fix, /implement, /review, /release | 1 (done) |
| `extensions/` | `permission-gate`, `jev-router` (`northernaut/auto`), `sandbox-bash`; pure logic in `extensions/lib/` | 2 (done) |
| `evals/` | Jev tests: prompts (booking app + crew issues) for the router, commands for the gate threshold | 2 (done) |
| `skills/quality`, `prompts/quality.md` | /quality: 12-point checklist score (max 60) | 3 (done) |

Self-improvement lives in crew (`crew improve`).

Decisions: `docs/adr/`. How to contribute: `CONTRIBUTING.md`. Security: `SECURITY.md`.
