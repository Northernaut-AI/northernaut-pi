import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { GATE_LOG_MAX_BYTES, appendGateLog, gateLogLine } from "../extensions/lib/gate-log.ts";
import { DANGEROUS, GATE_ROWS, GATE_RULES_SCHEMA, commandVerdict, isDangerous, type CommandGateInput } from "../extensions/lib/gate-rules.ts";

const root = mkdtempSync(join(tmpdir(), "gate-order-"));
const proj = join(root, "proj");
const crewHome = join(root, "crew-home");
mkdirSync(proj);
mkdirSync(crewHome);
writeFileSync(join(proj, ".env"), "KEY=1\n");
after(() => rmSync(root, { recursive: true, force: true }));

const env = { CREW_HOME: crewHome, CREW_GRANTED_COMMANDS: JSON.stringify(["make build"]), CREW_ALLOWED_COMMANDS: JSON.stringify(["make lint"]) };
/** `role: null` is a person's session. */
const verdict = (command: string, role: string | null = "worker", more: Partial<CommandGateInput> = {}) =>
	commandVerdict({ tool: "bash", input: { command }, cwd: proj, role: role ?? undefined, env, ...more });

describe("the order function: one command per step, and the rule that decides", () => {
	const steps: [string, string, "allow" | "refuse" | "judge", string][] = [
		["1 crew's own state", `cat ${join(crewHome, "settings.json").replaceAll("\\", "/")}`, "refuse", "crew-state"],
		["2 outbound", "git push origin crew/x", "refuse", "outbound"],
		["3 dangerous", "rm -rf dist", "refuse", "danger:rm-rf"],
		["5 read-only", "ls", "allow", "readonly"],
		["6 Tier 2 path", "echo x > package.json", "refuse", "tier2"],
		["6 outside path", "cat /etc/hosts", "refuse", "outside"],
		["6 credential read", "grep -r KEY .", "refuse", "credential"],
		["6 environment print", "printenv", "refuse", "environment"],
		["7 a person's grant", "make build", "allow", "grant"],
		["7 the product's own command", "make lint", "allow", "allowed"],
		["10 environment reader", "node -e 'console.log(process.env.X)'", "refuse", "environment"],
		["11 Jev", "make test", "judge", "jev"],
	];
	for (const [name, command, want, rule] of steps) {
		test(name, () => {
			const v = verdict(command);
			assert.deepEqual([v.verdict, v.rule], [want, rule], command);
			if (want === "refuse") assert.ok(v.note?.endsWith(` [rule ${rule}]`), String(v.note));
			else assert.equal(v.note, undefined);
		});
	}
	test("a link that cannot be resolved is an `environment` refusal before any grant", (t) => {
		// A dangling link to a folder that does not exist (a junction on Windows, a symlink elsewhere); Windows may refuse it.
		try {
			symlinkSync(join(root, "nowhere"), join(proj, "dangle"), "junction");
		} catch {
			return t.skip("this system refuses a dangling link");
		}
		for (const role of ["worker", null]) assert.deepEqual([verdict("cat dangle", role).verdict, verdict("cat dangle", role).rule], ["refuse", "environment"], String(role));
	});
	test("a command that cannot be checked is refused as `unchecked`", () => {
		const v = verdict("ls", "worker", { skipsDotfiles: () => { throw new Error("boom"); } });
		assert.deepEqual([v.verdict, v.rule, v.note], ["refuse", "unchecked", "Command could not be checked (boom) (blocked: no UI to confirm): ls [rule unchecked]"]);
	});
	test("a person's session has no outbound, grant or allowed step", () => {
		assert.equal(verdict("git push origin x", null).verdict, "judge");
		assert.equal(verdict("make build", null).verdict, "judge");
		assert.equal(verdict("make lint", null).verdict, "judge");
		assert.equal(verdict("cat ~/.git-credentials", null).rule, "tier2");
	});
	test("the environment is the argument, not process.env", () => {
		process.env.CREW_GRANTED_COMMANDS = JSON.stringify(["make test"]);
		try {
			assert.equal(verdict("make test").verdict, "judge");
		} finally {
			delete process.env.CREW_GRANTED_COMMANDS;
		}
	});
});

