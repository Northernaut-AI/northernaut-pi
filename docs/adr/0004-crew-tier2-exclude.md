# 0004. Crew may remove built-in Tier 2 defaults: `CREW_TIER2_EXCLUDE`

Date: 2026-11-06
Status: Proposed
Deciders: Furkan

## Context
ADR 0003 lets crew add Tier 2 globs to the gate (`CREW_TIER2_GLOBS`) and says it never removes one. In a repo with no `risk-map.yml` the gate uses its built-in `DEFAULT_TIER2`, which holds `package.json` and `**/package.json`. In some repos a change to `package.json` is routine, and a person wants crew steps to make it without an approval. Crew's settings could drop the path from crew's own checks, but the gate would still refuse the worker in every round (Northernaut-AI/crew#143). The owner decided that a person may remove a built-in Tier 2 path for crew steps, and accepted the risk: an agent can then change those files with no person approving.

## Decision
- **`CREW_TIER2_EXCLUDE`**: a JSON array of strings, read only with `CREW_ROLE` set. Person sessions never read it. It is parsed like `CREW_TIER2_GLOBS`: each entry trimmed; an entry that is not a string, is empty or is over 200 characters is dropped; at most 100 entries; bad JSON or not an array means no excludes. Any error while reading it means no excludes.
- **Exact entries only.** An exclude removes the `DEFAULT_TIER2` entry that is equal to it (after trimming). It is not a pattern: `package.json` removes the `package.json` entry, not `**/package.json`. Because `**/` also matches no folder, `**/package.json` still protects every `package.json`, the root one included, until both entries are listed. An entry that is not in `DEFAULT_TIER2` does nothing.
- **Never removable:** the always-Tier-2 entries (`risk-map.yml`, `.pi/**`, `**/product-pack.yml`), which protect the gate's own rules and the CI allowlist, and `.git` (a segment rule, not a glob). An exclude that names one of them is ignored.
- **Only the defaults.** With no `risk-map.yml`, the gate takes `DEFAULT_TIER2`, removes the excludes, then adds `CREW_TIER2_GLOBS`. So an added glob wins over an exclude: the lists add up, as ADR 0003 says. With a `risk-map.yml`, the excludes are ignored: the map is the repo owners' decision, and crew's added globs are crew's.
- **Same list for every tool.** `isTier2Path` (edit, write) and `tier2PathsInCommand` (bash, powershell) get the excludes through their existing `extraGlobs` argument, as `{ add, exclude }`. A plain array still means added globs only, so callers that pass an array keep working.

## Options considered
- Keep "never removes" (ADR 0003): safe, but crew's `tier2Exclude` setting cannot work, and a person who wants `package.json` changes unattended must write a `risk-map.yml`.
- Exclude by pattern (an exclude glob removes every default it matches): one entry would also drop `**/package.json`, more than the person named.
- Exact entries of `DEFAULT_TIER2`, never the always-Tier-2 ones, never a map's (chosen): the person removes exactly what they list, and the gate's own rules stay.
- Let excludes also remove `risk-map.yml` entries: crew would override the repo owners' map.

## Consequences
- In a repo with no `risk-map.yml`, a crew step can change an excluded default path with no person approving. Every default except the gate's own rules can be excluded; `.github/**` (workflows run with the repo's secrets) and `.env*` (secrets) carry the most risk. That is the accepted risk. Crew shows the removed built-ins in its panel with a warning (crew#143).
- The gate's own rules (`risk-map.yml`, `.pi/**`, `**/product-pack.yml`, `.git`) cannot be removed by crew, for any session.
- A repo with a `risk-map.yml` is not affected. To change its Tier 2 list, change the map.
- Crew must pass the same list it shows. The env contract is in the README section "Permission gate in crew CI".
- This revises the "never removes" sentence of ADR 0003 for the defaults only. The rest of ADR 0003 is unchanged.
