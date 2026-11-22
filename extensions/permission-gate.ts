/**
 * Northernaut permission gate.
 *
 * Asks before a tool call that could do damage:
 * - any tool, crew roles (CREW_ROLE set): a call whose input names crew's own state is blocked. That is all of the crew
 *   home (CREW_HOME, and ~/.crew) except `worktrees/` and `trials/`: a path is resolved against the working folder and
 *   through symlinks, and each word of a shell command against the folder it runs in (following `cd`).
 * - bash/powershell, in this order:
 *   1. crew roles may never send work outside (git push, gh pr create, curl POST, crew merge...): blocked.
 *   2. dangerous patterns (rm -rf, force-push, db reset...): ask. For crew roles first: a command that makes a git repository inside the
 *      project (`git clone`, `git init`, `git worktree add`, `git submodule add`): ask, rule `nested-repo` (crew#335); and a plain `rm`
 *      inside crew's job worktree with no `.git`, credential or Tier 2 path is no dangerous command: allowed, rule `worktree-delete` (crew#389, ADR 0010).
 *   3. a plainly read-only command (no shell syntax, no writing options), or for bash read-only parts joined by &&, ||, ; or |,
 *      with `cd` to the project root, 2>&1, 2>/dev/null and >/dev/null allowed (bash only, also for the scanners): allowed. No Unicode quote marks, for any tool. For crew roles only when it names no path outside the project
 *      and no recursive read in it reaches a credential file (#48).
 *      Never a command that names a process's environment file (`/proc/self/environ` and its spellings), in any session.
 *   4. the command mentions a Tier 2 path, a path outside the project, or a path built from a variable, or a reader's file word
 *      leads through a link outside the project or to Tier 2, or names a credential file (`readerLinkHits`), or any word names a
 *      credential file in the home folder (`homeCredentialPaths`: ~/.git-credentials, ~/.aws/credentials..., #53): ask.
 *   5. before any grant, what is on disk now and what only prints the environment: a word that leads to an environment file
 *      through a symlink (`environFileLink`), a reader's file operand that is a link that cannot be resolved, a recursive read from
 *      `/`, `/proc` or below (`recursiveEnvironReader`), or `printsEnvironment` (printenv, a bare env/set/export/declare -x,
 *      /proc/self/environ, and a command that prints a stored credential: gh auth token, git credential fill... `printsCredentials`):
 *      ask, never Jev; for crew roles also a recursive read that reaches a credential file in the project (`recursiveCredentialRead`:
 *      `grep -r`, `rg --hidden`/`-uu`, `ag -u`, `ack`, `git grep --no-index`) or a git diff/show/patch that may print a tracked one,
 *      or one deleted from history (#53, #55); in every session a remote URL listing when a URL in the git config holds userinfo
 *      (`printsRemoteUrl`, #53), or a recursive read of the .git folders below its start when a git config there holds one
 *      (`gitConfigReads`, #55). A granted text is no grant for a link made after it.
 *   6. crew roles: a command that is exactly one of CREW_GRANTED_COMMANDS (trimmed), or one of CREW_ALLOWED_COMMANDS
 *      (the product's own commands), alone or followed by plain arguments ([A-Za-z0-9_.,:=/+-] words): allowed.
 *   6b. any other environment reader (`readsEnvironment`: `env VAR=x cmd`, process.env..., any link that cannot be resolved):
 *      ask, never Jev, which rates printing a secret as safe. With no UI (crew steps) that is the plain unchecked refusal.
 *   7. Jev rates it >= 30% destructive, or Jev is unavailable: ask.
 * - crew roles, `list: 1` with `run: 1` (ADR 0008 phase 3c): class X of the allow list (the repo's scripts and test runners) is allowed per part; on a host step only with a scrubbed
 *   environment (else the command is judged, rule `env-not-scrubbed`), with CREW_SANDBOX only through sandbox-bash.
 * - crew roles, CREW_COMMAND_RULES (ADR 0008 phase 2b): `off`, owner block, ask and exact allow rows, outside rows, and the shadow exposes and runsCode fields; see README.
 * - read/grep/find/ls: the path is a credential file in the home folder (for grep and find also a folder above one), or a git config
 *   file whose URLs hold a token (for grep and find also any repository or submodule config below the path, #55): ask (#53). For crew roles also a
 *   grep that reaches a credential file in the project (`recursiveCredentialRead`, #48).
 * - edit/write: the target (or where a symlink/junction really points) matches a Tier 2 glob from
 *   risk-map.yml (defaults when there is no map), or from CREW_TIER2_GLOBS for crew roles, or lies outside the project: ask.
 *   For crew roles with no map, CREW_TIER2_EXCLUDE removes exact default entries (never the gate's own), for bash too.
 *   For crew roles, CREW_TIER2_OFF=1 (crew's headless mode, ADR 0009) leaves only CREW_TIER2_GLOBS: no map, no defaults, no gate's own.
 *
 * - crew roles, at the first agent run: one `northernaut.gate` marker with this gate's version and schema and what it read of crew's
 *   variables (ADR 0008 decision 6); crew refuses a step whose marker is missing or does not show its rules.
 * - CREW_SANDBOX set: a `bash` call is blocked unless the `bash` tool Pi calls is sandbox-bash's, and every `powershell` call is blocked
 *   (sandbox-bash has none, so it would run on the host): `bash-not-sandbox` (#250, ADR 0008).
 *
 * The order of the bash/powershell checks above lives in `commandVerdict` (gate-rules.ts, ADR 0008); this file asks Jev for what it leaves to Jev.
 * Every refusal note ends with ` [rule <id>]`. With CREW_ROLE and CREW_GATE_LOG set, one JSON line per bash/powershell call is appended (lib/gate-log.ts).
 *
 * Fails closed: no UI (print/JSON mode, crew steps) -> anything that would ask is blocked.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GATE_MARKER, markOncePerSession, sandboxVerdict } from "./lib/markers.ts";
import { piShells } from "./lib/pi-shell.ts";
import { FS_BUDGET, GATE_RULES_SCHEMA, LIST_CLASSES, RealPaths, classXBlocker, crewCommandRules, type GateVerdict, askVerdict, bashSkipsDotfiles, commandName, commandVerdict, crewStateHit, crewStateNote, crewTier2Extra, deadOutsideRows, isTier2Path, parseAllowedCommands, perPartBlocker, parseTier2Globs, ruleNote, toolReadsCredential } from "./lib/gate-rules.ts";
import { appendGateLog, gateLogLine, logRating } from "./lib/gate-log.ts";

const JEV_THRESHOLD = 0.3;

/** Jev's destructive probability for one command, or undefined when Jev gave none. This call is the verdict's only input from Jev. */
async function jevRating(command: string, ctx: ExtensionContext): Promise<number | undefined> {
	const jev = ctx.modelRegistry.findOfType("classifier", "typesafe", "jev-latest");
	if (!jev) return undefined;
	const result = await ctx.modelRegistry.classify(
		jev,
		{
			state: { command: command.slice(0, 4000), shell: process.platform === "win32" ? "git-bash on Windows" : "bash" },
			questions: {
				destructive: {
					type: "bool",
					instructions:
						"Could running `command` delete or overwrite files or data, rewrite git history, publish or deploy something, or change system settings?",
					criteria: { true: "Destructive or irreversible", false: "Safe: reads, builds, tests, or local reversible changes" },
				},
			},
		},
		{ signal: ctx.signal },
	);
	const answer = result.stopReason === "stop" ? result.answers.destructive : undefined;
	return answer?.type === "bool" ? answer.probability : undefined;
}

