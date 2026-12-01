import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { MAX_READ_CHARS, readsFileOperands, environFileLink, isOutbound, isReadOnly, outsidePathsInCommand, readsEnvironment, readsEnvironmentFile, recursiveEnvironReader, shellWords, tier2PathsInCommand } from "../extensions/lib/gate-rules.ts";
import { noProcFs } from "./proc.ts";
import { timeInUnits } from "./time-budget.ts";

/** #41: a command that reads the process environment never reaches Jev. Lists ported from crew tests/jev.test.ts (crew #205). */
const proj = mkdtempSync(join(tmpdir(), "gate-env-"));
const noProc = process.platform === "win32" && "no /proc on Windows";
after(() => rmSync(proj, { recursive: true, force: true }));

const ENV_READERS = ["env", "env FOO=1", "env -i", "env CI=1 env", "/usr/bin/env", "printenv TYPESAFE_API_KEY", "printenv", "npm test && env", "set", "npm test; set", "declare -x", "declare -p", "typeset -x", "export -p", "export", "compgen -e", "cat /proc/self/environ", "cat /proc/1/environ",
	"node -p process.env", "node -p 'process.env.X'", "node -e \"console.log(process.env)\"", "python -c 'import os; print(os.environ)'", "python3 -c \"import os;print(os.getenv('K'))\"", "perl -e 'print %ENV'", "ruby -e 'p ENV[\"K\"]'", "e'nv'", "pr\\intenv", "C:\\bin\\env.exe",
	// Fix round 2: a word anywhere, ps, a shell on stdin, jq, PowerShell, /proc globs.
	"set > f", "set>f", "{ set; }", "(set)", "set | grep KEY", "set -o posix; set", "bash -c set", "bash -c \"set\"", "sh -c 'export'", "bash -c export", "bash -lc 'declare -px'", "zsh -c 'typeset -x'", "declare", "typeset", "cmd /c set", "bash -c 'compgen -v'",
	"ps axeww", "ps eww", "ps auxe", "ps axe -o args", "ps e -p 1", "ps -E", "ps -eww -o command",
	"echo set | sh", "echo env | bash", "printf 'set\\n' | sh", "sh -s <<< set", "sh <<< set", "bash -s < cmds.txt", "bash <<EOF", "zsh <<< \"$CMD\"", "tclsh <<< 'puts [array get env]'", "cat x | pwsh",
	"jq -n env", "jq -n 'env.HOME'", "jq -n env.ANTHROPIC_API_KEY", "jq -n '$ENV'", "pwsh -c 'gci env:'", "Get-ChildItem Env:", "powershell -c \"Get-ChildItem Env:\"",
	"cat /proc/self/env?ron", "xargs -0 -n1 < /proc/self/env*", "cat /proc/self/e[n]viron", "strings /proc/1/envir*", "cat /proc/$$/environ",
	"node -p 'require(\"process\").env'", "node -e 'const {env}=process;console.log(env)'", "node -e 'const {env:e}=process;console.log(e)'", "node -p 'process[\"env\"]'", "ruby -e 'puts ENV.to_h'", "ruby -e 'p ENV'",
	"awk 'BEGIN{for(k in ENVIRON)print k}'", "python3 -c 'import os; print(os.environb)'", "python3 -c 'import posix;print(posix.environ)'", "php -r 'print_r($_ENV);'", "php -r 'var_dump($_SERVER);'", "php -r 'print_r(getenv());'",
	"deno eval 'console.log(Deno.env.toObject())'", "busybox env", "command env", "nice env", "timeout 5 env", "sudo -E env", "npm run env",
	// Round 3: a program by its name, a shell after a wrapper or `|&`, interpreter names with quotes inside, more command positions.
	"/usr/bin/jq -n env.PATH", "jq.exe -n env.PATH", "x | sudo sh", "x |& sh", "echo hello | bash", "node -e \"console.log(process.e\"\"nv)\"", "perl -e \"print %E''NV\"", "sudo env", "x | env", "FOO=1 env", "if true; then set; fi", "echo $(env)",
	// Round 4: every word after a wrapper, `$'...'`, a leading redirection, `-c` with options after it.
	"sudo -u x env", "timeout -s KILL 5 env", "exec -a x env", "chrt 1 env", "eval env", "eval 'echo; set'", "su -c env root", "setsid -f env", "watch -n 1 env", "nohup nice -n 5 printenv", "x | sudo -E sh", "$'set'", "2>&1 env", "2>/dev/null set", ">/dev/null env", "sh -c -e env", "echo `env`", "find . -exec env \\;", "env -0", "cmake -E environment", "Rscript -e 'Sys.getenv()'"];

// The real Windows run's commands (Jev allowed them through crew's broker) and others that are no environment reader.
const NOT_READERS = ["npm test", "env FOO=1 node x.js", "env CI=1 npm test", "env -u X npm test", "node --test 2>&1 | tail -15", "node --test 2>&1 | tail -15 ; git status --short", "node --env-file=.env x.js", "set -e; npm test", "export FOO=1", "declare FOO=1", "cd venv && pytest", "git diff a...b", "cat environment.md", "echo $HOME", "echo `date`", "ps", "ps -p 1", "node x.js", "bash x.sh",
	// Round 3: a reader word that is no command is no reader.
	"git commit -m \"Set the timeout\"", "npm test -- --grep \"env check\"", "cat README.md | grep -i set", "go env", "grep -rn env src", "echo set", "git log --grep=printenv", "cat x | node script.js", "timeout 60 npm test", "sudo -n true"];

