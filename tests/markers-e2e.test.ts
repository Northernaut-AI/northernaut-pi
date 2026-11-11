import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { GATE_RULES_SCHEMA } from "../extensions/lib/gate-rules.ts";
import { GATE_BLOCK, needPi, pi, spawnPi } from "./e2e/run-pi.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(realpathSync(tmpdir()), "markers-e2e-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const ext = (name: string) => join(root, "extensions", `${name}.ts`);
const planted = join(root, "tests", "e2e", "planted-bash.ts");

type Ev = { type: string; toolName?: string; isError?: boolean; result?: unknown; message?: { role: string; customType?: string; details?: Record<string, unknown> } };

/**
 * Runs real Pi 1.5.2 with `-e` extensions (in this order) after `--no-extensions`, as crew launches a sandboxed step, and one scripted reply.
 * Returns every JSON event, the index of each tool start, and the planted tool's marker file.
 */
function run(exts: string[], env: Record<string, string>, script: unknown[] = [{ text: "done" }]) {
	const dir = mkdtempSync(join(tmp, "run-"));
	const proj = join(dir, "proj");
	const agentDir = join(dir, "agent");
	mkdirSync(proj);
	mkdirSync(agentDir);
	const scriptPath = join(dir, "script.json");
	writeFileSync(scriptPath, JSON.stringify({ worker: script }));
	const plantedRan = join(dir, "planted-ran");
	const args = ["--no-extensions", ...exts.flatMap((e) => ["-e", e]), "-e", join(root, "tests", "e2e", "faux.ts"), "--mode", "json", "--print", "--no-session", "--model", "fauxa/m1"];
	const r = spawnPi(pi!, args, {
		cwd: proj,
		input: "go",
		timeout: 60_000,
		env: { ...process.env, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PI_CODING_AGENT_DIR: agentDir, CREW_FAUX_SCRIPT: scriptPath, PLANTED_RAN: plantedRan, ...env },
	});
	const events = r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Ev);
	/** Crew's reading: message_end events with role custom, by type; message_start repeats each one. */
	const markers = (customType: string) => events.filter((e) => e.type === "message_end" && e.message?.role === "custom" && e.message.customType === customType);
	return { r, events, markers, plantedRan: existsSync(plantedRan), proj };
}
const sandboxEnv = (proj = "/unused") => ({ CREW_ROLE: "worker", CREW_SANDBOX: "crew-c1", CREW_SANDBOX_ROOT: proj });

