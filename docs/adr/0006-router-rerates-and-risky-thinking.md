# 0006. Router re-rates each user message; risky work thinks at high

Date: 2026-11-07
Status: Proposed
Deciders: Furkan

## Context
`northernaut/auto` (ADR 0001) asked Jev once, on the first message of a session. A session that starts with a question and moves on to a migration stayed on the first model, Haiku included. Jev's "risky" answer only kept a task off Haiku; risky work ran at whatever reasoning level the person picked.

## Decision
- Jev rates every new user message (`reason: "user"`), not only the first. The level can only go up: a harder rating moves the session to that level's planning model, and the next successful edit moves it to the implementation model, as before. An easier rating changes nothing.
- When Jev rates a message risky (probability 0.5 or more), the session thinks at least at `high` from then on. A higher level the person picked stays. A missing risky answer does not raise it.
- Pure rules in `extensions/lib/router-rules.ts` (`decideLevel` also returns `risky`, `isHigher`, `thinkingFor`), unit-tested.

## Options considered
- Rate only the first message (before): one Jev call per session, but a session that turns hard stays on a weak model.
- Re-rate and allow going down too: cheaper on easy follow-ups, but every switch is a prompt-cache miss, and a follow-up such as "now run the tests" would drop a hard task to Haiku.
- Re-rate, only up (chosen): one Jev call per user message (about 80 ms, near-zero cost; ADR 0001), and at most two upward switches per session.
- Use Opus for all risky work: stronger, but costs more on every risky step; higher reasoning on the same model is the cheaper first step.

## Consequences
Each user message costs one Jev call. A session whose level rises pays one cache miss per rise. Risky sessions cost more tokens for thinking. State saved before this change has no `risky` field and keeps the picked level. crew does not use this router (it sets a model per role), so crew is not affected.
