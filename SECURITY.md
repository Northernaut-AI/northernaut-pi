# Security

- Report a problem privately to Furkan or his friend (repo admins). Do not open a public issue.
- Never commit secrets. `.env*`, keys and tokens are Tier 2 for the permission gate and must stay out of git.
- Changes to `extensions/**` (the gate and the router) are Tier 2: they need a human approval.
- Crew steps (`CREW_ROLE` set) may not read or change crew's own state: all of `CREW_HOME` and `~/.crew` except `worktrees/` and `trials/`, by any tool, by name, relative path, glob, brace word or symlink. Shell features that hide where a command goes or what it runs are blocked for crew steps: `CDPATH`, `alias`, `shopt`, `trap`, `enable`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `eval`, `source`, `.`, and a `cd` in a loop or function. The gate reads words, not programs: a path a script builds at run time, and a dangling symlink, are not caught, so that relies on Jev and the sandbox (ADR 0002); run untrusted code in the sandbox. See ADR 0003.
- `CREW_TIER2_EXCLUDE` lowers protection on purpose. In a repo with no `risk-map.yml`, a person can remove built-in Tier 2 paths (for example `package.json`) for crew steps, and then an agent can change those files with no person approving. Only list paths where that is acceptable. It cannot remove the gate's own rules (`risk-map.yml`, `.pi/**`, `**/product-pack.yml`) or `.git`, it does nothing in a repo with a `risk-map.yml`, and person sessions ignore it. See ADR 0004.
- Dependencies: CI runs `npm audit` on every PR once runtime dependencies exist.
