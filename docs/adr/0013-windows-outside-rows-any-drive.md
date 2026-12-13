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
