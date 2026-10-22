/**
 * Northernaut permission gate.
 *
 * Asks before a tool call that could do damage:
 * - bash: known-dangerous patterns, or Jev says the command is destructive.
 * - edit/write: the path matches a Tier 2 glob in the project's risk-map.yml.
 *
 * Fails closed: if Jev cannot be reached, unmatched bash commands are asked about;
 * with no UI (print/JSON mode) risky calls are blocked.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const DANGEROUS = [
	/\brm\s+-[a-z]*[rf]/i,
	/\bfind\b.*\s-(delete|exec\s+rm)\b/i,
	/\b(shred|wipefs|mkfs|dd\s+if=)/i,
	/\bxargs\b.*\brm\b/i,
	/\bgit\s+checkout\s+(--\s+)?\.\s*$/i,
	/\bgit\s+(restore|stash\s+(drop|clear))\b/i,
	/\b(rmdir|del|rd)\s+\/s\b/i,
	/\bRemove-Item\b.*-Recurse/i,
	/\bsudo\b/i,
	/\b(chmod|chown)\b.*777/i,
	/\bgit\s+push\b.*(--force|-f\b|--force-with-lease)/i,
	/\bgit\s+push\b.*\b(main|master)\b/i,
	/\bgit\s+reset\s+--hard\b/i,
	/\bgit\s+clean\s+-[a-z]*f/i,
	/\bgit\s+branch\s+-D\b/i,
	/\bsupabase\s+db\s+(reset|push)\b/i,
	/\b(drop|truncate)\s+(table|database|schema)\b/i,
	/\bnpm\s+publish\b/i,
	/\b(vercel|railway|eas)\b.*\b(deploy|submit|up)\b/i,
];

/** Read-only commands Jev does not need to check (no chaining or redirection). */
const SAFE =
	/^\s*(ls|dir|pwd|cat|type|head|tail|echo|printf|which|where|grep|rg|find|git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files)|node\s+--version|npm\s+(ls|view|--version)|bun\s+--version|pi\s+(--version|list))\b[^;&|>]*$/i;

function globToRegex(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			re += ".*";
			i++;
			if (glob[i + 1] === "/") i++;
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${re}$`, "i");
}

/** Tier 2 globs from risk-map.yml (simple line parser: `- "glob"` items under `tier2:`). */
export function tier2Globs(cwd: string): RegExp[] {
	const file = join(cwd, "risk-map.yml");
	if (!existsSync(file)) return [];
	const globs: RegExp[] = [];
	let inTier2 = false;
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		if (/^\S/.test(line)) inTier2 = /^tier2\s*:/.test(line);
		const item = inTier2 ? line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/) : null;
		if (item) globs.push(globToRegex(item[1].trim()));
	}
	return globs;
}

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

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName === "bash" || event.toolName === "powershell") {
			const command = String(event.input.command ?? "");
			if (DANGEROUS.some((p) => p.test(command))) return ask(ctx, "Dangerous command", command);
			if (SAFE.test(command)) return undefined;
			let probability: number | undefined;
			try {
				probability = await jevDestructiveProbability(command, ctx);
			} catch {
				probability = undefined;
			}
			if (probability === undefined) return ask(ctx, "Unchecked command (Jev unavailable)", command);
			if (probability >= 0.3) return ask(ctx, `Jev: possibly destructive (${Math.round(probability * 100)}%)`, command);
			return undefined;
		}

		if (event.toolName === "edit" || event.toolName === "write") {
			const raw = String(event.input.path ?? event.input.file_path ?? "");
			if (!raw) return undefined;
			const abs = isAbsolute(raw) ? raw : join(ctx.cwd, raw);
			const rel = relative(ctx.cwd, abs).replace(/\\/g, "/");
			if (tier2Globs(ctx.cwd).some((g) => g.test(rel))) return ask(ctx, "Tier 2 file (risk-map.yml)", rel);
		}
		return undefined;
	});
}
