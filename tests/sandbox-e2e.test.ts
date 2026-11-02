import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test, type TestContext } from "node:test";
import { dockerExecArgs } from "../extensions/lib/sandbox-args.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.env.NPI_E2E_PI;
const tmp = mkdtempSync(join(tmpdir(), "sandbox-e2e-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Skips without Pi; fails instead when CREW_E2E_REQUIRED=1 (CI). */
function needPi(t: TestContext): boolean {
	if (pi) return true;
	const reason = "NPI_E2E_PI not set (path to a Pi 1.4.0 binary)";
	if (process.env.CREW_E2E_REQUIRED === "1") assert.fail(reason);
	t.skip(reason);
	return false;
}

/** Runs real Pi with only the sandbox extension and a scripted `ls`; a fake `docker` first on PATH records its argv. */
function run(sandbox: boolean) {
	const dir = mkdtempSync(join(tmp, "run-"));
	const agentDir = join(dir, "agent");
	const proj = join(dir, "proj");
	const bin = join(dir, "bin");
	const argvFile = join(dir, "argv.json");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(proj);
	mkdirSync(bin);
	writeFileSync(join(bin, "docker"), `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("sandboxed");\n`);
	chmodSync(join(bin, "docker"), 0o755);
	const scriptPath = join(dir, "script.json");
	writeFileSync(scriptPath, JSON.stringify({ worker: [{ tool: "bash", args: { command: "ls" } }, { text: "done" }] }));
	const sandboxEnv = sandbox ? { CREW_SANDBOX: "crew-t1", CREW_SANDBOX_ROOT: proj } : {};
	const r = spawnSync(pi!, ["-e", join(root, "extensions", "sandbox-bash.ts"), "-e", join(root, "tests", "e2e", "faux.ts"), "--mode", "json", "--print", "--no-session", "--model", "fauxa/m1"], {
		cwd: proj,
		input: "go",
		encoding: "utf8",
		timeout: 60_000,
		env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: agentDir, CREW_ROLE: "worker", CREW_FAUX_SCRIPT: scriptPath, ...sandboxEnv },
	});
	const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { type: string; toolName?: string; isError?: boolean; result?: unknown });
	const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
	assert.ok(end, `no bash tool_execution_end; status ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return { end, proj, argv: existsSync(argvFile) ? (JSON.parse(readFileSync(argvFile, "utf8")) as string[]) : undefined };
}

describe("sandbox-bash inside real Pi 1.4.0", () => {
	test("with CREW_SANDBOX, bash goes through docker exec", (t) => {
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
});