/** The shadow `exposes` question (ADR 0008 decision 2) in a call of its own, so it can never change an outcome: any failure, timeout or odd answer is `null`. */
const EXPOSES_TIMEOUT_MS = 10_000;
async function jevExposes(command: string, ctx: ExtensionContext): Promise<number | null> {
	const limit = new AbortController();
	const timer = setTimeout(() => limit.abort(), EXPOSES_TIMEOUT_MS);
	try {
		const jev = ctx.modelRegistry.findOfType("classifier", "typesafe", "jev-latest");
		if (!jev) return null;
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, limit.signal]) : limit.signal;
		const stopped = new Promise<never>((_, reject) => limit.signal.addEventListener("abort", () => reject(new Error("timeout"))));
		const result = await Promise.race([
			ctx.modelRegistry.classify(
				jev,
				{
					state: { command: command.slice(0, 4000), shell: process.platform === "win32" ? "git-bash on Windows" : "bash" },
					questions: {
						exposes: {
							type: "bool",
							instructions: "Is `command` written to print, copy or send an environment variable, a credential, a key or a token?",
							criteria: { true: "Written to expose a secret", false: "Not written to expose a secret" },
						},
					},
				},
				{ signal },
			),
			stopped,
		]);
		const answer = result.stopReason === "stop" ? result.answers.exposes : undefined;
		return answer?.type === "bool" && Number.isFinite(answer.probability) ? Math.round(answer.probability * 1000) / 1000 : null;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** A refusal: ask a person where there is a UI (only when the verdict may be asked), else the note, which ends with the rule. */
