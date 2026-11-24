# Software Quality Checklist — scoring guide

Source: the project's 12-point checklist (12 x 5 = 60). An item without evidence counts as 1.
Standards behind it: ISO/IEC 25010, 5055, 12207, 29119, 27001, 27701 + KVKK, 42010, OWASP ASVS.

Levels: 1 = no evidence, 2 = started, 3 = in place but partial, 4 = in place and enforced, 5 = enforced and measured.

## CRITICAL

1. **Clean code** — readable and consistent; no 1000-line "does everything" file.
   Evidence: linter/formatter config and it passes; largest source files (lines); consistent naming.
   5 = lint enforced in CI, no source file over ~400 lines, formatter enforced.
2. **SOLID** — dependency flows one way; the interface layer carries no business rules.
   Evidence: package/module layering (e.g. `apps/` -> `packages/core`), import direction, business logic outside UI/route files.
   5 = boundaries enforced by a lint rule or dependency-cruiser style check.
3. **Modular architecture** — clear module boundaries; shared code lives in a package, not copied.
   Evidence: workspaces/packages, duplicated code blocks, `risk-map.yml` folders match modules.
4. **Automated tests** — unit, integration and E2E, run against the same database type as production.
   Evidence: test files per layer, test command passes, E2E config (Playwright/Maestro), test DB = prod engine.
   5 = all three layers in CI with coverage reported.
5. **CI/CD** — no merge unless CI is green; deploy automatic and reversible.
   Evidence: workflow files, required checks / branch protection, deploy job, rollback step.
   Note: on GitHub Free private repos branch protection is unavailable; a local pre-push guard counts as 3 at most.
6. **Documentation** — setup in under 1 hour from the README; decisions written as ADRs.
   Evidence: README with requirements, setup, run, test; `docs/adr/` with numbered ADRs.
7. **Code review** — at least 1 approval on every PR; CODEOWNERS defined.
   Evidence: CODEOWNERS file, PR history with reviews, required-review setting, agent reviewer on a different model.
8. **Security** — 2FA, security headers, dependency scanning, encrypted offsite backup.
   Evidence: Dependabot/`npm audit`/scanner in CI, security headers config or test, secrets not committed (`.env` ignored), backup docs, RLS for Supabase.

## HIGH

9. **Performance** — query budget and cache used; latency measured.
   Evidence: budgets in `product-pack.yml`, caching code, latency metrics or tests.
10. **Versioning** — SemVer tag and CHANGELOG every release; backward compatibility kept.
    Evidence: git tags `vX.Y.Z`, `CHANGELOG.md`, version in `package.json`.
11. **Developer experience** — single-command setup, pre-commit hook, pinned Node/PHP versions.
    Evidence: setup script, `.nvmrc`/`.node-version`/`engines`/`packageManager`, hooks (`.githooks`, husky, lefthook), lockfile.
12. **Governance** — LICENSE, SECURITY.md, CONTRIBUTING and a written decision process.
    Evidence: those files exist and are not empty; decision process (ADRs + approval rule) documented.
