/**
 * Sandboxed bash for crew jobs.
 *
 * With CREW_SANDBOX (a running Docker container) and CREW_SANDBOX_ROOT (the host folder mounted at /work) set,
 * Pi's `bash` tool runs each command with `docker exec` inside that container, not on the host.
 * read/edit/write stay on the host (the permission gate limits them to the project). Without CREW_SANDBOX: does nothing.
 */

import { spawn } from "node:child_process";
import { type BashOperations, createBashTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dockerExecArgs } from "./lib/sandbox-args.ts";

function sandboxOps(container: string, hostRoot: string): BashOperations {
	return {
		exec: (command, cwd, { onData, signal, timeout }) =>
			new Promise((resolve, reject) => {
				if (signal?.aborted) return reject(new Error("aborted"));
				let args: string[];
				try {
					args = dockerExecArgs(container, hostRoot, cwd, command);
				} catch (e) {
					return reject(e);
				}
				// No shell: the command stays one argument. shortcut: killing the docker client does not stop the process inside the container; crew removes the container when the job ends.
				const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
				let timedOut = false;
				const timer = timeout && timeout > 0 ? setTimeout(() => { timedOut = true; child.kill(); }, timeout * 1000) : undefined;
				const onAbort = () => child.kill();
				signal?.addEventListener("abort", onAbort, { once: true });
				const done = () => {
					if (timer) clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
				};
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				child.once("error", (e) => { done(); reject(e); });
				child.once("close", (code, sig) => {
					done();
					if (signal?.aborted) return reject(new Error("aborted"));
					if (timedOut) return reject(new Error(`timeout:${timeout}`));
					resolve({ exitCode: code ?? (sig ? 143 : 1) });
				});
			}),
	};
}

export default function (pi: ExtensionAPI) {
	const container = process.env.CREW_SANDBOX;
	if (!container) return;
	const hostRoot = process.env.CREW_SANDBOX_ROOT;
	if (!hostRoot) throw new Error("CREW_SANDBOX is set but CREW_SANDBOX_ROOT is not");
	const operations = sandboxOps(container, hostRoot);
	pi.registerTool({
		...createBashTool(process.cwd(), { operations }),
		execute: (id, params, signal, onUpdate, ctx) => createBashTool(ctx.cwd, { operations }).execute(id, params, signal, onUpdate, ctx),
	});
}
