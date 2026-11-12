import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, mock, test } from "node:test";
import gate, { gateMarker } from "../extensions/permission-gate.ts";
import { GATE_ROWS, GATE_RULES_SCHEMA, RealPaths, commandVerdict, parseCommandRules, runsCode, type CommandGateInput } from "../extensions/lib/gate-rules.ts";
import { sh } from "./sh.ts";

/** ADR 0008 phase 2b: CREW_COMMAND_RULES v1 (parser, block, ask and exact allow rows, off, outside rows, shadow fields, gate marker). */
const root = mkdtempSync(join(tmpdir(), "command-rules-"));
const proj = join(root, "proj");
const fakeHome = join(root, "home");
const crewHome = join(root, "crew-home");
const agentDir = join(fakeHome, ".pi", "agent");
const shared = join(root, "shared");
const elsewhere = join(root, "elsewhere");
for (const d of [proj, join(proj, "sub"), fakeHome, crewHome, agentDir, shared, elsewhere, join(fakeHome, ".ssh")]) mkdirSync(d, { recursive: true });
writeFileSync(join(shared, "f.txt"), "x\n");
writeFileSync(join(elsewhere, "f.txt"), "x\n");
writeFileSync(join(fakeHome, "notes.txt"), "x\n");
writeFileSync(join(fakeHome, ".ssh", "id"), "FAKE\n");
writeFileSync(join(proj, "package.json"), JSON.stringify({ workspaces: ["packages/*"], scripts: { r: "npx prisma migrate reset", ship: "terraform apply -auto-approve", prebuild: "echo pre; terraform apply", build: "tsc", test: "node --test", wrap: "npm run ship", loop: "npm run loop" } }));
mkdirSync(join(proj, "packages", "sub"), { recursive: true });
mkdirSync(join(proj, "packages", "web"), { recursive: true });
writeFileSync(join(proj, "packages", "sub", "package.json"), JSON.stringify({ name: "sub-pkg", scripts: { deploy: "terraform destroy" } }));
writeFileSync(join(proj, "packages", "web", "package.json"), JSON.stringify({ name: "web", scripts: { ok: "echo hi" } }));
writeFileSync(join(proj, "sub", "package.json"), JSON.stringify({ scripts: { deploy: "terraform destroy" } }));
writeFileSync(join(proj, ".env"), "FAKE=1\n");
writeFileSync(join(proj, "release.sh"), "#!/bin/sh\necho start\nterraform apply\n");
writeFileSync(join(proj, "clean.sh"), "echo hello\n");
after(() => rmSync(root, { recursive: true, force: true }));

const rules = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ...o });
const row = (id: string, cmd: string, d: "block" | "ask" | "allow", note?: string) => ({ id, do: d, cmd, ...(note ? { note } : {}) });
const baseEnv = { CREW_HOME: crewHome, PI_CODING_AGENT_DIR: agentDir };
function verdict(command: string, r: string | undefined, more: Partial<CommandGateInput> & { env?: Record<string, string | undefined> } = {}) {
	const { env, ...rest } = more;
	return commandVerdict({ tool: "bash", input: { command }, cwd: proj, role: "worker", env: { ...baseEnv, ...(r === undefined ? {} : { CREW_COMMAND_RULES: r }), ...env }, ...rest });
}
const outcome = (command: string, r?: string, more = {}) => {
	const v = verdict(command, r, more);
	return [v.verdict, v.rule] as const;
};
async function withHome<T>(fn: () => Promise<T> | T): Promise<T> {
	const saved = [process.env.HOME, process.env.USERPROFILE, process.env.PI_CODING_AGENT_DIR];
	[process.env.HOME, process.env.USERPROFILE, process.env.PI_CODING_AGENT_DIR] = [fakeHome, fakeHome, agentDir];
	try {
		return await fn();
	} finally {
		[process.env.HOME, process.env.USERPROFILE] = saved as [string | undefined, string | undefined];
		saved[2] === undefined ? delete process.env.PI_CODING_AGENT_DIR : (process.env.PI_CODING_AGENT_DIR = saved[2]);
	}
}

const unreadable = (text: string | undefined) => {
	const p = parseCommandRules(text, baseEnv);
	assert.equal(p.status, "unreadable", String(text).slice(0, 80));
	return p.status === "unreadable" ? p.why : "";
};
const ok = (text: string) => {
	const p = parseCommandRules(text, baseEnv);
	assert.equal(p.status, "ok", p.status === "unreadable" ? p.why : "");
	return p.status === "ok" ? p : (undefined as never);
};

