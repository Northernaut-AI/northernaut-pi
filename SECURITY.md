# Security

## Reporting a vulnerability

Do not open a public issue, discussion or pull request for a security problem.

1. Go to the [Security tab of this repository](https://github.com/Northernaut-AI/northernaut-pi/security/advisories/new) and choose **Report a vulnerability**. GitHub keeps the report private between you and the maintainers.
2. Tell us what you found, how to reproduce it, and which commit or version you used.
3. We confirm that we got the report within 3 working days. We tell you our plan within 10 working days.
4. We fix the problem in a private fork, then publish the fix and a security advisory together. We name you in the advisory unless you ask us not to.

We treat these as security problems: a way around the permission gate, a way for a crew step to read or change crew's own state, a Tier 2 file changed with no person asked, a command that reads the environment and reaches Jev, and a leak of a secret or a token.

## Supported versions

| Version | Security fixes |
| --- | --- |
| The latest release and `main` | Yes |
| Older releases | No. Update to the latest release. |

## Security model

What the gate does, and where it ends.

- Never commit secrets. `.env*`, keys and tokens are Tier 2 for the permission gate and must stay out of git.
- Changes to `extensions/**` (the gate and the router) are Tier 2: they need a human approval.
- Crew steps (`CREW_ROLE` set) may not read or change crew's own state: all of `CREW_HOME` and `~/.crew` except `worktrees/` and `trials/`, by any tool, by name, relative path, glob, brace word or symlink. Shell features that hide where a command goes or what it runs are blocked for crew steps: `CDPATH`, `alias`, `shopt`, `trap`, `enable`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `eval`, `source`, `.`, and a `cd` in a loop or function. The gate reads words, not programs: a path a script builds at run time, and a dangling symlink, are not caught, so that relies on Jev and the sandbox (ADR 0002); run untrusted code in the sandbox. See ADR 0003.
- Jev rates damage, not secrets. A command that reads the process environment (`env`, `printenv`, `/proc/*/environ`, `process.env`, `os.environ` and the forms in ADR 0007) never goes to Jev: a crew step gets the plain unchecked refusal, which a person may grant; a person session is asked. A read-only compound command (`cd <project> && ls && cat package.json`) skips the Tier 2 check and Jev only when every part is read-only and every `cd` goes to the project root itself (a subfolder may hold a planted git repository whose config runs a program); for crew roles the whole command must still name no path outside it (ADR 0007). The path checks read a shell command as bash splits it, as PowerShell does, and with Git Bash's `\r` dropped, and block on any of the three. A name built at run time (`'e'+'nv'`) is not caught: keep secrets out of a step's environment and run untrusted code in the sandbox.
- `CREW_TIER2_EXCLUDE` lowers protection on purpose. In a repo with no `risk-map.yml`, a person can remove any built-in Tier 2 path except the gate's own rules for crew steps: `.env*`, `**/.env*`, `.github/**`, `package.json`, `**/package.json`, `.npmrc`, `**/.npmrc`, `**/.gitattributes`, `migrations/**`, `supabase/migrations/**`, `**/auth/**`, `**/payments/**` and `**/billing/**`. An agent can then change those files with no person approving. `.github/**` and `.env*` carry the most risk: a changed workflow runs with the repo's secrets once a person pushes the branch, and `.env*` files hold secrets. Only list paths where that is acceptable. It cannot remove the gate's own rules (`risk-map.yml`, `.pi/**`, `**/product-pack.yml`) or `.git`, it does nothing in a repo with a `risk-map.yml`, and person sessions ignore it. See ADR 0004.
- Dependencies: CI runs `npm audit` on every PR once runtime dependencies exist.