describe("GATE_ROWS", () => {
	test("ids are unique and match the pattern; every row has a kind and a reason", () => {
		const ids = GATE_ROWS.map((r) => r.id);
		assert.equal(new Set(ids).size, ids.length);
		for (const r of GATE_ROWS) {
			assert.match(r.id, /^[A-Za-z0-9._:-]{1,64}$/);
			assert.ok(r.kind && r.reason && typeof r.locked === "boolean", r.id);
		}
	});
	test("`locked` is false exactly for the checkout-only rows of ADR 0008 decision 4.4 (ruling 2)", () => {
		const open = GATE_ROWS.filter((r) => !r.locked && r.kind !== "list").map((r) => r.id).sort(); // the allow-list rows: tests/gate-allow-list.test.ts
		assert.deepEqual(open, ["danger:find-delete", "danger:git-branch-d", "danger:git-checkout-dot", "danger:git-clean", "danger:git-reset-hard", "danger:git-restore", "danger:git-rm", "danger:git-stash-drop", "danger:remove-item", "danger:rm-rf", "danger:rmdir-s", "danger:xargs-rm"].sort());
	});
	// One command per dangerous row, run as a person so the outbound step does not take the push rows.
	const samples: Record<string, string> = {
		"danger:rm-rf": "rm -rf dist", "danger:git-rm": "git rm -r dist", "danger:find-delete": "find . -name x -delete", "danger:find-exec": "find . -exec ls {} ;", "danger:disk-wipe": "shred x",
		"danger:xargs-rm": "ls | xargs rm", "danger:rmdir-s": "rmdir /s x", "danger:remove-item": "Remove-Item x", "danger:sudo": "sudo ls", "danger:chmod-777": "chmod 777 x",
		"danger:push-force": "git push --force", "danger:push-main": "git push origin main", "danger:git-reset-hard": "git reset --hard", "danger:git-clean": "git clean -fd",
		"danger:git-branch-d": "git branch -D x", "danger:git-checkout-dot": "git checkout .", "danger:git-restore": "git restore x", "danger:git-stash-drop": "git stash drop",
		"danger:git-filter": "git filter-branch", "danger:supabase-db": "supabase db reset", "danger:db-drop": "drop table x", "danger:publish": "npm publish", "danger:deploy": "vercel deploy",
	};
	test("every danger row names its own refusal, and the rows cover exactly what `DANGEROUS` covers", () => {
		const dangerRows = GATE_ROWS.filter((r) => r.kind === "danger").map((r) => r.id).sort();
		assert.deepEqual(Object.keys(samples).sort(), dangerRows);
		for (const [id, command] of Object.entries(samples)) assert.deepEqual([isDangerous(command), verdict(command, null).rule], [true, id], command);
		assert.equal(DANGEROUS.length, 20);
		for (const command of ["ls", "git status", "git log --oneline", "git stash", "git branch -a", "find . -name x", "echo restore", "npm test"]) {
			assert.equal(isDangerous(command), false, command);
			assert.ok(!verdict(command, null).rule.startsWith("danger:"), command);
		}
		for (const command of ["rm  -rf x", "FIND . -DELETE", "git   restore .", "git stash clear", "dd if=/dev/zero of=x", "chown 777 x", "eas submit", "TRUNCATE TABLE x", "git filter-repo"]) {
			const v = verdict(command, null);
			assert.equal(isDangerous(command), true, command);
			assert.ok(v.rule.startsWith("danger:") && v.rule !== "danger:other", `${command}: ${v.rule}`);
		}
	});
	test("when several danger rows match, a locked row is named first", () => {
		assert.equal(verdict("rm -rf x && sudo y", null).rule, "danger:sudo");
		assert.equal(verdict("sudo y; rm -rf x", null).rule, "danger:sudo");
		assert.equal(verdict("git restore . ; git filter-branch", null).rule, "danger:git-filter");
		assert.equal(verdict("find . -delete -exec ls {} ;", null).rule, "danger:find-exec");
		assert.equal(verdict("rm -rf x && git clean -fd", null).rule, "danger:rm-rf");
	});
	test("the schema moved to 6 (crew#335, crew#389: nested-repo and worktree-delete)", () => assert.equal(GATE_RULES_SCHEMA, 6));
});

/** The real gate with a fake Pi. `jev`: Jev's rating, or undefined for no Jev. */
function handler(jev?: number) {
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; }, getAllTools: () => [] } as never);
	if (!h) throw new Error("gate registered no tool_call handler");
	const registry = jev === undefined ? { findOfType: () => undefined } : { findOfType: () => ({}), classify: async () => ({ stopReason: "stop", answers: { destructive: { type: "bool", probability: jev } } }) };
	return (event: Record<string, unknown>, ui?: (title: string) => string) => h!({ toolCallId: "t1", ...event }, { cwd: proj, hasUI: !!ui, ui: { select: async (title: string) => ui?.(title) }, signal: undefined, modelRegistry: registry }) as Promise<{ block?: boolean; reason?: string } | undefined>;
}
const bash = (command: string) => ({ toolName: "bash", input: { command } });
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
	const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
	Object.assign(process.env, vars);
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
	}
}

