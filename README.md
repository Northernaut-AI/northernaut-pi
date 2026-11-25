<p align="center">
  <img src="docs/assets/banner.jpg" alt="northernaut-pi: a permission gate, a model router and skills for the Pi coding agent" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="Licence: Apache-2.0" src="https://img.shields.io/badge/licence-Apache--2.0-2f6f5e"></a>
  <img alt="Status: alpha" src="https://img.shields.io/badge/status-alpha-e8b04a">
  <img alt="Pi 1.5" src="https://img.shields.io/badge/pi-1.5-7fb7a4">
  <a href="https://github.com/Northernaut-AI/crew"><img alt="Used by crew" src="https://img.shields.io/badge/used%20by-crew-14161a"></a>
</p>

<p align="center">
  <a href="#install"><b>Install</b></a> ·
  <a href="#how-the-gate-decides"><b>How the gate decides</b></a> ·
  <a href="docs/reference.md"><b>Reference</b></a> ·
  <a href="CONTRIBUTING.md"><b>Contributing</b></a>
</p>

northernaut-pi is a package for [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), the coding agent. Install it once, and every Pi session in every project gets a **permission gate**, a **model router** and a set of **skills and prompts**. Improve a skill here once, and every project gets the better version. It is also the gate that [crew](https://github.com/Northernaut-AI/crew) runs its agents behind.

> [!NOTE]
> **Status: alpha.** The maintainers use it every day with crew. The gate rules and the settings can still change between minor versions. Read [SECURITY.md](SECURITY.md) for what the gate catches and what it does not. northernaut-pi is not part of the upstream Pi project.

## What you get

| Part | What it does |
| --- | --- |
| 🛡️ **Permission gate** | Checks every tool call before it runs. Known-safe commands run at once. Tier 2 files (CI, `package.json`, `.env*`, the gate itself) and risky commands need a person. Other commands go to Jev first. |
| 🧭 **Jev router** (`northernaut/auto`) | Rates each request as trivial, standard or hard. Trivial work runs on Haiku, standard work on Sonnet, and hard work plans on Opus and builds on Sonnet. Risky work (auth, money, schema, production) is never trivial. |
| 📦 **Sandbox bash** | Runs Pi's `bash` tool inside a Docker container when crew asks for it. |
| 🧰 **Skills and prompts** | planner, researcher, reproducer, fixer, implementer, reviewer, release, writer, doc-adr, ui-expert and quality, with `/plan`, `/fix`, `/review`, `/release` and more. |

## How the gate decides

```mermaid
flowchart LR
    C(["Tool call<br/>bash · read · write · edit"]) --> K{"Gate rules"}
    K -- "known-safe" --> RUN(["✅ Runs"])
    K -- "Tier 2 file, outbound,<br/>secrets, crew's state" --> P(["✋ A person decides<br/>(crew steps: refused)"])
    K -- "unknown command" --> J{"🧭 Jev rates it"}
    J -- "safe" --> RUN
    J -- "not sure, or no key" --> P
```

What the gate cannot follow, it blocks: `eval`, `source`, a `cd` it cannot place, a `~user` word, and the like. For crew's agents the gate is stricter. They cannot push, merge, read crew's own state or make a nested git repo. The [reference](docs/reference.md) lists every rule.

## Install

You need Node.js 24 (22.19 at least), Pi 1.5, and Git Bash on Windows. Docker is optional; you need it only for crew's sandbox.

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.2
pi install git:github.com/Northernaut-AI/northernaut-pi
pi                                 # then /login for your model providers
```

That is all. The gate is on in every Pi session from now on.

| To | Do |
| --- | --- |
| Use the router | Start Pi with `pi --model northernaut/auto` |
| Let Jev rate unknown commands | Set `TYPESAFE_API_KEY`. Without it, those commands come to you. |
| Plan, fix or review | Type `/plan`, `/fix` or `/review` in Pi |
| Run agent teams with approvals | Install [crew](https://github.com/Northernaut-AI/crew) |

## Develop

```sh
sh scripts/setup.sh    # git hooks (no direct pushes to main) and tests
npm test               # unit tests; the e2e tests need NPI_E2E_PI=<path to pi>
npm run typecheck      # after the install line in .github/workflows/ci.yml (ADR 0005)
```

| Folder | What |
| --- | --- |
| `extensions/` | `permission-gate`, `jev-router`, `sandbox-bash`. Pure logic is in `extensions/lib/` and has unit tests. |
| `skills/`, `prompts/` | The skills and the prompt templates that Pi loads |
| `evals/` | The Jev test sets for the router and the gate threshold |
| `tests/` | `node --test`: a test for each gate rule, e2e tests in `tests/e2e/` |
| `docs/adr/` | Why the gate, the router and the sandbox work the way they do |

Agent rules for this repo are in [AGENTS.md](AGENTS.md).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it has the tests to run, the tiers that decide who approves a change, and the sign-off we ask for. A change to the gate needs a matching change in crew, because crew keeps a copy of `extensions/lib/gate-rules.ts`. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Do not open a public issue for a vulnerability. Report it privately as [SECURITY.md](SECURITY.md) explains.

## Licence

Copyright 2026 Northernaut-AI and the northernaut-pi contributors. Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE).
