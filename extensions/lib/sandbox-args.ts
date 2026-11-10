import { realpathSync } from "node:fs";
import path from "node:path";

/**
 * `abs` as the OS names it (links resolved, on Windows the long name for an 8.3 one and the real case), so two spellings of one folder compare
 * equal. A path that does not exist: its nearest existing parent's real path plus the rest. A local copy of `gate-rules.ts`'s `canonicalPath`:
 * crew copies `gate-rules.ts` alone, so this file cannot import it. A path in the other OS's style (a `C:\` path in a Linux test) is used as is.
 */
function canonical(p: typeof path.posix, abs: string, native: boolean): string {
	const full = p.resolve(abs);
	if (!native) return full;
	try {
		return realpathSync.native(full);
	} catch {
		return p.dirname(full) === full ? full : p.join(canonical(p, p.dirname(full), native), p.basename(full));
	}
}

/** Argument list for `docker exec` that runs `command` in `container`, in the folder matching `cwd` under the mounted project root. */
export function dockerExecArgs(container: string, hostRoot: string, cwd: string, command: string, workdir = "/work"): string[] {
	// Windows host paths (C:\... or C:/...) must be mapped with win32 rules even when this runs elsewhere (tests).
	const p = /^[A-Za-z]:[\\/]/.test(hostRoot) ? path.win32 : path.posix;
	const native = p === (process.platform === "win32" ? path.win32 : path.posix);
	const rel = p.relative(canonical(p, hostRoot, native), canonical(p, cwd, native)); // win32 relative() ignores case
	if (rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) throw new Error(`cwd outside the sandboxed project: ${cwd}`);
	const mapped = [workdir, ...rel.split(p.sep).filter(Boolean)].join("/");
	return ["exec", "-i", "-w", mapped, container, "bash", "-c", command];
}
