import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { dockerExecArgs } from "../extensions/lib/sandbox-args.ts";
import { GATE_BLOCK, needPi, pi, spawnPi } from "./e2e/run-pi.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Pi reports its folder as the OS names it, and `dockerExecArgs` compares it with CREW_SANDBOX_ROOT as given (a link above the temp folder would differ).
const tmp = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-e2e-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * Runs real Pi with the sandbox extension (and the gate when `gate`) and one scripted bash command;
 * a fake `docker` first on PATH records its argv.
 */
function run(sandbox: boolean, { gate = false, command = "ls" } = {}) {
	const dir = mkdtempSync(join(tmp, "run-"));
	const agentDir = join(dir, "agent");
	const proj = join(dir, "proj");
	const bin = join(dir, "bin");
	const argvFile = join(dir, "argv.json");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(proj, "build"), { recursive: true });
	writeFileSync(join(proj, "build", "keep.txt"), "x");
	mkdirSync(bin);
	writeFileSync(join(bin, "docker"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("sandboxed");\n`);
	chmodSync(join(bin, "docker"), 0o755);
	const scriptPath = join(dir, "script.json");
	writeFileSync(scriptPath, JSON.stringify({ worker: [{ tool: "bash", args: { command } }, { text: "done" }] }));
	const sandboxEnv = sandbox ? { CREW_SANDBOX: "crew-t1", CREW_SANDBOX_ROOT: proj } : {};
	const exts = [...(gate ? ["permission-gate.ts"] : []), "sandbox-bash.ts"].flatMap((e) => ["-e", join(root, "extensions", e)]);
	const r = spawnPi(pi!, [...exts, "-e", join(root, "tests", "e2e", "faux.ts"), "--mode", "json", "--print", "--no-session", "--model", "fauxa/m1"], {
		cwd: proj,
		input: "go",
		timeout: 60_000,
		env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: agentDir, CREW_ROLE: "worker", CREW_FAUX_SCRIPT: scriptPath, ...sandboxEnv },
	});
	const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { type: string; toolName?: string; isError?: boolean; result?: unknown });
	const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
	assert.ok(end, `no bash tool_execution_end; status ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return { end, proj, argv: existsSync(argvFile) ? (JSON.parse(readFileSync(argvFile, "utf8")) as string[]) : undefined };
}

describe("sandbox-bash inside real Pi 1.5.0", () => {
	test("with CREW_SANDBOX, bash goes through docker exec", (t) => {
		// The fake docker is a POSIX script: Windows cannot run it. Linux CI covers this wiring.
		if (process.platform === "win32") return t.skip("the fake docker needs a POSIX host; Linux CI covers this test");
		if (!needPi(t)) return;
		const { end, proj, argv } = run(true);
		assert.equal(end.isError, false);
		assert.deepEqual(argv, dockerExecArgs("crew-t1", proj, proj, "ls"));
		assert.match(JSON.stringify(end.result), /sandboxed/);
	});

	test("without CREW_SANDBOX, docker is never called", (t) => {
		if (!needPi(t)) return;
		const { end, argv } = run(false);
		assert.equal(end.isError, false);
		assert.equal(argv, undefined);
	});

	test("gate and sandbox loaded together: the gate still blocks bash before it reaches docker", (t) => {
		if (!needPi(t)) return;
		const { end, proj, argv } = run(true, { gate: true, command: "rm -rf build" });
		assert.equal(end.isError, true);
		assert.match(JSON.stringify(end.result), GATE_BLOCK);
		assert.equal(argv, undefined, "docker was never called");
		assert.ok(existsSync(join(proj, "build", "keep.txt")));
	});
});
