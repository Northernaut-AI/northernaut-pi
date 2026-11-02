# 0002. Sandbox bash in a per-job container

Date: 2026-11-02
Status: Accepted
Deciders: Furkan

## Context
Telloop CI already runs crew inside fix-runner's Docker sandbox. Local `crew run`, `crew board` and `crew improve` run steps on the host, so a bad shell command can touch anything the user can. Shell commands are where agents do the most damage.

## Decision
Pi stays on the host. Only the `bash` tool is isolated. crew starts one container per job with the job's checkout mounted at `/work` and no network, then sets `CREW_SANDBOX` (container name) and `CREW_SANDBOX_ROOT` (host folder). The `sandbox-bash` extension replaces `bash` with a tool whose commands run through `docker exec -i -w <folder under /work> <container> bash -c <command>`. The command is one argument and docker is spawned without a shell, so the host shell never parses it. A working folder outside `CREW_SANDBOX_ROOT` is refused. Without `CREW_SANDBOX` the extension does nothing.

## Options considered
- Whole Pi in Docker: strongest, but Pi's logins and settings live on the host, the model proxies differ, and Docker on Windows makes mounts and paths fragile.
- Tool-only isolation (chosen): small, keeps logins and the gate on the host, works the same on Windows through Git Bash.
- Nothing, rely on the gate: the gate can be fooled by new or disguised commands.

## Consequences
What stays on the host: Pi, logins, the permission gate, and `read`, `edit` and `write` (the gate already limits them to the project). Commands cannot reach the network or files outside the checkout. Killing the `docker exec` client on abort or timeout does not stop the process inside the container; crew removes the container when the job ends. Changes to `extensions/**` are Tier 2.