describe("parseCommandRules: every limit passes at its edge and fails one past it", () => {
	test("absent: no value or an empty one; the smallest value is ok", () => {
		assert.deepEqual(parseCommandRules(undefined), { status: "absent" });
		assert.deepEqual(parseCommandRules(""), { status: "absent" });
		assert.deepEqual(ok(rules()).rules, { sent: { rows: false, off: false, outside: false }, rows: [], off: [], outside: [] });
	});
	test("16 KiB: 16384 bytes pass, 16385 do not (bytes, not characters)", () => {
		const pad = (n: number) => rules() + " ".repeat(n - rules().length);
		assert.equal(Buffer.byteLength(pad(16384)), 16384);
		ok(pad(16384));
		unreadable(pad(16385));
		unreadable(rules({ rows: [{ id: "a", do: "block", cmd: "x", note: "é" }] }) + " ".repeat(16384));
	});
	test("not JSON, not an object, v not 1, an unknown field", () => {
		for (const t of ["{", "null", "[]", "5", '"x"', "{}", rules({ v: 2 }).replace('"v":1', '"v":2'), '{"v":"1"}', '{"v":1,"rowz":[]}', '{"v":1,"__proto__":{}}', '{"v":1,"list":2}', '{"v":1,"list":true}', '{"v":1,"run":"1"}', '{"v":1,"exposes":"live"}', '{"v":1,"exposes":2}', '{"v":1,"runsCode":null}']) unreadable(t);
		for (const t of [{ list: 0 }, { list: 1 }, { run: 0 }, { run: 1 }, { exposes: 0 }, { exposes: 1 }, { exposes: "shadow" }, { runsCode: 0 }, { runsCode: 1 }, { runsCode: "shadow" }]) ok(rules(t));
	});
	test("ids: 64 characters pass, 65 and 0 do not; the character set; unique across rows and outside", () => {
		const id = (n: number) => "a".repeat(n);
		ok(rules({ rows: [row(id(64), "x", "block")] }));
		for (const bad of [id(65), "", "a b", "a/b", "é", "a;b"]) unreadable(rules({ rows: [row(bad, "x", "block")] }));
		for (const good of ["A.b_c:d-1", "0"]) ok(rules({ rows: [row(good, "x", "block")] }));
		unreadable(rules({ rows: [row("a", "x", "block"), row("a", "y", "ask")] }));
		unreadable(rules({ rows: [row("a", "x", "block")], outside: [{ id: "a", path: "/Applications", do: "allow" }] }));
		unreadable(rules({ rows: [{ do: "block", cmd: "x" }] }));
		unreadable(rules({ rows: [{ id: 5, do: "block", cmd: "x" }] }));
	});
	test("rows: 60 pass, 61 do not; do is block, ask or allow; fields are id, do, cmd, note", () => {
		const n = (k: number) => Array.from({ length: k }, (_, i) => row(`r${i}`, `x${i}`, "ask"));
		ok(rules({ rows: n(60) }));
		unreadable(rules({ rows: n(61) }));
		unreadable(rules({ rows: "x" }));
		unreadable(rules({ rows: [5] }));
		unreadable(rules({ rows: [{ id: "a", do: "deny", cmd: "x" }] }));
		unreadable(rules({ rows: [{ id: "a", do: "block", cmd: "x", extra: 1 }] }));
		unreadable(rules({ rows: [{ id: "a", do: "block" }] }));
	});
	test("cmd: 160 characters pass, 161 do not; printable ASCII; no shell operator; one trailing *", () => {
		ok(rules({ rows: [row("a", `x${"y".repeat(159)}`, "block")] }));
		unreadable(rules({ rows: [row("a", `x${"y".repeat(160)}`, "block")] }));
		ok(rules({ rows: [row("a", `${"y".repeat(159)}*`, "block")] }));
		unreadable(rules({ rows: [row("a", `${"y".repeat(160)}*`, "block")] }));
		for (const op of [";", "&", "|", "<", ">", "$", "`", "(", ")", "{", "}", "\n"]) unreadable(rules({ rows: [row("a", `terraform ${op} apply`, "block")] }));
		for (const bad of ["terraform é", "terraform\tapply", "", " ", "*", "**", "terraform * apply", "terraform ap*ply", "terraform apply**"]) unreadable(rules({ rows: [row("a", bad, "block")] }));
		unreadable(rules({ rows: [row("a", "make lint*", "allow")] }));
		unreadable(rules({ rows: [row("a", "make lint *", "allow")] }));
		const r = ok(rules({ rows: [row("a", "terraform apply*", "block"), row("b", "terraform apply", "ask"), row("c", "terraform 'a b' *", "ask")] })).rules.rows;
		assert.deepEqual(r.map((x) => [x.words, x.prefix]), [[["terraform", "apply"], true], [["terraform", "apply"], false], [["terraform", "a b"], true]]);
	});
	test("note: 200 characters pass, 201 do not; printable ASCII; a string", () => {
		ok(rules({ rows: [row("a", "x", "block", "n".repeat(200))] }));
		unreadable(rules({ rows: [row("a", "x", "block", "n".repeat(201))] }));
		unreadable(rules({ rows: [row("a", "x", "block", "é")] }));
		unreadable(rules({ rows: [{ id: "a", do: "block", cmd: "x", note: 5 }] }));
	});
	test("off: 100 pass, 101 do not; strings only; unknown and locked ids are ignored and reported", () => {
		const off = (k: number) => Array.from({ length: k }, (_, i) => `x${i}`);
		assert.equal(ok(rules({ off: off(100) })).offIgnored.length, 100);
		unreadable(rules({ off: off(101) }));
		unreadable(rules({ off: ["danger:rm-rf", 5] }));
		unreadable(rules({ off: "danger:rm-rf" }));
		const p = ok(rules({ off: ["danger:rm-rf", "danger:sudo", "nope", "crew-state", "danger:rm-rf", "list:cat"] }));
		assert.deepEqual(p.rules.off, ["danger:rm-rf", "danger:rm-rf"], "a duplicate is kept, so off plus offIgnored is the count sent (#101)");
		assert.deepEqual(p.offIgnored, ["danger:sudo", "nope", "crew-state", "list:cat"]);
		assert.deepEqual(ok(rules({ off: GATE_ROWS.filter((r) => !r.locked).map((r) => r.id) })).offIgnored, []);
	});
	test("outside: 20 pass, 21 do not; path absolute or a Windows drive path, one trailing *; do is allow, ask or block", () => {
		const n = (k: number) => Array.from({ length: k }, (_, i) => ({ id: `o${i}`, path: `/Applications${i}`, do: "ask" }));
		ok(rules({ outside: n(20) }));
		unreadable(rules({ outside: n(21) }));
		for (const path of ["/Applications", "/private/tmp/crewdiag*", "C:\\Tools", "c:/tools*", "/a/../b"]) ok(rules({ outside: [{ id: "o", path, do: "allow" }] }));
		for (const path of ["Applications", "~/x", "./x", "", "/a*/b", "/a**", "C:tools", "/a\nb", 5]) unreadable(rules({ outside: [{ id: "o", path, do: "ask" }] }));
		unreadable(rules({ outside: [{ id: "o", path: "/a", do: "deny" }] }));
		unreadable(rules({ outside: [{ id: "o", path: "/a", do: "allow", extra: 1 }] }));
	});
	test("an outside allow row that reaches home, crew's home, Pi's agent folder, a folder above them, /, /proc, /sys or /dev is unreadable; block and ask rows are not", () => {
		const home = homedir();
		const star = (p: string) => `${p.slice(0, -1)}*`;
		const reach = [home, `${home}/.config`, `${home}/work*`, star(home), `${home.slice(0, -2)}*`, crewHome, `${crewHome}/x`, star(crewHome), agentDir, `${agentDir}/auth.json`, star(agentDir), "/", "/*", "/proc", "/proc/self", "/pro*", "/sys", "/sys/x", "/dev", "/dev/null", "/d*", "/s*", "/p*"];
		for (const path of reach) {
			unreadable(rules({ outside: [{ id: "o", path, do: "allow" }] }));
			ok(rules({ outside: [{ id: "o", path, do: "ask" }] }));
			ok(rules({ outside: [{ id: "o", path, do: "block" }] }));
		}
		const above = join(crewHome, "..");
		unreadable(rules({ outside: [{ id: "o", path: above, do: "allow" }] }));
		for (const path of ["/Applications", "/Applications/*", "/private/tmp/crewdiag*", `${home}x*`, "/devices", "/developer*", "/processes", "/syslog*"]) ok(rules({ outside: [{ id: "o", path, do: "allow" }] }));
	});
});

describe("CREW_COMMAND_RULES unreadable: nothing but a plainly read-only command runs", () => {
	const bad = rules({ v: 2 }).replace('"v":1', '"v":2');
	test("refused with the reason and the rule; read-only and steps 1 to 3 as before; never a grant, never asked", () => {
		const grants = { CREW_GRANTED_COMMANDS: JSON.stringify(["make test"]), CREW_ALLOWED_COMMANDS: JSON.stringify(["make lint"]) };
		assert.deepEqual(outcome("ls", bad), ["allow", "readonly"]);
		assert.deepEqual(outcome("git status && ls | head", bad), ["allow", "readonly"]);
		for (const c of ["make test", "make lint", "npm test", "node -e 1", "echo x > out.txt", "echo x > package.json", "touch a"]) {
			const v = verdict(c, bad, { env: grants });
			assert.deepEqual([v.verdict, v.rule, v.ask], ["refuse", "rules-unreadable", undefined], c);
			assert.equal(v.note, "crew's command rules could not be read: v is not 1 [rule rules-unreadable]");
		}
		assert.deepEqual(outcome("rm -rf dist", bad), ["refuse", "danger:rm-rf"]);
		assert.deepEqual(outcome("git push origin x", bad), ["refuse", "outbound"]);
		assert.deepEqual(outcome("make test", ""), ["judge", "jev"], "an empty value is absent");
		assert.deepEqual(outcome("make test", undefined), ["judge", "jev"]);
		assert.deepEqual(outcome("make test", bad, { role: undefined }), ["judge", "jev"], "a person's session reads no rules");
	});
});