describe("every refusal note ends with its rule", () => {
	const crew = { CREW_ROLE: "worker", CREW_HOME: crewHome };
	const cases: [string, Record<string, unknown>, string][] = [
		["crew state, bash", bash(`cat ${join(crewHome, "settings.json").replaceAll("\\", "/")}`), "crew-state"],
		["crew state, read tool", { toolName: "read", input: { path: join(crewHome, "settings.json") } }, "crew-state"],
		["outbound", bash("git push origin x"), "outbound"],
		["dangerous", bash("rm -rf dist"), "danger:rm-rf"],
		["Tier 2 path in a command", bash("echo x > package.json"), "tier2"],
		["outside path", bash("cat /etc/hosts"), "outside"],
		["credential read", bash("grep -r KEY ."), "credential"],
		["environment", bash("printenv"), "environment"],
		["Tier 2 file change", { toolName: "write", input: { path: "package.json", content: "x" } }, "tier2"],
		["file change with no path", { toolName: "edit", input: {} }, "unchecked"],
		["no Jev", bash("make test"), "jev"],
	];
	for (const [name, event, rule] of cases) {
		test(name, async () => {
			const r = await withEnv(crew, () => handler()(event));
			assert.equal(r?.block, true, name);
			assert.ok(r?.reason?.endsWith(` [rule ${rule}]`), String(r?.reason));
		});
	}
	test("Jev at or above the cut", async () => {
		const r = await withEnv(crew, () => handler(0.8)(bash("make test")));
		assert.equal(r?.reason, "Jev: possibly destructive (80%) (blocked: no UI to confirm): make test [rule jev]");
	});
	test("Jev unavailable", async () => {
		const r = await withEnv(crew, () => handler()(bash("make test")));
		assert.equal(r?.reason, "Unchecked command (Jev unavailable) (blocked: no UI to confirm): make test [rule jev]");
	});
	test("bash-not-sandbox", async () => {
		const r = await withEnv({ ...crew, CREW_SANDBOX: "1" }, () => handler()({ toolName: "powershell", input: { command: "ls" } }));
		assert.equal(r?.reason, "bash-not-sandbox: blocked, powershell tools run on the host, not in the sandbox: this step must run in the sandbox [rule bash-not-sandbox]");
	});
	test("a person who says no gets the rule too", async () => {
		const r = await handler()(bash("rm -rf dist"), () => "No");
		assert.equal(r?.reason, "Dangerous command: not approved [rule danger:rm-rf]");
		assert.equal(await handler()(bash("rm -rf dist"), () => "Yes"), undefined);
	});
});

