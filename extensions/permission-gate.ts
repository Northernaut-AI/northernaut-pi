/**
 * Northernaut permission gate.
 *
 * Asks before a tool call that could do damage:
 * - any tool, crew roles (CREW_ROLE set): a call whose input names crew's own state is blocked. That is all of the crew
 *   home (CREW_HOME, and ~/.crew) except `worktrees/` and `trials/`: a path is resolved against the working folder and
 *   through symlinks, and each word of a shell command against the folder it runs in (following `cd`).
 * - bash/powershell, in this order:
 *   1. crew roles may never send work outside (git push, gh pr create, curl POST, crew merge...): blocked.
 *   2. dangerous patterns (rm -rf, force-push, db reset...): ask.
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
 * - read/grep/find/ls: the path is a credential file in the home folder (for grep and find also a folder above one), or a git config
 *   file whose URLs hold a token (for grep and find also any repository or submodule config below the path, #55): ask (#53). For crew roles also a
 *   grep that reaches a credential file in the project (`recursiveCredentialRead`, #48).
 * - edit/write: the target (or where a symlink/junction really points) matches a Tier 2 glob from
 *   risk-map.yml (defaults when there is no map), or from CREW_TIER2_GLOBS for crew roles, or lies outside the project: ask.
 *   For crew roles with no map, CREW_TIER2_EXCLUDE removes exact default entries (never the gate's own), for bash too.
 *
 * - crew roles, at the first agent run: one `northernaut.gate` marker with this gate's version and schema and what it read of crew's
 *   variables (ADR 0008 decision 6); crew refuses a step whose marker is missing or does not show its rules.
 * - CREW_SANDBOX set: a `bash` call is blocked unless the `bash` tool Pi calls is sandbox-bash's, and every `powershell` call is blocked
 *   (sandbox-bash has none, so it would run on the host): `bash-not-sandbox` (#250, ADR 0008).
 *
 * Fails closed: no UI (print/JSON mode, crew steps) -> anything that would ask is blocked.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GATE_MARKER, markOncePerSession, sandboxVerdict } from "./lib/markers.ts";
import { piShells } from "./lib/pi-shell.ts";
import { FS_BUDGET, GATE_RULES_SCHEMA, RealPaths, bashSkipsDotfiles, withNested, withProcessSubstitutions, credentialReadIn, crewStateHit, environFileLink, feedsContentReader, gitConfigReadsIn, xargsFeedCredential, powershellListingReads, hasUnknownWrapperOption, isAllowedCommand, isDangerous, isOutbound, isReadOnly, isTier2Path, outsidePathsInCommand, parseAllowedCommands, parseTier2Globs, homeCredentialPaths, powershellOpaque, printsEnvironment, printsRemoteUrl, readerLinkHits, readerSuffixes, readsFileOperands, readsEnvironment, recursiveEnvironReader, relabelsObjects, replaceRefsMoved, shellSegments, tier2PathsAfterCds, tier2PathsInCommand, toolReadsCredential } from "./lib/gate-rules.ts";

const JEV_THRESHOLD = 0.3;

async function jevDestructiveProbability(command: string, ctx: ExtensionContext): Promise<number | undefined> {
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

async function ask(ctx: ExtensionContext, title: string, detail: string) {
	if (!ctx.hasUI) return { block: true as const, reason: `${title} (blocked: no UI to confirm): ${detail}` };
	const choice = await ctx.ui.select(`⚠️ ${title}\n\n  ${detail}\n\nAllow?`, ["No", "Yes"]);
	return choice === "Yes" ? undefined : { block: true as const, reason: `${title}: not approved` };
}

const SIBLING_SANDBOX_BASH = join(dirname(fileURLToPath(import.meta.url)), "sandbox-bash.ts");

function packageVersion(): string {
	try {
		return String((JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version?: string }).version ?? "unknown");
	} catch {
		return "unknown"; // an unreadable version reads as older than any crew needs, so crew parks
	}
}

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

/**
 * The `northernaut.gate` marker. `rules`, `list`, `run`, `exposes`, `runsCode`, `path` and `offIgnored` are ADR 0008's fields for
 * CREW_COMMAND_RULES, which this version does not read: `rules` is `"unreadable"` when crew sends it, and the others are null (not read).
 * `vars` is what the gate does read today. Crew refuses a step that sent a field this marker does not echo.
 */
export function gateMarker(env: NodeJS.ProcessEnv) {
	return {
		v: 1,
		version: packageVersion(),
		schema: GATE_RULES_SCHEMA,
		rules: env.CREW_COMMAND_RULES === undefined ? "absent" : "unreadable",
		list: null,
		run: null,
		exposes: null,
		runsCode: null,
		path: null,
		offIgnored: [] as string[],
		vars: {
			CREW_HOME: { set: !!env.CREW_HOME },
			CREW_SANDBOX: { set: !!env.CREW_SANDBOX },
			CREW_GRANTED_COMMANDS: listVar(env.CREW_GRANTED_COMMANDS, parseAllowedCommands),
			CREW_ALLOWED_COMMANDS: listVar(env.CREW_ALLOWED_COMMANDS, parseAllowedCommands),
			CREW_TIER2_GLOBS: listVar(env.CREW_TIER2_GLOBS, parseTier2Globs),
			CREW_TIER2_EXCLUDE: listVar(env.CREW_TIER2_EXCLUDE, parseTier2Globs),
		},
	};
}