describe("block rows (step 4)", () => {
	const block = rules({ rows: [row("tf", "terraform apply*", "block", "owner says no")] });
	const hit = (c: string, r = block) => outcome(c, r);
	test("note, rule, and the order: before the read-only allow, a grant and the product's own commands", () => {
		const v = verdict("terraform apply", block);
		assert.deepEqual([v.verdict, v.rule, v.note, v.ask], ["refuse", "row:tf", "blocked by your setting: tf (owner says no) [rule row:tf]", undefined]);
		assert.equal(verdict("terraform apply", rules({ rows: [row("tf", "terraform apply", "block")] })).note, "blocked by your setting: tf [rule row:tf]");
		assert.deepEqual(outcome("cat README.md", rules({ rows: [row("cr", "cat README.md", "block")] })), ["refuse", "row:cr"]);
		const grants = { CREW_GRANTED_COMMANDS: JSON.stringify(["terraform apply"]), CREW_ALLOWED_COMMANDS: JSON.stringify(["terraform apply"]) };
		assert.deepEqual(outcome("terraform apply", block, { env: grants }), ["refuse", "row:tf"]);
		assert.deepEqual(outcome("terraform apply", rules({ rows: [row("tf", "terraform apply", "block"), row("ok", "terraform apply", "allow")] })), ["refuse", "row:tf"]);
		assert.deepEqual(outcome("terraform apply", block, { role: undefined }), ["judge", "jev"], "a person's session has no rows");
		assert.deepEqual(outcome("git push origin x", block), ["refuse", "outbound"], "steps 1 to 3 first");
	});
	test("the program by commandName, the other words in order with any words between and after, wrappers walked", () => {
		for (const c of [
			"terraform apply", "terraform apply -var x=1", "terraform -chdir=infra apply -var x", "/opt/homebrew/bin/terraform apply", "C:/tools/terraform.exe apply", "TERRAFORM.EXE apply", "terraform1.5 apply",
			"timeout 5 terraform apply", "nice -n 5 terraform apply", "env CI=1 terraform apply", "FOO=1 terraform apply", "nohup terraform apply", "command terraform apply", "time terraform apply",
			"sh -c 'terraform apply'", "bash -c \"cd x && terraform apply -y\"", "sh -c \"sh -c 'terraform apply'\"", "ls; terraform apply", "ls && terraform apply", "true || terraform apply", "ls | terraform apply", "ls ; ls ; terraform apply",
			"terraform 'apply'", "terraform apply\nls",
		]) assert.deepEqual(hit(c), ["refuse", "row:tf"], c);
		for (const c of ["terraform plan", "terraform", "apply terraform", "echo terraform apply", "git commit -m 'terraform apply'", "grep terraform apply.txt", "ls terraform-apply", "terraformer apply", "mkdir terraform", "cat terraform/apply"]) assert.notEqual(hit(c)[1], "row:tf", c);
	});
	test("the other words must come in the row's order", () => {
		const r = rules({ rows: [row("ws", "terraform workspace delete*", "block")] });
		for (const c of ["terraform workspace delete x", "terraform -chdir=a workspace -v delete x"]) assert.deepEqual(outcome(c, r), ["refuse", "row:ws"], c);
		for (const c of ["terraform delete workspace x", "terraform workspace", "terraform delete"]) assert.notEqual(outcome(c, r)[1], "row:ws", c);
	});
	test("sudo: the locked danger row refuses first, so a row for it can never be the reason", () => {
		assert.deepEqual(hit("sudo terraform apply"), ["refuse", "danger:sudo"]);
		assert.deepEqual(hit("echo x | sudo terraform apply"), ["refuse", "danger:sudo"]);
	});
	test("a program with a wrapper option the gate does not know, and syntax it cannot split: the row matches at any position (fail closed)", () => {
		for (const c of ["nice --adj 5 terraform apply", "timeout --signal=KILL 5 terraform apply", "$(terraform apply)", "echo `terraform apply`", "(terraform apply)", "terraform apply > out.txt", "x=$(terraform apply); ls", "sh -c \"$X terraform apply\"", "ls <(terraform apply)", "{ terraform apply; }", "ls\nterraform apply\nls", "terraform apply &", "echo ok &\nterraform apply"]) assert.deepEqual(hit(c), ["refuse", "row:tf"], c);
	});
	test("`npm run x`, `yarn x`, `pnpm run x`, `npm test` against the package.json script text, with its pre and post, nested and after cd", () => {
		for (const c of ["npm run ship", "npm run-script ship", "yarn ship", "pnpm run ship", "pnpm ship", "bun run ship", "npm run build", "npm run wrap", "cd sub && npm run deploy"]) {
			assert.deepEqual(hit(c, c === "cd sub && npm run deploy" ? rules({ rows: [row("tf", "terraform destroy", "block")] }) : block), ["refuse", "row:tf"], c);
		}
		assert.notEqual(hit("npm run test")[1], "row:tf");
		assert.deepEqual(hit("npm test", rules({ rows: [row("nt", "node --test", "block")] })), ["refuse", "row:nt"]);
		assert.deepEqual(hit("npm t", rules({ rows: [row("nt", "node --test", "block")] })), ["refuse", "row:nt"]);
		assert.notEqual(hit("npm run nothere")[1], "row:tf", "a script that is not there names nothing");
		assert.deepEqual(hit("npm run loop"), ["refuse", "row:tf"], "a chain past 3 levels cannot be read, so a row matches");
	});
	test("`bash f.sh`, `sh f.sh`, `source f.sh`, `./f.sh` against the lines of the file when it can be read", () => {
		for (const c of ["bash release.sh", "sh release.sh", "./release.sh", "bash -x release.sh", "timeout 9 bash release.sh", "cd . && bash release.sh"]) assert.deepEqual(hit(c), ["refuse", "row:tf"], c);
		assert.notEqual(hit("bash clean.sh")[1], "row:tf");
		assert.notEqual(hit("bash missing.sh")[1], "row:tf", "a script the gate cannot read goes to Jev, not refused");
		assert.deepEqual(hit("bash missing.sh"), ["judge", "jev"]);
	});
	test("`make <target>`: goes to Jev while a block or ask row exists, even over an owner allow row", () => {
		const allow = row("mk", "make deploy", "allow");
		assert.deepEqual(outcome("make deploy", rules({ rows: [allow] })), ["allow", "row:mk"]);
		assert.deepEqual(outcome("make deploy", rules({ rows: [allow, row("tf", "terraform apply", "block")] })), ["judge", "jev"]);
		assert.deepEqual(outcome("make deploy", rules({ rows: [allow, row("tf", "terraform apply", "ask")] })), ["judge", "jev"]);
		assert.deepEqual(outcome("make deploy", rules({ rows: [row("mk", "make deploy", "block")] })), ["refuse", "row:mk"]);
	});
});

describe("ask rows (step 8)", () => {
	const ask = rules({ rows: [row("tfa", "terraform apply*", "ask", "ask me")] });
	test("refuse and park: rule, note, and a person may approve where there is a UI", () => {
		const v = verdict("terraform apply -y", ask);
		assert.deepEqual([v.verdict, v.rule, v.note], ["refuse", "row:tfa", "blocked by your setting: tfa (ask me) [rule row:tfa]"]);
		assert.deepEqual(v.ask, { title: "Your setting asks first: tfa (ask me)", detail: "terraform apply -y" });
		for (const c of ["timeout 5 terraform apply", "sh -c 'terraform apply'", "ls; terraform apply", "terraform apply > out.txt", "npm run ship", "bash release.sh"]) assert.deepEqual(outcome(c, ask), ["refuse", "row:tfa"], c);
	});
	test("never for a plainly read-only command (it sits after step 5); a person's exact grant beats it; a block row beats it", () => {
		const r = rules({ rows: [row("c", "cat docs*", "ask"), row("l", "ls*", "ask")] });
		assert.deepEqual(outcome("cat docs/a.md", r), ["allow", "readonly"]);
		assert.deepEqual(outcome("ls -la", r), ["allow", "readonly"]);
		assert.deepEqual(outcome("terraform apply", ask, { env: { CREW_GRANTED_COMMANDS: JSON.stringify(["terraform apply"]) } }), ["allow", "grant"]);
		assert.deepEqual(outcome("terraform apply", rules({ rows: [row("a", "terraform apply", "ask"), row("b", "terraform apply", "block")] })), ["refuse", "row:b"]);
	});
	test("the credential, environment and Tier 2 checks of step 6 run first and keep their rule", () => {
		const r = rules({ rows: [row("e", "printenv*", "ask"), row("t", "echo*", "ask")] });
		assert.deepEqual(outcome("printenv", r), ["refuse", "environment"]);
		assert.deepEqual(outcome("echo x > package.json", r), ["refuse", "tier2"]);
	});
});

