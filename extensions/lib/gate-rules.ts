/**
 * Pure rules for the permission gate, kept separate so they can be unit-tested
 * without Pi. See tests/gate-rules.test.ts. Lives in lib/ so Pi does not load it as an extension.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const DANGEROUS: RegExp[] = [
	/\brm\s+-[a-z]*[rf]/i,
	/\bfind\b.*\s-(delete|exec(dir)?\s)/i,
	/\b(shred|wipefs|mkfs)\b|\bdd\s+if=/i,
	/\bxargs\b.*\brm\b/i,
	/\b(rmdir|del|rd)\s+\/s\b/i,
	/\bRemove-Item\b/i,
	/\bsudo\b/i,
	/\b(chmod|chown)\b.*777/i,
	/\bgit\s+push\b.*(--force|\s-f\b|--force-with-lease|--delete|\s:)/i,
	/\bgit\s+push\b.*\b(main|master)\b/i,
	/\bgit\s+reset\s+--hard\b/i,
	/\bgit\s+clean\s+-[a-z]*f/i,
	/\bgit\s+branch\s+-D\b/i,
	/\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i,
	/\bgit\s+(restore|stash\s+(drop|clear)|filter-branch|filter-repo)\b/i,
	/\bsupabase\s+db\s+(reset|push)\b/i,
	/\b(drop|truncate)\s+(table|database|schema)\b/i,
	/\bnpm\s+publish\b|\bbun\s+publish\b/i,
	/\b(vercel|railway|eas)\b.*\b(deploy|submit|up|--prod)\b/i,
];

/** Any shell syntax that can chain, substitute, redirect or hide a second command. */
const SHELL_SYNTAX = /[\r\n;&|<>`$(){}\\]/;
/** Options that turn a read-only command into a writing or executing one. */
const WRITING_OPTIONS = /(^|\s)(--output|--output-file|-o|--exec|-exec|-execdir|-delete|-fprint|-fls|--ext-diff|--textconv|-c)(=|\s|$)/i;
const READ_ONLY =
	/^\s*(ls|dir|pwd|cat|type|head|tail|echo|printf|which|where|grep|rg|git\s+(status|log|diff|show|branch|remote|rev-parse|ls-files)|node\s+--version|npm\s+(ls|view|--version)|bun\s+--version|pi\s+(--version|list))(\s|$)/i;

export function isDangerous(command: string): boolean {
	return DANGEROUS.some((p) => p.test(command));
}

/** True only for a single, plainly read-only command with no shell syntax or writing options. */
/** `git branch` and `git remote` are read-only only in their listing forms. */
const GIT_BRANCH_LIST = /^\s*git\s+branch(\s+(-a|-r|-v|-vv|--all|--remotes|--list|--show-current|--merged|--no-merged|--contains\s+\S+))*\s*$/i;
const GIT_REMOTE_LIST = /^\s*git\s+remote(\s+-v)?\s*$|^\s*git\s+remote\s+(show|get-url)\s+\S+\s*$/i;

export function isReadOnly(command: string): boolean {
	if (SHELL_SYNTAX.test(command)) return false;
	if (WRITING_OPTIONS.test(command)) return false;
	if (/^\s*git\s+branch\b/i.test(command)) return GIT_BRANCH_LIST.test(command);
	if (/^\s*git\s+remote\b/i.test(command)) return GIT_REMOTE_LIST.test(command);
	return READ_ONLY.test(command);
}

/** Used when a project has no risk-map.yml: sensible Tier 2 defaults instead of no protection. */
export const DEFAULT_TIER2 = [
	"risk-map.yml",
	".env*",
	"**/.env*",
	".pi/**",
	".github/**",
	"package.json",
	"**/package.json",
	"migrations/**",
	"supabase/migrations/**",
	"**/auth/**",
	"**/payments/**",
	"**/billing/**",
];
/** Always Tier 2, even if a risk-map.yml leaves them out: the gate's own rules. */
const ALWAYS_TIER2 = ["risk-map.yml", ".pi/**"];

export function globToRegex(glob: string): RegExp {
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

/** Tier 2 globs from risk-map.yml (items under `tier2:`), or the defaults when there is no map. */
export function tier2Globs(cwd: string): string[] {
	const file = join(cwd, "risk-map.yml");
	if (!existsSync(file)) return DEFAULT_TIER2;
	const globs: string[] = [...ALWAYS_TIER2];
	let inTier2 = false;
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		if (/^\S/.test(line)) inTier2 = /^tier2\s*:/.test(line);
		const item = inTier2 ? line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/) : null;
		if (item) globs.push(item[1].trim());
	}
	return globs;
}

/** Real target of a path: follows symlinks/junctions, also for a file that does not exist yet. */
export function realTarget(abs: string): string {
	try {
		return realpathSync.native(abs);
	} catch {
		const parent = dirname(abs);
		if (parent === abs) return abs;
		return join(realTarget(parent), abs.slice(parent.length + 1));
	}
}

/** Paths to check for a tool's target: as given, and where it really points. Outside cwd counts as Tier 2. */
export function candidatePaths(cwd: string, raw: string): { rel: string; outside: boolean }[] {
	const abs = resolve(isAbsolute(raw) ? raw : join(cwd, raw));
	const root = realTarget(resolve(cwd));
	return [abs, realTarget(abs)].map((p) => {
		const base = p === abs ? resolve(cwd) : root;
		const rel = relative(base, p).replace(/\\/g, "/");
		return { rel, outside: rel.startsWith("../") || rel === ".." || isAbsolute(rel) };
	});
}

export function isTier2Path(cwd: string, raw: string): string | undefined {
	const globs = tier2Globs(cwd).map(globToRegex);
	for (const { rel, outside } of candidatePaths(cwd, raw)) {
		if (outside) return `${rel} (outside the project)`;
		if (globs.some((g) => g.test(rel))) return rel;
	}
	return undefined;
}

/**
 * Tier 2 paths a shell command mentions. Catches `sed -i package.json`, `> .env`, `mv x migrations/`:
 * any token (or redirection target) that resolves to a Tier 2 path or lies outside the project.
 */
export function tier2PathsInCommand(cwd: string, command: string): string[] {
	const tokens = command
		.split(/[\s;&|()<>`]+/)
		.map((t) => t.replace(/^["']+|["']+$/g, "").replace(/^\d*>+/, ""))
		.filter((t) => t && !t.startsWith("-") && !/^[a-z]+:\/\//i.test(t) && /[./\\]/.test(t));
	const hits = new Set<string>();
	for (const t of tokens) {
		if (t.includes("*") || t.includes("$")) continue;
		const hit = isTier2Path(cwd, t);
		if (hit && !hit.endsWith("(outside the project)")) hits.add(hit);
	}
	return [...hits];
}