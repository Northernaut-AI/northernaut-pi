import path from "node:path";

/** Argument list for `docker exec` that runs `command` in `container`, in the folder matching `cwd` under the mounted project root. */
export function dockerExecArgs(container: string, hostRoot: string, cwd: string, command: string, workdir = "/work"): string[] {
	// Windows host paths (C:\... or C:/...) must be mapped with win32 rules even when this runs elsewhere (tests).
	const p = /^[A-Za-z]:[\\/]/.test(hostRoot) ? path.win32 : path.posix;
	const rel = p.relative(hostRoot, cwd);
	if (rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) throw new Error(`cwd outside the sandboxed project: ${cwd}`);
	const mapped = [workdir, ...rel.split(p.sep).filter(Boolean)].join("/");
	return ["exec", "-i", "-w", mapped, container, "bash", "-c", command];
}
