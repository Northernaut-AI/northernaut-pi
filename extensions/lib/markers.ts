/**
 * Start-of-session markers for crew (ADR 0008 decision 6) and the check of which `bash` tool is active.
 * Pi 1.5.2 emits a message sent at `session_start` before the JSON output is attached, so it never reaches the stream. A message
 * returned from `before_agent_start` does: it comes after the user message and before the first assistant message, hence before
 * any `tool_execution_start`. It is one `message_start` and one `message_end` event with role `custom`; crew counts `message_end`.
 */

import { realpathSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const SANDBOX_MARKER = "northernaut.sandbox-bash";
export const GATE_MARKER = "northernaut.gate";

/**
 * Sends `details()` once for each session start, with the first agent run. When `details` throws, the marker is still sent, built by
 * `failed(message)` (default `{error: message}`), so crew sees a marker that says it failed instead of a missing one.
 */
export function markOncePerSession(
	pi: ExtensionAPI,
	customType: string,
	details: () => Record<string, unknown>,
	failed: (message: string) => Record<string, unknown> = (error) => ({ error }),
): void {
	let sent = false;
	pi.on("session_start", () => {
		sent = false;
	});
	pi.on("before_agent_start", () => {
		if (sent) return undefined;
		sent = true;
		let body: Record<string, unknown>;
		try {
			body = details();
		} catch (e) {
			body = failed(e instanceof Error ? e.message : String(e));
		}
		return { message: { customType, content: customType, display: false, details: body } };
	});
}

function canonical(p: string): string {
	try {
		return realpathSync.native(p);
	} catch {
		return p;
	}
}

export type SandboxVerdict = {
	active: boolean;
	/** Source path of the `bash` tool Pi will call (a foreign one when there is one). */
	source: string | null;
	/** Source path of a `powershell` tool an extension registered, if any (Pi's own is `builtin:powershell`). */
	powershell: string | null;
	reason?: "no-bash-tool" | "bash-not-sandbox" | "powershell-extension";
};

/** Whether the `bash` tool Pi calls is sandbox-bash's (`sandboxBashPath`). Every tool named `bash` must be, else the first foreign one is named. */
export function sandboxVerdict(pi: ExtensionAPI, sandboxBashPath: string): SandboxVerdict {
	const own = canonical(sandboxBashPath);
	const tools = pi.getAllTools();
	const sources = (name: string) => tools.filter((t) => t.name === name).map((t) => t.sourceInfo.path);
	const bash = sources("bash");
	const foreignBash = bash.find((p) => canonical(p) !== own);
	const powershell = sources("powershell").find((p) => !p.startsWith("builtin:")) ?? null;
	if (!bash.length) return { active: false, source: null, powershell, reason: "no-bash-tool" };
	if (foreignBash !== undefined) return { active: false, source: foreignBash, powershell, reason: "bash-not-sandbox" };
	if (powershell !== null) return { active: false, source: bash[0], powershell, reason: "powershell-extension" };
	return { active: true, source: bash[0], powershell };
}
