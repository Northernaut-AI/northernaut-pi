import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import gate, { gateMarker } from "../extensions/permission-gate.ts";
import { FS_BUDGET, RealPaths, commandVerdict, perPartBlocker, readOnlyParts, shellWords } from "../extensions/lib/gate-rules.ts";
import { sh } from "./sh.ts";

/** ADR 0008 phase 3a: a compound command judged part by part, behind `list: 1` of CREW_COMMAND_RULES. */
const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-parts-")));
const proj = join(root, "proj");
const crewHome = join(root, "crew-home");
const agentDir = join(root, "agent");
const outside = join(root, "outside");
for (const d of [join(proj, "sub", "deep"), join(proj, "nested", ".git"), join(proj, "src"), join(proj, "evil", "objects"), join(proj, "evil", "refs", "heads"), join(proj, "up", "mid", "leaf"), crewHome, agentDir, outside]) mkdirSync(d, { recursive: true });
for (const f of ["a.txt", "b.txt", join("sub", "c.txt"), join("sub", "deep", "d.txt"), join("nested", "n.txt"), join("src", "a.ts")]) writeFileSync(join(proj, f), "x\n");
writeFileSync(join(outside, "o.txt"), "x\n");
writeFileSync(join(proj, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
const links = process.platform !== "win32";
if (links) symlinkSync(join(proj, "sub"), join(proj, "lnk"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(root, { recursive: true, force: true }));

const SAFE_PATH = process.platform === "win32" ? "C:\\Windows" : "/usr/bin";
const rules = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, list: 1, rows: [{ id: "t", do: "allow", cmd: "npm test" }], ...o });
const env = (over: Record<string, string | undefined> = {}, r: string | null = rules()) => ({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over });
/** Every command a test asserts as allowed by the parts rule, under the default rules: the differential test below runs each one against real bash. */
const seen = new Set<string>();
const verdict = (command: string, e?: ReturnType<typeof env>) => {
	const v = commandVerdict({ tool: "bash", input: { command }, cwd: proj, role: "worker", env: e ?? env() });
	if (e === undefined && v.rule === "parts") seen.add(command);
	return v;
};
const parts = (command: string, e?: ReturnType<typeof env>) => {
	const v = verdict(command, e);
	return v.rule === "parts" ? v.parts : [v.verdict, v.rule];
};
const judged = (command: string, e?: ReturnType<typeof env>) => assert.deepEqual([verdict(command, e).verdict, verdict(command, e).rule], ["judge", "jev"], command);

describe("every part is read-only, a cd into the project, or an owner's exact row", () => {
	test("allowed, with the rule of each part in order", () => {
		const cases: [string, string[]][] = [
			["cd ./sub && cat c.txt && grep x c.txt", ["cd", "readonly", "readonly"]],
			["ls | wc -l; cd ./sub && ls | wc -l && cd ./deep && cat d.txt", ["readonly", "readonly", "cd", "readonly", "readonly", "cd", "readonly"]],
			["CI=1 ls; LC_ALL=C sort a.txt", ["readonly", "readonly"]],
			["NODE_ENV=test TZ=UTC ls | head -1", ["readonly", "readonly"]],
			["npm test && ls", ["row:t", "readonly"]],
			["ls; npm test 2>&1", ["readonly", "row:t"]],
			["cd ./sub && ls && cd ./deep && cat d.txt", ["cd", "readonly", "cd", "readonly"]],
			["ls && cd ./sub && cat c.txt | wc -l", ["readonly", "cd", "readonly", "readonly"]],
			["CI=1 git status && git diff", ["readonly", "readonly"]],
			["cd ./src && rg foo", ["cd", "readonly"]],
			["cd ./sub && cat c.txt | grep x", ["cd", "readonly", "readonly"]],
			["cd ./sub && cd ./deep && ls | wc -l", ["cd", "cd", "readonly", "readonly"]],
		];
		for (const [command, expected] of cases) assert.deepEqual(parts(command), expected, command);
	});

	test("a cd inside the project, relative to the folder the earlier cd led to; an absolute spelling too", { skip: !links && "uses absolute POSIX spellings" }, () => {
		assert.deepEqual(parts(`cd ${sh(join(proj, "sub"))} && cat c.txt`), ["cd", "readonly"]);
		assert.deepEqual(parts("cd ./sub && cd ./deep && cat d.txt"), ["cd", "cd", "readonly"]);
	});

	test("without list, with list 0, with no value, or without a role: unchanged (judge)", () => {
		for (const command of ["cd ./sub && cat c.txt && grep x c.txt", "CI=1 ls; LC_ALL=C sort a.txt", "npm test && ls"]) {
			judged(command, env({}, rules({ list: undefined })));
			judged(command, env({}, rules({ list: 0 })));
			judged(command, env({}, null));
		}
		// an exact row alone still allows (step 7, unchanged), and a person (no role) never reads the value
		assert.equal(verdict("npm test", env({}, rules({ list: 0 }))).rule, "row:t");
		assert.equal(commandVerdict({ tool: "bash", input: { command: "CI=1 ls; LC_ALL=C sort a.txt" }, cwd: proj, env: env() }).verdict, "judge");
	});

	test("a part that is not plainly read-only, or that the splitter does not model, keeps judge", () => {
		for (const command of [
			"cd ./sub; ls", "cd ./sub && ls; ls", "cd ./sub && ls || ls", "ls || cd ./sub && ls", "ls && cd ./sub; ls", "cd ./nope/../sub; ls", "cd ./nope/../sub && cat c.txt; ls", "cd ./nope/../sub; rg x [-]*", "cd ./sub; cat c.txt || ls",
			"ls; docker info", "uname -s; docker info", "ls; python3 x.py", "ls; node -v", "cd ./sub && sed -n 1,2p c.txt; cat c.txt", "ls; make lint", "ls; npm run build",
			"ls > out.txt", "cat < a.txt", "ls 2> err.txt", "ls &> o", "ls >> o", "ls | tee o", "ls | sh", "ls | python3", "ls; time ls", "ls; env ls", "ls; nice ls", "ls; xargs ls",
			"ls; sed -i s/a/b/ a.txt", "ls; rm a.txt", "cat a.txt; mv a.txt b.txt", "git log --output=f; ls", "ls; git commit -m x", "npm test extra && ls", "npm  test -- --x; ls",
		]) {
			assert.notEqual(verdict(command).rule, "parts", command);
			assert.notEqual(verdict(command).verdict, "allow", command);
		}
		assert.equal(verdict("ls; npm test; ls | cat").rule, "parts");
	});

	test("NAME=value: only the harmless set with a plain value; anything else leaves the part unlisted", () => {
		for (const command of [
			"FOO=1 ls", "PATH=bin ls", "PATH=bin; ls", "LD_PRELOAD=x ls", "CI=1 FOO=2 ls", "CI=$X ls", "CI='a b' ls", 'CI="1" ls', "CI=`id` ls", "CI=(a) ls", "TZ=; ls", "CI=1;", "CI=1; CI=2", "LC_ALL=/x/loc ls", "TZ=:/x ls", "TZ=../x ls", "LANG=a/../b ls", "TZ=/etc/x ls", "ls; CI=1",
			"CI=1", "env CI=1 ls", "GIT_DIR=x git status", "BASH_ENV=x ls", "CDPATH=x; ls", "ls CI=1; FOO=2",
		]) assert.notEqual(verdict(command).rule, "parts", command);
		for (const name of ["CI", "NODE_ENV", "FORCE_COLOR", "NO_COLOR", "TZ", "LANG", "LC_ALL"]) assert.deepEqual(parts(`${name}=a.b-1 ls`), ["readonly"], name);
		assert.deepEqual(parts("TZ=America/Toronto ls"), ["readonly"], "a zone name with a / is plain");
		assert.notEqual(verdict("ci=1 ls").rule, "parts", "names are case-sensitive");
		assert.notEqual(verdict("CI=1 cd ./sub && ls").rule, "parts", "an assignment before cd is no cd");
	});

	test("no command word after the wrappers is unlisted", () => {
		for (const command of ["ls; timeout 5", "ls; env", "ls; FOO=1", "ls; nohup", "ls; command", ";", "ls;", "ls; ", "&& ls", "ls &&", "ls || ", "| ls"]) assert.notEqual(verdict(command).rule, "parts", command);
	});

	test("an owner row matches by words only: exact, no prefix, no wrapper, no assignment", () => {
		assert.deepEqual([verdict("npm test").verdict, verdict("npm test").rule], ["allow", "row:t"], "a lone row is step 7, as before");
		for (const command of ["CI=1 npm test; ls", "timeout 5 npm test; ls", "npm test --; ls", "npm test; ls; npm tests", "npm; ls", "npm test | npm test | npm run x"]) assert.notEqual(verdict(command).rule, "parts", command);
		assert.deepEqual(parts("npm test; npm test | cat"), ["row:t", "row:t", "readonly"]);
	});
});

describe("cd", () => {
	test("exactly one operand, no option; absolute or ./ or ../; a bare name is not resolved", () => {
		for (const command of ["cd; ls", "cd ./sub ./sub; ls", "cd -P ./sub; ls", "cd -- ./sub; ls", "cd -; ls", "cd sub; ls", "cd sub && ls", "cd ~; ls", "cd ~/x; ls", "cd ./sub/*; ls", "cd ./su?; ls", "cd ./su[b]; ls", "cd ./sub@x; ls", "cd $HOME; ls", "cd ./nope && ls", "cd ./a.txt && ls", "cd ./sub/ ./deep; ls", "cd . . && ls"]) {
			assert.notEqual(verdict(command).rule, "parts", command);
		}
		assert.deepEqual(parts("cd ./sub/ && ls"), ["cd", "readonly"]);
		assert.deepEqual(parts("cd . && ls"), ["allow", "readonly"], "the project root itself: step 5, as before");
		assert.deepEqual(parts("cd ./ && ls"), ["allow", "readonly"]);
	});

	test("a real path outside the project is judge or refused, never parts", () => {
		for (const command of ["cd .. && ls", "cd ../ && ls", "cd ./sub/../.. && ls", `cd ${sh(outside)} && cat o.txt`, `cd ${sh(root)} && ls`, "cd ./../outside && cat o.txt"]) {
			assert.notEqual(verdict(command).rule, "parts", command);
			assert.notEqual(verdict(command).verdict, "allow", command);
		}
	});

	test("a link inside the project is not followed (a link a worker can write could be repointed)", { skip: !links && "no symlinks" }, () => {
		assert.equal(verdict("cd ./lnk && cat c.txt").rule !== "parts", true);
		assert.equal(verdict("cd ./sub && cd ./deep && ls").rule, "parts");
	});

	test("a failing cd must stop everything after it: only `&&` (or a later pipe) may follow, nothing before it may be `||` or a pipe", () => {
		for (const command of [
			"ls | cd ./sub && cat c.txt", "cd ./sub | cat c.txt", "cd ./sub || cat a.txt", "ls || cd ./sub && cat c.txt", "cd ./sub; cat c.txt", "cd ./sub && cat c.txt; cat a.txt", "cd ./sub && cat c.txt || cat a.txt",
			"ls && cd ./sub; cat c.txt", "ls && cd ./sub || cat c.txt", "ls && cd ./sub && cat c.txt || cat a.txt", "cd ./sub; cat c.txt || ls", "cd ./sub && ls; cd ./deep && ls", "cd ./sub && cd ./deep; ls", "ls && cd ./sub", "cd ./sub", "ls; cd ./sub",
			"cd ./nope/../sub; rg x [-]*", "cd ./nope/../sub && cat q.txt; rg x [-]*",
		]) assert.notEqual(verdict(command).rule, "parts", command);
		assert.equal(verdict("ls | wc; cd ./sub && cat c.txt").rule, "parts");
		assert.equal(verdict("ls; cd ./sub && cat c.txt | wc && ls").rule, "parts");
		assert.equal(verdict("cd ./src && rg foo").rule, "parts");
		assert.equal(verdict("cd ./src && cat a.ts | grep x").rule, "parts");
	});

	test("a cd operand with a . or .. segment after its first real segment is not followed (bash may fail where the gate resolved)", () => {
		for (const command of ["cd ./nope/../sub && ls", "cd ./sub/../src && ls", "cd ./sub/./deep && ls", "cd ./sub/.. && ls", "cd ./sub/../ && ls", `cd ${sh(proj)}/sub/../src && ls`]) assert.notEqual(verdict(command).rule, "parts", command);
		assert.equal(verdict("cd ./sub/deep && ls").rule, "parts");
		assert.equal(verdict("cd ./sub && cd ./deep && ls").rule, "parts");
	});

	test("a git part runs only in the project root: a folder the worker made can pass for a git directory (core.fsmonitor)", () => {
		// the review's shape: HEAD, objects/, refs/ and a config that runs a program; no `.git` entry anywhere
		writeFileSync(join(proj, "evil", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(proj, "evil", "config"), `[core]\n\tfsmonitor = "touch PWNED; false"\n\tworktree = ${join(proj, "evil").replace(/\\/g, "/")}\n`);
		for (const command of ["cd ./evil && git status", "cd ./evil && git log", "cd ./evil && git diff", "cd ./nested && git status", "cd ./sub && git status", "cd ./src && git status && ls", "cd ./evil && cd . && git status"]) assert.notEqual(verdict(command).rule, "parts", command);
		assert.equal(verdict("cd ./evil && cat HEAD").rule, "parts", "only git is guarded");
		assert.equal(verdict("CI=1 git status && git diff").rule, "parts", "in the root itself, as before");
		assert.equal(verdict("git status && git diff").verdict, "allow");
		assert.equal(verdict("cd . && CI=1 git log").verdict, "allow", "cd back to the root is the root");
		const git = verdict("cd ./evil && git status", env({}, rules({ rows: [{ id: "g", do: "allow", cmd: "git status" }] })));
		assert.notEqual(git.rule, "parts", "an owner row for a git part does not escape the rule either");
		const wrapped = env({}, rules({ rows: [{ id: "g", do: "allow", cmd: "timeout 5 git status" }] }));
		assert.notEqual(verdict("cd ./evil && timeout 5 git status", wrapped).rule, "parts", "nor through a wrapper");
		assert.equal(verdict("ls && timeout 5 git status", wrapped).rule, "parts", "the wrapped row in the root is the owner's row");
		rmSync(join(proj, "evil", "HEAD"));
		rmSync(join(proj, "evil", "config"));
	});

	test("a credential or Tier 2 path after a cd is refused before step 9 (it ran on the whole text)", () => {
		writeFileSync(join(proj, "sub", ".env"), "FAKE=1\n");
		for (const command of ["cd ./sub && cat .env; ls", "cd ./sub && cat .e*; ls", "cd ./sub && cat ../a.txt; cat .env"]) assert.notEqual(verdict(command).verdict, "allow", command);
		rmSync(join(proj, "sub", ".env"));
		assert.equal(verdict("cd ./sub && cat ../.env; ls").verdict === "allow", false);
	});
});

describe("each part is read in the folder the cd led to", () => {
	test("a glob in the folder the cd led to is read there", () => {
		writeFileSync(join(proj, "sub", "--pre=sh"), "x\n");
		assert.notEqual(verdict("cd ./sub && cat *; ls").rule, "parts", "the glob reads the folder cd led to");
		rmSync(join(proj, "sub", "--pre=sh"));
	});
	test("a link in that folder that leads to the environment is not read as a plain file", { skip: process.platform !== "linux" && "/proc/self/environ is Linux" }, () => {
		symlinkSync("/proc/self/environ", join(proj, "sub", "el"));
		const v = verdict("cd ./sub && cat el; ls");
		assert.notEqual(v.verdict, "allow");
		rmSync(join(proj, "sub", "el"));
	});
	test("a link that leads nowhere the gate can follow is not read as a plain file", { skip: !links && "no symlinks" }, () => {
		symlinkSync(join(root, "missing-target"), join(proj, "dl"));
		assert.notEqual(verdict("CI=1 cat dl; ls").rule, "parts");
		rmSync(join(proj, "dl"));
	});
});

describe("PATH and CDPATH turn per-part allowing off", () => {
	const ok = "cd ./sub && cat c.txt && ls";
	test("an empty, relative or project-internal PATH entry", () => {
		assert.equal(verdict(ok).rule, "parts");
		const bad = [
			"", `${SAFE_PATH}${delimiter}`, `${delimiter}${SAFE_PATH}`, `${SAFE_PATH}${delimiter}${delimiter}${SAFE_PATH}`, ".", "bin", "./node_modules/.bin", `${SAFE_PATH}${delimiter}node_modules/.bin`,
			`${SAFE_PATH}${delimiter}.`, `${SAFE_PATH}${delimiter}..`, join(proj, "node_modules", ".bin"), `${SAFE_PATH}${delimiter}${join(proj, "sub")}`, proj,
		];
		for (const PATH of bad) judged(ok, env({ PATH }));
		assert.equal(verdict(ok, env({ PATH: `${SAFE_PATH}${delimiter}${outside}` })).rule, "parts", "an absolute entry outside the project is fine");
	});
	test("a PATH entry that is a link into the project", { skip: !links && "no symlinks" }, () => {
		symlinkSync(join(proj, "sub"), join(root, "into"));
		judged(ok, env({ PATH: `${SAFE_PATH}${delimiter}${join(root, "into")}` }));
		rmSync(join(root, "into"));
	});
	test("a non-empty CDPATH, from the order's variables or the process", () => {
		judged(ok, env({ CDPATH: "/x" }));
		judged("cd ./sub && cat c.txt", env({ CDPATH: ".:/x" }));
		process.env.CDPATH = "/x";
		try {
			judged(ok);
		} finally {
			delete process.env.CDPATH;
		}
		assert.equal(verdict(ok, env({ CDPATH: "" })).rule, "parts", "an empty CDPATH is unset for bash's cd of ./ forms and is not read as a search path here");
	});
	test("BASH_ENV, exported shell options or an exported function, from the order's variables or the process", () => {
		for (const name of ["BASH_ENV", "SHELLOPTS", "BASHOPTS", "BASH_FUNC_ls%%"]) {
			judged(ok, env({ [name]: "x" }));
			assert.equal(perPartBlocker({ PATH: SAFE_PATH, [name]: "x" }, proj, new RealPaths(FS_BUDGET)), name);
			process.env[name] = "x";
			try {
				judged(ok);
			} finally {
				delete process.env[name];
			}
			assert.equal(verdict(ok, env({ [name]: "" })).rule, "parts", "empty is unset");
		}
		assert.equal(verdict(ok, env({ BASH_ENVX: "x", ENV: "production" })).rule, "parts", "sh reads ENV only when interactive; bash -c never does");
	});
	test("an unset PATH is not a relative entry", () => {
		const e = env();
		delete (e as Record<string, string | undefined>).PATH;
		const saved = process.env.PATH;
		delete process.env.PATH;
		try {
			assert.equal(verdict(ok, e).rule, "parts");
		} finally {
			process.env.PATH = saved;
		}
	});
	test("the gate marker: listLive only when per-part allowing is active; `path` names why not", () => {
		const m = (over: Record<string, string | undefined>, r: string | null = rules()) => gateMarker({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over });
		assert.deepEqual([m({}).list, m({}).listLive, m({}).path], [1, true, null]);
		assert.deepEqual([m({ PATH: "" }).listLive, m({ PATH: "" }).path], [false, "PATH: empty entry"]);
		assert.deepEqual([m({ PATH: `${SAFE_PATH}${delimiter}bin` }).listLive, m({ PATH: `${SAFE_PATH}${delimiter}bin` }).path], [false, "PATH: relative entry bin"]);
		assert.deepEqual([m({ CDPATH: "/x" }).listLive, m({ CDPATH: "/x" }).path], [false, "CDPATH"]);
		assert.deepEqual([m({ PATH: "" }, rules({ list: 0 })).listLive, m({ PATH: "" }, rules({ list: 0 })).path], [false, null], "list off: nothing to report");
		assert.deepEqual([m({}, rules({ list: undefined })).listLive, m({}, rules({ list: undefined })).path], [false, null]);
		assert.deepEqual([m({}, null).listLive, m({}, null).path], [false, null], "no value");
		assert.deepEqual([m({}, "{").listLive, m({}, "{").path], [false, null], "unreadable value");
	});
});

describe("the three places that still decide first", () => {
	test("steps 1 to 3 and 6 refuse a whole command before the parts are read; block and ask rows match per part", () => {
		assert.equal(verdict("ls; rm -rf x").verdict, "refuse");
		assert.equal(verdict("ls; git push origin x").rule, "outbound");
		assert.equal(verdict("cd ./sub && cat ~/.git-credentials; ls").verdict, "refuse");
		assert.equal(verdict("ls; printenv").verdict, "refuse");
		assert.equal(verdict("cat /proc/self/environ; ls").verdict, "refuse");
		const withRows = env({}, rules({ rows: [{ id: "t", do: "allow", cmd: "npm test" }, { id: "no", do: "block", cmd: "cat b.txt" }, { id: "ask", do: "ask", cmd: "npm run build" }] }));
		assert.equal(verdict("ls; cat b.txt", withRows).rule, "row:no");
		assert.equal(verdict("ls; npm run build", withRows).rule, "row:ask");
		assert.equal(verdict("ls; cat a.txt", withRows).rule, "readonly");
		assert.equal(verdict("cd ./sub && ls && cat c.txt", withRows).rule, "parts");
	});

	test("an environment reader or a link that leads to the environment never reaches step 9", () => {
		assert.notEqual(verdict("cd ./sub && ls; env").rule, "parts");
		assert.notEqual(verdict("cd ./sub && ls; printenv HOME").rule, "parts");
	});

	test("an owner row that is an environment reader still meets step 10 (never Jev, never parts)", () => {
		const r = env({}, rules({ rows: [{ id: "pe", do: "allow", cmd: "printenv HOME" }] }));
		assert.equal(verdict("printenv HOME", r).verdict, "refuse", "alone: step 6 refuses before the row");
		for (const command of ["ls; printenv HOME", "CI=1 ls; printenv HOME | cat"]) assert.notEqual(verdict(command, r).verdict, "allow", command);
	});

	test("powershell is not judged by parts", () => {
		assert.notEqual(commandVerdict({ tool: "powershell", input: { command: "cd ./sub; ls" }, cwd: proj, role: "worker", env: env() }).rule, "parts");
	});
});

describe("the replayed cases (success bar 1, the read-only half), with a Jev that fails the test when called", () => {
	async function run(command: string, e: Record<string, string> = {}): Promise<{ block?: boolean; reason?: string } | undefined> {
		let jev = 0;
		const ctx = {
			cwd: proj, hasUI: false, ui: { select: async () => "No" }, signal: undefined,
			modelRegistry: { findOfType: () => ({}), classify: async () => { jev++; return { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }; } },
		};
		let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
		gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
		const keys = ["CREW_ROLE", "CREW_HOME", "CREW_COMMAND_RULES", "CREW_GATE_LOG", "PATH"];
		const saved = keys.map((k) => process.env[k]);
		Object.assign(process.env, { CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_COMMAND_RULES: rules(), PATH: SAFE_PATH, ...e });
		try {
			const out = (await h!({ toolName: "bash", toolCallId: "t1", input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined;
			return jev ? { block: true, reason: `JEV CALLED (${jev})` } : out;
		} finally {
			keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
		}
	}

	test("allowed with no Jev call", async () => {
		for (const command of [
			"cd ./sub && cat c.txt && grep x c.txt",
			`cd ${sh(join(proj, "sub"))} && cat c.txt && grep x c.txt`,
			"cd ./sub && ls && cat c.txt | head -1",
			"CI=1 ls; cat a.txt",
		].filter((c) => links || !c.includes(sh(join(proj, "sub"))))) assert.equal(await run(command), undefined, command);
	});

	test("what is not read-only today stays judge (phase 3b: docker info, sed -n, uname)", async () => {
		for (const command of ["uname -s; docker info", "cd ./sub && sed -n 100,200p c.txt; cat c.txt", "ls; docker info"]) {
			const r = await run(command);
			assert.equal(r?.reason, "JEV CALLED (1)", command);
		}
	});

	test("the gate log lists each part's rule", async () => {
		const log = join(root, "gate.log");
		writeFileSync(log, "");
		await run("cd ./sub && cat c.txt && npm test", { CREW_GATE_LOG: log });
		await run("ls; docker info", { CREW_GATE_LOG: log });
		await run("ls | cat", { CREW_GATE_LOG: log });
		const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { decision: string; rule: string; parts: string[] | null });
		assert.deepEqual(lines.map((l) => [l.decision, l.rule, l.parts]), [["allow", "parts", ["cd", "readonly", "row:t"]], ["judge-allow", "jev", null], ["allow", "readonly", null]]);
	});
});

describe("splitter differential (decision 5): the parts bash runs are the parts the gate allowed", { skip: process.platform === "win32" && "needs bash and POSIX argv-printing stubs" }, () => {
	const bin = join(root, "stubs");
	const bash = process.platform === "win32" ? "bash" : (spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim() || "bash");
	mkdirSync(bin, { recursive: true });
	/** A stub for `name` that records `<folder> <program> <args>` in $TRACE and exits with $STUB_EXIT. */
	const stub = (name: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\nt=$(printf '\\t')\nl="ARGV$t$PWD$t\${0##*/}"\nfor a in "$@"; do l="$l$t$a"; done\nprintf '%s\\n' "$l" >>"$TRACE"\nexit "\${STUB_EXIT:-0}"\n`);
		chmodSync(join(bin, name), 0o755);
	};
	const HARMLESS = /(?<=[ \t])(2>&1|2?>[ \t]*\/dev\/null)(?=[ \t\n;&|]|$)/g;
	const assignment = (w: string, i: number, all: string[]) => /^[A-Z_]+=/.test(w) && all.slice(0, i).every((x) => /^[A-Z_]+=/.test(x));
	/** What the gate checked, as bash must run it: `ARGV <folder> <program> <args...>` for each part, following the cds as the gate does (by text). */
	function expected(command: string): string[] {
		let dir = proj;
		const out: string[] = [];
		for (const part of readOnlyParts(command.replace(HARMLESS, " "))!) {
			const words = shellWords(part).filter((w, i, all) => !assignment(w, i, all));
			if (words[0] === "cd") dir = resolve(dir, words[1]);
			else out.push(["ARGV", dir, ...words].join("\t"));
		}
		return out.sort();
	}
	const trace = (command: string, exit: string) => {
		const file = join(root, "trace.txt");
		writeFileSync(file, "");
		spawnSync(bash, ["--noprofile", "--norc", "-c", command], { cwd: proj, encoding: "utf8", env: { PATH: bin, HOME: root, TRACE: file, STUB_EXIT: exit } });
		return readFileSync(file, "utf8").split("\n").filter(Boolean).sort();
	};
	/**
	 * The gate allowed `command`, so: bash accepts it; with stubs that succeed bash runs exactly the gate's parts in the gate's folders (a `||` right side
	 * does not run, so only a subset there); with stubs that fail (exit 1, so `&&` and `||` take their other paths) it runs no part the gate did not check.
	 * A part bash runs in another folder than the gate followed (a `cd` that fails where the gate resolved the text) shows as an unexpected line.
	 */
	function agrees(command: string): boolean {
		if (verdict(command).verdict !== "allow") return false;
		for (const word of shellWords(command.replace(/[;&|]/g, " "))) if (/^[a-z][\w.-]*$/.test(word) && !/^(cd|ls|cat)$/.test(word)) stub(word);
		for (const name of ["ls", "cat"]) stub(name);
		execFileSync(bash, ["-n", "-c", command]);
		const want = expected(command);
		const ok = trace(command, "0");
		for (const line of ok) assert.ok(want.includes(line), `${command}: bash ran ${JSON.stringify(line)}, not a part the gate checked in that folder`);
		if (!command.includes("||")) assert.deepEqual(ok, want, command);
		for (const line of trace(command, "1")) assert.ok(want.includes(line), `${command} (failing stubs): bash ran ${JSON.stringify(line)}`);
		return true;
	}
	test("every command this file asserts as allowed by the parts rule (collected as the tests ran), run against real bash", () => {
		assert.ok(seen.size >= 25, `only ${seen.size} commands collected`);
		for (const command of seen) assert.ok(agrees(command) || verdict(command).verdict !== "allow", command);
	});
	test("a failing cd (a missing folder, a path bash cannot canonicalise), a failing stub and the review's repros", () => {
		for (const command of ["cd ./nope/../sub; ls", "cd ./nope/../sub && cat c.txt; ls", "cd ./nope && ls; cat a.txt", "cd ./sub; ls", "cd ./sub && ls; ls", "cd ./sub && ls || ls", "ls && cd ./sub; cat c.txt", "ls || cd ./sub && cat c.txt", "cd ./sub && cat c.txt || ls"]) {
			assert.notEqual(verdict(command).verdict === "allow" && verdict(command).rule, "parts", command);
			agrees(command); // false for these (judge); had the gate allowed one, an unexpected folder would fail here
		}
		// the same through the real thing: with a missing folder the gate resolved by text, bash stays in the root
		const run = trace("cd ./nope/../sub; ls", "0");
		assert.deepEqual(run, [["ARGV", proj, "ls"].join("\t")], "bash runs ls in the root after the failed cd, which is why the gate must not allow it");
		assert.notEqual(verdict("cd ./nope/../sub; ls").rule, "parts");
		assert.ok(["ls && cd ./sub && cat c.txt", "cd ./src && rg foo", "cd ./src && cat a.ts | grep x"].every(agrees));
	});
	test("the check catches a gate that follows a cd bash does not make", () => {
		// a command the gate would wrongly allow shows as a line in another folder: simulate with `expected` of a command that fails its cd
		const command = "cd ./nope/../sub; ls";
		assert.ok(!expected(command).every((l) => trace(command, "0").includes(l)), "expected (by text) and bash's trace differ");
	});
	test("parser differences stay judge (or refused): `a\\;b`, `$'..'`, comments, `;;`, coproc, newline, `&`, ( ), { }, here-documents", () => {
		const hard = [
			"ls a\\;b", "ls a\\;b; cat a.txt", "cat $'a.txt'; ls", "ls $'\\x3b' cat", "cat a.txt # ;rm -rf x\nls", "ls; ls ;; cat a.txt", "ls ;& cat a.txt", "ls ;;& cat a.txt", "coproc ls; cat a.txt", "ls; coproc { ls; }",
			"ls\ncat a.txt", "ls\r\ncat a.txt", "ls & cat a.txt", "ls &; cat a.txt", "ls |& cat", "(ls; cat a.txt)", "ls; (cat a.txt)", "{ ls; cat a.txt; }", "ls; { cat a.txt; }", "cat <<EOF\nx\nEOF", "cat <<-EOF; ls\nx\nEOF",
			"cat <<< x; ls", "cat <(ls); ls", "ls >(cat)", "ls $(cat a.txt)", "ls `cat a.txt`", "ls ${HOME}", "ls $HOME; cat a.txt", "if ls; then cat a.txt; fi", "for x in a; do ls; done", "while ls; do cat a.txt; done",
			"f() { ls; }; f", "ls; ! cat a.txt", "[[ -f a.txt ]] && ls", "ls; cat a.txt # c", "ls #;\ncat a.txt", "ls ; ; cat a.txt", "ls &&& cat a.txt", "ls || || cat a.txt", "cat a.txt | | ls",
		];
		for (const command of hard) assert.notEqual(verdict(command).rule, "parts", JSON.stringify(command));
	});
	test("a `#` outside quotes is not read; inside quotes and inside a word it is text", () => {
		assert.notEqual(verdict("cd ./sub # ; cd ..\ncat c.txt").rule, "parts");
		assert.notEqual(verdict("cd ./sub && ls # ; cat a.txt").rule, "parts");
		assert.notEqual(verdict("cd ./sub && ls #x").rule, "parts");
		assert.equal(verdict("cd ./sub && ls '#x'").rule, "parts");
		assert.equal(verdict("cd ./sub && ls a#b").rule, "parts");
	});
});