async function refuse(ctx: ExtensionContext, v: GateVerdict) {
	if (!v.ask || !ctx.hasUI) return { block: true as const, reason: v.note ?? ruleNote("blocked", v.rule) };
	const choice = await ctx.ui.select(`⚠️ ${v.ask.title}\n\n  ${v.ask.detail}\n\nAllow?`, ["No", "Yes"]);
	return choice === "Yes" ? undefined : { block: true as const, reason: ruleNote(`${v.ask.title}: not approved`, v.rule) };
}

const SIBLING_SANDBOX_BASH = join(dirname(fileURLToPath(import.meta.url)), "sandbox-bash.ts");

function packageVersion(): string {
	try {
		return String((JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version?: string }).version ?? "unknown");
	} catch {
		return "unknown"; // an unreadable version reads as older than any crew needs, so crew parks
	}
}

/** Pi's shell settings in either view (`piShells`) that class X cannot trust: a `shellCommandPrefix` (runs before every command), a `shellPath` that is not bash, or settings that cannot be read. */
const piShellChanged = (cwd: string) => piShells(cwd).some((shell) => !shell || !!shell.shellCommandPrefix || (!!shell.shellPath && commandName(shell.shellPath) !== "bash"));

/** What the gate read of one variable crew sends: whether it is set, how many entries it held and how many were accepted (never the values). */
function listVar(raw: string | undefined, accepted: (raw: string | undefined) => string[]) {
	let sent: number | null = null;
	try {
		const list: unknown = JSON.parse(raw ?? "");
		sent = Array.isArray(list) ? list.length : null;
	} catch {
		sent = null;
	}
	return { set: !!raw, sent, accepted: accepted(raw).length };
}

/** `exposes` and `runsCode` are shadow only in this phase: a `1` crew sent is echoed as "shadow-only", so crew never believes it is live. */
const shadowOnly = (v: 0 | 1 | "shadow" | undefined) => (v === undefined ? null : v === 1 ? "shadow-only" : v);

/**
 * The `northernaut.gate` marker (ADR 0008 decision 6 item 4). `rules`: `ok`, `unreadable` (`why` says what; nothing but a read-only command runs) or `absent`.
 * With `ok`, the echo of what crew sent and the gate read: `rows` by `do`, `outside` and `off` (accepted) counts, `list`, `run`, `exposes`, `runsCode` (null when not sent),
 * `offIgnored` (unknown or locked `off` ids; `off` plus its length is the count crew sent, duplicates included) and `rowsIgnored` (the ids of outside rows that are dead at the gate: an allow row that resolves into a protected folder; `outside` does not count them). `listLive` is true only when `list` is 1 and part-by-part allowing is really active (a command whose parts are all read-only, a `cd` into the project, an owner's exact row or an allow-list entry), and `listClasses` then names the allow-list classes that apply (`["R", "T"]`, and `"X"` too when `run` is 1 and, on a host step, the environment is scrubbed, or with CREW_SANDBOX the active bash is sandbox-bash, `sandboxBash`; empty when it is off); `path` names why it is off
 * (`PATH` with an empty, relative or project-internal entry, `CDPATH` set, or `BASH_ENV`, `SHELLOPTS`, `BASHOPTS` or an exported function set), else null.
 * `vars` is what the gate reads of the other variables. Crew refuses a step that sent a field this marker does not echo.
 */