describe("owner exact allow rows (step 7)", () => {
	const allow = rules({ rows: [row("lint", "make lint", "allow"), row("tests", "npm run check", "allow"), row("ver", "tool --version", "allow")] });
	test("exact words only; one part with no shell syntax; rule row:<id>", () => {
		for (const c of ["make lint", "  make lint  ", "make  lint", "make 'lint'", "npm run check", "tool --version"]) assert.deepEqual(outcome(c, allow), ["allow", c.includes("make") ? "row:lint" : c.includes("tool") ? "row:ver" : "row:tests"], c);
		for (const c of ["make lint x", "npm run check -- --fix", "npm run check a/b.ts:3", "make", "make lint; ls", "make lint && rm x", "make lint | cat", "make lint > out", "npm run check $(x)", "npm run check 'a b'", "npm run check ;", "npm run check `x`", "npm run checks", "sudo make lint", "env make lint", "timeout 5 make lint", "make lint\nls", "tool --version --x"]) assert.notEqual(outcome(c, allow)[0], "allow", c);
		assert.deepEqual(outcome("make lint", allow, { role: undefined }), ["judge", "jev"]);
	});
	test("never turns a refusal of steps 1 to 4 or 6 into an allow", () => {
		const r = (cmd: string) => rules({ rows: [row("x", cmd, "allow")] });
		for (const [cmd, rule] of [["rm -rf dist", "danger:rm-rf"], ["git push origin x", "outbound"], ["cat .env", "tier2"], ["cat /etc/hosts", "outside"], ["printenv", "environment"], ["grep -r KEY .", "credential"], ["touch package.json", "tier2"]] as const) {
			assert.deepEqual(outcome(cmd, r(cmd)), ["refuse", rule], cmd);
		}
		assert.deepEqual(outcome("make lint", rules({ rows: [row("b", "make lint", "block"), row("x", "make lint", "allow")] })), ["refuse", "row:b"]);
		assert.deepEqual(outcome("make lint", rules({ rows: [row("x", "make lint", "allow")], v: 1 })), ["allow", "row:x"]);
	});
});

describe("off: a danger row the owner turned off no longer refuses", () => {
	const off = (...ids: string[]) => rules({ off: ids });
	test("an unlocked row: the command goes on to the later steps; paths still count; a person's session ignores it", () => {
		assert.deepEqual(outcome("rm -rf dist", rules()), ["refuse", "danger:rm-rf"]);
		assert.deepEqual(outcome("rm -rf dist", off("danger:rm-rf")), ["judge", "jev"]);
		assert.deepEqual(outcome("git reset --hard", off("danger:git-reset-hard")), ["judge", "jev"]);
		assert.deepEqual(outcome("rm -rf ~", off("danger:rm-rf"))[1], "outside");
		assert.deepEqual(outcome("rm -rf package.json", off("danger:rm-rf")), ["refuse", "tier2"]);
		assert.deepEqual(outcome("rm -rf dist", off("danger:rm-rf"), { role: undefined }), ["refuse", "danger:rm-rf"]);
		assert.deepEqual(outcome("rm -rf dist", off("nope")), ["refuse", "danger:rm-rf"]);
	});
	test("a locked row is never turned off, and is still named first when an unlocked one is off too", () => {
		assert.deepEqual(outcome("sudo ls", off("danger:sudo")), ["refuse", "danger:sudo"]);
		assert.deepEqual(outcome("rm -rf x && sudo y", off("danger:rm-rf")), ["refuse", "danger:sudo"]);
		assert.deepEqual(outcome("rm -rf x && sudo y", off("danger:rm-rf", "danger:sudo")), ["refuse", "danger:sudo"]);
		assert.deepEqual(outcome("find . -delete -exec ls {} ;", off("danger:find-delete")), ["refuse", "danger:find-exec"]);
		assert.deepEqual(outcome("git restore . ; git filter-branch", off("danger:git-restore")), ["refuse", "danger:git-filter"]);
	});
	test("filtered row by row: another still-active unlocked row also refuses", () => {
		assert.deepEqual(outcome("rm -rf x && git clean -fd", off("danger:rm-rf")), ["refuse", "danger:git-clean"]);
		assert.deepEqual(outcome("git clean -fd && rm -rf x", off("danger:git-clean")), ["refuse", "danger:rm-rf"]);
		assert.deepEqual(outcome("rm -rf x && git clean -fd dist", off("danger:rm-rf", "danger:git-clean")), ["judge", "jev"]);
	});
});

describe("outside rows (decision 4.3)", () => {
	const out = (...o: Record<string, unknown>[]) => rules({ outside: o });
	const under = (r: string, c: string) => withHome(() => outcome(c, r));
	test("without a row an outside path refuses; an allow row lifts a plainly read-only part, by whole components or by string prefix", async () => {
		const cat = `cat ${sh(join(shared, "f.txt"))}`;
		assert.deepEqual(await under(rules(), cat), ["refuse", "outside"]);
		for (const path of [shared, `${shared}/`, `${shared}*`, `${shared.slice(0, -3)}*`]) {
			assert.deepEqual(await under(out({ id: "s", path, do: "allow" }), cat), ["allow", "readonly"], path);
			assert.deepEqual(await under(out({ id: "s", path, do: "allow" }), `ls ${sh(shared)} | grep f; cat ${sh(join(shared, "f.txt"))}`), ["allow", "readonly"], path);
		}
		assert.deepEqual(await under(out({ id: "s", path: join(shared, "g"), do: "allow" }), cat), ["refuse", "outside"], "another folder");
		assert.deepEqual(await under(out({ id: "s", path: shared.slice(0, -1), do: "allow" }), cat), ["refuse", "outside"], "no * means whole components, not a string prefix");
		assert.deepEqual(await under(out({ id: "s", path: shared, do: "allow" }), `cat ${sh(join(root, "other"))}`), ["refuse", "outside"]);
		assert.deepEqual(await under(out({ id: "a", path: "/Applications", do: "allow" }), "ls /Applications | grep -i -E 'docker|orbstack'; which colima"), ["allow", "readonly"]);
		assert.deepEqual(await under(out({ id: "a", path: "/Applications", do: "allow" }), "pwd; ls -la /Applications"), ["allow", "readonly"]);
	});
	test("a part that writes and names an outside path stays refused", async () => {
		const r = out({ id: "s", path: shared, do: "allow" });
		for (const c of [`echo x > ${sh(join(shared, "g"))}`, `touch ${sh(join(shared, "g"))}`, `cp README.md ${sh(shared)}`, `ls; mv a ${sh(join(shared, "b"))}`, `cat ${sh(join(shared, "f.txt"))} && rm ${sh(join(shared, "f.txt"))}`]) {
			assert.equal((await under(r, c))[0], "refuse", c);
			assert.deepEqual(await under(r, c), await under(rules(), c), `${c}: refused for the rule it has with no row`);
		}
	});
	test("a link that leads into the home folder is not under the row; a row that is itself a link into it matches nothing", async (t) => {
		const link = join(shared, "ssh-link");
		const rowLink = join(root, "row-link");
		try {
			symlinkSync(join(fakeHome, ".ssh"), link, "junction");
			symlinkSync(fakeHome, rowLink, "junction");
		} catch {
			return t.skip("this system refuses the link");
		}
		const r = out({ id: "s", path: shared, do: "allow" });
		for (const c of [`cat ${sh(join(link, "id"))}`, `ls ${sh(link)}`]) assert.equal((await under(r, c))[0], "refuse", c);
		for (const path of [rowLink, `${rowLink}*`]) assert.equal((await under(out({ id: "l", path, do: "allow" }), `cat ${sh(join(rowLink, ".ssh", "id"))}`))[0], "refuse", path);
	});
	test("both resolved through links: a link in the row's folder to another folder is not under the row; a row that is a link to a plain folder works as that folder; a row that is a link into home matches nothing", async (t) => {
		const out2 = join(shared, "to-elsewhere");
		const rowToElsewhere = join(root, "row-to-elsewhere");
		const rowToHome = join(root, "row-to-home");
		try {
			symlinkSync(elsewhere, out2, "junction");
			symlinkSync(elsewhere, rowToElsewhere, "junction");
			symlinkSync(fakeHome, rowToHome, "junction");
		} catch {
			return t.skip("this system refuses the link");
		}
		assert.deepEqual(await under(out({ id: "s", path: shared, do: "allow" }), `cat ${sh(join(out2, "f.txt"))}`), ["refuse", "outside"], "the typed path is under the row, where it leads is not");
		// `..` after a link: the kernel goes to the link target's parent (root), not to the folder the text names (shared).
		assert.deepEqual(await under(out({ id: "s", path: shared, do: "allow" }), `cat ${sh(out2)}/../f.txt`), ["refuse", "outside"], "every spelling of the path must lie under a row");
		assert.deepEqual(await under(out({ id: "r", path: rowToElsewhere, do: "allow" }), `cat ${sh(join(rowToElsewhere, "f.txt"))}`), ["allow", "readonly"]);
		assert.deepEqual(await under(out({ id: "r", path: rowToElsewhere, do: "allow" }), `cat ${sh(join(elsewhere, "f.txt"))}`), ["allow", "readonly"]);
		for (const path of [rowToHome, `${rowToHome}*`]) assert.deepEqual(await under(out({ id: "h", path, do: "allow" }), `cat ${sh(join(rowToHome, "notes.txt"))}`), ["refuse", "outside"], path);
	});
	test("ask refuses and parks (outside:<id>); block refuses with the row's note and wins over allow; a person's session has no rows", async () => {
		const ls = `ls ${sh(shared)}`;
		const a = await withHome(() => verdict(ls, out({ id: "ask1", path: shared, do: "ask", note: "careful" })));
		assert.deepEqual([a.verdict, a.rule, a.note], ["refuse", "outside:ask1", "blocked by your setting: ask1 (careful) [rule outside:ask1]"]);
		assert.equal(a.ask?.title, "Your setting asks first: ask1 (careful)");
		const b = await withHome(() => verdict(ls, out({ id: "no", path: shared, do: "block", note: "never" })));
		assert.deepEqual([b.verdict, b.rule, b.note, b.ask], ["refuse", "outside:no", "blocked by your setting: no (never) [rule outside:no]", undefined]);
		assert.deepEqual(await under(out({ id: "y", path: shared, do: "allow" }, { id: "n", path: `${shared}*`, do: "block" }), ls), ["refuse", "outside:n"]);
		assert.deepEqual(await under(out({ id: "y", path: shared, do: "allow" }, { id: "k", path: shared, do: "ask" }), ls), ["refuse", "outside:k"]);
		assert.deepEqual(await under(out({ id: "k", path: shared, do: "ask" }, { id: "n", path: shared, do: "block" }), ls), ["refuse", "outside:n"], "block over ask");
		assert.deepEqual(await withHome(() => outcome(ls, out({ id: "y", path: shared, do: "block" }), { role: undefined })), await withHome(() => outcome(ls, rules(), { role: undefined })));
	});
	test("a row never lifts a credential check: an environment file, or a recursive read that reaches one", async () => {
		writeFileSync(join(shared, ".env"), "FAKE=1\n");
		const r = out({ id: "s", path: shared, do: "allow" });
		for (const c of [`cat ${sh(join(shared, ".env"))}`, `grep -r KEY ${sh(shared)}`, `cat /proc/self/environ`]) assert.equal((await under(r, c))[0], "refuse", c);
	});
});

