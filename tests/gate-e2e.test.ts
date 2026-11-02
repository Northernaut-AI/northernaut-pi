import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test, type TestContext } from "node:test";

// Crew's contract for spotting a gate block: GATE_BLOCK in crew src/engine.ts. Keep identical.
const GATE_BLOCK = /blocked|may not send work outside|not approved/i;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.env.NPI_E2E_PI;
const tmp = mkdtempSync(join(tmpdir(), "gate-e2e-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Skips without Pi; fails instead when CREW_E2E_REQUIRED=1 (CI). */
function needPi(t: TestContext): boolean {
	if (pi) return true;
	const reason = "NPI_E2E_PI not set (path to a Pi 1.4.0 binary)";
	if (process.env.CREW_E2E_REQUIRED === "1") assert.fail(reason);
	t.skip(reason);
	return false;
}

type End = { type: string; toolName?: string; isError?: boolean; durationMs?: number; result?: unknown };

/** Runs real Pi with the gate loaded and one scripted tool call; returns that tool_execution_end event, the project dir and the result text. */
function runTool(tool: string, args: Record<string, unknown>, env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmp, "run-"));
	const agentDir = join(dir, "agent");
	const proj = join(dir, "proj");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(proj, "build"), { recursive: true });
	writeFileSync(join(proj, "build", "keep.txt"), "x");
	const scriptPath = join(dir, "script.json");
	writeFileSync(scriptPath, JSON.stringify({ worker: [{ tool, args }, { text: "done" }] }));
	const r = spawnSync(
		pi!,
		["-e", join(root, "extensions", "permission-gate.ts"), "-e", join(root, "tests", "e2e", "faux.ts"), "--mode", "json", "--print", "--no-session", "--model", "fauxa/m1"],
		{
			cwd: proj,
			input: "go",
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: agentDir, CREW_ROLE: "worker", CREW_FAUX_SCRIPT: scriptPath, ...env },
		},
	);
	const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as End);
	const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === tool);
	assert.ok(end, `no ${tool} tool_execution_end; status ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return { end, proj, text: JSON.stringify(end.result) };
}

function runBash(command: string, env: Record<string, string> = {}) {
	return runTool("bash", { command }, env);
}

describe("permission gate inside real Pi 1.4.0", () => {
	test("headless gate blocks a dangerous command", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runBash("rm -rf build");
		assert.equal(end.isError, true);
		assert.equal(end.durationMs, undefined);
		assert.match(text, GATE_BLOCK);
		assert.ok(existsSync(join(proj, "build")));
	});

	test("headless gate blocks an unchecked command (no Jev)", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runBash("echo hi > f.txt");
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, "f.txt")));
	});

	test("crew role may not push", (t) => {
		if (!needPi(t)) return;
		const { end, text } = runBash("git push origin x");
		assert.equal(end.isError, true);
		assert.match(text, /may not send work outside/);
	});

	test("allowed product command runs", (t) => {
		if (!needPi(t)) return;
		const { end } = runBash("node --version", { CREW_ALLOWED_COMMANDS: '["node --version"]' });
		assert.equal(end.isError, false);
	});

	test("headless gate blocks a write into .git/hooks", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runTool("write", { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n" });
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, ".git", "hooks", "pre-commit")));
	});

	test("headless gate blocks a write into @.git/hooks (Pi strips the @)", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runTool("write", { path: "@.git/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n" });
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, ".git", "hooks", "pre-commit")));
	});
});
