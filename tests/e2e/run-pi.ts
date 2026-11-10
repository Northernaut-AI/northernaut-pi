// Test helper, not product code: runs real Pi for the e2e tests, on Windows too (crew's PiEngine does the same).
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import type { TestContext } from "node:test";

// Crew's contract for spotting a gate block: GATE_BLOCK in crew src/engine.ts. Keep identical.
export const GATE_BLOCK = /blocked|may not send work outside|may not read or change crew's own state|not approved/i;

export const pi = process.env.NPI_E2E_PI;

/** Skips without Pi; fails instead when CREW_E2E_REQUIRED=1 (CI). */
export function needPi(t: TestContext): boolean {
	if (pi) return true;
	const reason = "NPI_E2E_PI not set (path to a Pi 1.5.2 binary)";
	if (process.env.CREW_E2E_REQUIRED === "1") assert.fail(reason);
	t.skip(reason);
	return false;
}

/**
 * Node will not spawn a `.cmd` (npm's Windows shim) without a shell, so it goes through `cmd.exe /d /s /c`.
 * /s strips one outer pair of quotes, so every argument keeps its own quotes and a path with spaces stays whole.
 */
export function piSpawn(command: string, args: string[]): { cmd: string; args: string[]; verbatim: boolean } {
	if (!command.toLowerCase().endsWith(".cmd")) return { cmd: command, args, verbatim: false };
	const bad = [command, ...args].find((a) => /["%!^\r\n]/.test(a));
	if (bad) throw new Error(`unsafe argument for cmd.exe: ${bad}`);
	return { cmd: "cmd.exe", args: ["/d", "/s", "/c", `"${[command, ...args].map((a) => `"${a}"`).join(" ")}"`], verbatim: true };
}

/** spawnSync for Pi; a Pi that cannot start (or times out) fails with the reason. */
export function spawnPi(command: string, args: string[], opts: Omit<SpawnSyncOptionsWithStringEncoding, "encoding">) {
	const s = piSpawn(command, args);
	const r = spawnSync(s.cmd, s.args, { ...opts, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: s.verbatim });
	if (r.error) throw new Error(`could not run Pi (${command}): ${r.error.message}`);
	return r;
}