/** The `northernaut.gate` marker when building it threw: every field null and `error` the reason, so crew parks with a reason. */
export function gateMarkerFailed(message: string) {
	return { v: 1, version: null, schema: null, rules: null, list: null, run: null, exposes: null, runsCode: null, path: null, offIgnored: null, vars: null, error: message };
}

export default function (pi: ExtensionAPI) {
	if (process.env.CREW_ROLE) markOncePerSession(pi, GATE_MARKER, () => gateMarker(process.env), gateMarkerFailed);
	pi.on("tool_call", async (event, ctx) => {
		const role = process.env.CREW_ROLE;
		if ((event.toolName === "bash" || event.toolName === "powershell") && process.env.CREW_SANDBOX) {
			// powershell: sandbox-bash registers none, so any powershell tool runs on the host.
			let why: string | undefined = event.toolName === "powershell" ? "powershell tools run on the host, not in the sandbox" : undefined;
			try {
				const v = event.toolName === "bash" ? sandboxVerdict(pi, SIBLING_SANDBOX_BASH) : undefined;
				if (v && (v.reason === "no-bash-tool" || v.reason === "bash-not-sandbox")) why = `the active bash tool is ${v.source ?? "missing"}, not sandbox-bash`;
			} catch (e) {
				why = `the active bash tool could not be checked (${e instanceof Error ? e.message : String(e)})`;
			}
			if (why) return { block: true, reason: `bash-not-sandbox: blocked, ${why}: this step must run in the sandbox` };
		}
		// Any tool, not only bash: a read of the panel token is enough to approve or merge through the panel.
		// One resolver per tool call: each folder is read once for all checks, and a crew role has a file-system budget.
		const fsr = new RealPaths(role ? FS_BUDGET : Infinity);
		const state = role ? crewStateHit(ctx.cwd, event.toolName, event.input, process.env.CREW_HOME, fsr) : undefined;
		if (state) {
			return { block: true, reason: `crew ${role} may not read or change crew's own state (the panel token, settings, job and run files): ${event.toolName}: ${state}` };
		}
		// Person sessions never read crew's Tier 2 changes. A bad CREW_TIER2_EXCLUDE parses to [] (no excludes).
		const extraTier2 = role ? { add: parseTier2Globs(process.env.CREW_TIER2_GLOBS), exclude: parseTier2Globs(process.env.CREW_TIER2_EXCLUDE) } : [];
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const command = String(event.input.command ?? "");
			if (role && isOutbound(command)) {
				return { block: true, reason: `crew ${role} may not send work outside (the crew pushes after a human approves): ${command}` };
			}
			if (isDangerous(command)) return ask(ctx, "Dangerous command", command);
			let outside: string[];
			let readOnly: boolean;
			let tier2: string[];
			try {
				const bash = event.toolName === "bash";
				fsr.skipDotfiles = bash && piShells(ctx.cwd).every((shell) => bashSkipsDotfiles(command, shell)); // Pi's shell settings decide too, a project file only to be stricter (#75); bash's `*` matches no dotfile (#66)
				// A script a command runs (`bash -c`, `zsh -c`) is scanned as its own command, under the same dotfile rule: the whole command's, so its `-O dotglob` or `-o globdots` counts (#75 review C3).
				const scripts: string[] = [];
				withNested(shellSegments(command, false), 0, scripts);
				const scan = <T>(run: (text: string) => T[]): T[] => scripts.flatMap(run);
				outside = role ? [...outsidePathsInCommand(ctx.cwd, command, fsr, bash), ...scan((t) => outsidePathsInCommand(ctx.cwd, t, fsr, bash))] : [];
				readOnly = !outside.length && isReadOnly(command, ctx.cwd, bash, process.platform, fsr, !!role);
				// A reader's plain word that is a link (`cat k`, k -> ~/.secret) names no path the scanners see.
				const linked = readOnly ? [] : shellSegments(command).flatMap((w) => [w, ...readerSuffixes(w)]).flatMap((w) => (readsFileOperands(w, process.platform) ? readerLinkHits(ctx.cwd, w, fsr) : []));
				// A credential file in the home folder (`~/.git-credentials`), in every session (#53).
				tier2 = readOnly ? [] : [...new Set([...outside, ...tier2PathsInCommand(ctx.cwd, command, extraTier2, !!role, fsr, bash), ...scan((t) => tier2PathsInCommand(ctx.cwd, t, extraTier2, !!role, fsr, bash)), ...tier2PathsAfterCds(ctx.cwd, withNested(shellSegments(command, false), 0, []) ?? shellSegments(command), extraTier2, !!role, fsr, bash), ...linked, ...homeCredentialPaths(command, ctx.cwd)])];
			} catch (e) {
				return ask(ctx, `Command could not be checked (${e instanceof Error ? e.message : String(e)})`, command);
			}
			if (readOnly) return undefined;
			if (tier2.length) return ask(ctx, `Command touches Tier 2 or unchecked path(s): ${tier2.join(", ")}`, command);
			// A word that leads, through a symlink, to an environment file (`cat x`, x -> /proc/self/environ): not in the text;
			// and a recursive read that starts at `/`, `/proc` or below it (`grep -r KEY /proc/self`, `rg KEY /`).
			const segments = shellSegments(command);
			// For the recursive readers a redirection's target is never a search start (`grep -r KEY > out` searches `.`); an input file
			// stays a read (#55 follow-up). The link checks keep every target: `echo x > dangle` writes through a dangling link (review I4).
			// A script a command runs (`bash -c`, `eval`, `env -S`) is read as the commands it holds; one that cannot be read is unchecked (#72).
			const texts: string[] = [];
			const nested = withProcessSubstitutions(command, withNested(shellSegments(command, false), 0, texts), texts);
			const searches = nested ?? [];
			const link = environFileLink(ctx.cwd, segments.flatMap((w) => w.slice(1)), fsr);
			const recursive = searches.some((w) => !["follows", undefined].includes(recursiveEnvironReader(ctx.cwd, w, fsr)));
			// Before the grants: what is on disk now (a granted `cat notes` after the worker made notes -> /proc/self/environ), and a
			// command that only prints the environment. A dangling link counts here only as a reader's file operand.
			const readerLink = environFileLink(ctx.cwd, segments.filter((w) => readsFileOperands(w, process.platform)).flatMap((w) => w.slice(1)), fsr);
			// Crew roles: a recursive read that reaches a credential file in the project (`grep -r KEY .` with a .env), #48.
			const credentialRead = !!role && searches.some((_, n) => credentialReadIn(ctx.cwd, searches, n, fsr) !== undefined);
			// In every session: a remote URL listing, or a read of a git config file, when a URL there holds a token (#53).
			const remote = printsRemoteUrl(ctx.cwd, command) || searches.some((_, n) => gitConfigReadsIn(ctx.cwd, searches, n, fsr) !== undefined || xargsFeedCredential(ctx.cwd, searches, n, fsr) !== undefined) || (event.toolName === "powershell" && powershellListingReads(ctx.cwd, command, fsr) !== undefined) || searches.some(relabelsObjects) || searches.some(hasUnknownWrapperOption) || searches.some((w, n) => feedsContentReader(w, searches, n)) || (!!role && replaceRefsMoved(command, searches));
			if (link === "environ" || readerLink !== undefined || !nested || recursive || credentialRead || printsEnvironment(command) || remote || (event.toolName === "powershell" && powershellOpaque(command))) return ask(ctx, "Unchecked command", command);
			if (role && parseAllowedCommands(process.env.CREW_GRANTED_COMMANDS).includes(command.trim())) return undefined;
			if (role && isAllowedCommand(command, parseAllowedCommands(process.env.CREW_ALLOWED_COMMANDS))) return undefined;
			// What cannot be checked (a link that cannot be resolved, over a budget) is asked about too; a reader that follows links goes to Jev.
			if (readsEnvironment(command) || link !== undefined) return ask(ctx, "Unchecked command", command);
			let probability: number | undefined;
			try {
				probability = await jevDestructiveProbability(command, ctx);
			} catch {
				probability = undefined;
			}
			if (probability === undefined) return ask(ctx, "Unchecked command (Jev unavailable)", command);
			if (probability >= JEV_THRESHOLD) return ask(ctx, `Jev: possibly destructive (${Math.round(probability * 100)}%)`, command);
			return undefined;
		}

		// Pi's read, grep, find and ls tools: a credential file in the home folder, or a git config file with a token URL (#53);
		// for crew roles also a grep (Pi runs `rg --hidden`) that reaches a credential file in the project (#48).
		let credential: string | undefined;
		try {
			credential = toolReadsCredential(ctx.cwd, event.toolName, event.input as Record<string, unknown>, fsr, !!role);
		} catch (e) {
			return ask(ctx, `Path could not be checked (${e instanceof Error ? e.message : String(e)})`, event.toolName);
		}
		if (credential) return ask(ctx, "Credential file", credential);

		if (event.toolName === "edit" || event.toolName === "write") {
			// `file_path`: an older or custom tool may name it so; Pi 1.5 types know only `path`.
			const input = event.input as Record<string, unknown>;
			const raw = String(input.path ?? input.file_path ?? "");
			if (!raw) return ask(ctx, "File change with no path", event.toolName);
			let hit: string | undefined;
			try {
				hit = isTier2Path(ctx.cwd, raw, extraTier2, fsr);
			} catch (e) {
				return ask(ctx, `File change could not be checked (${e instanceof Error ? e.message : String(e)})`, raw);
			}
			if (hit) return ask(ctx, "Tier 2 file", hit);
		}
		return undefined;
	});
}
