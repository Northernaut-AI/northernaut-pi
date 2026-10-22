---
name: doc-adr
description: Records an architecture decision as a numbered one-page ADR in docs/adr/. Use when a technical decision is made or changed (library, pattern, service, data model), or when asked to write an ADR.
---

# Doc ADR

1. List `docs/adr/`. The next number is the highest number + 1, four digits (the first is 0001). Create the folder if it is missing.
2. Name the file `docs/adr/NNNN-kebab-title.md`, e.g. `0003-use-expo-router.md`.
3. Fill in the template below. Keep it to one page.
4. Status starts as Proposed. It becomes Accepted when the deciders agree.
5. Never edit an Accepted decision. To change it, write a new ADR. In the old one, change only the status to `Superseded by NNNN`.
6. List at least two options considered, with why each was or was not chosen.
7. Consequences: the good and the bad, including follow-up work.

## Template

```markdown
# NNNN. <Title>

Date: YYYY-MM-DD
Status: Proposed | Accepted | Superseded by NNNN
Deciders: <names>

## Context
<the problem and the forces at play>

## Decision
<what we decided, in one or two sentences>

## Options considered
- <option A> - <pros / cons, why chosen or not>
- <option B> - <pros / cons, why chosen or not>

## Consequences
<what gets easier, what gets harder, follow-up work>
```
