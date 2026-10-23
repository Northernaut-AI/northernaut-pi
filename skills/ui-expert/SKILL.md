---
name: ui-expert
description: Leads any frontend or UI work (pages, screens, components, forms, dashboards, design systems, UI reviews) by combining the Impeccable design skill with the Arc component library MCP. Use when building, changing, critiquing or reviewing user interface code.
---

# UI expert

Two tools, two jobs:

- **Impeccable** (skill `impeccable`, installed per machine in `~/.pi/agent/skills/impeccable`): design direction, UX critique, audits, copy, edge cases, and a design detector. Its commands: shape, critique, audit, polish, harden, clarify, adapt, layout, typeset and more (see its SKILL.md).
- **Arc** (MCP tools `mcp__arc__*`): ready React components and blocks, their docs ("when to use", "when not to"), Arc's rule files, and install commands.

If either one is missing on this machine, say so in one line and continue with the other. Never install either one yourself.

**Impeccable's launcher** (`<impeccable skill dir>/scripts/impeccable`, or `impeccable.cmd` on a Windows shell without `sh`) runs Impeccable's engine and downloads it into `~/.impeccable/bin` the first time. If no engine is there yet, ask the user before the first launcher call. If they say no, or the launcher fails, use Impeccable's own fallback (read `PRODUCT.md` and `DESIGN.md` directly) and say the detector was not run.

## Which rules win

1. The user's brief for this task.
2. The project's own `PRODUCT.md` and `DESIGN.md`.
3. **Arc project** (it has `components/arc/` or `@uiarc` in `components.json`): Arc's rules decide component choice, tokens, type, radii and motion. Load them with `mcp__arc__get_skill` (`INSTRUCTIONS` first, then `design`, `motion`, `accessibility`, `responsive` as needed). Impeccable still leads direction, critique, copy and edge cases. Where Impeccable's anti-pattern list disagrees with an Arc default (for example Inter for body text), Arc wins inside Arc components; note the conflict in your report.
4. **Not an Arc project**: Impeccable leads. Arc is a source of patterns only. Adding Arc to a project is a new dependency: propose it in the plan and wait for approval.

## Build or change UI

1. Run Impeccable setup (its SKILL.md, "Setup") so it loads `PRODUCT.md`, `DESIGN.md` and the surface brief. For new screens, use `shape` before code.
2. Before writing any component, search Arc (`mcp__arc__search_components`) and read the match (`mcp__arc__get_component`). Follow its "when not to use".
3. Use only documented props. Compose and wrap; never fork Arc internals or rebuild Pro source.
4. Installing components changes `package.json` and adds files. Get the command with `mcp__arc__get_install_command`, put it in the plan, and run it only after approval (the permission gate treats `package.json` as Tier 2).
5. Every data area needs loading, empty, error and success states.
6. Check the rendered result at 390, 768, 1024 and 1440 px: no sideways scroll, touch targets at least 44 px, reduced-motion path for every animation.

## Review UI changes

Use this with the `reviewer` skill on any diff that touches UI files. If a check cannot run (tool missing, download not approved), list it as "not run" and continue with the rest.

1. Arc projects: run Arc's review loop (`mcp__arc__get_skill` with `checklist`), including its grep sweeps.
2. Run Impeccable `audit` (technical: accessibility, performance, responsive) and, for new or redesigned screens, `critique`.
3. Run the Impeccable detector on the changed files through the launcher (`<launcher> detect --json <files>`; see "Impeccable's launcher" above). Exit 2 means findings.
4. Report each finding as a review item with file:line. Detector findings are evidence, not proof: confirm before marking [must].

## Never

- Install packages, run `shadcn add`, or change `package.json` without approval.
- Turn Impeccable telemetry back on (`IMPECCABLE_NO_TELEMETRY=1` is set on purpose).
- Use Impeccable live mode against a deployed site.
- Paste Arc Pro source into a project that does not have Arc Pro.