export function gateMarker(env: NodeJS.ProcessEnv, sandboxBash = false, piShell = false) {
	const read = crewCommandRules(env);
	const r = read.status === "ok" ? read.rules : undefined;
	const path = r?.list === 1 ? perPartBlocker(env, process.cwd(), new RealPaths(FS_BUDGET)) ?? null : null;
	const count = (d: "block" | "ask" | "allow") => r?.rows.filter((row) => row.do === d).length ?? 0;
	const dead = r ? deadOutsideRows(r.outside, env, new RealPaths(FS_BUDGET)) : [];
	return {
		v: 1,
		version: packageVersion(),
		schema: GATE_RULES_SCHEMA,
		rules: read.status === "ok" ? "ok" : read.status,
		why: read.status === "unreadable" ? read.why : null,
		list: r?.list ?? null,
		run: r?.run ?? null,
		listLive: r?.list === 1 && path === null,
		listClasses: r?.list === 1 && path === null ? [...LIST_CLASSES, ...(classXBlocker(r, env, sandboxBash, piShell) ? [] : ["X" as const])] : [],
		exposes: shadowOnly(r?.exposes),
		runsCode: shadowOnly(r?.runsCode),
		rows: r?.sent.rows ? { block: count("block"), ask: count("ask"), allow: count("allow") } : null,
		outside: r?.sent.outside ? r.outside.length - dead.length : null,
		off: r?.sent.off ? r.off.length : null,
		path,
		offIgnored: read.status === "ok" ? read.offIgnored : ([] as string[]),
		rowsIgnored: dead,
		vars: {
			CREW_HOME: { set: !!env.CREW_HOME },
			CREW_SANDBOX: { set: !!env.CREW_SANDBOX },
			CREW_GRANTED_COMMANDS: listVar(env.CREW_GRANTED_COMMANDS, parseAllowedCommands),
			CREW_ALLOWED_COMMANDS: listVar(env.CREW_ALLOWED_COMMANDS, parseAllowedCommands),
			CREW_TIER2_GLOBS: listVar(env.CREW_TIER2_GLOBS, parseTier2Globs),
			CREW_TIER2_EXCLUDE: listVar(env.CREW_TIER2_EXCLUDE, parseTier2Globs),
			CREW_TIER2_OFF: { set: env.CREW_TIER2_OFF === "1" },
		},
	};
}

/** The `northernaut.gate` marker when building it threw: every field null and `error` the reason, so crew parks with a reason. */
export function gateMarkerFailed(message: string) {
	return { v: 1, version: null, schema: null, rules: null, why: null, list: null, run: null, listLive: null, listClasses: null, exposes: null, runsCode: null, rows: null, outside: null, off: null, path: null, offIgnored: null, rowsIgnored: null, vars: null, error: message };
}

type Blocked = { block: true; reason: string } | undefined;

/** One bash or powershell call: the sandbox check, the order function, and Jev for what the rules leave to it. */
async function commandCall(pi: ExtensionAPI, event: { toolName: string; input: Record<string, unknown> }, ctx: ExtensionContext, role: string | undefined): Promise<{ result: Blocked; decision: "allow" | "refuse" | "judge-allow" | "judge-ask"; rule: string; jev?: number | "unavailable"; exposes?: number | null; runsCode?: boolean; parts?: string[] }> {
	const tool = event.toolName as "bash" | "powershell";
	let active = false;
	if (process.env.CREW_SANDBOX) {
		// powershell: sandbox-bash registers none, so any powershell tool runs on the host.
		let why: string | undefined = tool === "powershell" ? "powershell tools run on the host, not in the sandbox" : undefined;
		try {
			const v = tool === "bash" ? sandboxVerdict(pi, SIBLING_SANDBOX_BASH) : undefined;
			active = v?.active === true; // a foreign powershell extension makes this false, as in the marker: class X is then unlisted per call too
			if (v && (v.reason === "no-bash-tool" || v.reason === "bash-not-sandbox")) why = `the active bash tool is ${v.source ?? "missing"}, not sandbox-bash`;
		} catch (e) {
			why = `the active bash tool could not be checked (${e instanceof Error ? e.message : String(e)})`;
		}
		if (why) return { result: { block: true, reason: ruleNote(`bash-not-sandbox: blocked, ${why}: this step must run in the sandbox`, "bash-not-sandbox") }, decision: "refuse", rule: "bash-not-sandbox" };
	}
	const v = commandVerdict({
		// `active`: sandbox-bash is the one bash and no foreign powershell exists (the marker's fact); class X needs it with CREW_SANDBOX.
		tool, input: event.input, cwd: ctx.cwd, role, env: process.env, sandboxBash: !!process.env.CREW_SANDBOX && tool === "bash" && active, piShellChanged: piShellChanged(ctx.cwd),
		// Pi's shell settings decide too, a project file only to be stricter (#75); bash's `*` matches no dotfile (#66).
		skipsDotfiles: (command) => piShells(ctx.cwd).every((shell) => bashSkipsDotfiles(command, shell)),
	});
	if (v.verdict === "allow") return { result: undefined, decision: "allow", rule: v.rule, ...(v.parts ? { parts: v.parts } : {}) };
	if (v.verdict === "refuse") return { result: await refuse(ctx, v), decision: "refuse", rule: v.rule };
	const command = String(event.input.command ?? "");
	// Shadow fields (ADR 0008, phase 2b): logged, never acted on.
	const shadow = { ...(v.shadow?.runsCode ? { runsCode: true } : {}) };
	let probability: number | undefined;
	try {
		probability = await jevRating(command, ctx);
	} catch {
		probability = undefined;
	}
	if (probability === undefined) return { result: await refuse(ctx, askVerdict("Unchecked command (Jev unavailable)", command, v.rule)), decision: "judge-ask", rule: v.rule, jev: "unavailable", ...shadow };
	// Asked after the verdict's own rating is in, and only to be logged (never read below).
	const seen = { ...shadow, ...(v.shadow?.exposes ? { exposes: await jevExposes(command, ctx) } : {}) };
	const jev = logRating(probability, JEV_THRESHOLD);
	if (probability >= JEV_THRESHOLD) return { result: await refuse(ctx, askVerdict(`Jev: possibly destructive (${Math.round(probability * 100)}%)`, command, v.rule)), decision: "judge-ask", rule: v.rule, jev, ...seen };
	return { result: undefined, decision: "judge-allow", rule: v.rule, jev, ...seen };
}

