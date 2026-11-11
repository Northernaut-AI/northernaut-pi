/**
 * The gate log (ADR 0008 decision 7): with CREW_ROLE set and CREW_GATE_LOG naming a file, one JSON line per bash or powershell call.
 * It is measurement only: a write error is swallowed and never changes a decision. Lives in lib/ so Pi does not load it as an extension.
 */

import { createHash } from "node:crypto";
import { appendFileSync, statSync } from "node:fs";

/** The file stops growing here: a line that would pass it is not written. */
export const GATE_LOG_MAX_BYTES = 1024 * 1024;

/** The shape of crew's Claude Code `GateLogLine` (`decision` widened), plus `rule` and `parts` (null until phase 3 splits a command). */
export interface GateLogLine {
	tool_use_id: string;
	tool: string;
	decision: "allow" | "refuse" | "judge-allow" | "judge-ask";
	rule: string;
	parts: null;
	reason?: string;
	/** The command trimmed and cut to 120 characters; `tooLong`: longer than the 2000 a person may grant. */
	command: string;
	tooLong: boolean;
	/** Jev's rating of the command (3 decimals, never rounded across the 0.3 cut) or "unavailable"; absent when Jev did not run. */
	jev?: number | "unavailable";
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

export function gateLogLine(id: string, tool: string, input: Record<string, unknown>, r: { decision: GateLogLine["decision"]; rule: string; reason?: string; jev?: number | "unavailable" }): GateLogLine {
	const command = String(input.command ?? "").trim();
	return {
		tool_use_id: id, tool, decision: r.decision, rule: r.rule, parts: null,
		...(r.reason !== undefined ? { reason: r.reason.slice(0, 300) } : {}),
		command: command.slice(0, 120), tooLong: command.length > 2000,
		...(r.jev !== undefined ? { jev: r.jev } : {}), input: inputDigest(input),
	};
}

/** Appends `line` to `file` unless it is absent or the file would pass 1 MiB. Never throws and never writes to stderr. */
export function appendGateLog(file: string | undefined, line: () => GateLogLine): void {
	if (!file) return;
	try {
		const text = `${JSON.stringify(line())}\n`;
		let size = 0;
		try {
			size = statSync(file).size;
		} catch {
			// no file yet
		}
		if (size + Buffer.byteLength(text) <= GATE_LOG_MAX_BYTES) appendFileSync(file, text);
	} catch {
		// a log that cannot be written never changes a decision
	}
}
