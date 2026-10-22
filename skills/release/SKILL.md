---
name: release
description: Prepares a SemVer release locally (risk check, changelog, version bump), stops for human approval, then pushes, merges, tags and deploys. Use when asked to cut, prepare or ship a release.
---

# Release

1. Confirm main is green: CI passes, and the full test suite and lint pass locally. If not, stop.
2. Check risk before changing any file. List changes since the last tag: `git log <last-tag>..main --oneline` and `git diff --name-only <last-tag>..main` (no tag: start from the first commit). Add the files the release will touch: `CHANGELOG.md`, `package.json`, `app.json`. Find the highest tier of all of them in `risk-map.yml`. If any Tier 2 path or action is involved, say so now and list it. Local prep (steps 4–7) is allowed because nothing leaves this machine; the step 8 approval is the Tier 2 approval and must name the Tier 2 items.
3. Pick the version with SemVer: breaking change = major, new feature = minor, fixes only = patch.
4. Do all prep locally. Create branch `release/<version>` from main.
5. Update `CHANGELOG.md`, newest release first: `## <version> - YYYY-MM-DD` with Added, Changed, Fixed, Security (leave out empty sections).
6. Bump `version` in `package.json`. For Expo apps also bump `expo.version` in `app.json`.
7. Commit on `release/<version>`. Do not push and do not open a PR.
8. STOP. Ask Furkan or his friend for approval (whoever sees it first) with the report below. Do nothing more until approved.
9. After approval: push the branch, open the PR, merge, tag `v<version>`, and deploy as described in `product-pack.yml`.
10. App store submissions (App Store, Google Play) stay manual. Never submit them.

## Report

```
## Release approval: v<version>
Main green: yes - <CI link or command>
Bump: major | minor | patch - <why>
Branch: release/<version> (local, not pushed)
Changes:
- Added: ...
- Changed: ...
- Fixed: ...
- Security: ...
Highest tier: 0 | 1 | 2
Tier 2 items: <paths and actions, or "none">
Rollback: <how to undo, e.g. redeploy v<previous> / revert PR>
Waiting for approval (Furkan or friend).
```
