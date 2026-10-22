# Security

- Report a problem privately to Furkan or his friend (repo admins). Do not open a public issue.
- Never commit secrets. `.env*`, keys and tokens are Tier 2 for the permission gate and must stay out of git.
- Changes to `extensions/**` (the gate and the router) are Tier 2: they need a human approval.
- Dependencies: CI runs `npm audit` on every PR once runtime dependencies exist.
