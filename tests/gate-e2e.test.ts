import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { GATE_BLOCK, needPi, pi, spawnPi } from "./e2e/run-pi.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "gate-e2e-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

type End = { type: string; toolName?: string; isError?: boolean; durationMs?: number; result?: unknown };

/**
 * Runs real Pi with the gate loaded and one scripted tool call; returns that tool_execution_end event, the project dir and the result text.
 * `crewHome`: the run folder is CREW_HOME (with a panel token), and the project is a job worktree in it.
 */
function runTool(tool: string, args: Record<string, unknown>, env: Record<string, string> = {}, crewHome = false) {
	const dir = mkdtempSync(join(tmp, "run-"));
	const agentDir = join(dir, "agent");
	const proj = crewHome ? join(dir, "worktrees", "crew-j1") : join(dir, "proj");
	if (crewHome) {
		mkdirSync(join(dir, "panel"));
		writeFileSync(join(dir, "panel", "token"), "TOKEN-SECRET");
		env = { CREW_HOME: dir, ...env };
	}
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(proj, "build"), { recursive: true });
	writeFileSync(join(proj, "build", "keep.txt"), "x");
	const scriptPath = join(dir, "script.json");
	writeFileSync(scriptPath, JSON.stringify({ worker: [{ tool, args }, { text: "done" }] }));
	const r = spawnPi(
		pi!,
		["-e", join(root, "extensions", "permission-gate.ts"), "-e", join(root, "tests", "e2e", "faux.ts"), "--mode", "json", "--print", "--no-session", "--model", "fauxa/m1"],
		{
			cwd: proj,
			input: "go",
			timeout: 60_000,
			env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: agentDir, CREW_ROLE: "worker", CREW_FAUX_SCRIPT: scriptPath, ...env },
		},
	);
	const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as End);
	const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === tool);
	assert.ok(end, `no ${tool} tool_execution_end; status ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return { end, proj, text: JSON.stringify(end.result) };
}

function runBash(command: string, env: Record<string, string> = {}, crewHome = false) {
	return runTool("bash", { command }, env, crewHome);
}

describe("permission gate inside real Pi 1.5.0", () => {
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

	test("crew role may not read the panel token by a relative path, with the read tool or bash", (t) => {
		if (!needPi(t)) return;
		for (const { end, text } of [runTool("read", { path: "../../panel/token" }, {}, true), runBash("cd ../.. && cat panel/token", {}, true), runBash("cat ../../{panel,x}/token", {}, true), runBash("cat ../../pa?el/token", {}, true), runBash("cat ~+/../../panel/token", {}, true)]) {
			assert.equal(end.isError, true);
			assert.match(text, GATE_BLOCK);
			assert.doesNotMatch(text, /TOKEN-SECRET/);
		}
	});

	test("crew role: a command that reads the environment is refused before Jev, also when granted (#41, crew#221 review)", (t) => {
		if (!needPi(t)) return;
		const { end, text } = runBash("printenv", { NPI_E2E_MARK: "MARK-VALUE" });
		assert.equal(end.isError, true);
		assert.match(text, /Unchecked command \(blocked: no UI to confirm\): printenv/);
		assert.doesNotMatch(text, /MARK-VALUE/);
		const granted = runBash("printenv NPI_E2E_MARK", { NPI_E2E_MARK: "MARK-VALUE", CREW_GRANTED_COMMANDS: '["printenv NPI_E2E_MARK"]' });
		assert.equal(granted.end.isError, true, granted.text);
		assert.match(granted.text, /Unchecked command \(blocked: no UI to confirm\): printenv NPI_E2E_MARK/);
		assert.doesNotMatch(granted.text, /MARK-VALUE/);
	});

	test("crew role: a read-only compound command runs without Jev (#42)", (t) => {
		if (!needPi(t)) return;
		const { end, text } = runBash("cd . && ls && cat build/keep.txt | wc -l 2>/dev/null");
		assert.equal(end.isError, false, text);
		assert.match(text, /build/);
	});

	test("a granted command runs exactly, not with more words", (t) => {
		if (!needPi(t)) return;
		const env = { CREW_GRANTED_COMMANDS: '["node -p 1"]' };
		assert.equal(runBash("node -p 1", env).end.isError, false);
		const { end, text } = runBash("node -p 1 2", env);
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
	});

	test("headless gate blocks a write into .git/hooks", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runTool("write", { path: ".git/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n" });
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, ".git", "hooks", "pre-commit")));
	});

	test("CREW_TIER2_EXCLUDE lets a crew step write package.json, but never .pi/", (t) => {
		if (!needPi(t)) return;
		const env = { CREW_TIER2_EXCLUDE: JSON.stringify(["package.json", "**/package.json", ".pi/**"]) };
		const ok = runTool("write", { path: "package.json", content: "{}\n" }, env);
		assert.equal(ok.end.isError, false, ok.text);
		assert.ok(existsSync(join(ok.proj, "package.json")));
		const { end, proj, text } = runTool("write", { path: ".pi/x", content: "x" }, env);
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, ".pi", "x")));
	});

	test("headless gate blocks a write into @.git/hooks (Pi strips the @)", (t) => {
		if (!needPi(t)) return;
		const { end, proj, text } = runTool("write", { path: "@.git/hooks/pre-commit", content: "#!/bin/sh\necho pwned\n" });
		assert.equal(end.isError, true);
		assert.match(text, GATE_BLOCK);
		assert.ok(!existsSync(join(proj, ".git", "hooks", "pre-commit")));
	});
});