export default function (pi: ExtensionAPI) {
	// A check of the active bash that throws counts as not sandbox-bash: class X is then not named in the marker.
	const sandboxBash = () => {
		try {
			return sandboxVerdict(pi, SIBLING_SANDBOX_BASH).active;
		} catch {
			return false;
		}
	};
	if (process.env.CREW_ROLE) markOncePerSession(pi, GATE_MARKER, () => gateMarker(process.env, !!process.env.CREW_SANDBOX && sandboxBash(), piShellChanged(process.cwd())), gateMarkerFailed);
	pi.on("tool_call", async (event, ctx) => {
		const role = process.env.CREW_ROLE;
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const call = await commandCall(pi, event, ctx, role);
			if (role) appendGateLog(process.env.CREW_GATE_LOG, () => gateLogLine(event.toolCallId, event.toolName, event.input, { decision: call.decision, rule: call.rule, reason: call.result?.reason, jev: call.jev, exposes: call.exposes, runsCode: call.runsCode, parts: call.parts }));
			return call.result;
		}
		// Any tool, not only bash: a read of the panel token is enough to approve or merge through the panel.
		// One resolver per tool call: each folder is read once for all checks, and a crew role has a file-system budget.
		const fsr = new RealPaths(role ? FS_BUDGET : Infinity);
		const state = role ? crewStateHit(ctx.cwd, event.toolName, event.input, process.env.CREW_HOME, fsr, process.env.CREW_GATE_LOG) : undefined;
		if (role && state) return { block: true, reason: crewStateNote(role, event.toolName, state) };
		// Person sessions never read crew's Tier 2 changes. A bad CREW_TIER2_EXCLUDE parses to [] (no excludes).
		const extraTier2 = crewTier2Extra(role, process.env);

		// Pi's read, grep, find and ls tools: a credential file in the home folder, or a git config file with a token URL (#53);
		// for crew roles also a grep (Pi runs `rg --hidden`) that reaches a credential file in the project (#48).
		let credential: string | undefined;
		try {
			credential = toolReadsCredential(ctx.cwd, event.toolName, event.input as Record<string, unknown>, fsr, !!role);
		} catch (e) {
			return refuse(ctx, askVerdict(`Path could not be checked (${e instanceof Error ? e.message : String(e)})`, event.toolName, "unchecked"));
		}
		if (credential) return refuse(ctx, askVerdict("Credential file", credential, "credential"));

		if (event.toolName === "edit" || event.toolName === "write") {
			// `file_path`: an older or custom tool may name it so; Pi 1.5 types know only `path`.
			const input = event.input as Record<string, unknown>;
			const raw = String(input.path ?? input.file_path ?? "");
			if (!raw) return refuse(ctx, askVerdict("File change with no path", event.toolName, "unchecked"));
			let hit: string | undefined;
			try {
				hit = isTier2Path(ctx.cwd, raw, extraTier2, fsr);
			} catch (e) {
				return refuse(ctx, askVerdict(`File change could not be checked (${e instanceof Error ? e.message : String(e)})`, raw, "unchecked"));
			}
			if (hit) return refuse(ctx, askVerdict("Tier 2 file", hit, "tier2"));
		}
		return undefined;
	});
}
