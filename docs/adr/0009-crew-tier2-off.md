# 0009. Crew may turn Tier 2 off for a job: `CREW_TIER2_OFF`

Date: 2026-11-13
Status: Accepted
Deciders: oecer

## Context
crew has a headless mode (crew ADR 0036): the owner wants jobs to run with no person, also when they change Tier 2 files. crew can lift built-in defaults with `CREW_TIER2_EXCLUDE` (ADR 0004). It cannot lift a repo's `risk-map.yml` entries or the always-Tier-2 entries (`risk-map.yml`, `.pi/**`, `**/product-pack.yml`). A worker step then gets a refusal for each such edit, and the job cannot do the work.

## Decision
For crew roles only, `CREW_TIER2_OFF=1` makes `tier2Globs` return only crew's own `CREW_TIER2_GLOBS`. The map, the defaults and the always-Tier-2 entries are not Tier 2 for that step. Any other value changes nothing. A person session never reads it. Every other check stays: crew state (the panel token), outbound commands, credential files, dangerous patterns, Jev. The gate marker echoes `vars.CREW_TIER2_OFF: { set }`, true only when the gate reads it as on.

## Options considered
- An exclude that may name the always-Tier-2 entries and the map: crew would have to send the map's entries back, and the map can change during a job.
- One variable that turns the rest off (chosen): one thing to send, one thing to echo. An older gate ignores it and stays stricter.
- Do nothing: crew's headless mode cannot finish a job that touches Tier 2.

## Consequences
A crew step with `CREW_TIER2_OFF=1` can change `.pi/**`, so it can change this gate's own Pi settings for later sessions in that checkout. crew sends it only when its owner turned the Tier 2 gate row off or turned headless mode on. The crew state check is not in Tier 2, so a step still cannot read the panel token or crew's settings.