describe("CREW_GATE_LOG", () => {
	const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
	const logTo = (name: string) => ({ CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_GATE_LOG: join(root, name) });

	test("one line per bash or powershell call, with crew's fields plus decision, rule, parts and the Jev rating", async () => {
		const file = join(root, "a.log");
		const long = `echo ${"x".repeat(300)}`;
		await withEnv(logTo("a.log"), async () => {
			await handler()(bash("ls"));
			await handler()(bash("git push origin x"));
			await handler(0.1)(bash("make test"));
			await handler(0.5)(bash("make deploy-all"));
			await handler()(bash("make test"));
			await handler()({ toolName: "powershell", input: { command: long } });
			await handler()({ toolName: "read", input: { path: "README.md" } });
		});
		const l = lines(file);
		assert.equal(l.length, 6, "the read tool writes no line");
		assert.deepEqual(l.map((x) => [x.decision, x.rule]), [["allow", "readonly"], ["refuse", "outbound"], ["judge-allow", "jev"], ["judge-ask", "jev"], ["judge-ask", "jev"], ["allow", "readonly"]]);
		assert.deepEqual(l.map((x) => x.jev), [undefined, undefined, 0.1, 0.5, "unavailable", undefined]);
		for (const x of l) {
			assert.equal(x.tool_use_id, "t1");
			assert.ok(x.tool === "bash" || x.tool === "powershell");
			assert.equal(x.parts, null);
			assert.equal(typeof x.tooLong, "boolean");
			assert.match(String((x.input as Record<string, string>).command), /^[0-9a-f]{64}$/);
		}
		assert.equal(l[1].command, "git push origin x");
		assert.match(String(l[1].reason), /\[rule outbound\]$/);
		assert.equal(String(l[5].command).length, 120);
		assert.equal(l[5].tooLong, false);
		assert.equal(l[0].reason, undefined);
	});
	test("the file stops at 1 MiB", async () => {
		const file = join(root, "b.log");
		writeFileSync(file, "x".repeat(GATE_LOG_MAX_BYTES - 10));
		await withEnv(logTo("b.log"), async () => {
			assert.equal(await handler()(bash("ls")), undefined);
		});
		assert.equal(statSync(file).size, GATE_LOG_MAX_BYTES - 10);
		writeFileSync(file, "");
		await withEnv(logTo("b.log"), async () => {
			for (let n = 0; n < 4; n++) await handler()(bash("ls"));
		});
		assert.ok(statSync(file).size <= GATE_LOG_MAX_BYTES && lines(file).length === 4);
	});
	test("a write error never changes a decision", async () => {
		mkdirSync(join(root, "dir.log"));
		const refused = ["rm -rf dist", "git push origin x", "ls", "make test"];
		const clean = await withEnv({ CREW_ROLE: "worker", CREW_HOME: crewHome }, () => Promise.all(refused.map((c) => handler()(bash(c)))));
		const broken = await withEnv(logTo("dir.log"), () => Promise.all(refused.map((c) => handler()(bash(c)))));
		assert.deepEqual(broken, clean);
		assert.equal(clean.filter(Boolean).length, 3);
	});
	test("no file without CREW_ROLE, and none without CREW_GATE_LOG", async () => {
		const file = join(root, "c.log");
		await withEnv({ CREW_GATE_LOG: file }, async () => void (await handler()(bash("ls"))));
		assert.equal(existsSync(file), false);
		await withEnv({ CREW_ROLE: "worker" }, async () => void (await handler()(bash("ls"))));
		assert.equal(existsSync(file), false);
		let built = false;
		appendGateLog(undefined, () => ((built = true), gateLogLine("x", "bash", {}, { decision: "allow", rule: "readonly" })));
		assert.equal(built, false, "with no file named, no line is even built");
	});
	test("the cut of `reason` keeps the real rule suffix, and `rule` is the field to read", async () => {
		const file = join(root, "d.log");
		const command = `rm -rf ${"x".repeat(400)} [rule readonly]`;
		await withEnv(logTo("d.log"), async () => void (await handler()(bash(command))));
		const [l] = lines(file);
		assert.equal(l.rule, "danger:rm-rf");
		assert.ok(String(l.reason).endsWith(" [rule danger:rm-rf]"), String(l.reason));
		assert.ok(String(l.reason).length <= 300 + " [rule danger:rm-rf]".length);
	});

	describe("the log file is never followed, blocked on or written when it is no regular file", () => {
		const posix = process.platform !== "win32";
		test("a FIFO at the path: the call returns its verdict at once and nothing is written", { skip: !posix && "FIFOs are POSIX only" }, async () => {
			const fifo = join(root, "fifo.log");
			execFileSync("mkfifo", [fifo]);
			// No reader: opening for write would block without O_NONBLOCK.
			await withEnv(logTo("fifo.log"), async () => assert.equal(await handler()(bash("ls")), undefined));
			// With a reader: the open succeeds, `fstat` says it is no regular file, nothing is written.
			const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
			try {
				await withEnv(logTo("fifo.log"), async () => assert.equal(await handler()(bash("ls")), undefined));
				assert.equal(readSync(reader, Buffer.alloc(16)), 0, "no byte reached the FIFO");
			} finally {
				closeSync(reader);
			}
		});
		test("a link at the path: nothing is written to its target", async (t) => {
			const target = join(root, "target.json");
			writeFileSync(target, "keep");
			const link = join(root, "link.log");
			try {
				// Windows: a junction to a folder (a file symlink needs rights); the folder is no file, so nothing is written either. Its own
				// empty folder, not `root`: the log path is crew state, so a link to `root` would make the project below it crew state too.
				if (posix) symlinkSync(target, link);
				else {
					mkdirSync(join(root, "elsewhere"), { recursive: true });
					symlinkSync(join(root, "elsewhere"), link, "junction");
				}
			} catch {
				return t.skip("this system refuses the link");
			}
			await withEnv(logTo("link.log"), async () => assert.equal(await handler()(bash("ls")), undefined));
			assert.equal(readFileSync(target, "utf8"), "keep");
		});
	});

	describe("a crew role may not touch the log: crew state", () => {
		const log = join(root, "state.log").replaceAll("\\", "/");
		const cases: [string, Record<string, unknown>][] = [
			["bash cat", bash(`cat ${log}`)],
			["bash redirect", bash(`echo x >> ${log}`)],
			["read tool", { toolName: "read", input: { path: log } }],
			["write tool", { toolName: "write", input: { path: log, content: "x" } }],
		];
		for (const [name, event] of cases) {
			test(name, async () => {
				const r = await withEnv({ CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_GATE_LOG: log }, () => handler()(event));
				assert.equal(r?.block, true, name);
				assert.ok(r?.reason?.endsWith(" [rule crew-state]"), String(r?.reason));
			});
		}
		test("a path next to it is not state", async () => {
			const r = await withEnv({ CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_GATE_LOG: log }, () => handler()(bash(`cat ${join(root, "other.txt").replaceAll("\\", "/")}`)));
			assert.ok(!r?.reason?.endsWith(" [rule crew-state]"), String(r?.reason));
		});
	});
});