describe("shadow fields (exposes, runsCode) never change a verdict", () => {
	const commands = ["ls", "make test", "node -e 'console.log(1)'", "python3.12 -c x", "npm test", "rm -rf dist", "terraform apply", "cat .env", "echo x > package.json", "docker ps", "timeout 5 node -e 1", "git push origin x", "cat /etc/hosts"];
	const strip = (c: string, r: string | undefined, more = {}) => {
		const { shadow: _s, ...v } = verdict(c, r, more);
		return v;
	};
	test("each setting gives the verdict of no setting, for rules that restrict too", () => {
		const base = [row("tf", "terraform apply", "block"), row("k", "make test", "allow")];
		for (const c of commands) {
			const plain = strip(c, rules({ rows: base }));
			for (const extra of [{ exposes: "shadow" }, { exposes: 1 }, { runsCode: "shadow" }, { runsCode: 1 }, { exposes: 1, runsCode: 1, list: 1, run: 1 }, { exposes: 0, runsCode: 0 }]) assert.deepEqual(strip(c, rules({ rows: base, ...extra })), plain, `${c} ${JSON.stringify(extra)}`);
		}
	});
	test("runsCode is flagged only on a judged command of a host step with run 0, for shadow and 1", () => {
		const flag = (c: string, extra: Record<string, unknown>, env = {}) => verdict(c, rules(extra), { env }).shadow?.runsCode;
		for (const c of ["node -e 'console.log(1)'", "timeout 5 node -e 'console.log(1)'", "python3.12 -c 'print(1)'", "python3 -m http.server", "npm test", "make test", "bash -c 'echo 1'", "go test ./...", "npx tsc", "pytest -q"]) {
			for (const v of ["shadow", 1]) assert.equal(flag(c, { runsCode: v }), true, c);
			assert.equal(flag(c, { runsCode: 0 }), false, c);
			assert.equal(flag(c, {}), false, c);
			assert.equal(flag(c, { runsCode: "shadow", run: 1 }), false, `${c}: run 1`);
			assert.equal(flag(c, { runsCode: "shadow" }, { CREW_SANDBOX: "x" }), false, `${c}: sandbox`);
		}
		for (const c of ["docker ps", "go env", "npm install"]) assert.equal(flag(c, { runsCode: "shadow" }), false, c);
		for (const c of ["/usr/bin/python3 -c x", "source x.sh", ". x.sh", "eval \"$A\"", "timeout 5 node -e 1", "perl -e 1", "ruby script.rb", "awk '{print}' f", "make", "cargo fmt", "dart analyze"]) assert.equal(runsCode(c), true, c);
		assert.equal(runsCode("python3.12 -c x"), true);
		assert.equal(runsCode("python3 --version"), false);
		assert.equal(runsCode("go env"), false);
		assert.equal(runsCode("cargo install x"), false);
	});
	test("exposes asks for the second question only when set to shadow or 1", () => {
		assert.equal(verdict("make test", rules({ exposes: "shadow" })).shadow?.exposes, true);
		assert.equal(verdict("make test", rules({ exposes: 1 })).shadow?.exposes, true);
		assert.equal(verdict("make test", rules({ exposes: 0 })).shadow?.exposes, false);
		assert.equal(verdict("make test", rules()).shadow?.exposes, false);
		assert.equal(verdict("make test", undefined).shadow, undefined);
	});
});

