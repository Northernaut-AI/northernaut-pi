/**
 * The gate log (ADR 0008 decision 7): with CREW_ROLE set and CREW_GATE_LOG naming a file, one JSON line per bash or powershell call.
 * It is measurement only: a write error is swallowed and never changes a decision. Lives in lib/ so Pi does not load it as an extension.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";

/** The file stops growing here: a line that would pass it is not written. */
export const GATE_LOG_MAX_BYTES = 1024 * 1024;

/** The shape of crew's Claude Code `GateLogLine` (`decision` widened), plus `rule` and `parts` (null unless a compound command was allowed part by part: each part's rule, in order). */
export interface GateLogLine {
	tool_use_id: string;
	tool: string;
	decision: "allow" | "refuse" | "judge-allow" | "judge-ask";
	rule: string;
	parts: string[] | null;
	reason?: string;
	/** The command trimmed and cut to 120 characters; `tooLong`: longer than the 2000 a person may grant. */
	command: string;
	tooLong: boolean;
	/** Jev's rating of the command (3 decimals, never rounded across the 0.3 cut) or "unavailable"; absent when Jev did not run. */
	jev?: number | "unavailable";
	/** Shadow fields (ADR 0008, phase 2b), never acted on. `exposes`: Jev's second question (probability, `null` when Jev answered none); only when it was asked. `runsCode`: a part matches RUNS_CODE on a host step with `run` 0. */
	exposes?: number | null;
	runsCode?: true;
	/** SHA-256 of each top-level value of the input but the path keys, as crew's `inputDigest`. */
	input: Record<string, string>;
}

const canonical = (v: unknown): string =>
	Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
		: v !== null && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
			: (JSON.stringify(v) ?? "null");

export function inputDigest(input: unknown): Record<string, string> {
	const hash = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
	if (input === null || typeof input !== "object" || Array.isArray(input)) return { "": hash(input) };
	return Object.fromEntries(Object.entries(input).filter(([k]) => !["file_path", "notebook_path", "path"].includes(k)).map(([k, v]) => [k, hash(v)]));
}

/** A rating to 3 decimals, never rounded across `threshold` (0.2996 is 0.299, not 0.3). */
export const logRating = (p: number, threshold: number): number => (p < threshold ? Math.min(Math.round(p * 1000), Math.round(threshold * 1000) - 1) : Math.round(p * 1000)) / 1000;

/** A refusal note cut to 300 characters of body, with its real ` [rule <id>]` suffix after the cut: a long command cannot push the real suffix out and leave a forged one. Read the rule from `rule`, not from `reason`. */
function cutKeepingRule(reason: string, rule: string): string {
	const suffix = ` [rule ${rule}]`;
	return reason.endsWith(suffix) ? reason.slice(0, -suffix.length).slice(0, 300) + suffix : reason.slice(0, 300);
}

export function gateLogLine(id: string, tool: string, input: Record<string, unknown>, r: { decision: GateLogLine["decision"]; rule: string; reason?: string; jev?: number | "unavailable"; exposes?: number | null; runsCode?: boolean; parts?: string[] }): GateLogLine {
	const command = String(input.command ?? "").trim();
	return {
		tool_use_id: id, tool, decision: r.decision, rule: r.rule, parts: r.parts ?? null,
		...(r.reason !== undefined ? { reason: cutKeepingRule(r.reason, r.rule) } : {}),
		command: command.slice(0, 120), tooLong: command.length > 2000,
		...(r.jev !== undefined ? { jev: r.jev } : {}), ...(r.exposes !== undefined ? { exposes: r.exposes } : {}), ...(r.runsCode ? { runsCode: true as const } : {}), input: inputDigest(input),
	};
}

/**
 * Appends `line` to `file` unless it is absent, is not a regular file, or would pass 1 MiB. The file is opened with O_NOFOLLOW (a link is never followed) and
 * O_NONBLOCK (a FIFO with no reader fails at once), then checked with `fstat` on the descriptor. Windows has no O_NOFOLLOW: a link (junction too) is skipped by `lstat`.
 * Never throws, never writes to stderr, never waits: a log that cannot be written changes no decision.
 */
export function appendGateLog(file: string | undefined, line: () => GateLogLine): void {
	if (!file) return;
	try {
		const text = `${JSON.stringify(line())}\n`;
		const noFollow = constants.O_NOFOLLOW ?? 0;
		if (!noFollow && lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return;
		const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow | (constants.O_NONBLOCK ?? 0), 0o600);
		try {
			const st = fstatSync(fd);
			if (st.isFile() && st.size + Buffer.byteLength(text) <= GATE_LOG_MAX_BYTES) writeSync(fd, text);
		} finally {
			closeSync(fd);
		}
	} catch {
		// a log that cannot be written never changes a decision
	}
}
