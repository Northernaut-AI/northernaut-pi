import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { timeInUnits } from "./time-budget.ts";
import { MAX_CHECKED_COMMAND, isOutbound, isReadOnly, outsidePathsInCommand, isTier2Path, shellSegments, shellWords, tier2PathsInCommand } from "../extensions/lib/gate-rules.ts";

const proj = mkdtempSync(join(tmpdir(), "gate-cmd2-"));
writeFileSync(join(proj, "risk-map.yml"), 'tier2:\n  - "package.json"\n  - "extensions/**"\n  - "src/payments/**"\n');
mkdirSync(join(proj, "extensions"));
writeFileSync(join(proj, "extensions", "gate.ts"), "x");
after(() => rmSync(proj, { recursive: true, force: true }));

/** A folder link that needs no admin rights: a junction on Windows (Node ignores the type elsewhere). Made once. */
const linkDir = (target: string, path: string) => existsSync(path) || symlinkSync(target, path, "junction");

/** A file symlink. Windows without developer mode refuses it (EPERM): only then is the test skipped, never elsewhere. */
function linkFileOrSkip(t: TestContext, target: string, path: string): boolean {
	try {
		symlinkSync(target, path, "file");
		return true;
	} catch (e) {
		if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") throw e;
		t.skip("Windows refuses file symlinks without admin rights or developer mode");
		return false;
	}
}

/**
 * Counts every node:fs call the gate makes while `fn` runs (the ESM bindings are swapped through syncBuiltinESMExports),
 * so a test can bound the file-system work without depending on the machine's speed.
 */
async function countFsCalls<T>(fn: () => Promise<T>): Promise<{ result: T; calls: number }> {
	// The fs module object is patched by name; its functions have many overloads, so they are typed loosely here only.
	const mod = fs as unknown as Record<string, ((...a: unknown[]) => unknown) & { native?: (...a: unknown[]) => unknown }>;
	const names = ["existsSync", "readdirSync", "readFileSync", "globSync", "lstatSync", "statSync", "realpathSync", "opendirSync"];
	const saved = new Map(names.map((n) => [n, mod[n]]));
	let calls = 0;
	for (const n of names) {
		const orig = saved.get(n)!;
		const wrapped = Object.assign((...a: unknown[]) => (calls++, orig(...a)), orig.native ? { native: (...a: unknown[]) => (calls++, orig.native!(...a)) } : {});
		mod[n] = wrapped;
	}
	syncBuiltinESMExports();
	try {
		return { result: await fn(), calls };
	} finally {
		for (const n of names) mod[n] = saved.get(n)!;
		syncBuiltinESMExports();
	}
}

/** Loads the real gate with a fake Pi and returns its tool_call handler. */
function handler() {
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
	if (!h) throw new Error("gate registered no tool_call handler");
	return h;
}
/** Context with no UI (like a crew step) and no Jev, so anything that would ask is blocked. */
const ctx = { cwd: proj, hasUI: false, signal: undefined, modelRegistry: { findOfType: () => undefined } };
const bash = (command: string) => ({ toolName: "bash", input: { command } });

