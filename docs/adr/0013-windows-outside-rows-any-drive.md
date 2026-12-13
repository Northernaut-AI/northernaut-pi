# 0013. On Windows, an outside block or ask row with no drive covers every drive

Date: 2026-12-13
Status: Accepted
Deciders: Furkan Kaya (owner)

## Context
Outside rows (ADR 0008 4.3) name absolute paths. `liveOutsideRows` resolves a row with `resolve(stem)`. On Windows, `resolve("/")` gives the root of the drive of Pi's folder. So a `block` or `ask` row on `/` did not cover `C:\shared` when Pi ran on `D:`, and an `allow` row on `C:\shared` won. The first Windows CI run on a GitHub runner (checkout on `D:`, temp folder on `C:`) found this (#123).

## Decision
On Windows, a `block` or `ask` row written without a drive (`/`, `/*`, `/x`) covers that path on every drive: the drive is dropped from the row and from the path before the compare. An `allow` row keeps the one drive it resolves to.

## Options considered
- Resolve `/` against the command's folder: still one drive.
- Treat every row without a drive as every drive: an `allow` row would then reach wider than before.

## Consequences
- Block and ask rows are as strong as written on machines with more than one drive.
- No allow row reaches more than before.
- crew must refresh its copy of `gate-rules.ts` and the pin.

## Amendment (#124): UNC paths
A UNC path (`\\srv\share\x`) is a root too. `flatPath` now writes it in one case with `/` (`//srv/share/x`), as it does a drive path. A `block` or `ask` row with no drive drops the root (a drive or a `//srv/share` prefix) from the row and from the path before the compare, so it covers that path on every drive and every share, also when Pi runs from a share.

An `allow` row still keeps its one root. What changes for allow rows on a share:
- Before, a UNC path was compared with `\\` while a row without a star used `/`, so such an allow row matched only its own exact path. Now it matches the paths under it, as written.
- UNC paths now compare in one case and with `/`, as drive paths already did. So an allow row on a share also matches other cases and slash spellings of its paths. On a case-sensitive share (for example `\\wsl.localhost\...`) it can reach a folder that differs only in case.

The protected-folder check sees the same flattened form. So it also catches a protected folder on a share, and the parser now refuses an allow `/` or `/*` row when the home folder, crew's home or Pi's agent folder is on a share (the whole rules value is refused, so the gate fails closed).

Not covered: `\\?\UNC\srv\share\x`, `\\.\GLOBALROOT\...` and `/\srv\share` spellings. A block row on `/x` does not cover them, as before. No allow row covers them either, so such a path stays outside and is not allowed.