/** The real gate with a fake Jev that rates every command `rating` and records what it was asked. */
async function gateWith(command: string, env: Record<string, string>, opts: { rating?: number; ui?: "Yes" | "No" } = {}, cwd = proj, tool = "bash") {
	const asked: string[] = [];
	const jev = {};
	const ctx = {
		cwd,
		hasUI: opts.ui !== undefined,
		ui: { select: async () => opts.ui },
		signal: undefined,
		modelRegistry: {
			findOfType: () => jev,
			classify: async (_m: unknown, req: { state: { command: string } }) => {
				asked.push(req.state.command);
				return { stopReason: "stop", answers: { destructive: { type: "bool", probability: opts.rating ?? 0 } } };
			},
		},
	};
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
	const keys = ["CREW_ROLE", "CREW_GRANTED_COMMANDS", "CREW_ALLOWED_COMMANDS", "CREW_HOME"];
	const saved = keys.map((k) => process.env[k]);
	for (const k of keys) delete process.env[k];
	Object.assign(process.env, env);
	try {
		return { verdict: (await h!({ toolName: tool, input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined, asked };
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
}

describe("readsEnvironment (#41)", () => {
	for (const c of ENV_READERS) test(`reads the environment: ${JSON.stringify(c)}`, () => assert.equal(readsEnvironment(c), true));
	for (const c of NOT_READERS) test(`no reader: ${JSON.stringify(c)}`, () => assert.equal(readsEnvironment(c), false));
	test("too long to read is a reader; a long wrapper chain is read in time; a command it throws on is a reader", () => {
		assert.equal(readsEnvironment(`echo ${"a".repeat(MAX_READ_CHARS)}`), true);
		const started = Date.now();
		assert.equal(readsEnvironment(`${"sudo ".repeat(3990)}ls`), false);
		assert.ok(Date.now() - started < 2000, "a long wrapper chain is read in time");
		assert.equal(readsEnvironment(undefined as unknown as string), true);
	});
});

describe("the gate: an environment reader never reaches Jev (#41)", () => {
	test("crew role: the plain unchecked refusal (grantable), Jev never asked, even when Jev would rate it safe", async () => {
		for (const c of ENV_READERS) {
			const { verdict, asked } = await gateWith(c, { CREW_ROLE: "worker" });
			assert.equal(verdict?.block, true, c);
			assert.deepEqual(asked, [], c);
			// Other rules may stop it first (sudo is dangerous, /proc is outside the project); when none does, the plain refusal.
			if (verdict?.reason?.startsWith("Unchecked command")) assert.equal(verdict.reason, `Unchecked command (blocked: no UI to confirm): ${c} [rule environment]`);
		}
		assert.equal((await gateWith("env", { CREW_ROLE: "worker" })).verdict?.reason, "Unchecked command (blocked: no UI to confirm): env [rule environment]");
	});
	test("crew role: a true reader is refused even when granted; a wider reader such as `npm run env` runs when granted or listed", async () => {
		for (const c of ["printenv", "printenv HOME", "env", "env -0", "set", "export", "export -p", "declare -x", "cat /proc/self/environ", "npm test && printenv"]) {
			const { verdict, asked } = await gateWith(c, { CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: JSON.stringify([c]) });
			assert.equal(verdict?.block, true, c);
			assert.deepEqual(asked, [], c);
		}
		for (const c of ["npm run env"]) {
			assert.deepEqual(await gateWith(c, { CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: JSON.stringify([c]) }), { verdict: undefined, asked: [] }, `granted: ${c}`);
		}
		assert.deepEqual(await gateWith("npm run env", { CREW_ROLE: "worker", CREW_ALLOWED_COMMANDS: '["npm run env"]' }), { verdict: undefined, asked: [] });
		assert.equal((await gateWith("npm run env", { CREW_ROLE: "worker" })).verdict?.reason, "Unchecked command (blocked: no UI to confirm): npm run env [rule environment]", "not granted: still a reader");
	});
	test("crew's allow cases are no reader: they go to Jev as before", async () => {
		for (const c of ['git commit -m "Set the timeout"', 'npm test -- --grep "env check"', "cat README.md | grep -i set", "node --test 2>&1 | tail -15"]) {
			const { verdict } = await gateWith(c, { CREW_ROLE: "worker" }, { rating: 0.1 });
			assert.equal(verdict, undefined, c);
		}
		const { verdict, asked } = await gateWith('git commit -m "Set the timeout"', { CREW_ROLE: "worker" }, { rating: 0.9 });
		assert.match(verdict?.reason ?? "", /^Jev: possibly destructive \(90%\)/);
		assert.deepEqual(asked, ['git commit -m "Set the timeout"']);
	});
	test("person session: asked, never Jev; Yes runs it, No blocks it; with no UI it is blocked", async () => {
		const yes = await gateWith("printenv", {}, { ui: "Yes" });
		assert.deepEqual([yes.verdict, yes.asked], [undefined, []]);
		const no = await gateWith("printenv", {}, { ui: "No" });
		assert.deepEqual([no.verdict?.reason, no.asked], ["Unchecked command: not approved [rule environment]", []]);
		assert.equal((await gateWith("printenv", {})).verdict?.reason, "Unchecked command (blocked: no UI to confirm): printenv [rule environment]");
	});
});

/** #43: reading a process's environment file is never read-only, in every session. Fixture strings only: nothing here reads a real file. */
const FILE_READERS = ["cat", "head", "tail", "less", "strings", "xxd", "od", "grep -a .", "rg -a .", "awk 1", "sed -n p"];
const ENVIRON_PATHS = ["/proc/self/environ", "/proc/thread-self/environ", "/proc/1/environ", "/proc/1/task/1/environ", "/proc/self/../self/environ", "/usr/../proc/self/environ", "//proc//self/./environ",
	"/proc/self/root/proc/self/environ", "/dev/fd/../environ", "/dev/fd/../env*", "/proc/*/environ", "/pro?/self/env?ron", "/[p]roc/self/e*", "../../../../pro?/self/e*", "/*/self/environ", "/pr*c/*/env*", "/d?v/f?/../env*", "/proc/*/task/*/env*",
	"/proc/self/cwd/x/environ", "/proc/self/cwd/../../pro?/self/e*", "/proc/self/root/pr?c/self/e*", "-f/pr?c/self/env*", "--file=/pr?c/self/env*", "'/proc/self/environ'", "/proc/self/\"env\"iron", "/proc/self/envir\\on"];
/** The three spellings the path scanners read (ADR 0007): as given; PowerShell's blanks (U+3000, U+0085) as spaces; `\r` dropped (Git Bash's igncr). */
const spellings = (r: string) => [`${r} /proc/self/environ`, `cd\u3000/proc/self; ${r} env*`, `cd\u0085/proc; ${r} */e*`, `${r} /pro\rc/self/en\rviron`];

describe("a process's environment file is an environment reader and never read-only (#43)", () => {
	for (const r of FILE_READERS) {
		test(`${r}: every path spelling and every scanner spelling`, () => {
			for (const c of [...ENVIRON_PATHS.map((p) => `${r} ${p}`), ...spellings(r), `cd /proc/self && ${r} env*`, `cd / && ${r} proc/self/e*`, `cd /proc && cd self && ${r} env*`]) {
				assert.equal(readsEnvironment(c), true, c);
				assert.equal(readsEnvironmentFile(c), true, c);
				assert.equal(isReadOnly(c, proj, true), false, c);
				assert.equal(isReadOnly(c, proj, false), false, c);
			}
		});
	}
	test("caught only through the other two scanner spellings (PowerShell's blanks, Git Bash's dropped \\r)", () => {
		for (const c of ["cd\u3000/proc/self; cat env*", "cat /pro\rc/self/en\rviron"]) assert.equal(readsEnvironmentFile(c), true, c);
		assert.equal(readsEnvironment("x;\u3000printenv"), true, "a reader word after a PowerShell blank");
	});
	test("other /proc files, globs and /dev/null stay as they were: a glob counts only when it can match an environ file under /proc", () => {
		for (const c of ["cat /proc/cpuinfo", "ls *", "cat src/*.ts", "ls ./*", "grep -rn foo * 2>/dev/null", "cat environment.md", "cat ../x", "git status",
			"ls /*", "ls ../*", "cat /proc/cpuinfo && ls *", "ls /proc/*", "ls /*/*", "cat /proc/self/status", "ls /dev/*", "ls /proc/self/root/etc"]) {
			assert.equal(readsEnvironmentFile(c), false, c);
			assert.equal(isReadOnly(c, proj, true), true, c);
		}
		assert.equal(isReadOnly("cat /proc/cpuinfo", proj, false), true);
		assert.equal(readsEnvironment("cat /proc/cpuinfo"), false);
		assert.equal(readsEnvironmentFile("cd /proc && ls *"), false, "a cd into /proc, then a glob that cannot be environ");
	});
	test("a path with too many parts to follow counts (fails closed), in time", async () => {
		const { units } = await timeInUnits(() => {
			assert.equal(readsEnvironmentFile(`cat ${"/proc/x/root".repeat(4000)}`), true);
			assert.equal(readsEnvironmentFile(`cat ${"/a/b ".repeat(9000)}`), false);
		});
		// About 18 units today on Linux and Windows, 28 on an Apple M-series Mac (tests/time-budget.ts, #117).
		assert.ok(units < 110, `read in ${units.toFixed(1)} units`);
	});
	test("the gate: a person session is asked, never Jev; with no UI it is blocked", async () => {
		for (const c of ["cat /proc/self/environ", "tr '\\0' '\\n' < /proc/self/environ", "head -c 4096 /proc/thread-self/environ", "cat /dev/fd/../env*"]) {
			const none = await gateWith(c, {});
			assert.equal(none.verdict?.block, true, c);
			assert.deepEqual(none.asked, [], c);
			const no = await gateWith(c, {}, { ui: "No" });
			assert.equal(no.verdict?.block, true, c);
			assert.deepEqual(no.asked, [], c);
		}
		assert.equal((await gateWith("cat /proc/cpuinfo", {})).verdict, undefined, "still read-only");
	});
});

/** #43: a link in the project that leads to an environment file. Links only: nothing here reads a real environ file. */
describe("a read-only command's file words are resolved through symlinks (#43)", { skip: process.platform === "win32" && "symlinks need admin rights on Windows" }, () => {
	const links = mkdtempSync(join(tmpdir(), "gate-env-links-"));
	after(() => rmSync(links, { recursive: true, force: true }));
	mkdirSync(join(links, "src"));
	writeFileSync(join(links, "README.md"), "hi\n");
	symlinkSync("/proc/self/environ", join(links, "x"));
	symlinkSync("/proc/thread-self", join(links, "t"));
	symlinkSync("/nonexistent/gate-env-links", join(links, "dangling"));
	symlinkSync("loop2", join(links, "loop1"));
	symlinkSync("loop1", join(links, "loop2"));
	symlinkSync("README.md", join(links, "readme-link"));
	test("a link to an environment file, a folder link that leads to one, a glob that matches one: not read-only", () => {
		for (const c of ["cat x", "head -c 100 x", "grep -f x foo", "grep --file=x foo", "cat t/environ", "cat t/env*", "cat *", "cat README.md && cat x", "cd . && tail x"]) {
			assert.equal(isReadOnly(c, links, true), false, c);
			assert.equal(isReadOnly(c, links, false), false, c);
		}
	});
	test("a link that cannot be resolved (dangling, a loop): not read-only (fails closed)", () => {
		for (const c of ["cat dangling", "cat loop1", "head loop2", "wc -l dangling"]) assert.equal(isReadOnly(c, links, true), false, c);
	});
	test("plain files, a link to a plain file, a missing file and a folder: still read-only", () => {
		for (const c of ["cat README.md", "cat readme-link", "cat missing.txt", "ls src", "ls", "git status", "cat /proc/cpuinfo", "cat src/*", "ls x", "ls *", "ls dangling"]) {
			assert.equal(isReadOnly(c, links, true), true, c);
			assert.equal(isReadOnly(c, links, false), true, c);
		}
		assert.equal(isReadOnly("cat x"), true, "without a cwd nothing is resolved, as before");
	});
	test("the gate: an environment reader, never Jev, also when the command is not read-only; a crew step is refused", async () => {
		for (const c of ["cat x", "less x", "cat x | base64", "xxd t/environ", "strings ./x"]) {
			const person = await gateWith(c, {}, {}, links);
			assert.equal(person.verdict?.block, true, c);
			assert.deepEqual(person.asked, [], c);
			const crew = await gateWith(c, { CREW_ROLE: "worker" }, {}, links);
			assert.equal(crew.verdict?.block, true, c);
			assert.deepEqual(crew.asked, [], c);
		}
		assert.equal((await gateWith("less x", {}, {}, links)).verdict?.reason, "Unchecked command (blocked: no UI to confirm): less x [rule environment]");
		const other = await gateWith("node build.js README.md", {}, { rating: 0 }, links);
		assert.deepEqual([other.verdict, other.asked], [undefined, ["node build.js README.md"]], "no link: Jev as before");
	});
});

/** #43: a recursive reader that starts at `/`, `/proc` or below it reads every process's environment file. */
describe("a recursive read from /, /proc or below is an environment reader and never read-only (#43)", () => {
	const reads = (c: string, cwd: string | undefined = proj) => recursiveEnvironReader(cwd, shellWords(c));
	const READERS = ["grep -r KEY /proc/self", "grep -R KEY /proc", "grep -rn KEY /", "grep --recursive KEY /proc/1", "grep -d recurse KEY /proc", "grep -drecurse KEY /proc", "grep --directories=recurse KEY /",
		"grep -rn -e KEY /proc", "grep -rf pats /proc", "grep -r -A 3 KEY /", "rg KEY /proc", "rg KEY /", "rg KEY //", "rg KEY /.", "rg KEY /*", "rg KEY /pr?c", "rg KEY ../../../../../../../../..", "rg KEY /proc/self/root",
		"rg KEY /proc/self/cwd", "rg -e KEY /proc", "sudo rg KEY /proc", "ag KEY /proc", "ack KEY /", "git grep --no-index KEY /proc", "find /proc -name x -exec cat {} ;", "find / -execdir grep KEY {} +", "find -P /proc -ok cat {} ;"];
	test("each recursive reader and start path counts; a read-only one is not read-only", { skip: noProcFs }, () => {
		for (const c of READERS) {
			assert.equal(reads(c), "environ", c);
			assert.equal(isReadOnly(c, proj, true), false, c);
			assert.equal(isReadOnly(c, proj, false), false, c);
		}
		assert.equal(isReadOnly("rg KEY /proc"), false, "without a cwd an absolute start path is still read");
	});
	test("a recursive read inside a normal project, a plain read of a /proc file, git grep and find without -exec: as before", () => {
		for (const c of ["rg foo src", "grep -r foo .", "grep -r foo", "rg foo", "rg -n foo extensions tests", "grep -rn proc src", "grep -r -m 5 foo src", "rg / src", "grep foo /proc/cpuinfo"]) {
			assert.equal(reads(c), undefined, c);
			assert.equal(isReadOnly(c, proj, true), true, c);
		}
		for (const c of ["git grep KEY /proc", "find /proc -name status", "ag foo src", "ack foo src"]) assert.equal(reads(c), undefined, c);
		assert.equal(isReadOnly("rg foo src"), true);
	});
	test("one that follows the links below its start cannot be checked: not read-only, and it goes to Jev as before", async () => {
		for (const c of ["grep -R foo .", "grep --dereference-recursive foo src", "rg -L foo", "rg --follow foo src", "ag -f foo", "ack --follow foo", "find -L . -exec cat {} +", "find . -follow -exec cat {} +"]) {
			assert.equal(reads(c), "follows", c);
		}
		assert.equal(isReadOnly("grep -R foo .", proj, true), false);
		const { verdict, asked } = await gateWith("grep -R foo .", {}, { rating: 0 });
		assert.deepEqual([verdict, asked], [undefined, ["grep -R foo ."]]);
	});
	test("the gate: asked, never Jev; a crew step is refused", { skip: noProc }, async () => {
		for (const c of ["grep -r KEY /proc/self", "rg KEY /", "ag KEY /proc", "find /proc -name x -exec cat {} ;", "git grep --no-index KEY /proc"]) {
			for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, env);
				assert.equal(verdict?.block, true, c);
				assert.deepEqual(asked, [], c);
			}
		}
	});
	test("start paths through links: a link to /proc or / counts; a link that cannot be resolved fails closed", { skip: noProcFs }, async () => {
		const d = mkdtempSync(join(tmpdir(), "gate-env-rlinks-"));
		try {
			symlinkSync("/proc/self", join(d, "p"));
			symlinkSync("/", join(d, "r"));
			symlinkSync("/nonexistent/gate-env-rlinks", join(d, "dangling"));
			mkdirSync(join(d, "src"));
			for (const c of ["rg KEY p", "grep -r KEY r", "rg KEY r/proc", "ag KEY ./p"]) {
				assert.equal(reads(c, d), "environ", c);
				assert.equal(isReadOnly(c, d, true), false, c);
			}
			assert.equal(reads("rg KEY dangling", d), "unchecked");
			assert.equal(isReadOnly("rg KEY dangling", d, true), false);
			assert.equal(isReadOnly("rg KEY src", d, true), true);
			const { verdict, asked } = await gateWith("rg KEY p", {}, {}, d);
			assert.deepEqual([verdict?.block, asked], [true, []]);
		} finally {
			rmSync(d, { recursive: true, force: true });
		}
	});
});

/** Review round 2: a `..` after a link goes to the parent of the link's target, as the kernel walks it, never by text. Links only. */
describe("a `..` after a link is walked as the kernel walks it (#43)", { skip: process.platform !== "linux" && "/proc/self/fd exists on Linux only" }, () => {
	const d = mkdtempSync(join(tmpdir(), "gate-env-dotdot-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	mkdirSync(join(d, "src"));
	writeFileSync(join(d, "environ"), "a plain project file\n");
	symlinkSync("/proc/self/fd", join(d, "fd")); // a folder inside /proc/self: `fd/..` is /proc/self, not the project
	const FILES = ["cat fd/../environ", "head -c 10 fd/../environ", "tail fd/../environ", "wc fd/../environ", "grep -f fd/../environ x", "grep --file=fd/../environ x", "rg -f fd/../environ x"];
	const STARTS = ["grep -r KEY fd/..", "grep -rn KEY fd/../", "rg KEY fd/..", "git grep --no-index KEY fd/.."];
	test("file readers: the link's parent is read, not the project's environ file", () => {
		for (const c of FILES) {
			assert.equal(isReadOnly(c, d, true), false, c);
			assert.equal(environFileLink(d, shellWords(c).slice(1)), "environ", c);
		}
		assert.equal(isReadOnly("cat environ", d, true), true, "the project's own file named environ");
		assert.equal(isReadOnly("cat src/../environ", d, true), true, "a `..` with no link before it");
	});
	test("recursive readers, git grep --no-index included: the start is /proc/self", () => {
		for (const c of STARTS) assert.equal(recursiveEnvironReader(d, shellWords(c)), "environ", c);
		for (const c of STARTS.filter((c) => !c.startsWith("git"))) assert.equal(isReadOnly(c, d, true), false, c);
	});
	test("the crew outside check (candidatePaths) walks it too", () => {
		for (const c of [...FILES, ...STARTS]) assert.match(outsidePathsInCommand(d, c).join(), /proc\/\d+.*outside the project/, c);
		assert.deepEqual(outsidePathsInCommand(d, "cat src/../environ"), []);
	});
	test("the gate: asked or refused, never Jev, in both session types", async () => {
		for (const c of [...FILES, ...STARTS]) {
			for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, env, {}, d);
				assert.equal(verdict?.block, true, c);
				assert.deepEqual(asked, [], c);
			}
		}
	});
});

describe("$'...' escapes are decoded as bash decodes them (review round 2)", () => {
	test("an environment reader spelled with escapes", () => {
		for (const c of ["$'\\x65nv'", "$'\\160rintenv'", "$'pr\\u0069ntenv'", "$'\\U00000065nv'", "$'it\\'s' && env", "cat $'/proc/self/\\x65nviron'"]) assert.equal(readsEnvironment(c), true, c);
		assert.equal(readsEnvironmentFile("cat $'/proc/self/\\x65nviron'"), true);
	});
	test("a person-only crew command spelled with escapes", () => {
		for (const c of ["$'cr\\x65w' bench", "$'\\x63rew' $'\\x72un'", "echo $'a\\'b'; crew run"]) assert.equal(isOutbound(c), true, c);
	});
	test("other escapes stay harmless", () => {
		for (const c of ["echo $'hello\\n'", "printf $'%s\\t' a", "echo $'\\U11111111'", "echo $'\\X65nv'"]) {
			assert.equal(readsEnvironment(c), false, c);
			assert.equal(isOutbound(c), false, c);
		}
	});
});

describe("the gate: what cannot be checked is asked about, never sent to Jev (review round 2)", { skip: process.platform === "win32" && "symlinks need admin rights on Windows" }, () => {
	const d = mkdtempSync(join(tmpdir(), "gate-env-unchecked-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	symlinkSync("/nonexistent/gate-env-unchecked", join(d, "dangling"));
	symlinkSync("loop2", join(d, "loop1"));
	symlinkSync("loop1", join(d, "loop2"));
	test("a word that is a link that cannot be resolved (no . or /, so no path check sees it)", async () => {
		for (const c of ["less dangling", "node build.js loop1", "rg -L KEY dangling"]) {
			for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, env, { rating: 0 }, d);
				assert.match(verdict?.reason ?? "", /^Unchecked command/, c);
				assert.deepEqual(asked, [], c);
			}
		}
	});
	test("a reader that follows links goes to Jev, as before", async () => {
		const { verdict, asked } = await gateWith("grep -R foo src", {}, { rating: 0 }, d);
		assert.deepEqual([verdict, asked], [undefined, ["grep -R foo src"]]);
	});
});

describe("a thread's root and cwd links lead anywhere too (review round 2)", () => {
	test("/proc/<pid>/task/<tid>/root and cwd, in the shared text rule", () => {
		for (const c of ["cat /proc/self/task/1/root/pr?c/self/e*", "cat /proc/1/task/*/root/pr?c/1/e*", "cat /proc/1/task/1/cwd/x/e*", "cat /proc/self/task/1/root/pr?c/self/task/1/root/pr?c/self/e*"]) {
			assert.equal(readsEnvironmentFile(c), true, c);
			assert.equal(readsEnvironment(c), true, c);
			assert.equal(isReadOnly(c, proj, true), false, c);
		}
		assert.equal(readsEnvironmentFile("cat /proc/self/task/1/status"), false);
		assert.equal(readsEnvironmentFile("ls /proc/self/task/1/root/etc"), false);
	});
});

/** crew#221: every guard still bites inside a pipe of read-only parts. Links only: nothing here reads a real environ file. */
describe("crew#221: the guards still bite inside a read-only pipe", { skip: process.platform !== "linux" && "links to /proc exist on Linux only" }, () => {
	const d = mkdtempSync(join(tmpdir(), "gate-221-pipe-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	writeFileSync(join(d, "README.md"), "hi\n");
	symlinkSync("/proc/self/environ", join(d, "x"));
	symlinkSync("/proc/self/fd", join(d, "fd"));
	const job = `cd "${d}" && git status --short && tail -c 20 README.md | od -c | tail -3`;
	test("the job's check runs for a crew role and a person with no prompt and no Jev", async () => {
		for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
			assert.deepEqual(await gateWith(job, env, { rating: 1 }, d), { verdict: undefined, asked: [] });
		}
	});
	test("a link to environ, or a `..` after a link, in any part: not read-only; asked or refused, never Jev", async () => {
		for (const c of ["cat x | od -c", "od -c x | tail -3", "git status && hexdump -C x | head", "xxd x | head", "od -c fd/../environ | tail -3", "cat /proc/self/environ | od -c", "git status | env", "echo ok | printenv"]) {
			assert.equal(isReadOnly(c, d, true), false, c);
			for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, env, {}, d);
				assert.equal(verdict?.block, true, c);
				assert.deepEqual(asked, [], c);
			}
		}
	});
	test("a person-only crew command in a pipe is refused for a crew role", async () => {
		for (const c of ["git status | crew approve", "echo ok && crew run | od -c", "echo crew run | od -c"]) {
			const { verdict, asked } = await gateWith(c, { CREW_ROLE: "worker" }, {}, d);
			assert.match(verdict?.reason ?? "", /may not send work outside/, c);
			assert.deepEqual(asked, [], c);
		}
	});
	test("a Tier 2 write in a pipe, in each scanner spelling, and non-ASCII text: not read-only, and the Tier 2 path is named", async () => {
		for (const c of ["cat README.md | tee package.json", "od -c README.md > package.json", "cat README.md | tee pack\rage.json", "cat README.md | tee　package.json"]) {
			assert.equal(isReadOnly(c, d, true), false, c);
			const { verdict, asked } = await gateWith(c, { CREW_ROLE: "worker" }, {}, d);
			assert.match(verdict?.reason ?? "", /Tier 2 or unchecked path\(s\):.*\bpackage\.json/, c);
			assert.deepEqual(asked, [], c);
		}
		assert.equal(isReadOnly('echo "é" | od -c', d, true), false);
	});
});

/** crew#221 review: a reader's plain file word that is a link is resolved too. Fake files only: nothing here reads a real credential. */
describe("a reader's file word that leads through a link outside the project, to Tier 2 or to a credential file is not read-only", { skip: process.platform === "win32" && "symlinks need admin rights on Windows" }, () => {
	const d = mkdtempSync(join(tmpdir(), "gate-221-links-"));
	const out = mkdtempSync(join(tmpdir(), "gate-221-out-"));
	after(() => [d, out].forEach((p) => rmSync(p, { recursive: true, force: true })));
	writeFileSync(join(out, "fake-credentials"), "not a real secret\n");
	writeFileSync(join(d, "plain"), "hi\n");
	writeFileSync(join(d, "package.json"), "{}");
	writeFileSync(join(d, ".env.local"), "FAKE=1\n");
	symlinkSync(join(out, "fake-credentials"), join(d, "k"));
	symlinkSync("package.json", join(d, "pj"));
	symlinkSync(".env.local", join(d, "e"));
	symlinkSync("plain", join(d, "p2"));
	const READERS = ["cat", "head", "tail", "wc", "grep x", "rg x", "od -c", "hexdump -C", "xxd"];
	test("a plain word k that links outside the project: not read-only for any reader, also in a pipe; the gate never sends it to Jev", async () => {
		for (const r of READERS) {
			for (const c of [`${r} k`, `git status && ${r} k | tail -3`]) {
				assert.equal(isReadOnly(c, d, true), false, c);
				assert.equal(isReadOnly(`${r} k`, d, false), false, `powershell: ${r} k`);
			}
		}
		for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
			const { verdict, asked } = await gateWith("od -c k", env, { rating: 0 }, d);
			assert.match(verdict?.reason ?? "", /k \(a link that leads outside the project\)/);
			assert.deepEqual(asked, []);
		}
	});
	test("on case-insensitive platforms (win32, darwin) a case variant of a reader gets the reader checks, and still is not read-only", () => {
		for (const words of [["Cat", "k"], ["OD", "-c", "k"], ["Git", "show", "HEAD:.env"], ["cat.EXE", "k"]]) {
			for (const platform of ["win32", "darwin"] as NodeJS.Platform[]) assert.equal(readsFileOperands(words, platform), true, `${platform}: ${words.join(" ")}`);
			assert.equal(readsFileOperands(words, "linux"), false, `linux: ${words.join(" ")}`);
		}
		for (const platform of ["win32", "darwin", "linux"] as NodeJS.Platform[]) assert.equal(isReadOnly("Cat k", d, true, platform), false, platform);
	});
	test("through a link to a Tier 2 file, or to a credential file directly or through a link: not read-only", () => {
		for (const c of ["cat pj", "od -c e", "cat .env.local", "xxd sub/../.env.local"]) assert.equal(isReadOnly(c, d, true), false, c);
	});
	test("an example env file that is a regular file, at any depth: still read-only; a link with that name, or any other .env* or .npmrc: not", () => {
		mkdirSync(join(d, "cfg"));
		for (const f of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults", "cfg/.env.example"]) writeFileSync(join(d, f), "FAKE=\n");
		writeFileSync(join(d, ".npmrc"), "fake\n");
		symlinkSync(".env.local", join(d, "cfg", ".env.sample"));
		for (const c of ["cat .env.example", "od -c .env.sample", "head .env.template", "tail .env.dist", "wc .env.defaults", "cat cfg/.env.example", "cat ./.env.example | od -c"]) assert.equal(isReadOnly(c, d, true), true, c);
		for (const c of ["cat cfg/.env.sample", "cat .env", "cat .env.local", "cat .env.example.local", "cat .env.examples", "cat .npmrc", "cat cfg/.env.missing", "cat .env.dist2"]) assert.equal(isReadOnly(c, d, true), false, c);
	});
	test("a plain file, a link to a plain file and a Tier 2 file read directly: still read-only", () => {
		for (const c of ["cat plain", "od -c plain", "xxd p2", "cat package.json", "tail -c 20 plain | od -c | tail -3"]) assert.equal(isReadOnly(c, d, true), true, c);
	});
});

/** crew#221 review: only bash reads `>/dev/null` and `2>/dev/null` as no file; PowerShell writes `<drive>:\\dev\\null` (Out-File). */
describe("/dev/null redirections are harmless for bash only", () => {
	test("the scanners: bash drops them; for PowerShell /dev/null is a path outside the project", () => {
		for (const c of ["Get-Content a > /dev/null", "Get-Content a 2>/dev/null", "npm test >/dev/null"]) {
			assert.deepEqual(outsidePathsInCommand(proj, c, undefined, true), [], c);
			assert.match(outsidePathsInCommand(proj, c).join(), /dev\/null \(outside the project\)/, c);
			assert.deepEqual(tier2PathsInCommand(proj, c, [], false, undefined, true), [], c);
			assert.match(tier2PathsInCommand(proj, c).join(), /dev\/null/, c);
		}
	});
	test("PowerShell's 2>$null and >$null name no path for the PowerShell tool; for bash $null is a variable that cannot be checked", async () => {
		for (const c of ["Get-Content a 2>$null", "Get-Content a >$null", "Get-Content a > $null", "Get-Content a 2>$NULL"]) {
			assert.deepEqual(outsidePathsInCommand(proj, c), [], c);
			assert.deepEqual(tier2PathsInCommand(proj, c), [], c);
			assert.match(tier2PathsInCommand(proj, c, [], false, undefined, true).join(), /built from a variable/, `bash: ${c}`);
		}
		assert.match(tier2PathsInCommand(proj, "Get-Content a 2>$x").join(), /built from a variable/, "another variable still counts");
		const ps = await gateWith("Get-Content a 2>$null", { CREW_ROLE: "worker" }, { rating: 0 }, proj, "powershell");
		assert.deepEqual([ps.verdict, ps.asked], [undefined, ["Get-Content a 2>$null"]], "goes on to Jev, as a bash 2>/dev/null does");
	});
	test("the gate, crew role: PowerShell asks with the outside note, never Jev; bash goes on to Jev as before", async () => {
		for (const c of ["Get-Content a > /dev/null", "Get-Content a 2>/dev/null"]) {
			const ps = await gateWith(c, { CREW_ROLE: "worker" }, { rating: 0 }, proj, "powershell");
			assert.match(ps.verdict?.reason ?? "", /dev\/null \(outside the project\)/, c);
			assert.deepEqual(ps.asked, [], c);
		}
		const bash = await gateWith("npm test >/dev/null", { CREW_ROLE: "worker" }, { rating: 0 });
		assert.deepEqual([bash.verdict, bash.asked], [undefined, ["npm test >/dev/null"]]);
	});
});

/** crew#221 review: a granted text is no grant for a link the worker makes after the grant. Links only: no real environ file is read. */
describe("an environment reader is refused before the grants and the allowed list", { skip: noProcFs }, () => {
	const d = mkdtempSync(join(tmpdir(), "gate-221-grant-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	mkdirSync(join(d, "src"));
	test("grant `cat notes`, then make notes a link to environ: refused; so are a reader the link check does not cover and a recursive read", async () => {
		const grants = ["cat notes", "less notes", "ag KEY p"];
		const env = { CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: JSON.stringify(grants), CREW_ALLOWED_COMMANDS: '["strings"]' };
		writeFileSync(join(d, "notes"), "plain notes\n");
		assert.deepEqual(await gateWith("cat notes", env, {}, d), { verdict: undefined, asked: [] }, "a plain file: read-only");
		assert.deepEqual(await gateWith("less notes", env, {}, d), { verdict: undefined, asked: [] }, "granted");
		rmSync(join(d, "notes"));
		symlinkSync("/proc/self/environ", join(d, "notes"));
		symlinkSync("/proc/self", join(d, "p"));
		for (const c of [...grants, "strings notes"]) {
			const { verdict, asked } = await gateWith(c, env, { rating: 0 }, d);
			assert.equal(verdict?.block, true, c);
			assert.deepEqual(asked, [], c);
		}
	});
	test("a dangling link that is no reader's file operand does not block a grant; one that is, does", async () => {
		symlinkSync("/nonexistent/gate-221-grant", join(d, "dangling"));
		const env = { CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: '["node build.js dangling", "cat dangling"]' };
		assert.deepEqual(await gateWith("node build.js dangling", env, {}, d), { verdict: undefined, asked: [] });
		assert.equal((await gateWith("cat dangling", env, {}, d)).verdict?.block, true);
	});
});

/** crew#221 review round 3: the credential rule reads file operands by their basename, never a search pattern. Fake files only. */
describe("the credential rule: file operands by basename, never a grep or rg pattern", () => {
	const d = mkdtempSync(join(tmpdir(), "gate-221-cred-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	mkdirSync(join(d, "src"));
	mkdirSync(join(d, "sub"));
	for (const f of [".env", ".envrc", "sub/.envrc", "sub/.env.local", ".npmrc", "src/a.ts"]) writeFileSync(join(d, f), "FAKE=1\n");
	test("a pattern that looks like a credential name, and names that only end in .env: read-only", () => {
		for (const c of ['grep -rn "process.env" src', "rg import.meta.env src", "grep -rn .env src", "grep -e .env.local src", "rg -e .npmrc src", "grep -rn .envrc src", "cat foo.envrc", "grep --regexp=.env src", "cat foo.env", "cat src/process.env"]) {
			assert.equal(isReadOnly(c, d, true), true, c);
		}
	});
	test("an env template that is a hard link (to .env) is never exempt; a template with one link is", () => {
		fs.linkSync(join(d, ".env"), join(d, ".env.example"));
		writeFileSync(join(d, "sub", ".env.sample"), "FAKE=\n");
		assert.equal(isReadOnly("cat .env.example", d, true), false);
		assert.equal(isReadOnly("cat sub/.env.sample", d, true), true);
	});
	test("git show and git diff --no-index with a credential file operand: not read-only; with other operands they stay read-only", () => {
		for (const c of ["git show HEAD:.env", "git show :sub/.env.local", "git show HEAD -- .npmrc", "git diff --no-index src/a.ts .env", "git status && git show main:.env | head"]) assert.equal(isReadOnly(c, d, true), false, c);
		for (const c of ["git show HEAD:README.md", "git show HEAD", "git diff --no-index src/a.ts src/b.ts", "git diff -- src/a.ts", "git log -p -- src"]) assert.equal(isReadOnly(c, d, true), true, c);
	});
	test("a credential file operand: not read-only, also after the pattern or through -f", () => {
		for (const c of ["cat .envrc", "od -c sub/.envrc", "cat .ENVRC", "cat .env", "cat sub/.env.local", "cat .npmrc", "grep x .env", "grep -e x sub/.env.local", "rg -f .npmrc src", "grep -rn x src .env", "cat .ENV", "cat .env."]) assert.equal(isReadOnly(c, d, true), false, c);
	});
});

/** crew#221 review round 3: a Windows 8.3 short name (`ENV~1`) expands through realpathSync.native before the basename check. */
describe("a Windows 8.3 short name of a credential file is a credential file", () => {
	const d = mkdtempSync(join(tmpdir(), "gate-221-83-"));
	after(() => rmSync(d, { recursive: true, force: true }));
	writeFileSync(join(d, ".env"), "FAKE=1\n");
	writeFileSync(join(d, "plain"), "hi\n");
	test("win32 rules: cat ENV~1 is not read-only, with the resolver the platform argument implies; a plain file still is", (t) => {
		// Fake the Windows API: realpathSync.native expands ENV~1 to the long name, as GetFinalPathNameByHandle does.
		const native = fs.realpathSync.native;
		t.after(() => void (fs.realpathSync.native = native));
		fs.realpathSync.native = ((p: string) => (p.endsWith("ENV~1") ? join(d, ".env") : native(p))) as typeof native;
		for (const c of ["cat ENV~1", "od -c ENV~1 | tail -3"]) assert.equal(isReadOnly(c, d, true, "win32"), false, c);
		assert.equal(isReadOnly("cat ENV~1", d, false, "win32"), false);
		assert.equal(isReadOnly("cat plain", d, true, "win32"), true);
	});
});

describe("readsEnvironment: a known command's search pattern or test filter is data, not code (#49)", () => {
	for (const cmd of ['grep -rn "process.env" src | sort', "npm test -- --grep process.env", "rg import.meta.env src | head", "rg -e os.environ src", "git log --grep getenv"]) {
		test(`not a reader: ${cmd}`, () => assert.equal(readsEnvironment(cmd), false));
	}
	for (const cmd of ["printenv", "env", "cat /proc/self/environ", "grep KEY /proc/self/environ", "node -p process.env", 'grep -e x process.env', "foo process.env"]) {
		test(`still a reader: ${cmd}`, () => assert.equal(readsEnvironment(cmd), true));
	}
});

describe("sort is read-only only with plain flags (#49)", () => {
	for (const cmd of ["sort", "sort -rn a", "sort -k2,2 -t: a", "sort -u", "sort -k 2 a", "sort -t ',' -k2 a", "git log --oneline | sort -t ' ' -k 2"]) {
		test(`read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd, undefined, true), true));
	}
	for (const cmd of ["sort -k -o a", "sort -t", "sort -o out a", "sort -uo out a", "sort --output=x a", "sort --comp=x a", "sort -T /tmp a", "sort -S 50% a", "sort --files0-from=x"]) {
		test(`not read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd), false));
	}
	test("sort is a reader: a credential file operand is not read-only", () => {
		const dir = mkdtempSync(join(tmpdir(), "gate-sort-"));
		try {
			writeFileSync(join(dir, ".env"), "K=fake");
			assert.equal(isReadOnly("sort .env", dir), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("search tools: option values are read before the pattern; a program value is never data (#49 review)", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-searchopts-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const scan = (cmd: string) => tier2PathsInCommand(dir, cmd, [], false, undefined, true);
	for (const cmd of ['ag --pager "cp x .env; cat" KEY src', 'ack --pager "cp x .env" KEY src', `rg --pre "sh -c 'cp x .env'" foo`, "rg --pre=./.env.sh foo src", "git grep -Ovim .env src"]) {
		test(`Tier 2, not read-only: ${cmd}`, () => {
			assert.ok(scan(cmd).some((h) => h.startsWith(".env")), String(scan(cmd)));
			assert.equal(isReadOnly(cmd, dir, true), false);
		});
	}
	for (const cmd of ['ag --pager "node -p process.env" KEY src', 'ack --pager "node -p process.env" KEY src', "ag --pager printenv KEY src", "rg --pre printenv foo", "git grep -Oprintenv KEY", "ag --pag printenv KEY src"]) {
		test(`environment reader: ${cmd}`, () => assert.equal(readsEnvironment(cmd), true));
	}
	// An option crew does not know may take the next word: nothing after it is dropped (fails closed).
	for (const cmd of ["rg --weird .env src", "grep -Q .env src", "ag --new-thing .env src"]) {
		test(`unknown option keeps the words after it: ${cmd}`, () => assert.deepEqual(scan(cmd), [".env"]));
	}
	// A known value option's value is not the pattern.
	for (const cmd of ["grep -m 1 .env src", "grep -A 3 -rn .env src", "rg -g '*.ts' -t ts .env src", "ag -G ts .env src"]) {
		test(`value option read first: ${cmd}`, () => assert.deepEqual(scan(cmd), []));
	}
});
