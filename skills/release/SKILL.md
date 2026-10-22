---
name: release
description: Prepares a SemVer release (changelog, version bump, release branch and PR), stops for human approval, then tags and deploys. Use when asked to cut, prepare or ship a release.
---

# Release

1. Confirm main is green: CI passes, and the full test suite and lint pass locally. If not, stop.
2. List changes since the last tag: `git log <last-tag>..main --oneline`. If there is no tag, start from the first commit.
3. Pick the version with SemVer: breaking change = major, new feature = minor, fixes only = patch.
4. Update `CHANGELOG.md`, newest release first: `## <version> - YYYY-MM-DD` with Added, Changed, Fixed, Security (leave out empty sections).
5. Bump `version` in `package.json`. For Expo apps also bump `expo.version` in `app.json`.
6. Create branch `release/<version>`, commit, and open a PR to main.
7. Find the highest risk tier of the changed files using `risk-map.yml`.
8. STOP. Ask Furkan or his friend for approval (whoever sees it first) with the report below. Do nothing more until approved.
9. After approval: merge, tag `v<version>`, and deploy as described in `product-pack.yml`.
10. App store submissions (App Store, Google Play) stay manual. Never submit them.

## Report

```
## Release approval: v<version>
Main green: yes - <CI link or command>
Bump: major | minor | patch - <why>
PR: <link>
Changes:
- Added: ...
- Changed: ...
- Fixed: ...
- Security: ...
Highest tier: 0 | 1 | 2
Rollback: <how to undo, e.g. redeploy v<previous> / revert PR>
Waiting for approval (Furkan or friend).
```
