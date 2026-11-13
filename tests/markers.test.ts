import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, describe, test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import gate, { gateMarker, gateMarkerFailed } from "../extensions/permission-gate.ts";
import { GATE_MARKER, SANDBOX_MARKER, markOncePerSession, sandboxVerdict } from "../extensions/lib/markers.ts";
import { GATE_RULES_SCHEMA } from "../extensions/lib/gate-rules.ts";
import { GATE_BLOCK } from "./e2e/run-pi.ts";

const tmp = mkdtempSync(join(tmpdir(), "markers-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

type Handler = (event: Record<string, unknown>, ctx?: unknown) => unknown;
/** A Pi that records the handlers and tools an extension registers; `tools` is what `getAllTools()` answers. */
function fakePi(tools: [string, string][] = []) {
	const handlers = new Map<string, Handler>();
	const registered: string[] = [];
	const pi = {
		on: (name: string, h: Handler) => void handlers.set(name, h),
		registerTool: (t: { name: string }) => void registered.push(t.name),
		getAllTools: () => tools.map(([name, path]) => ({ name, sourceInfo: { path } })),
	} as unknown as ExtensionAPI;
	return { pi, handlers, registered };
}

const SB = join(tmp, "sandbox-bash.ts");
writeFileSync(SB, "");
const envKeys = ["CREW_ROLE", "CREW_SANDBOX", "CREW_SANDBOX_ROOT", "CREW_COMMAND_RULES", "CREW_TIER2_GLOBS", "CREW_ALLOWED_COMMANDS", "CREW_GRANTED_COMMANDS", "CREW_TIER2_EXCLUDE", "CREW_HOME"];
const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
afterEach(() => {
	for (const k of envKeys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});
for (const k of envKeys) delete process.env[k];

describe("markOncePerSession", () => {
	test("one message for the first agent run, a new one after a new session start", () => {
		const { pi, handlers } = fakePi();
		markOncePerSession(pi, "x.y", () => ({ n: 1 }));
		const run = handlers.get("before_agent_start")!;
		assert.deepEqual((run({}) as { message: { customType: string; display: boolean; details: unknown } }).message, { customType: "x.y", content: "x.y", display: false, details: { n: 1 } });
		assert.equal(run({}), undefined);
		handlers.get("session_start")!({});
		assert.ok(run({}));
	});
	test("a throwing details still sends a marker: the failed form, or {error} by default", () => {
		const a = fakePi();
		markOncePerSession(a.pi, "x.y", () => { throw new Error("boom"); });
		const d = (a.handlers.get("before_agent_start")!({}) as { message: { details: unknown } }).message.details;
		assert.deepEqual(d, { error: "boom" });
		const b = fakePi();
		markOncePerSession(b.pi, "x.y", () => { throw new Error("boom"); }, (m) => ({ failed: m }));
		assert.deepEqual((b.handlers.get("before_agent_start")!({}) as { message: { details: unknown } }).message.details, { failed: "boom" });
	});
});

describe("sandboxVerdict", () => {
	const v = (tools: [string, string][]) => sandboxVerdict(fakePi(tools).pi, SB);
	test("active when the only bash is sandbox-bash's (a builtin powershell does not matter)", () => {
		assert.deepEqual(v([["bash", SB], ["powershell", "builtin:powershell"], ["read", "builtin:read"]]), { active: true, source: SB, powershell: null });
	});
	test("a path that is a link to sandbox-bash counts as sandbox-bash", () => {
		const link = join(tmp, "link-extensions");
		symlinkSync(dirname(SB), link, "junction"); // a folder link: a junction on Windows needs no admin right (Node ignores the type elsewhere)
		assert.equal(v([["bash", join(link, basename(SB))]]).active, true);
	});
	test("another extension's bash is named", () => {
		assert.deepEqual(v([["bash", "/x/other.ts"]]), { active: false, source: "/x/other.ts", powershell: null, reason: "bash-not-sandbox" });
	});
	test("one foreign bash among several is enough", () => {
		assert.equal(v([["bash", SB], ["bash", "/x/other.ts"]]).source, "/x/other.ts");
	});
	test("the builtin bash (sandbox-bash did not load) is not sandbox-bash", () => {
		assert.equal(v([["bash", "builtin:bash"]]).reason, "bash-not-sandbox");
	});
	test("no bash tool at all", () => {
		assert.equal(v([["read", "builtin:read"]]).reason, "no-bash-tool");
	});
	test("an extension's powershell makes it inactive and is named", () => {
		assert.deepEqual(v([["bash", SB], ["powershell", "/x/ps.ts"]]), { active: false, source: SB, powershell: "/x/ps.ts", reason: "powershell-extension" });
	});
});

/** sandbox-bash imports Pi's runtime, and the Windows job installs no packages (ADR 0005): skip there, as tool-paths.test.ts does. */
async function sandboxBashOrSkip(t: TestContext): Promise<typeof import("../extensions/sandbox-bash.ts").default | undefined> {
	try {
		return (await import("../extensions/sandbox-bash.ts")).default;
	} catch (e) {
		if (process.env.CREW_E2E_REQUIRED === "1") throw e;
		t.skip("Pi 1.5.2 is not installed (npm install --no-save, as ci.yml does)");
		return undefined;
	}
}

describe("sandbox-bash marker", () => {
	test("without CREW_SANDBOX it registers nothing and sends nothing", async (t) => {
		const sandboxBash = await sandboxBashOrSkip(t);
		if (!sandboxBash) return;
		const { pi, handlers, registered } = fakePi();
		sandboxBash(pi);
		assert.deepEqual([registered, [...handlers.keys()]], [[], []]);
	});
	test("with CREW_SANDBOX it registers bash and sends one marker with the container", async (t) => {
		const sandboxBash = await sandboxBashOrSkip(t);
		if (!sandboxBash) return;
		process.env.CREW_SANDBOX = "crew-c1";
		process.env.CREW_SANDBOX_ROOT = tmp;
		const { pi, handlers, registered } = fakePi([["bash", fileURLToPath(new URL("../extensions/sandbox-bash.ts", import.meta.url))]]);
		sandboxBash(pi);
		assert.deepEqual(registered, ["bash"]);
		const message = (handlers.get("before_agent_start")!({}) as { message: { customType: string; details: Record<string, unknown> } }).message;
		assert.equal(message.customType, SANDBOX_MARKER);
		assert.equal(message.details.active, true);
		assert.equal(message.details.container, "crew-c1");
	});
	test("a foreign bash makes the marker say so; a tool list that throws is inactive, not silent", async (t) => {
		const sandboxBash = await sandboxBashOrSkip(t);
		if (!sandboxBash) return;
		process.env.CREW_SANDBOX = "crew-c1";
		process.env.CREW_SANDBOX_ROOT = tmp;
		const foreign = fakePi([["bash", "/x/other.ts"]]);
		sandboxBash(foreign.pi);
		const d = (foreign.handlers.get("before_agent_start")!({}) as { message: { details: Record<string, unknown> } }).message.details;
		assert.deepEqual([d.active, d.source], [false, "/x/other.ts"]);
		const broken = fakePi();
		(broken.pi as unknown as { getAllTools: () => never }).getAllTools = () => { throw new Error("boom"); };
		sandboxBash(broken.pi);
		const b = (broken.handlers.get("before_agent_start")!({}) as { message: { details: Record<string, unknown> } }).message.details;
		assert.deepEqual([b.active, b.reason], [false, "error: boom"]);
	});
});

describe("gate marker", () => {
	test("version, schema, and the ADR fields with no rules sent", () => {
		const m = gateMarker({});
		assert.match(m.version, /^\d+\.\d+\.\d+/);
		assert.equal(m.schema, GATE_RULES_SCHEMA);
		assert.deepEqual([m.rules, m.list, m.run, m.exposes, m.runsCode, m.path, m.offIgnored], ["absent", null, null, null, null, null, []]);
	});
	test("CREW_COMMAND_RULES is reported ok or unreadable, never silently ignored (the echo itself: tests/command-rules.test.ts)", () => {
		assert.equal(gateMarker({ CREW_COMMAND_RULES: '{"v":1}' }).rules, "ok");
		assert.equal(gateMarker({ CREW_COMMAND_RULES: '{"v":2}' }).rules, "unreadable");
		assert.equal(gateMarker({ CREW_COMMAND_RULES: "x" }).rules, "unreadable");
	});
	test("each variable it reads: set, entries sent, entries accepted; never a value", () => {
		const m = gateMarker({ CREW_ROLE: "worker", CREW_TIER2_GLOBS: '["a/**", 5, "b/**"]', CREW_ALLOWED_COMMANDS: "not json", CREW_GRANTED_COMMANDS: '["npm test"]', CREW_SANDBOX: "c", CREW_HOME: "/h/SECRET" });
		assert.deepEqual(m.vars.CREW_TIER2_GLOBS, { set: true, sent: 3, accepted: 2 });
		assert.deepEqual(m.vars.CREW_ALLOWED_COMMANDS, { set: true, sent: null, accepted: 0 });
		assert.deepEqual(m.vars.CREW_GRANTED_COMMANDS, { set: true, sent: 1, accepted: 1 });
		assert.deepEqual(m.vars.CREW_TIER2_EXCLUDE, { set: false, sent: null, accepted: 0 });
		assert.deepEqual([m.vars.CREW_SANDBOX, m.vars.CREW_HOME], [{ set: true }, { set: true }]);
		assert.doesNotMatch(JSON.stringify(m), /SECRET|npm test|a\/\*\*/);
		assert.deepEqual(m.vars.CREW_TIER2_OFF, { set: false });
		assert.deepEqual(gateMarker({ CREW_ROLE: "worker", CREW_TIER2_OFF: "1" }).vars.CREW_TIER2_OFF, { set: true }, "set only when the gate reads it as on");
		assert.deepEqual(gateMarker({ CREW_ROLE: "worker", CREW_TIER2_OFF: "yes" }).vars.CREW_TIER2_OFF, { set: false });
	});
	test("a failed marker has every field of the real one, all null, and says why", () => {
		const f = gateMarkerFailed("boom");
		assert.deepEqual(Object.keys(f).sort(), [...Object.keys(gateMarker({})), "error"].sort());
		assert.deepEqual([f.version, f.schema, f.rules, f.vars, f.error], [null, null, null, null, "boom"]);
	});
	test("the gate sends the failed marker when building the real one throws", () => {
		process.env.CREW_ROLE = "worker";
		const real = process.env;
		const { pi, handlers } = fakePi();
		gate(pi);
		Object.defineProperty(process, "env", { value: new Proxy(real, { get: (t, k) => (k === "CREW_COMMAND_RULES" ? (() => { throw new Error("boom"); })() : t[k as string]) }), configurable: true });
		try {
			const d = (handlers.get("before_agent_start")!({}) as { message: { details: Record<string, unknown> } }).message.details;
			assert.deepEqual([d.version, d.vars, d.error], [null, null, "boom"]);
		} finally {
			Object.defineProperty(process, "env", { value: real, configurable: true });
		}
	});
	test("sent only to crew roles", () => {
		const person = fakePi();
		gate(person.pi);
		assert.equal(person.handlers.has("before_agent_start"), false);
		process.env.CREW_ROLE = "worker";
		const crew = fakePi();
		gate(crew.pi);
		const message = (crew.handlers.get("before_agent_start")!({}) as { message: { customType: string } }).message;
		assert.equal(message.customType, GATE_MARKER);
	});
});

describe("in-gate bash/powershell check", () => {
	const call = (tools: [string, string][], toolName: string, command = "ls") => {
		const { pi, handlers } = fakePi(tools);
		gate(pi);
		return handlers.get("tool_call")!({ toolName, input: { command } }, { cwd: tmp, hasUI: false }) as Promise<{ block?: boolean; reason?: string } | undefined>;
	};
	const SIBLING = fileURLToPath(new URL("../extensions/sandbox-bash.ts", import.meta.url));
	test("without CREW_SANDBOX nothing changes", async () => {
		assert.equal(await call([["bash", "/x/other.ts"]], "bash"), undefined);
	});
	test("with CREW_SANDBOX a foreign bash is blocked and named", async () => {
		process.env.CREW_SANDBOX = "c";
		const r = await call([["bash", "/x/other.ts"]], "bash");
		assert.equal(r?.block, true);
		assert.match(r!.reason!, GATE_BLOCK);
		assert.match(r!.reason!, /bash-not-sandbox.*\/x\/other\.ts/);
	});
	test("with CREW_SANDBOX sandbox-bash's bash goes on to the other checks", async () => {
		process.env.CREW_SANDBOX = "c";
		assert.equal(await call([["bash", SIBLING]], "bash"), undefined);
	});
	test("with CREW_SANDBOX a missing bash, a throwing tool list and every powershell call are blocked", async () => {
		process.env.CREW_SANDBOX = "c";
		assert.match((await call([], "bash"))!.reason!, /missing/);
		assert.equal((await call([["bash", SIBLING]], "powershell"))?.block, true);
		const { pi, handlers } = fakePi();
		(pi as unknown as { getAllTools: () => never }).getAllTools = () => { throw new Error("boom"); };
		gate(pi);
		const r = (await handlers.get("tool_call")!({ toolName: "bash", input: { command: "ls" } }, { cwd: tmp, hasUI: false })) as { block?: boolean; reason?: string };
		assert.match(r.reason!, /could not be checked \(boom\)/);
	});
	test("other tools are not asked about the bash tool", async () => {
		process.env.CREW_SANDBOX = "c";
		const { pi, handlers } = fakePi([["bash", "/x/other.ts"]]);
		gate(pi);
		assert.equal(await handlers.get("tool_call")!({ toolName: "read", input: { path: "a.txt" } }, { cwd: tmp, hasUI: false }), undefined);
	});
});