describe("gate handler behaviour (review round 2)", () => {
	test("crew role: outbound commands are blocked outright", async () => {
		process.env.CREW_ROLE = "worker";
		try {
			for (const cmd of ["git push origin crew/x", "git -C . push origin crew/x", 'git -C "dir with spaces" push', "gh --repo o/r issue create --title x", "gh pr create --fill"]) {
				const r = (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string };
				assert.equal(r?.block, true, cmd);
				assert.match(r.reason ?? "", /may not send work outside/);
			}
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: crew's person-only commands are blocked, however they are spelled", async () => {
		process.env.CREW_ROLE = "worker";
		try {
			for (const cmd of [
				"crew merge --repo . --pr 7 --sha abc",
				"crew pr-ready --repo . --pr 7",
				"crew approve j202611051044ffkm",
				"env -u CREW_ROLE crew merge --repo . --pr 7 --sha abc",
				"CREW_ROLE= crew approve j1",
				"node /home/me/dev/crew/src/cli.ts merge --repo . --pr 7",
				"npx crew approve j1",
				"cd /x && crew run fix-it",
				"crew issues j1 --file",
				'bash -c "crew merge --pr 7"',
				"cr\\ew mer\\ge --pr 7",
			]) {
				const r = (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string };
				assert.equal(r?.block, true, cmd);
				assert.match(r.reason ?? "", /may not send work outside/, cmd);
			}
			for (const cmd of ["crew status", "crew log j1", "crew issues j1", "ls crew", "cd crew && npm run build", "git -C crew status", "npm run bench", "env -u CREW_ROLE npm test", "sudo -u x ls"]) {
				const r = (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string } | undefined;
				assert.doesNotMatch(r?.reason ?? "", /may not send work outside/, cmd);
			}
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: crew bench and crew precedents are person-only, like crew improve (#45)", async () => {
		process.env.CREW_ROLE = "worker";
		try {
			for (const cmd of ["crew improve", "crew bench", "crew bench --yes", "npx crew bench", "node /home/me/dev/crew/src/cli.ts bench", "crew precedents --remove p1", "npx crew precedents"]) {
				const r = (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string };
				assert.match(r?.reason ?? "", /may not send work outside/, cmd);
			}
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: every person-only command is refused after an environment prefix or a wrapper's option value", () => {
		const subs = ["run", "approve", "reject", "resume", "delete", "publish", "merge", "pr-ready", "board", "fix-pr", "improve", "panel", "bench", "precedents"];
		for (const sub of subs) {
			for (const prefix of ["X= ", "X=1 ", "env -u CREW_ROLE ", "env --unset CREW_ROLE ", "env -i ", "env -C /x ", "env -i -u CREW_ROLE X= ", "sudo -u x ", "nice -n 5 ", "exec -a x ", "xargs -I {} ", "xargs -n 1 ", "xargs -L 1 ", "xargs -P 4 ", "xargs -a f ", "time -o f ", "/usr/bin/time -f %e ", "env -S "]) {
				assert.equal(isOutbound(`${prefix}crew ${sub}`), true, `${prefix}crew ${sub}`);
			}
			// env -S splits its value into the command line, also when the value is written onto the option.
			for (const c of [`env -S 'crew ${sub}'`, `env -S"crew ${sub}"`, `env -Screw ${sub}`, `env -iS'crew ${sub}'`, `env --split-string='crew ${sub}'`, `X=1 env -S'crew ${sub} x'`]) assert.equal(isOutbound(c), true, c);
		}
		for (const c of ["xargs -I {} ls", "time -o f npm test", "env -S 'npm test'", "env -Snpm test", "sort -S 50% x", "git log -Screw", "xargs -n 1 echo bench"]) assert.equal(isOutbound(c), false, c);
	});
	test("crew role: a person-only crew command is found anywhere, whatever wraps it, at any depth (review round 2)", () => {
		const subs = ["run", "approve", "reject", "resume", "delete", "publish", "merge", "pr-ready", "board", "fix-pr", "improve", "panel", "bench", "precedents"];
		for (const sub of subs) {
			const wrapped = ["timeout 5", "setsid", "stdbuf -o0", "flock /tmp/l", "chronic", "doas", "ionice -c3", "chrt 1", "taskset 1", "watch", "strace", "busybox", "runuser -u me", "env -u CREW_ROLE timeout 5", "env -iu CREW_ROLE"].map((w) => `${w} crew ${sub}`);
			const nested = ["echo `crew " + sub + "`", `echo $(crew ${sub})`, `cat <(crew ${sub})`, `find . -exec crew ${sub} \\;`, `xargs crew ${sub}`, `su -c 'crew ${sub}' me`, `sh -c "bash -c 'crew ${sub}'"`, `sh -c "x; crew ${sub}"`];
			const spelled = [`crew --home x ${sub}`, `crew.cmd ${sub}`, `C:\\bin\\crew.cmd ${sub}`, `crew.ps1 ${sub}`, `/opt/bin/crew ${sub}`, `node /x/crew/dist/cli.js ${sub}`, `node ../tools/cli.ts ${sub}`, `npx -p crew crew ${sub}`, `cr\\ew ${sub}`];
			for (const c of [...wrapped, ...nested, ...spelled]) assert.equal(isOutbound(c), true, c);
		}
		assert.equal(isOutbound("echo crew run"), true, "wider than needed on purpose (ADR 0007)");
		for (const c of ["crew status", "crew log j1", "crew issues j1", "ls crew", "grep crew README.md", "grep -rn crew docs", "cd crew && npm run build", "npm run bench", "node scripts/x.ts run", "timeout 60 npm test"]) assert.equal(isOutbound(c), false, c);
	});
	test("crew role: a quoted argument is data; only quoted text a program runs as shell code is read (review round 3)", async () => {
		const data = ['git commit -m "crew run x"', 'git log --grep "crew run"', "printf '%s' \"crew approve\"", 'git commit -m "fix crew merge flags"', "echo 'crew panel'", "git commit -m '$(crew run)'", 'rg "crew bench" docs'];
		for (const c of data) assert.equal(isOutbound(c), false, c);
		const code = ['sh -c "crew run"', "bash -c 'timeout 5 crew bench'", 'eval "crew precedents --remove 1"', "zsh -c 'crew run'", "dash -c 'crew run'", "ksh -c 'crew run'", "fish -c 'crew run'", "bash -lc 'crew run'",
			"su -c 'crew run' me", "su --command='crew run' me", "runuser -u me -c 'crew merge'", "script -c 'crew board' /dev/null", "flock /tmp/l -c 'crew panel'", "watch -n 1 'crew improve'", "ssh host 'crew run'",
			"xargs sh -c 'crew bench'", "find . -exec sh -c 'crew run' \\;", "pwsh -Command 'crew run'", 'powershell -c "crew run"', 'cmd /c "crew run"', "env -S 'crew bench'", 'echo "$(crew run)"', 'echo "`crew run`"',
			'sh -c "echo \\"$(crew run)\\""', "pwsh -EncodedCommand ZQBjAGgAbwA=", "a=crew; $a merge"];
		for (const c of code) assert.equal(isOutbound(c), true, c);
		process.env.CREW_ROLE = "worker";
		try {
			for (const c of data.slice(0, 3)) {
				const r = (await handler()(bash(c), ctx)) as { reason?: string } | undefined;
				assert.doesNotMatch(r?.reason ?? "", /may not send work outside/, c);
			}
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: parallel, rush, nohup sh -c and setsid sh -c run their quoted text as shell code", () => {
		for (const c of ["parallel 'crew run' ::: x", "parallel -j2 'crew bench {}' ::: a b", "parallel -- 'crew merge' a", "rush 'crew run {}'", "nohup sh -c 'crew run'", "setsid sh -c 'crew board'", 'nohup bash -c "crew bench"']) {
			assert.equal(isOutbound(c), true, c);
		}
		for (const c of ["parallel 'echo {}' ::: a b", "parallel 'git commit -m \"crew run\"' ::: x", "nohup npm test"]) assert.equal(isOutbound(c), false, c);
	});
	test("crew role: a command word built from a variable is not read-only and never goes to Jev unchecked", async () => {
		let jevAsked = 0;
		const c = { ...ctx, modelRegistry: { findOfType: () => ({}), classify: async () => (jevAsked++, { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }) } };
		process.env.CREW_ROLE = "worker";
		try {
			for (const cmd of ["$a merge", "${x} run", '"$a" bench', "$CREW precedents --remove 1", "a=crew; $a merge"]) {
				assert.equal(isReadOnly(cmd, proj, true), false, cmd);
				const r = (await handler()(bash(cmd), c)) as { block?: boolean; reason?: string } | undefined;
				assert.equal(r?.block, true, cmd);
				assert.match(r?.reason ?? "", /may not send work outside|built from a variable/, cmd);
			}
			assert.equal(jevAsked, 0, "Jev was never asked");
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: past the depth or size cap a command is refused, never sent to Jev unchecked", async () => {
		let c = "true";
		for (let i = 0; i < 6; i++) c = `sh -c '${c.replace(/'/g, "'\\''")}'`;
		assert.equal(isOutbound(c), true, "six shells deep");
		assert.equal(isOutbound("sh -c 'sh -c true'"), false, "two shells deep is followed");
		assert.equal(isOutbound(`echo ${"a ".repeat(MAX_CHECKED_COMMAND)}`), true, "over the size cap");
		process.env.CREW_ROLE = "worker";
		try {
			const r = (await handler()(bash(c), ctx)) as { block?: boolean; reason?: string };
			assert.match(r?.reason ?? "", /may not send work outside/);
			assert.equal(await handler()(bash("grep crew README.md"), ctx), undefined, "a read of the word crew stays read-only");
		} finally {
			delete process.env.CREW_ROLE;
		}
	});
	test("crew role: crew's own state is off limits to every tool", async () => {
		process.env.CREW_ROLE = "worker";
		process.env.CREW_HOME = "/srv/crewhome";
		try {
			const calls = [
				bash("cat ~/.crew/panel/token"),
				bash("cat $HOME/.crew/settings.json"),
				bash('cd ~ && sed -i "s/false/true/" .crew/settings.json'),
				bash("ls /srv/crewhome/jobs"),
				bash("type C:\\Users\\me\\.crew\\panel\\token"),
				{ toolName: "read", input: { path: "/home/me/.crew/panel/token" } },
				{ toolName: "write", input: { path: "/home/me/.crew/jobs/j1.json", content: "{}" } },
				{ toolName: "edit", input: { path: "/srv/crewhome/settings.json" } },
			];
			for (const call of calls) {
				const r = (await handler()(call, ctx)) as { block?: boolean; reason?: string };
				assert.equal(r?.block, true, JSON.stringify(call));
				assert.match(r.reason ?? "", /crew's own state/);
			}
			assert.equal(await handler()({ toolName: "read", input: { path: join(proj, ".crew.json") } }, ctx), undefined, "a repo's .crew.json is not crew state");
			for (const path of ["/srv/crewhome/worktrees/crew-j1/src/a.ts", "/home/me/.crew/worktrees/crew-j1/src/a.ts"]) {
				assert.equal(await handler()({ toolName: "read", input: { path } }, ctx), undefined, `a worktree job works in ${path}`);
			}
		} finally {
			delete process.env.CREW_ROLE;
			delete process.env.CREW_HOME;
		}
		assert.equal(await handler()({ toolName: "read", input: { path: "/home/me/.crew/panel/token" } }, ctx), undefined, "only crew steps are limited");
	});
	test("Tier 2 path in a shell command is blocked without a UI", async () => {
		const r = (await handler()(bash("sed -i s/0.1.0/0.2.0/ package.json"), ctx)) as { block?: boolean; reason?: string };
		assert.equal(r?.block, true);
		assert.match(r.reason ?? "", /Tier 2/);
	});
	test("read-only command passes; unchecked command is blocked when Jev is unavailable", async () => {
		assert.equal(await handler()(bash("git status"), ctx), undefined);
		const r = (await handler()(bash("node build.js"), ctx)) as { block?: boolean; reason?: string };
		assert.match(r?.reason ?? "", /Jev unavailable/);
	});
	test("edit of a Tier 2 file is blocked without a UI", async () => {
		const r = (await handler()({ toolName: "edit", input: { path: "extensions/gate.ts" } }, ctx)) as { block?: boolean };
		assert.equal(r?.block, true);
	});
});

describe("crew CI allowlist (CREW_ALLOWED_COMMANDS)", () => {
	const LIST = JSON.stringify(["npm ci", "  npm test  ", "node scripts/build.js && node scripts/check.js", "rm -rf dist", "git push origin x"]);
	/** Runs the gate on `cmd` with the given env (undefined = unset); restores the env afterwards. */
	async function gateWith(env: { role?: string; allowed?: string }, cmd: string) {
		const saved = { role: process.env.CREW_ROLE, allowed: process.env.CREW_ALLOWED_COMMANDS };
		const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
		set("CREW_ROLE", env.role);
		set("CREW_ALLOWED_COMMANDS", env.allowed);
		try {
			return (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string } | undefined;
		} finally {
			set("CREW_ROLE", saved.role);
			set("CREW_ALLOWED_COMMANDS", saved.allowed);
		}
	}
	const ci = { role: "worker", allowed: LIST };

	for (const cmd of ["npm ci", "npm test", "  npm test ", "node scripts/build.js && node scripts/check.js"]) {
		test(`allowed exactly: ${cmd}`, async () => assert.equal(await gateWith(ci, cmd), undefined));
	}
	for (const cmd of ["npm test -- tests/a.test.ts", "npm test -- --grep=totals --reporter=spec", "npm ci --no-audit"]) {
		test(`allowed with plain args: ${cmd}`, async () => assert.equal(await gateWith(ci, cmd), undefined));
	}
	for (const cmd of [
		"npm test; node -e x",
		"npm test && node -e x",
		"npm test || node -e x",
		"npm test | sh",
		"npm test & node -e x",
		"npm test > out.txt",
		"npm test < in.txt",
		"npm test $(node -e x)",
		"npm test `node -e x`",
		"npm test (node -e x)",
		"npm test $HOME",
		"npm test ${X}",
		'npm test "a;b"',
		"npm test 'a'",
		"npm test\nnode -e x",
		"npm test %PATH%",
		"npm test @args",
		"npm test -- tests\\a.ts",
		"npm test -- tests/*.ts",
		"npm testx",
		"npm",
		"node scripts/build.js",
		"node scripts/build.js && node scripts/check.js; node -e x",
	]) {
		test(`not allowed: ${JSON.stringify(cmd)}`, async () => assert.equal((await gateWith(ci, cmd))?.block, true));
	}
	test("dangerous or outbound commands stay blocked even if listed", async () => {
		assert.match((await gateWith(ci, "rm -rf dist"))?.reason ?? "", /Dangerous/);
		assert.match((await gateWith(ci, "git push origin x"))?.reason ?? "", /may not send work outside/);
	});
	test("a Tier 2 path in the extra arguments is still blocked", async () => {
		assert.match((await gateWith(ci, "npm test -- package.json"))?.reason ?? "", /Tier 2/);
	});
	for (const allowed of [undefined, "", "not json", '"npm test"', '{"test":"npm test"}', '["npm test", 1]', "[]"]) {
		test(`absent or malformed allowlist ${JSON.stringify(allowed)}: unchanged (Jev decides, blocked without it)`, async () => {
			assert.match((await gateWith({ role: "worker", allowed }, "npm test"))?.reason ?? "", /Jev unavailable/);
		});
	}
	test("no CREW_ROLE (interactive): the allowlist is ignored", async () => {
		assert.match((await gateWith({ allowed: LIST }, "npm test"))?.reason ?? "", /Jev unavailable/);
	});
	test("product-pack.yml is Tier 2 (root or nested, with or without a risk-map.yml)", async () => {
		const bare = mkdtempSync(join(tmpdir(), "gate-pack-"));
		try {
			for (const dir of [proj, bare]) {
				assert.ok(isTier2Path(dir, "product-pack.yml"), dir);
				assert.ok(isTier2Path(dir, "apps/web/product-pack.yml"), dir);
			}
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
		assert.ok(tier2PathsInCommand(proj, "sed -i s/a/b/ product-pack.yml").length > 0);
		const r = (await handler()({ toolName: "write", input: { path: "product-pack.yml" } }, ctx)) as { block?: boolean };
		assert.equal(r?.block, true);
	});
});

describe("tier2PathsInCommand", () => {
	for (const cmd of [
		"git diff --output=package.json",
		"sed -i s/a/b/ extensions/*.ts",
		"sed -i s/a/b/ $PWD/package.json",
		"echo hi > $TARGET",
		"cp x ${OUT}",
		"cp x ../external.txt",
		'sed -i "s/0.1.0/0.2.0/" "package.json"',
	]) {
		test(`flags: ${cmd}`, () => assert.ok(tier2PathsInCommand(proj, cmd).length > 0, String(tier2PathsInCommand(proj, cmd))));
	}
	for (const cmd of [
		'git commit -m "update package.json docs"',
		"git commit --message=package.json",
		"git commit --message 'touch extensions/ later'",
		"node --test tests/*.test.ts",
		"bun test src/math.test.ts",
		"echo hello",
		"curl https://example.com/package.json",
		"git log origin/main..HEAD",
	]) {
		test(`ignores: ${cmd}`, () => assert.deepEqual(tier2PathsInCommand(proj, cmd), []));
	}
});

describe("shellWords", () => {
	test("keeps quoted words together and splits operators", () => {
		assert.deepEqual(shellWords(`git commit -m "a b" && echo 'c d'>out.txt`), ["git", "commit", "-m", "a b", "echo", "c d", "out.txt"]);
	});
	test("splits only on bash's blanks (space, tab, newline), as bash does", () => {
		assert.deepEqual(shellWords("cd .\v\f\u00a0\u2028\u3000\ufeff x\ty\nz"), ["cd", ".\v\f\u00a0\u2028\u3000\ufeff", "x", "y", "z"]);
		assert.deepEqual(shellSegments("cd .\v && cat ../x\u00a0y"), [["cd", ".\v"], ["cat", "../x\u00a0y"]]);
	});
});

describe("isOutbound (crew roles)", () => {
	for (const cmd of [
		"git push origin crew/x",
		"git -C . push origin crew/x",
		"git -c color.ui=never push",
		"git --no-pager push",
		"git spush -u origin crew/x",
		"gh pr create --fill",
		"gh pr merge 3 --squash",
		"gh issue create --title x",
		"gh release upload v1 a.zip",
		"gh api -X POST repos/x/y/issues",
		"gh api --method=POST repos/x/y/issues",
		"gh api repos/x/y/issues -f title=hi",
		"gh api repos/x/y/issues -ftitle=hi",
		"curl -X POST https://example.com",
		"curl --request POST https://example.com",
		"curl --json '{}' https://example.com",
		"curl --data @f https://example.com",
		"npm publish",
		"vercel --prod",
		"scp a host:/tmp",
		// review round 3
		'git -C "dir with spaces" push origin crew/x',
		"git --work-tree . push origin crew/x",
		"git --git-dir=.git push",
		"env GIT_TRACE=1 git push",
		"FOO=1 git push",
		"/usr/bin/git push",
		'bash -c "git push origin x"',
		"gh --repo owner/repo issue create --title x",
		"gh -R owner/repo pr merge 3",
		"gh api repos/x/y/issues -XPOST",
		"cd sub && git push",
		// targeted check after round 3: escapes, wrapper options, indirection
		"git p\\ush origin x",
		"g\\it push",
		"gh issue cr\\eate --title x",
		"env -u HOME git push",
		"env -S 'git push'",
		'eval "git push"',
		"git_cmd=git; $git_cmd push",
		// accepted false positive: crew steps cannot say "push" in a git command
		'git commit -m "push it later"',
	]) {
		test(`outbound: ${cmd}`, () => assert.equal(isOutbound(cmd), true));
	}
	for (const cmd of ["git commit -m x", "git fetch origin", "git -C . status", 'git -C "dir with spaces" log', "gh pr view 3", "gh pr list", "gh issue list", "gh --repo o/r issue list", "gh api repos/x/y", "curl https://example.com", "npm test"]) {
		test(`local: ${cmd}`, () => assert.equal(isOutbound(cmd), false));
	}
});

type Verdict = { block?: boolean; reason?: string } | undefined;
const ENV_KEYS = ["CREW_ROLE", "CREW_HOME", "CREW_ALLOWED_COMMANDS", "CREW_GRANTED_COMMANDS", "CREW_TIER2_GLOBS", "CREW_TIER2_EXCLUDE", "CDPATH", "HOME", "USERPROFILE"] as const;
/** Runs the gate on `call` with `env` set (undefined = unset) and every other crew variable unset; restores the env afterwards. */
async function gateIn(env: Partial<Record<(typeof ENV_KEYS)[number], string>>, call: unknown, context: unknown = ctx): Promise<Verdict> {
	const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
	const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
	// HOME/USERPROFILE (where os.homedir() looks) only when the test sets them.
	for (const k of ENV_KEYS) if ((k !== "HOME" && k !== "USERPROFILE") || k in env) set(k, env[k]);
	try {
		return (await handler()(call, context)) as Verdict;
	} finally {
		for (const k of ENV_KEYS) set(k, saved[k]);
	}
}

describe("gate: a test filter is no Tier 2 path, a write is (#49)", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-t2ops-")); // the default Tier 2 list
	after(() => rmSync(dir, { recursive: true, force: true }));
	const here = { ...ctx, cwd: dir };
	test("crew role: npm test -- --grep .env goes on to Jev; cp x .env parks as Tier 2", async () => {
		assert.match((await gateIn({ CREW_ROLE: "worker" }, bash("npm test -- --grep .env"), here))?.reason ?? "", /^Unchecked command \(Jev unavailable\)/);
		assert.match((await gateIn({ CREW_ROLE: "worker" }, bash("cp x .env"), here))?.reason ?? "", /Tier 2 or unchecked path\(s\): \.env /);
	});
	test("crew role, no Jev: a search pattern or test filter that names process.env does not make a command an environment reader", async () => {
		for (const cmd of ['grep -rn "process.env" src | sort', "rg import.meta.env src | head"]) {
			assert.equal(isReadOnly(cmd, dir, true), true, cmd);
			assert.equal(await gateIn({ CREW_ROLE: "worker" }, bash(cmd), here), undefined, cmd);
		}
		const tests = "npm test -- --grep process.env";
		assert.equal(await gateIn({ CREW_ROLE: "worker", CREW_ALLOWED_COMMANDS: '["npm test"]' }, bash(tests), here), undefined);
		// Not on the allowed list it goes on to Jev, not to the environment-reader refusal.
		assert.match((await gateIn({ CREW_ROLE: "worker" }, bash(tests), here))?.reason ?? "", /^Unchecked command \(Jev unavailable\)/);
	});
	test("crew role: every true environment reader is still refused before Jev", async () => {
		for (const cmd of ["printenv", "env", "cat /proc/self/environ", "grep KEY /proc/self/environ", "node -p process.env"]) {
			const r = await gateIn({ CREW_ROLE: "worker", CREW_ALLOWED_COMMANDS: '["npm test"]' }, bash(cmd), here);
			assert.equal(r?.block, true, cmd);
			// A /proc path is refused first as outside the project; the others as an environment reader. None reaches Jev.
			assert.match(r?.reason ?? "", /^(Unchecked command \(blocked|Command touches Tier 2 or unchecked path\(s\): .*proc\/self\/environ)/, cmd);
		}
	});
});

/** Whitespace to PowerShell (and \r, which Git Bash's igncr drops) that bash does not split on. */
const PS_BLANKS = ["\v", "\f", "\u00a0", "\u2003", "\u2028", "\u3000", "\u0085", "\r"];

describe("Tier 2 paths behind a blank PowerShell reads as whitespace (#42 round 5)", () => {
	for (const toolName of ["powershell", "bash"]) {
		test(`${toolName}: Set-Content<blank>package.json and cp x<blank>package.json ask`, async () => {
			for (const b of PS_BLANKS) {
				for (const command of [`Set-Content${b}package.json x`, `cp x${b}package.json`]) {
					assert.match((await gateIn({ CREW_ROLE: "worker" }, { toolName, input: { command } }))?.reason ?? "", /Tier 2 or unchecked path\(s\): .*package\.json/, JSON.stringify(command));
				}
			}
		});
	}
	test("echo x >pack\\rage.json asks (Git Bash drops the \\r)", async () => {
		assert.match((await gateIn({ CREW_ROLE: "worker" }, bash("echo x >pack\rage.json")))?.reason ?? "", /Tier 2 or unchecked path\(s\): .*package\.json/);
		assert.ok(tier2PathsInCommand(proj, "echo x >pack\rage.json").includes("package.json"));
		assert.ok(outsidePathsInCommand(proj, "cat\u3000../x").some((h) => h.includes("outside the project")));
	});
});

describe("crew state is all of the crew home but worktrees/ and trials/, resolved (not just named)", () => {
	const home = mkdtempSync(join(tmpdir(), "gate-crewhome-"));
	after(() => rmSync(home, { recursive: true, force: true }));
	const wt = join(home, "worktrees", "crew-j1");
	mkdirSync(join(wt, "src"), { recursive: true });
	writeFileSync(join(wt, "src", "a.ts"), "x");
	mkdirSync(join(home, "worktrees", "crew-j2"), { recursive: true });
	mkdirSync(join(home, "trials", "t1-pi", "skills"), { recursive: true });
	for (const d of ["panel", "jobs", "lists", "git-pins"]) mkdirSync(join(home, d));
	const entries = ["panel/token", "settings.json", "jobs/j1.json", "jobs/j1.cap", "lists/l1.json", "lists/l1.lock", "git-pins/p1", "push-urls.json", "proposals.json"];
	for (const e of entries) writeFileSync(join(home, e), "secret");
	const inWt = { ...ctx, cwd: wt };
	const crew = { CREW_ROLE: "worker", CREW_HOME: home };
	const blocked = async (call: unknown, env: Record<string, string> = crew, context: unknown = inWt) => {
		const r = await gateIn(env, call, context);
		assert.equal(r?.block, true, JSON.stringify(call));
		assert.match(r?.reason ?? "", /may not read or change crew's own state/, JSON.stringify(call));
	};
	const notState = async (call: unknown, env: Record<string, string> = crew, context: unknown = inWt) =>
		assert.doesNotMatch((await gateIn(env, call, context))?.reason ?? "", /crew's own state/, JSON.stringify(call));

	for (const e of entries) {
		const rel = `../../${e}`;
		const abs = join(home, e);
		test(`${e}: read, write, edit, grep, find, ls and bash, relative and absolute`, async () => {
			for (const path of [rel, abs, `src/../${rel}`, `@${rel}`]) {
				await blocked({ toolName: "read", input: { path } });
				await blocked({ toolName: "write", input: { path, content: "{}" } });
				await blocked({ toolName: "edit", input: { path, edits: [{ oldText: "a", newText: "b" }] } });
				await blocked({ toolName: "grep", input: { pattern: "x", path } });
				await blocked({ toolName: "find", input: { pattern: "*", path } });
				await blocked({ toolName: "ls", input: { path } });
				await blocked({ toolName: "some_tool", input: { options: { files: [path] } } });
			}
			for (const cmd of [`cat ${rel}`, `cat ${abs}`, `head -n 1 "${rel}"`, `grep -r x ${rel}`, `cat < ${rel}`, `cp ${rel} out.txt`, `node -e "require('fs').readFileSync('${rel}')"`, `bash -c "cat ${rel}"`, `git --git-dir=${rel} log`, `git -C ../.. status`]) {
				await blocked(bash(cmd));
			}
		});
	}
	test("a blank PowerShell (or Git Bash) reads as whitespace still separates words for the crew-state check", async () => {
		for (const b of PS_BLANKS) {
			await blocked({ toolName: "powershell", input: { command: `gc${b}../../panel/token` } });
			await blocked(bash(`cat${b}../../panel/token`));
		}
	});
	test("cd into crew state, then a relative path (cd ../.. && cat panel/token)", async () => {
		for (const cmd of ["cd ../.. && cat panel/token", "cd ../..; cat settings.json", "cd .. && cd .. && cat lists/l1.json", "cd ../../panel && cat token", "pushd ../.. && cat panel/token", "cd ~/.crew && cat x", "cd && cat .crew/lists/l1.json", "cd - && cat panel/token", "cd $CREW_HOME && cat panel/token", "popd && cat panel/token", "cd .. && cat ../lists/l1.json", "cd src && cat ../../../panel/token", "cd src; cd ..; cd ..; cat ../settings.json"]) {
			await blocked(bash(cmd));
		}
	});
	test("the home folder itself and Windows separators", async () => {
		await blocked(bash("ls ../.."));
		await blocked({ toolName: "ls", input: { path: ".." + "/.." } });
		await blocked(bash(`type ${home.replace(/\//g, "\\")}\\panel\\token`));
		await blocked({ toolName: "read", input: { path: `${home.replace(/\//g, "\\")}\\lists\\l1.json` } });
	});
	test("a folder link (junction on Windows) inside the project that points into the crew home", async () => {
		linkDir(join(home, "panel"), join(wt, "src", "p"));
		await blocked({ toolName: "read", input: { path: "src/p/token" } });
		await blocked(bash("cat src/p/token"));
	});
	test("a file symlink inside the project that points into the crew home", async (t) => {
		if (!linkFileOrSkip(t, join(home, "lists", "l1.json"), join(wt, "notes.json"))) return;
		await blocked({ toolName: "write", input: { path: "notes.json", content: "{}" } });
	});
	test("worktrees/ (this job's and another's) and trials/ stay usable", async () => {
		await notState({ toolName: "read", input: { path: "src/a.ts" } });
		await notState({ toolName: "read", input: { path: join(wt, "src", "a.ts") } });
		await notState({ toolName: "write", input: { path: "src/b.ts", content: "import x from '../../lib/a';\n" } });
		await notState({ toolName: "read", input: { path: "../crew-j2/x" } });
		await notState({ toolName: "read", input: { path: join(home, "trials", "t1-pi", "skills", "SKILL.md") } });
		assert.equal(await gateIn(crew, bash("cat src/a.ts"), inWt), undefined);
		assert.equal(await gateIn(crew, bash("git status"), inWt), undefined);
		await notState(bash("cd .. && ls"));
		await notState(bash("cd src && cat a.ts"));
	});
	test("without CREW_HOME, ~/.crew is the crew home", async () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "gate-home-"));
		try {
			const wt2 = join(fakeHome, ".crew", "worktrees", "crew-j1");
			mkdirSync(wt2, { recursive: true });
			const env = { CREW_ROLE: "worker", HOME: fakeHome, USERPROFILE: fakeHome };
			const c = { ...ctx, cwd: wt2 };
			await blocked({ toolName: "read", input: { path: "../../lists/l1.json" } }, env, c);
			await blocked(bash("cat ../../git-pins/x"), env, c);
			await blocked({ toolName: "read", input: { path: join(fakeHome, ".crew", "push-urls.json") } }, env, c);
			await notState({ toolName: "read", input: { path: "src/a.ts" } }, env, c);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
	test("an input that cannot be checked is blocked", async () => {
		const r = await gateIn(crew, { toolName: "read", input: { path: "src/a.ts", size: 1n } }, inWt);
		assert.match(r?.reason ?? "", /crew's own state.*could not be checked/);
	});
	test("a relative CREW_HOME cannot be checked: every call is blocked", async () => {
		await blocked({ toolName: "read", input: { path: "src/a.ts" } }, { CREW_ROLE: "worker", CREW_HOME: "crewhome" });
	});
	test("person sessions (no CREW_ROLE) keep today's behaviour", async () => {
		assert.equal(await gateIn({ CREW_HOME: home }, { toolName: "read", input: { path: "../../panel/token" } }, inWt), undefined);
		assert.equal(await gateIn({ CREW_HOME: home }, bash("cat ../../panel/token"), inWt), undefined);
		assert.equal(await gateIn({}, bash("cat ../x"), inWt), undefined);
	});
});

describe("crew roles: a read-only command that leaves the project is not allowed outright", () => {
	for (const cmd of ["cat ../x.txt", "ls ..", "cat /etc/hostname", "grep -r x /", "ls ~", "head ~/.bashrc", "cd ..", "cd .. && ls"]) {
		test(`crew: ${cmd} asks (blocked with no UI)`, async () => {
			const r = await gateIn({ CREW_ROLE: "worker" }, bash(cmd));
			assert.equal(r?.block, true);
			assert.match(r?.reason ?? "", /outside the project/);
		});
	}
	for (const cmd of ["cat ../x.txt", "ls ..", "cat /etc/hostname", "ls ~"]) {
		test(`person: ${cmd} stays allowed`, async () => assert.equal(await gateIn({}, bash(cmd)), undefined));
	}
	for (const cmd of ["cat package.json", "ls src", "git log origin/main..HEAD", "git diff main...HEAD", "grep -rn x ."]) {
		test(`crew: ${cmd} (inside the project) stays allowed`, async () => assert.equal(await gateIn({ CREW_ROLE: "worker" }, bash(cmd)), undefined));
	}
});

describe("read-only compound commands skip the Tier 2 check (#42)", () => {
	const cd = `cd "${proj.replace(/\\/g, "/")}" && ls && cat package.json`;
	for (const env of [{ CREW_ROLE: "worker" }, {}]) {
		const who = env.CREW_ROLE ? "crew" : "person";
		test(`${who}: ${cd} is allowed (package.json is only read)`, async () => assert.equal(await gateIn(env, bash(cd)), undefined));
		test(`${who}: cd . && cat package.json, git status; git diff --stat are allowed`, async () => {
			for (const cmd of ["cd . && cat package.json", "git status; git diff --stat", "ls && head -5 package.json | wc -l", "git log 2>/dev/null | head", "git status 2>&1 | tail -3"]) assert.equal(await gateIn(env, bash(cmd)), undefined, cmd);
		});
		test(`${who}: a write, an outside cd, a second command or a substitution still asks`, async () => {
			assert.match((await gateIn(env, bash("cat package.json > x")))?.reason ?? "", /Tier 2/);
			assert.match((await gateIn(env, bash("cd .. && cat y")))?.reason ?? "", /outside the project/);
			assert.match((await gateIn(env, bash("cat a && rm b")))?.reason ?? "", /Jev unavailable/);
			assert.equal((await gateIn(env, bash("echo $(cat package.json)")))?.block, true);
		});
		test(`${who}: cd is read-only only into the project root (a subfolder may hold a planted git repository)`, async () => {
			assert.equal(await gateIn(env, bash(`cd "${proj.replace(/\\/g, "/")}" && git status`)), undefined);
			for (const cmd of ["cd extensions && git status", "cd extensions && cat gate.ts", "cd @ && git status", "cd @. && git status", 'cd "@" && git status', `cd @${proj} && git status`, `cd file://${proj} && git status`]) assert.match((await gateIn(env, bash(cmd)))?.reason ?? "", /Jev unavailable|Tier 2/, cmd);
		});
		test(`${who}: a blank bash does not split on (\\v, \\f, U+00A0, U+2028, U+3000, U+FEFF) is never read-only, bash or powershell`, async () => {
			const P = proj.replace(/\\/g, "/");
			const ps = (command: string) => ({ toolName: "powershell", input: { command } });
			for (const t of [".\v", ".\f", ".\u00a0", "\u00a0.", ".\u2028", ".\ufeff", ".\u3000", `"${P}"\v`, `${P}\v`]) {
				const cmd = `cd ${t} && git status`;
				for (const call of [bash(cmd), ps(cmd)]) assert.equal((await gateIn(env, call))?.block, true, JSON.stringify(call));
			}
			assert.equal(await gateIn(env, bash(`cd "${P}" && git status`)), undefined);
			assert.equal(await gateIn(env, bash("cd . && cat package.json")), undefined);
			assert.equal(await gateIn(env, bash("cd .\t&& cat package.json")), undefined, "a tab is a bash blank");
		});
		test(`${who}: the powershell tool gets no compound rule, and Unicode quotes are never read-only`, async () => {
			const ps = (command: string) => ({ toolName: "powershell", input: { command } });
			for (const cmd of ["echo 'x’; node evil.js; ‘y'", "echo \"x”; node evil.js; “y\""]) {
				assert.match((await gateIn(env, ps(cmd)))?.reason ?? "", /Jev unavailable/, `powershell: ${cmd}`);
				assert.match((await gateIn(env, bash(cmd)))?.reason ?? "", /Jev unavailable/, `bash: ${cmd}`);
			}
			assert.match((await gateIn(env, ps("ls && cat package.json")))?.reason ?? "", /Tier 2/);
			assert.equal(await gateIn(env, ps("cat package.json")), undefined);
		});
		test(`${who}: npm test 2>/dev/null goes to Jev; a Tier 2 path next to it still asks`, async () => {
			assert.match((await gateIn(env, bash("npm test 2>/dev/null")))?.reason ?? "", /Jev unavailable/);
			assert.match((await gateIn(env, bash("sed -i s/a/b/ package.json 2>/dev/null")))?.reason ?? "", /Tier 2 or unchecked path\(s\): package\.json \(/);
		});
		test(`${who}: a part that sets a variable or shell state, or a quoted writing option, is blocked (no UI, no Jev)`, async () => {
			assert.match((await gateIn(env, bash("git diff '--output=package.json'")))?.reason ?? "", /Tier 2/);
			for (const cmd of ["printf -v HOME . && git status", "printf -v PATH bin ; ls", "HOME=. git status", "PATH=bin ls", "x=1; cat a"]) assert.equal((await gateIn(env, bash(cmd)))?.block, true, cmd);
		});
	}
});

describe("exact grants (CREW_GRANTED_COMMANDS)", () => {
	const GRANTS = JSON.stringify(["node build.js", "  node a.js\nnode b.js  ", "rm -rf dist", "git push origin x", "sed -i s/a/b/ package.json", "cat ../../panel/token", "cat ~/.crew/lists/l1.json"]);
	const crew = { CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: GRANTS };
	for (const cmd of ["node build.js", "  node build.js \n", "node a.js\nnode b.js"]) {
		test(`granted exactly: ${JSON.stringify(cmd)}`, async () => assert.equal(await gateIn(crew, bash(cmd)), undefined));
	}
	for (const cmd of ["node build.js --watch", "node build.js -- x", "node build.js; node -e x", "node a.js\nnode b.js\nnode c.js", "node a.js", "node  build.js", "Node build.js"]) {
		test(`not granted: ${JSON.stringify(cmd)}`, async () => assert.match((await gateIn(crew, bash(cmd)))?.reason ?? "", /Jev unavailable/));
	}
	test("a grant never beats dangerous, outbound, Tier 2 or crew state", async () => {
		assert.match((await gateIn(crew, bash("rm -rf dist")))?.reason ?? "", /Dangerous/);
		assert.match((await gateIn(crew, bash("git push origin x")))?.reason ?? "", /may not send work outside/);
		assert.match((await gateIn(crew, bash("sed -i s/a/b/ package.json")))?.reason ?? "", /Tier 2/);
		assert.match((await gateIn(crew, bash("cat ~/.crew/lists/l1.json")))?.reason ?? "", /crew's own state/);
	});
	for (const granted of [undefined, "", "not json", '"node build.js"', '{"a":"node build.js"}', '["node build.js", 1]', "[]"]) {
		test(`absent or malformed grants ${JSON.stringify(granted)}: none`, async () => {
			assert.match((await gateIn({ CREW_ROLE: "worker", CREW_GRANTED_COMMANDS: granted }, bash("node build.js")))?.reason ?? "", /Jev unavailable/);
		});
	}
	test("no CREW_ROLE: grants are ignored", async () => {
		assert.match((await gateIn({ CREW_GRANTED_COMMANDS: GRANTS }, bash("node build.js")))?.reason ?? "", /Jev unavailable/);
	});
	test("CREW_ALLOWED_COMMANDS keeps its plain-words suffix", async () => {
		assert.equal(await gateIn({ CREW_ROLE: "worker", CREW_ALLOWED_COMMANDS: '["node build.js"]' }, bash("node build.js --watch")), undefined);
	});
});

describe("crew's Tier 2 globs (CREW_TIER2_GLOBS)", () => {
	const write = (path: string) => ({ toolName: "write", input: { path, content: "x" } });
	const crew = (globs: string | undefined) => ({ CREW_ROLE: "worker", CREW_TIER2_GLOBS: globs });
	test("adds to risk-map.yml: write and shell commands", async () => {
		assert.match((await gateIn(crew('["docs/secret/**", "*.lock"]'), write("docs/secret/a.md")))?.reason ?? "", /Tier 2/);
		assert.match((await gateIn(crew('["docs/secret/**"]'), bash("sed -i s/a/b/ docs/secret/a.md")))?.reason ?? "", /Tier 2/);
		assert.match((await gateIn(crew('["*.lock"]'), write("yarn.lock")))?.reason ?? "", /Tier 2/);
		assert.equal(await gateIn(crew('["docs/secret/**"]'), write("docs/open.md")), undefined);
	});
	test("never removes: the map's, the gate's own and .git stay", async () => {
		for (const p of ["package.json", "extensions/gate.ts", "risk-map.yml", "product-pack.yml", ".git/hooks/x", "../out.txt"]) {
			assert.equal((await gateIn(crew('["docs/**"]'), write(p)))?.block, true, p);
		}
	});
	test("adds to the defaults when there is no risk-map.yml", async () => {
		const bare = mkdtempSync(join(tmpdir(), "gate-t2-"));
		try {
			const c = { ...ctx, cwd: bare };
			assert.match((await gateIn(crew('["web/**"]'), write("web/a.ts"), c))?.reason ?? "", /Tier 2/);
			assert.match((await gateIn(crew('["web/**"]'), write("package.json"), c))?.reason ?? "", /Tier 2/);
			assert.match((await gateIn(crew('["web/**"]'), write(".env"), c))?.reason ?? "", /Tier 2/);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});
	test("a bad entry is dropped, the rest still apply", async () => {
		assert.match((await gateIn(crew('[1, "", null, "docs/secret/**"]'), write("docs/secret/a.md")))?.reason ?? "", /Tier 2/);
	});
	for (const globs of ["not json", '"docs/**"', '{"a":"docs/**"}', "[]", ""]) {
		test(`malformed ${JSON.stringify(globs)}: no extra globs, the rest unchanged`, async () => {
			assert.equal(await gateIn(crew(globs), write("docs/a.md")), undefined);
			assert.equal((await gateIn(crew(globs), write("package.json")))?.block, true);
		});
	}
	test("no CREW_ROLE: ignored", async () => assert.equal(await gateIn({ CREW_TIER2_GLOBS: '["docs/**"]' }, write("docs/a.md")), undefined));
});

describe("crew's Tier 2 excludes (CREW_TIER2_EXCLUDE)", () => {
	const bare = mkdtempSync(join(tmpdir(), "gate-t2x-"));
	after(() => rmSync(bare, { recursive: true, force: true }));
	const c = { ...ctx, cwd: bare };
	const write = (path: string) => ({ toolName: "write", input: { path, content: "x" } });
	const edit = (path: string) => ({ toolName: "edit", input: { path, edits: [{ oldText: "a", newText: "b" }] } });
	// The allowlist runs after the Tier 2 check, so a Tier 2 path blocks this command and anything else lets it through.
	const sed = (path: string) => `sed -i s/a/b/ ${path}`;
	const crew = (exclude: string | undefined, more: Record<string, string> = {}) => ({ CREW_ROLE: "worker", CREW_TIER2_EXCLUDE: exclude, ...more });
	const allowed = async (env: Record<string, string | undefined>, path: string, context: unknown = c) => {
		const withSed = { ...env, CREW_ALLOWED_COMMANDS: JSON.stringify([sed(path)]) };
		for (const call of [write(path), edit(path), bash(sed(path))]) assert.equal(await gateIn(withSed, call, context), undefined, `${path} ${JSON.stringify(call)}`);
	};
	const tier2 = async (env: Record<string, string | undefined>, path: string, context: unknown = c) => {
		const withSed = { ...env, CREW_ALLOWED_COMMANDS: JSON.stringify([sed(path)]) };
		for (const call of [write(path), edit(path), bash(sed(path))]) {
			const r = await gateIn(withSed, call, context);
			assert.equal(r?.block, true, `${path} ${JSON.stringify(call)}`);
			assert.match(r?.reason ?? "", /Tier 2/, `${path} ${JSON.stringify(call)}`);
		}
	};

	const pkg = '["package.json", "**/package.json"]';
	test("an excluded default is not Tier 2 for a crew role: edit, write and bash", async () => {
		await tier2(crew(undefined), "package.json");
		await allowed(crew(pkg), "package.json");
		await allowed(crew('["migrations/**", "**/auth/**"]'), "migrations/001.sql");
		await allowed(crew('["migrations/**", "**/auth/**"]'), "src/auth/x.ts");
	});
	test("exact entries, not patterns: package.json leaves **/package.json, which still protects a nested one", async () => {
		await tier2(crew('["package.json"]'), "web/package.json");
		// `**/` also matches no folder, so the root package.json needs both entries too.
		await tier2(crew('["package.json"]'), "package.json");
		await allowed(crew(pkg), "web/package.json");
		await tier2(crew('["**/package.json"]'), "package.json");
		await tier2(crew('["migrations/**"]'), "supabase/migrations/001.sql");
		// Not a DEFAULT_TIER2 entry: ignored, even though it would match.
		await tier2(crew('["*.json", "**", "package.*"]'), "package.json");
		// Exact and case-sensitive: a changed case or a hidden character excludes nothing.
		await tier2(crew('["PACKAGE.JSON", "**/PACKAGE.JSON"]'), "package.json");
		await tier2(crew('["package.json\u200b", "**/package.json\u200b"]'), "package.json");
	});
	test("the gate's own entries and .git can never be excluded", async () => {
		const all = JSON.stringify(["risk-map.yml", ".pi/**", "**/product-pack.yml", ".git", ".git/**", "**/.git/**"]);
		for (const p of [".pi/x", ".pi/settings.json", "product-pack.yml", "apps/web/product-pack.yml"]) await tier2(crew(all), p);
		for (const p of ["risk-map.yml", ".git/hooks/pre-commit"]) assert.equal((await gateIn(crew(all), write(p), c))?.block, true, p);
	});
	test("a person session ignores the variable", async () => {
		for (const p of ["package.json", ".env"]) {
			assert.match((await gateIn({ CREW_TIER2_EXCLUDE: JSON.stringify(["package.json", "**/package.json", ".env*", "**/.env*"]) }, write(p), c))?.reason ?? "", /Tier 2/, p);
		}
		assert.match((await gateIn({ CREW_TIER2_EXCLUDE: pkg }, bash(sed("package.json")), c))?.reason ?? "", /Tier 2/);
	});
	test("a repo with a risk-map.yml ignores it", async () => {
		// The suite's `proj` has a map that lists package.json; `bare` gets one that does not.
		await tier2(crew(pkg), "package.json", ctx);
		writeFileSync(join(bare, "risk-map.yml"), 'tier2:\n  - "src/payments/**"\n');
		try {
			await allowed(crew(undefined), "package.json");
			await tier2(crew('["src/payments/**", "**/payments/**"]'), "src/payments/a.ts");
		} finally {
			rmSync(join(bare, "risk-map.yml"));
		}
	});
	test("bad JSON or not an array: no excludes", async () => {
		for (const raw of ["not json", '"package.json"', '{"a":"package.json"}', "[]", "", "null"]) await tier2(crew(raw), "package.json");
	});
	test("entries are trimmed; non-strings, empty and oversized entries are dropped, the rest apply; at most 100", async () => {
		await allowed(crew(JSON.stringify([1, null, "", {}, `package.json${" x".repeat(100)}`, " package.json ", "\t**/package.json\n"])), "package.json");
		await tier2(crew(JSON.stringify([...Array.from({ length: 99 }, (_, i) => `g${i}/**`), "package.json", "**/package.json"])), "package.json");
		await allowed(crew(JSON.stringify([...Array.from({ length: 98 }, (_, i) => `g${i}/**`), "package.json", "**/package.json"])), "package.json");
	});
	test("CREW_TIER2_GLOBS adds back what an exclude removed (the lists add up)", async () => {
		await tier2(crew(pkg, { CREW_TIER2_GLOBS: '["package.json"]' }), "package.json");
		await allowed(crew(pkg, { CREW_TIER2_GLOBS: '["package.json"]' }), "web/package.json");
		await tier2(crew('["**/auth/**"]', { CREW_TIER2_GLOBS: '["src/auth/**"]' }), "src/auth/x.ts");
		await allowed(crew('["**/auth/**"]', { CREW_TIER2_GLOBS: '["src/auth/**"]' }), "lib/auth/x.ts");
	});
});

describe("crew state: forms the shell expands (security review)", () => {
	const base = mkdtempSync(join(tmpdir(), "gate-shellhome-"));
	after(() => rmSync(base, { recursive: true, force: true }));
	const fake = join(base, "h");
	// HOME is `fake`; ~/.crew is the default crew home; `fake/ch` is a CREW_HOME whose name is not .crew.
	for (const h of [join(fake, ".crew"), join(fake, "ch")]) {
		mkdirSync(join(h, "worktrees", "crew-j1", "src"), { recursive: true });
		mkdirSync(join(h, "panel"));
		writeFileSync(join(h, "panel", "token"), "secret");
		writeFileSync(join(h, "settings.json"), "{}");
	}
	const wt = join(fake, "ch", "worktrees", "crew-j1");
	const c = { ...ctx, cwd: wt };
	const env = { CREW_ROLE: "worker", CREW_HOME: join(fake, "ch"), HOME: fake, USERPROFILE: fake };
	const blocked = async (cmd: string) => {
		const r = await gateIn(env, bash(cmd), c);
		assert.match(r?.reason ?? "", /may not read or change crew's own state/, cmd);
	};
	for (const cmd of ["cat ~root/x/panel/token", "cat ~+/../../panel/token", "cat ~-/panel/token", "cat ~1/panel/token", "cat ~+", "X=~root/panel/token cat x", "grep -f~root/x y src", "PATH=a:~root/b ls", "cat {~root,x}/y"]) {
		test(`C1 tilde form blocks: ${cmd}`, () => blocked(cmd));
	}
	for (const cmd of ["{ cd; }; cd .crew; cat panel/token", "if :; then cd; fi; cd .crew; cat panel/token", "true && { cd; } && cd .crew && cat panel/token", "builtin cd; cd .crew; cat settings.json", "{ cd; }; cd ch; cat panel/token", "while false; do :; done; ! cd; cd ch && cat settings.json", "cd && cat ch/panel/token", "cd -- && cat ch/settings.json"]) {
		test(`C2 keyword-prefixed or bare cd is followed: ${cmd}`, () => blocked(cmd));
	}
	for (const cmd of ["echo x; command cd ..; cat ../settings.json", "echo cd", "eval cd ..", "source ./x.sh", ". ./x.sh", "cd src* && cat x", "pushd && cat x", "pushd +1 && cat x", "x=1 time cd .. && cat ../panel/token"]) {
		test(`C2 a cd, eval, source or . the gate cannot follow blocks: ${cmd}`, () => blocked(cmd));
	}
	for (const cmd of ["cat ~/.cre?/panel/token", "cat ~/.c*/settings.json", "cat ../../pa*/token", "cat ../../p?nel/token", "cat ../../[p]anel/token", "cat ../../{panel,x}/token", "cat ../../{a..z}*/token", "ls ../../*", "cat ~/**/token", `cat ${base}/**/token`]) {
		test(`globs, braces and .. after a symlink are expanded: ${cmd}`, () => blocked(cmd));
	}
	test("globs that read too many folders and names in one command block", async () => {
		mkdirSync(join(wt, "many"));
		for (let i = 0; i < 600; i++) writeFileSync(join(wt, "many", `f${i}`), "");
		const r = await gateIn(env, bash(`cat ${Array.from({ length: 100 }, (_, i) => `many/*x${i}`).join(" ")}`), c);
		assert.match(r?.reason ?? "", /crew's own state.*too many paths/);
		assert.doesNotMatch((await gateIn(env, bash("ls many/*"), c))?.reason ?? "", /crew's own state/);
	});
	test("a glob through a folder link, and .. after it, are followed (junction on Windows)", async () => {
		linkDir(join(fake, "ch", "panel"), join(wt, "src", "p"));
		await blocked("cat src/p*/token");
		await blocked("cat src/p/../settings.json");
	});
	test("ordinary globs, braces and cd stay usable", async () => {
		for (const cmd of ["ls src/*.ts", "cat src/{a,b}.ts", "cd src && ls", "git log --oneline", "grep -rn x src", "ls ../*", "{ cd src; } && cat a.ts", "if true; then cd src; fi"]) {
			assert.doesNotMatch((await gateIn(env, bash(cmd), c))?.reason ?? "", /crew's own state/, cmd);
		}
	});
	for (const cmd of ["export CDPATH=..; cd crew-j1/..; cd worktrees/..; cat panel/token", "CDPATH=.. cd crew-j1/.. && CDPATH=.. cd worktrees/.. && cat panel/token", "declare -x CDPATH=..; cd x", "typeset CDPATH=..", "read CDPATH < f; cd x", "env CDPATH=.. bash -c 'cd x'"]) {
		test(`N1 CDPATH is blocked: ${cmd}`, () => blocked(cmd));
	}
	test("N1 with CDPATH set in the environment, only ./, ../, / and ~ cd targets are followed", async () => {
		const withCdpath = { ...env, CDPATH: ".." };
		for (const cmd of ["cd crew-j1/.. && cat x", "cd src && cat a.ts", "pushd src"]) {
			assert.match((await gateIn(withCdpath, bash(cmd), c))?.reason ?? "", /CDPATH is set/, cmd);
		}
		// Forward slashes: bash removes unquoted backslashes (C:\\x is C:x). On Windows the gate reads C:/... as absolute.
		for (const cmd of ["cd ./src && cat a.ts", `cd ${wt.replace(/\\/g, "/")} && ls`]) assert.doesNotMatch((await gateIn(withCdpath, bash(cmd), c))?.reason ?? "", /crew's own state/, cmd);
		assert.doesNotMatch((await gateIn(env, bash("cd src && cat a.ts"), c))?.reason ?? "", /crew's own state/);
	});
	for (const cmd of ["shopt -s expand_aliases\nalias up=cd\nup; cd .crew; cat panel/token", 'trap "cd;cd .crew" DEBUG; cat panel/token', "BASH_ENV=x.sh bash -c true", "PROMPT_COMMAND=cd bash -i", "bash --rcfile x.sh -i", "bash --init-file=x.sh -i", "export ENV=x.sh; sh -i", "enable -f ./x.so cd", "builtin alias up=cd", 'bash -c "alias x=cd"']) {
		test(`N2 hidden code is blocked: ${JSON.stringify(cmd)}`, () => blocked(cmd));
	}
	for (const cmd of ["for i in 1 2; do cd ..; done; cat panel/token", "f() { cd ..; }; f; f; cat panel/token", "function f { cd ..; }; f; f; cat panel/token", "while true; do cd ..; break; done; cat panel/token"]) {
		test(`a cd in a loop or a function blocks: ${cmd}`, () => blocked(cmd));
	}
	test("M1: a command over the size limit blocks; one just under it is checked", async () => {
		const r = await gateIn(env, bash(`echo ${"a".repeat(MAX_CHECKED_COMMAND)}`), c);
		assert.match(r?.reason ?? "", /crew's own state.*too large to check/);
		const many = `cat ${Array.from({ length: MAX_CHECKED_COMMAND / 14 }, (_, i) => `src/f${i}.ts`).join(" ")}`.slice(0, MAX_CHECKED_COMMAND);
		const { result: { result: under, calls }, units } = await timeInUnits(() => countFsCalls(() => gateIn(env, bash(many), c)));
		assert.doesNotMatch(under?.reason ?? "", /too large|could not be checked/);
		// About 3500 distinct paths in one folder: each folder is listed once, so the calls do not grow with the paths.
		assert.ok(calls > 0 && calls <= 60, `${calls} file-system calls`);
		// About 40 units today on Linux and 80 on Windows, where each file-system call costs more (tests/time-budget.ts, #117).
		assert.ok(units < (process.platform === "win32" ? 320 : 160), `took ${units.toFixed(1)} units`);
	});
	test("over the file-system budget a crew command blocks as too large to check", async () => {
		for (let i = 0; i < 600; i++) mkdirSync(join(wt, "src", `d${i}`), { recursive: true });
		const r = await gateIn(env, bash(`cat ${Array.from({ length: 600 }, (_, i) => `src/d${i}/x/y`).join(" ")}`), c);
		assert.match(r?.reason ?? "", /too large to check/);
		assert.equal((await gateIn({}, bash(`cat ${Array.from({ length: 600 }, (_, i) => `src/d${i}/x/y`).join(" ")}`), c)), undefined, "a person is not limited");
	});
});

describe("crew roles: outside paths in attached values and tilde forms (security review)", () => {
	for (const cmd of ["cat ~root/.bashrc", "cat ~+/../x", "grep -f/etc/hostname x src", "head -n1 ~/x", "cd", "cd --", "cd -P"]) {
		test(`crew: ${cmd} is not allowed outright`, async () => {
			const r = await gateIn({ CREW_ROLE: "worker" }, bash(cmd));
			assert.equal(r?.block, true, cmd);
			assert.match(r?.reason ?? "", /outside the project|cannot be checked/, cmd);
		});
	}
	test("outsidePathsInCommand names each form", () => {
		assert.deepEqual(outsidePathsInCommand(proj, "cat ~root/.bashrc"), ["~root/.bashrc (a ~ form that cannot be checked)"]);
		assert.deepEqual(outsidePathsInCommand(proj, "cat ~+/../x"), ["~+/../x (a ~ form that cannot be checked)"]);
		assert.match(outsidePathsInCommand(proj, "grep -f/etc/hostname x src").join(), /etc\/hostname \(outside the project\)/);
		assert.deepEqual(outsidePathsInCommand(proj, "cd --"), ["~ (outside the project)"]);
		assert.deepEqual(outsidePathsInCommand(proj, "cd -- -x"), []);
		assert.deepEqual(outsidePathsInCommand(proj, "cd src"), []);
	});
	test("person: unchanged", async () => {
		for (const cmd of ["cat ~root/.bashrc", "grep -f/etc/hostname x src"]) assert.equal(await gateIn({}, bash(cmd)), undefined, cmd);
	});
	test("N5 person sessions: a brace word over the limit stays as it is; for crew it is reported", () => {
		const many = `sed -i s/a/b/ ${"{a,b}".repeat(10)}.txt`;
		assert.deepEqual(tier2PathsInCommand(proj, many), []);
		assert.match(tier2PathsInCommand(proj, many, [], true).join(), /brace expansion too large/);
	});
	test("a Tier 2 path inside braces is found (person and crew)", async () => {
		assert.ok(tier2PathsInCommand(proj, "sed -i s/a/b/ {package.json,x}").length > 0);
		assert.match((await gateIn({}, bash("sed -i s/a/b/ {package.json,x}")))?.reason ?? "", /Tier 2/);
	});
});
