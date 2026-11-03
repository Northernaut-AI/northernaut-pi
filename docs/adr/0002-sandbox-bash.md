# 0002. Sandbox bash in a per-job container

Date: 2026-11-02
Status: Accepted
Deciders: Furkan

## Context
Telloop CI already runs crew inside fix-runner's Docker sandbox. Local `crew run`, `crew board` and `crew improve` run steps on the host, so a bad shell command can touch anything the user can. Shell commands are where agents do the most damage.

## Decision
Pi stays on the host. Only the `bash` tool is isolated. crew starts one container per job with the job's checkout mounted at `/work` and no network by default (`network: "bridge"` in `.crew.json` `sandbox` turns it on), then sets `CREW_SANDBOX` (container name) and `CREW_SANDBOX_ROOT` (host folder). The `sandbox-bash` extension replaces `bash` with a tool whose commands run through `docker exec -i -w <folder under /work> <container> bash -c <command>`. The command is one argument and docker is spawned without a shell, so the host shell never parses it. A working folder outside `CREW_SANDBOX_ROOT` is refused. Without `CREW_SANDBOX` the extension does nothing.

## Options considered
- Whole Pi in Docker: strongest, but Pi's logins and settings live on the host, the model proxies differ, and Docker on Windows makes mounts and paths fragile.
- Tool-only isolation (chosen): small, keeps logins and the gate on the host, needs only `docker` on PATH (it is spawned directly, also on Windows).
- Nothing, rely on the gate: the gate can be fooled by new or disguised commands.

## Consequences
What stays on the host: Pi, logins, the permission gate, and `read`, `edit` and `write` (the gate already limits them to the project). Commands cannot reach the network (unless the repo sets `network: "bridge"`), the host's home folder or anything outside the mounted checkout.

Residual risk: the checkout is writable from the container, and it includes `.git` and tracked files. A command can write `.git/hooks/*` or `.git/config` (`core.hooksPath`, `core.fsmonitor`), and the next host `git` command would run that on the host. It can also edit Tier 2 files; the gate sees those only as host tool paths or command text, not what runs in the container. Mitigation lives in crew (task C3): it mounts `.git` read-only, and crew, not the agent, commits on the host with hooks disabled in sandbox mode. Tracked hook scripts in the working tree (for example `.githooks/`) remain a risk; they show up in the reviewed diff.

Killing the `docker exec` client on abort or timeout does not stop the process inside the container; crew removes the container when the job ends. Changes to `extensions/**` are Tier 2.