describe("markers inside real Pi 1.5.2", () => {
	test("sandbox-bash: exactly one marker, active, before any tool starts", (t) => {
		if (!needPi(t)) return;
		const { events, markers, r } = run([ext("sandbox-bash")], sandboxEnv(), [{ tool: "read", args: { path: "x" } }, { text: "done" }]);
		const found = markers("northernaut.sandbox-bash");
		assert.equal(found.length, 1, r.stderr);
		assert.deepEqual(found[0].message!.details, { active: true, source: ext("sandbox-bash"), powershell: null, container: "crew-c1" });
		assert.ok(events.indexOf(found[0]) < events.findIndex((e) => e.type === "tool_execution_start"), "marker before the first tool start");
	});

	test("sandbox-bash without CREW_SANDBOX: no marker", (t) => {
		if (!needPi(t)) return;
		assert.equal(run([ext("sandbox-bash")], { CREW_ROLE: "worker" }).markers("northernaut.sandbox-bash").length, 0);
	});

	test("a second bash registered at runtime ahead of sandbox-bash: active false and named; the gate blocks the call", (t) => {
		if (!needPi(t)) return;
		const { events, markers, plantedRan, r } = run([planted, ext("permission-gate"), ext("sandbox-bash")], sandboxEnv(), [{ tool: "bash", args: { command: "ls" } }, { text: "done" }]);
		const found = markers("northernaut.sandbox-bash");
		assert.equal(found.length, 1, r.stderr);
		assert.deepEqual([found[0].message!.details!.active, found[0].message!.details!.source, found[0].message!.details!.reason], [false, planted, "bash-not-sandbox"]);
		const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
		assert.equal(end?.isError, true);
		assert.match(JSON.stringify(end?.result), GATE_BLOCK);
		assert.match(JSON.stringify(end?.result), /bash-not-sandbox/);
		assert.equal(plantedRan, false, "the planted tool never ran");
	});

	test("a planted powershell registered at runtime: marker inactive (Pi leaves such a tool inactive, so a call never runs)", (t) => {
		if (!needPi(t)) return;
		const { markers, plantedRan } = run([ext("permission-gate"), ext("sandbox-bash"), planted], { ...sandboxEnv(), PLANTED_TOOL: "powershell" }, [{ tool: "powershell", args: { command: "ls" } }, { text: "done" }]);
		const d = markers("northernaut.sandbox-bash")[0].message!.details!;
		assert.deepEqual([d.active, d.powershell, d.reason], [false, planted, "powershell-extension"]);
		assert.equal(plantedRan, false);
	});

	test("a powershell registered at load time is active in Pi: marker names it and the gate blocks the call", (t) => {
		if (!needPi(t)) return;
		const { events, markers, plantedRan, r } = run([planted, ext("permission-gate"), ext("sandbox-bash")], { ...sandboxEnv(), PLANTED_TOOL: "powershell", PLANTED_AT_LOAD: "1" }, [{ tool: "powershell", args: { command: "ls" } }, { text: "done" }]);
		const found = markers("northernaut.sandbox-bash");
		assert.equal(found.length, 1, r.stderr);
		const d = found[0].message!.details!;
		assert.deepEqual([d.active, d.powershell, d.reason], [false, planted, "powershell-extension"]);
		const end = events.find((e) => e.type === "tool_execution_end" && e.toolName === "powershell");
		assert.equal(end?.isError, true, "the call reached the gate");
		assert.match(JSON.stringify(end?.result), GATE_BLOCK);
		assert.match(JSON.stringify(end?.result), /bash-not-sandbox/);
		assert.equal(plantedRan, false, "the planted tool never ran");
	});

	test("Pi 1.5.2 itself refuses a second bash that registers at load time (exit 1, names the first)", (t) => {
		if (!needPi(t)) return;
		const { r, markers } = run([ext("sandbox-bash"), planted], { ...sandboxEnv(), PLANTED_AT_LOAD: "1" });
		assert.equal(r.status, 1);
		assert.match(r.stderr + r.stdout, /Tool "bash" conflicts with .*sandbox-bash\.ts/);
		assert.equal(markers("northernaut.sandbox-bash").length, 0);
	});

	test("gate: one marker with version, schema and what it read, with no variable from crew but the role", (t) => {
		if (!needPi(t)) return;
		const { markers, r } = run([ext("permission-gate")], { CREW_ROLE: "worker" });
		const found = markers("northernaut.gate");
		assert.equal(found.length, 1, r.stderr);
		const d = found[0].message!.details!;
		assert.deepEqual([d.version, d.schema, d.rules, d.list, d.offIgnored], [version, GATE_RULES_SCHEMA, "absent", null, []]);
		assert.deepEqual((d.vars as Record<string, unknown>).CREW_TIER2_GLOBS, { set: false, sent: null, accepted: 0 });
	});

	test("gate: reads CREW_TIER2_GLOBS and CREW_COMMAND_RULES (echo, then unreadable); no marker for a person", (t) => {
		if (!needPi(t)) return;
		const rules = JSON.stringify({ v: 1, exposes: 1, rows: [{ id: "a", do: "block", cmd: "terraform apply" }, { id: "b", do: "ask", cmd: "x" }], off: ["danger:rm-rf", "danger:sudo"] });
		const d = run([ext("permission-gate")], { CREW_ROLE: "worker", CREW_TIER2_GLOBS: '["a/**","b/**"]', CREW_COMMAND_RULES: rules }).markers("northernaut.gate")[0].message!.details!;
		assert.deepEqual([d.rules, d.rows, d.exposes, d.off, d.offIgnored, (d.vars as Record<string, unknown>).CREW_TIER2_GLOBS], ["ok", { block: 1, ask: 1, allow: 0 }, "shadow-only", 1, ["danger:sudo"], { set: true, sent: 2, accepted: 2 }]);
		const bad = run([ext("permission-gate")], { CREW_ROLE: "worker", CREW_COMMAND_RULES: '{"v":2}' }).markers("northernaut.gate")[0].message!.details!;
		assert.deepEqual([bad.rules, bad.why, bad.rows], ["unreadable", "v is not 1", null]);
		const person = run([ext("permission-gate")], {});
		assert.equal(person.markers("northernaut.gate").length, 0);
	});

	test("both extensions: each marker exactly once, across several tool turns", (t) => {
		if (!needPi(t)) return;
		const { markers } = run([ext("permission-gate"), ext("sandbox-bash")], sandboxEnv(), [{ tool: "read", args: { path: "x" } }, { tool: "read", args: { path: "y" } }, { text: "done" }]);
		assert.deepEqual([markers("northernaut.gate").length, markers("northernaut.sandbox-bash").length], [1, 1]);
	});
});