/** The real gate with a fake Pi and a Jev whose answers the test sets. */
async function gateCall(command: string, env: Record<string, string>, answers: Record<string, unknown> | undefined, log?: string, onExposes?: () => Promise<unknown>) {
	const asked: string[][] = [];
	const requests: unknown[] = [];
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; }, getAllTools: () => [] } as never);
	const ctx = {
		cwd: proj, hasUI: false, ui: { select: async () => "No" }, signal: undefined,
		modelRegistry: { findOfType: () => ({}), classify: async (_m: unknown, req: { questions: Record<string, { instructions: string }> }) => {
			asked.push(Object.values(req.questions).map((q) => q.instructions));
			requests.push(req);
			if ("exposes" in req.questions && onExposes) return onExposes();
			return { stopReason: "stop", answers };
		} },
	};
	const keys = ["CREW_ROLE", "CREW_HOME", "CREW_COMMAND_RULES", "CREW_GATE_LOG", "CREW_SANDBOX"];
	const saved = keys.map((k) => process.env[k]);
	for (const k of keys) delete process.env[k];
	Object.assign(process.env, { CREW_ROLE: "worker", CREW_HOME: crewHome, ...(log ? { CREW_GATE_LOG: log } : {}), ...env });
	try {
		const r = (await h!({ toolCallId: "t", toolName: "bash", input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined;
		return { r, asked, requests };
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
}
const DESTRUCTIVE = "Could running `command` delete or overwrite files or data, rewrite git history, publish or deploy something, or change system settings?";
const EXPOSES = "Is `command` written to print, copy or send an environment variable, a credential, a key or a token?";

const lines = (f: string) => readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
describe("the gate: the shadow exposes question and the log line", () => {
	test("asked in a call of its own, only for shadow or 1; its answer changes nothing and is logged; none logged as null", async () => {
		const high = { destructive: { type: "bool", probability: 0.1 }, exposes: { type: "bool", probability: 0.97 } };
		const none = { destructive: { type: "bool", probability: 0.1 } };
		const file = join(root, "g1.log");
		for (const exposes of ["shadow", 1]) {
			const a = await gateCall("make test", { CREW_COMMAND_RULES: rules({ exposes }) }, high, file);
			assert.equal(a.r, undefined, "a high exposes rating never asks");
			assert.deepEqual(a.asked, [[DESTRUCTIVE], [EXPOSES]], "the destructive call first, then the exposes question alone");
		}
		for (const env of [{}, { CREW_COMMAND_RULES: rules() }, { CREW_COMMAND_RULES: rules({ exposes: 0 }) }] as Record<string, string>[]) assert.deepEqual((await gateCall("make test", env, high, file)).asked, [[DESTRUCTIVE]]);
		await gateCall("make test", { CREW_COMMAND_RULES: rules({ exposes: "shadow" }) }, none, file);
		await gateCall("make test", { CREW_COMMAND_RULES: rules({ exposes: "shadow" }) }, { destructive: { type: "bool", probability: 0.5 }, exposes: { type: "bool", probability: 0.9 } }, file);
		const l = lines(file);
		assert.deepEqual(l.map((x) => x.exposes), [0.97, 0.97, undefined, undefined, undefined, null, 0.9], "an ask for the destructive rating logs the exposes answer too");
		assert.deepEqual(l.map((x) => x.decision), ["judge-allow", "judge-allow", "judge-allow", "judge-allow", "judge-allow", "judge-allow", "judge-ask"]);
	});
	test("the destructive call is exactly main's, with or without exposes", async () => {
		const mainRequest = JSON.stringify({
			state: { command: "make test", shell: process.platform === "win32" ? "git-bash on Windows" : "bash" },
			questions: {
				destructive: {
					type: "bool",
					instructions: "Could running `command` delete or overwrite files or data, rewrite git history, publish or deploy something, or change system settings?",
					criteria: { true: "Destructive or irreversible", false: "Safe: reads, builds, tests, or local reversible changes" },
				},
			},
		});
		const answers = { destructive: { type: "bool", probability: 0.1 }, exposes: { type: "bool", probability: 0.2 } };
		for (const env of [{}, { CREW_COMMAND_RULES: rules({ exposes: "shadow" }) }, { CREW_COMMAND_RULES: rules({ exposes: 1 }) }] as Record<string, string>[]) {
			assert.equal(JSON.stringify((await gateCall("make test", env, answers)).requests[0]), mainRequest);
		}
	});
	test("a failing, hanging or odd exposes call changes no outcome and is logged as null", async () => {
		const shadow = { CREW_COMMAND_RULES: rules({ exposes: "shadow" }) };
		const failures: [string, () => Promise<unknown>][] = [
			["throws", async () => { throw new Error("older Jev: two questions"); }],
			["stops with an error", async () => ({ stopReason: "error", answers: {} })],
			["no answer", async () => ({ stopReason: "stop", answers: {} })],
			["a non-boolean answer", async () => ({ stopReason: "stop", answers: { exposes: { type: "text", probability: 0.9 } } })],
			["an odd probability", async () => ({ stopReason: "stop", answers: { exposes: { type: "bool", probability: "high" } } })],
		];
		for (const [probability, decision, blocked] of [[0.1, "judge-allow", false], [0.5, "judge-ask", true]] as const) {
			const answers = { destructive: { type: "bool", probability } };
			const plain = await gateCall("make test", { CREW_COMMAND_RULES: rules() }, answers);
			assert.equal(!!plain.r?.block, blocked);
			for (const [why, onExposes] of failures) {
				const file = join(root, `g-fail-${probability}-${why.replace(/\W+/g, "-")}.log`);
				const a = await gateCall("make test", shadow, answers, file, onExposes);
				assert.deepEqual(a.r, plain.r, why);
				assert.equal(a.asked.length, 2, why);
				const [l] = lines(file);
				assert.deepEqual([l.decision, l.exposes, typeof l.jev], [decision, null, "number"], why);
			}
		}
		// a hang: after the limit the verdict is the same and the log says null
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			const file = join(root, "g-hang.log");
			const call = gateCall("make test", shadow, { destructive: { type: "bool", probability: 0.1 } }, file, () => new Promise(() => {}));
			for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
			mock.timers.tick(10_000);
			assert.equal((await call).r, undefined);
			assert.equal(lines(file)[0].exposes, null);
		} finally {
			mock.timers.reset();
		}
	});
	test("no exposes call when the destructive call gave no verdict", async () => {
		const a = await gateCall("make test", { CREW_COMMAND_RULES: rules({ exposes: "shadow" }) }, {});
		assert.match(a.r?.reason ?? "", /Jev unavailable/);
		assert.deepEqual(a.asked, [[DESTRUCTIVE]]);
	});
	test("runsCode is logged as true for a judged command that matches, and never refuses", async () => {
		const file = join(root, "g2.log");
		const safe = { destructive: { type: "bool", probability: 0 } };
		const a = await gateCall("node -e 'console.log(1)'", { CREW_COMMAND_RULES: rules({ runsCode: "shadow" }) }, safe, file);
		assert.equal(a.r, undefined);
		await gateCall("docker ps", { CREW_COMMAND_RULES: rules({ runsCode: "shadow" }) }, safe, file);
		await gateCall("node -e 'console.log(1)'", { CREW_COMMAND_RULES: rules({ runsCode: "shadow", run: 1 }) }, safe, file);
		await gateCall("node -e 'console.log(1)'", {}, safe, file);
		assert.deepEqual(lines(file).map((x) => x.runsCode), [true, undefined, undefined, undefined]);
	});
	test("a block row and an unreadable value reach the log with their rule", async () => {
		const file = join(root, "g3.log");
		const r1 = await gateCall("terraform apply", { CREW_COMMAND_RULES: rules({ rows: [row("tf", "terraform apply", "block", "no")] }) }, undefined, file);
		assert.equal(r1.r?.reason, "blocked by your setting: tf (no) [rule row:tf]");
		assert.equal(r1.asked.length, 0, "Jev is never asked for a refusal");
		const r2 = await gateCall("make test", { CREW_COMMAND_RULES: "{" }, undefined, file);
		assert.equal(r2.r?.reason, "crew's command rules could not be read: it is not valid JSON [rule rules-unreadable]");
		assert.deepEqual(lines(file).map((x) => [x.decision, x.rule]), [["refuse", "row:tf"], ["refuse", "rules-unreadable"]]);
	});
});

describe("the gate marker echoes what crew sent", () => {
	test("schema 3; ok: rows by do, outside, off, exposes, runsCode, list, run, offIgnored", () => {
		assert.equal(GATE_RULES_SCHEMA, 3);
		const m = gateMarker({ CREW_COMMAND_RULES: rules({ list: 1, run: 0, exposes: "shadow", runsCode: 1, rows: [row("a", "x", "block"), row("b", "y", "block"), row("c", "z", "ask"), row("d", "w", "allow")], off: ["danger:rm-rf", "danger:sudo", "zzz"], outside: [{ id: "o", path: "/Applications", do: "allow" }] }), ...baseEnv, PATH: process.platform === "win32" ? "C:\\Windows" : "/usr/bin" });
		assert.deepEqual([m.schema, m.rules, m.why, m.list, m.run, m.listLive, m.exposes, m.runsCode, m.rows, m.outside, m.off, m.offIgnored, m.path], [3, "ok", null, 1, 0, true, "shadow", "shadow-only", { block: 2, ask: 1, allow: 1 }, 1, 1, ["danger:sudo", "zzz"], null]);
		const n = gateMarker({ CREW_COMMAND_RULES: rules({ exposes: 1 }), ...baseEnv });
		assert.deepEqual([n.exposes, n.runsCode, n.list, n.run, n.rows, n.outside, n.off], ["shadow-only", null, null, null, null, null, null], "not sent is null, so crew can tell it from a 0 sent");
		const z = gateMarker({ CREW_COMMAND_RULES: rules({ rows: [], off: [], outside: [] }), ...baseEnv });
		assert.deepEqual([z.rows, z.outside, z.off], [{ block: 0, ask: 0, allow: 0 }, 0, 0]);
		assert.equal(gateMarker({ CREW_COMMAND_RULES: rules({ exposes: 0, runsCode: 0 }), ...baseEnv }).exposes, 0);
	});
	test("absent and unreadable (with the reason, never a value)", () => {
		const a = gateMarker({});
		assert.deepEqual([a.rules, a.why, a.exposes, a.rows, a.outside, a.off, a.offIgnored], ["absent", null, null, null, null, null, []]);
		const u = gateMarker({ CREW_COMMAND_RULES: JSON.stringify({ v: 1, rows: [{ id: "SECRETID", do: "block", cmd: "x;y" }] }) });
		assert.deepEqual([u.rules, u.rows, u.exposes], ["unreadable", null, null]);
		assert.equal(u.why, "rows[0]: cmd is over 160 characters, not printable ASCII, or holds a shell operator or a \\");
		assert.doesNotMatch(JSON.stringify(u), /SECRETID/);
	});
});

describe("round 2: a part with no command word never crashes the gate (I1)", () => {
	const noWord = ["X=1; npm test", "CI=1; npm test", "cd src && FOO=bar", "NODE_ENV=test", "timeout 10", "nice", "command", "env", "env -S\"x\"", "X=1", "nohup", "time", "sudo -n"];
	test("with a block or an ask row present each gives the verdict it has with no row", () => {
		const withRows = rules({ rows: [row("tf", "terraform apply", "block"), row("ask1", "kubectl delete*", "ask")] });
		for (const c of noWord) {
			assert.deepEqual(outcome(c, withRows), outcome(c, rules()), c);
			assert.equal(verdict(c, withRows).note?.includes("setting") ?? false, false, c);
		}
	});
	test("through the real gate: a rule on every refusal and a log line for every call", async () => {
		const file = join(root, "i1.log");
		const r = rules({ rows: [row("tf", "terraform apply", "block"), row("ask1", "kubectl delete*", "ask")] });
		for (const c of noWord) {
			const { r: res } = await gateCall(c, { CREW_COMMAND_RULES: r }, { destructive: { type: "bool", probability: 0 } }, file);
			if (res) assert.match(res.reason ?? "", / \[rule [^\]]+\]$/, c);
		}
		assert.equal(lines(file).length, noWord.length);
	});
});

describe("round 2: a throw while matching fails closed (I1)", () => {
	const boom = (fn: () => void) => {
		const real = Array.prototype.indexOf;
		Array.prototype.indexOf = function (this: unknown[], ...a: Parameters<typeof real>) {
			if (a[0] === "boom-word") throw new Error("boom");
			return real.apply(this, a);
		} as typeof real;
		try {
			fn();
		} finally {
			Array.prototype.indexOf = real;
		}
	};
	test("block and ask rows: the row refuses with its rule; other commands are untouched", () => boom(() => {
		for (const d of ["block", "ask"] as const) {
			const r = rules({ rows: [row("bw", "terraform boom-word", d)] });
			assert.deepEqual(outcome("terraform boom-word", r), ["refuse", "row:bw"], d);
			assert.deepEqual(outcome("ls", r), ["allow", "readonly"]);
		}
	}));
	test("outside rows: the first block or ask row refuses; with only allow rows the path stays outside", () => {
		class Throwing extends RealPaths {
			real(p: string) {
				if (p.endsWith("boom")) throw new Error("boom");
				return super.real(p);
			}
		}
		const ls = `ls ${sh(join(shared, "f.txt"))}`;
		const run = (o: Record<string, unknown>[]) => withHome(() => verdict(ls, rules({ outside: o }), { fsr: new Throwing() }));
		return Promise.all([run([{ id: "a", path: shared, do: "allow" }, { id: "n", path: join(shared, "boom"), do: "block" }]), run([{ id: "a", path: shared, do: "allow" }, { id: "k", path: join(shared, "boom"), do: "ask" }]), run([{ id: "a", path: join(shared, "boom"), do: "allow" }])]).then(([b, k, a]) => {
			assert.deepEqual([b.verdict, b.rule], ["refuse", "outside:n"]);
			assert.deepEqual([k.verdict, k.rule], ["refuse", "outside:k"]);
			assert.deepEqual([a.verdict, a.rule], ["refuse", "outside"]);
		});
	});
});

describe("round 2: outside block and ask rows are never dropped; the most restrictive row wins (I2)", () => {
	const out = (...o: Record<string, unknown>[]) => rules({ outside: o });
	const cat = `cat ${sh(join(shared, "f.txt"))}`;
	test("a block or ask row on `/`, a prefix of home, home, or a folder above wins over an allow row for the same path", async () => {
		const home = homedir();
		for (const [path, d] of [["/", "block"], ["/*", "block"], [`${root.slice(0, -1)}*`, "block"], [root, "block"], ["/", "ask"], [root, "ask"]] as const) {
			const v = await withHome(() => verdict(cat, out({ id: "a", path: shared, do: "allow" }, { id: "x", path: path, do: d })));
			assert.deepEqual([v.verdict, v.rule], ["refuse", "outside:x"], `${d} ${path}`);
			assert.equal(v.ask !== undefined, d === "ask", `${d} ${path}`);
		}
		assert.ok(home);
	});
	test("without a block or ask row the allow row still works; the marker counts every outside row", async () => {
		assert.deepEqual(await withHome(() => outcome(cat, out({ id: "a", path: shared, do: "allow" }, { id: "b", path: "/", do: "block" }, { id: "c", path: join(shared, "g"), do: "ask" }))), ["refuse", "outside:b"]);
		assert.deepEqual(await withHome(() => outcome(cat, out({ id: "a", path: shared, do: "allow" }, { id: "c", path: join(shared, "g"), do: "ask" }))), ["allow", "readonly"]);
		assert.equal(gateMarker({ CREW_COMMAND_RULES: out({ id: "a", path: shared, do: "allow" }, { id: "b", path: "/", do: "block" }), ...baseEnv }).outside, 2);
	});
});

describe("round 2: block and ask rows see through package-runner launchers (I3)", () => {
	const prisma = rules({ rows: [row("pm", "prisma migrate*", "block")] });
	test("npx, npm exec, npm x, pnpm exec and dlx, yarn dlx and exec, bunx, bun x, with the launcher's options", () => {
		for (const c of [
			"npx prisma migrate reset", "npx -y prisma migrate reset", "npx --yes --no-install prisma migrate reset", "npx -q prisma migrate reset --force", "npx -p prisma prisma migrate reset", "npx --package=prisma -y prisma migrate reset",
			"npx -c 'prisma migrate reset'", "npx --call='ls && prisma migrate reset'", "npx --call 'prisma migrate reset'", "npx --some-new-flag prisma migrate reset", "npx --some-new-flag=1 x prisma migrate reset", "npx -y npx prisma migrate reset",
			"npm exec -- prisma migrate reset", "npm exec prisma migrate reset", "npm x -- prisma migrate reset", "npm --silent exec -- prisma migrate reset", "pnpm exec prisma migrate reset", "pnpm dlx prisma migrate reset", "pnpm dlx -y prisma migrate reset",
			"yarn dlx prisma migrate reset", "yarn exec prisma migrate reset", "bunx prisma migrate reset", "bun x prisma migrate reset", "timeout 5 npx prisma migrate reset", "ls && npx prisma migrate reset", "sh -c 'npx prisma migrate reset'",
			"npm run r", "yarn r", "pnpm run r",
		]) assert.deepEqual(outcome(c, prisma), ["refuse", "row:pm"], c);
		for (const c of ["npx prisma generate", "npx -y prisma generate", "npm exec -- prisma generate", "pnpm dlx prisma generate", "bunx prisma generate", "npx -p prisma prisma generate", "npx -c 'prisma generate'"]) assert.notEqual(outcome(c, prisma)[1], "row:pm", c);
		assert.deepEqual(outcome("npx prisma migrate reset", rules({ rows: [row("pm", "prisma migrate*", "ask")] })), ["refuse", "row:pm"]);
	});
});

describe("round 2: script selection options pick the package.json a row is matched against (I4)", () => {
	const tf = rules({ rows: [row("td", "terraform destroy", "block")] });
	test("workspace, prefix, dir and cwd options resolve to a folder inside the project", () => {
		for (const c of [
			"npm run deploy -w sub-pkg", "npm run deploy --workspace=sub-pkg", "npm run deploy --workspace sub-pkg", "npm -w packages/sub run deploy", "npm --workspace=sub-pkg run deploy", "npm --prefix packages/sub run deploy", "npm run deploy --prefix=packages/sub",
			"pnpm -C packages/sub run deploy", "pnpm --dir packages/sub deploy", "pnpm --dir=packages/sub run deploy", "yarn --cwd packages/sub deploy", "yarn workspace sub-pkg deploy", "yarn workspace sub-pkg run deploy", "bun --cwd packages/sub run deploy",
			"cd packages/sub && node --run deploy", "cd packages/sub && npm run deploy", "ls && npm run deploy -w sub-pkg",
		]) assert.deepEqual(outcome(c, tf), ["refuse", "row:td"], c);
		for (const c of ["npm run ok -w web", "npm run ok --workspace=web", "pnpm -C packages/web run ok", "yarn workspace web ok", "npm run deploy -w web", "npm run ok -w packages/web", "yarn --cwd packages/web ok", "node --run ok"]) assert.notEqual(outcome(c, tf)[1], "row:td", c);
	});
	test("the launcher's -p value is skipped, so the program row sees the program after it", () => {
		const tsc = rules({ rows: [row("t", "tsc", "block")] });
		for (const c of ["npx -p typescript tsc --noEmit", "npx --package=typescript tsc", "npx -y -p typescript tsc"]) assert.deepEqual(outcome(c, tsc), ["refuse", "row:t"], c);
	});
	test("what cannot be resolved inside the project matches a block or ask row (fail closed), and only when a row exists", () => {
		mkdirSync(join(proj, "packages", "bad"), { recursive: true });
		writeFileSync(join(proj, "packages", "bad", "package.json"), "{ not json");
		const hard = ["npm run ok -w packages/bad", "npm run ok --workspaces", "npm run ok -ws", "pnpm --filter web run ok", "pnpm -F web ok", "pnpm -r run ok", "npm run ok -w nonexistent", "npm run ok -w 'packages/*'", "pnpm -C packages/nothere run ok", "yarn workspaces foreach run ok", "yarn workspace nonexistent ok", "bun --filter web run ok", "npm run ok --prefix"];
		for (const c of ["npm run ok --prefix ../outside", "npm run ok --prefix /etc"]) assert.deepEqual(outcome(c, tf), ["refuse", "row:td"], c);
		for (const c of hard) {
			assert.deepEqual(outcome(c, tf), ["refuse", "row:td"], c);
			assert.deepEqual(outcome(c, rules({ rows: [row("k", "terraform destroy", "ask")] })), ["refuse", "row:k"], c);
			assert.notEqual(outcome(c, rules())[1], "row:td", `${c}: no row, no change`);
			assert.equal(verdict(c, rules({ rows: [row("a", "make lint", "allow")] })).note?.includes("setting") ?? false, false, `${c}: an allow row alone`);
		}
	});
});

describe("round 2: parser minors", () => {
	test("duplicate JSON keys anywhere make the value unreadable", () => {
		for (const t of ['{"v":1,"v":1}', '{"v":1,"rows":[{"id":"a","do":"block","do":"allow","cmd":"x"}]}', '{"v":1,"\\u0076":1}', '{"v":1,"outside":[{"id":"a","path":"/x","path":"/y","do":"ask"}]}', '{"v":1,"list":0,"list":1}', '{"rows":[],"v":1,"rows":[]}']) assert.match(unreadable(t), /repeats a key/, t);
		ok('{"v":1,"rows":[{"id":"a","do":"block","cmd":"x"},{"id":"b","do":"block","cmd":"y"}],"outside":[{"id":"c","path":"/x","do":"ask"}]}');
		ok('{"v":1,"rows":[{"id":"a","do":"block","cmd":"x","note":"v\\"v\\\\"}]}');
	});
});

describe("round 3: a package manager or launcher part matches rows at any word position", () => {
	const both = rules({ rows: [row("pm", "prisma migrate*", "block"), row("tf", "terraform apply*", "block")] });
	test("the bin fallback of yarn, pnpm, bun and pnpx, and corepack", () => {
		for (const c of [
			"yarn prisma migrate reset", "pnpm prisma migrate reset", "yarn run prisma migrate reset", "pnpm run prisma migrate reset", "bun run prisma migrate reset", "bun prisma migrate reset", "bun x prisma migrate reset", "pnpx terraform apply",
			"corepack pnpm prisma migrate reset", "corepack yarn dlx prisma migrate reset", "corepack pnpm dlx terraform apply", "env FOO=1 yarn prisma migrate reset", "timeout 5 pnpm prisma migrate reset", "ls && yarn terraform apply",
		]) assert.equal(verdict(c, both).rule?.startsWith("row:"), true, c);
		for (const c of ["npm test", "yarn install", "pnpm lint", "pnpm run lint", "bun run dev", "npx tsc", "corepack enable", "yarn prisma generate"]) assert.equal(verdict(c, both).rule?.startsWith("row:") ?? false, false, c);
		for (const c of ["yarn prisma migrate reset", "pnpx terraform apply", "corepack pnpm prisma migrate reset"]) assert.equal(verdict(c, rules()).rule?.startsWith("row:") ?? false, false, `${c}: no row, no change`);
	});
	test("launchers nested past three levels match", () => {
		for (const c of ["npx npx npx npx terraform apply", "npx -y npx -y npx -y npx -y terraform apply", "bunx bunx bunx bunx terraform apply", "npx npx npx npx npx npx npx prisma migrate reset"]) assert.equal(verdict(c, both).rule?.startsWith("row:"), true, c);
		assert.equal(verdict("npx npx npx npx tsc", both).rule?.startsWith("row:") ?? false, false);
	});
	test("npm -C is --prefix, --ws is --workspaces, an npm_config_ assignment makes the selection unreadable", () => {
		const tf = rules({ rows: [row("td", "terraform destroy", "block")] });
		for (const c of ["npm -C packages/sub run deploy", "npm run deploy -C packages/sub", "npm run ok --ws", "npm run ok -C ../outside", "npm_config_workspace=sub-pkg npm run ok", "env npm_config_workspace=a npm run ok", "NPM_CONFIG_PREFIX=x npm run ok", "FOO=1 npm_config_x=1 npm run ok"]) assert.deepEqual(outcome(c, tf), ["refuse", "row:td"], c);
		for (const c of ["npm -C packages/web run ok", "FOO=1 npm run ok", "npm run ok"]) assert.notEqual(outcome(c, tf)[1], "row:td", c);
		for (const c of ["npm run ok --ws", "npm_config_workspace=a npm run ok"]) assert.notEqual(outcome(c, rules())[1], "row:td", `${c}: no row, no change`);
	});
});
