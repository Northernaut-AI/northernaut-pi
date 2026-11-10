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
 * Pi's `shellPath` and `shellCommandPrefix` (#75 item 3): from `<agent folder>/settings.json` (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`), then
 * the project's `.pi/settings.json` over it, as Pi merges them. The project file is read whether or not Pi trusts it (fails closed). Null
 * when a file exists but is not a JSON object, cannot be read, or holds one of the two keys as something other than a string: the caller then
 * assumes a shell that matches dotfiles.
 */
export function piShell(cwd: string, env: NodeJS.ProcessEnv = process.env): PiShell | null {
	const agent = env.PI_CODING_AGENT_DIR?.replace(/^~(?=[/\\]|$)/, homedir()) || join(homedir(), ".pi", "agent");
	const shell: PiShell = {};
	for (const file of [join(agent, "settings.json"), join(cwd, ".pi", "settings.json")]) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") continue;
			return null;
		}
		let settings: unknown;
		try {
			settings = JSON.parse(text);
		} catch {
			return null;
		}
		if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return null;
		for (const key of KEYS) {
			const value = (settings as Record<string, unknown>)[key];
			if (typeof value === "string") shell[key] = value;
			else if (value !== undefined && value !== null) return null;
		}
	}
	return shell;
}
