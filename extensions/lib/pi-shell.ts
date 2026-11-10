import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The shell settings of Pi that change what a command's `*` matches (`bashSkipsDotfiles`). */
export interface PiShell {
	shellPath?: string;
	shellCommandPrefix?: string;
}

const KEYS = ["shellPath", "shellCommandPrefix"] as const;

/**
 * Pi's `shellPath` and `shellCommandPrefix` (#75 item 3) as the gate must read them: two views, the agent folder's `settings.json`
 * (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`) alone, and that file with the project's `.pi/settings.json` over it. Pi loads the project file only
 * when it trusts the project, so a project value may only make the gate stricter: the caller applies the dotfile rule only when it holds in
 * both views, and a project file can turn it off but never on. A view is null when a file it reads exists but is not a JSON object, cannot be
 * read, or holds one of the two keys as something other than a string: the caller then assumes a shell that matches dotfiles.
 */
export function piShells(cwd: string, env: NodeJS.ProcessEnv = process.env): (PiShell | null)[] {
	const agent = env.PI_CODING_AGENT_DIR?.replace(/^~(?=[/\\]|$)/, homedir()) || join(homedir(), ".pi", "agent");
	const global = readSettings(join(agent, "settings.json"));
	if (!global) return [null];
	const project = readSettings(join(cwd, ".pi", "settings.json"));
	return [global, project && { ...global, ...project }];
}

/** The two keys of one settings file: {} when it does not exist, null when it cannot be used. */
function readSettings(file: string): PiShell | null {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR" ? {} : null;
	}
	let settings: unknown;
	try {
		settings = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return null;
	const shell: PiShell = {};
	for (const key of KEYS) {
		const value = (settings as Record<string, unknown>)[key];
		if (typeof value === "string") shell[key] = value;
		else if (value !== undefined && value !== null) return null;
	}
	return shell;
}
