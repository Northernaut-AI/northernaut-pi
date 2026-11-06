# Security

- Report a problem privately to Furkan or his friend (repo admins). Do not open a public issue.
- Never commit secrets. `.env*`, keys and tokens are Tier 2 for the permission gate and must stay out of git.
- Changes to `extensions/**` (the gate and the router) are Tier 2: they need a human approval.
- Crew steps (`CREW_ROLE` set) may not read or change crew's own state: all of `CREW_HOME` and `~/.crew` except `worktrees/` and `trials/`, by any tool, by name, relative path or symlink. The gate reads words, not programs: a path a script builds at run time is not caught, so run untrusted code in the sandbox (ADR 0002). See ADR 0003.
- Dependencies: CI runs `npm audit` on every PR once runtime dependencies exist.
