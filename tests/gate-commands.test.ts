import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { isOutbound, isTier2Path, shellWords, tier2PathsInCommand } from "../extensions/lib/gate-rules.ts";

const proj = mkdtempSync(join(tmpdir(), "gate-cmd2-"));
writeFileSync(join(proj, "risk-map.yml"), 'tier2:\n  - "package.json"\n  - "extensions/**"\n  - "src/payments/**"\n');
mkdirSync(join(proj, "extensions"));
writeFileSync(join(proj, "extensions", "gate.ts"), "x");
after(() => rmSync(proj, { recursive: true, force: true }));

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
			for (const cmd of ["crew status", "crew log j1", "crew issues j1", "ls crew", "cd crew && npm run build", "git -C crew status"]) {
				const r = (await handler()(bash(cmd), ctx)) as { block?: boolean; reason?: string } | undefined;
				assert.doesNotMatch(r?.reason ?? "", /may not send work outside/, cmd);
			}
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
