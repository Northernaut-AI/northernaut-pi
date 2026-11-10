import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { candidatePaths } from "../extensions/lib/gate-rules.ts";

// #67, #69, #70, #68: a Pi read tool's path is a literal path read as Pi reads it, through links, and a positive rg glob cannot reach a
// folder the walk skips. Fixture strings only: no real credential or environment file is read; HOME is a fake folder.
const base = mkdtempSync(join(tmpdir(), "gate-toolpaths-"));
const fakeHome = join(base, "home");
mkdirSync(fakeHome);
process.env.HOME = process.env.USERPROFILE = fakeHome;
after(() => rmSync(base, { recursive: true, force: true }));
const links = process.platform !== "win32";
const crewEnv = { CREW_ROLE: "worker" };

type Tool = { toolName: string; input: Record<string, unknown> };
const read = (path: string): Tool => ({ toolName: "read", input: { path } });
const grep = (input: Record<string, unknown>): Tool => ({ toolName: "grep", input });
const bash = (command: string): Tool => ({ toolName: "bash", input: { command } });

/** The real gate with a fake Jev (every command rated 0). `ui`: a person's answer; none: a crew run. */
async function decide(tool: Tool, cwd: string, env: Record<string, string>, ui?: "Yes" | "No") {
	const asked: string[] = [];
	const ctx = {
		cwd,
		hasUI: ui !== undefined,
		ui: { select: async () => ui },
		signal: undefined,
		modelRegistry: {
			findOfType: () => ({}),
			classify: async (_m: unknown, req: { state: { command: string } }) => {
				asked.push(req.state.command);
				return { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } };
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
		return { verdict: (await h!(tool, ctx)) as { block?: boolean } | undefined, asked };
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
}
/** A person is asked (yes runs, no blocks) and Jev is not. */
const asked = async (tool: Tool, cwd: string) => {
	const yes = await decide(tool, cwd, {}, "Yes");
	const no = await decide(tool, cwd, {}, "No");
	return yes.verdict === undefined && !yes.asked.length && no.verdict?.block === true && !no.asked.length;
};
/** A crew role is refused, also with the command granted, and Jev is not asked. */
const refused = async (tool: Tool, cwd: string) => {
	const command = typeof tool.input.command === "string" ? tool.input.command : "";
	for (const env of [{}, { CREW_GRANTED_COMMANDS: JSON.stringify([command]) }] as Record<string, string>[]) {
		const { verdict, asked: jev } = await decide(tool, cwd, { ...crewEnv, ...env });
		if (verdict?.block !== true || jev.length) return false;
	}
	return true;
};
/** Neither a person nor a crew role is stopped (Jev, rating 0, may be asked). */
const runs = async (tool: Tool, cwd: string) => (await decide(tool, cwd, {}, "No")).verdict === undefined && (await decide(tool, cwd, crewEnv)).verdict === undefined;
const both = async (tool: Tool, cwd: string, msg: string) => {
	assert.ok(await asked(tool, cwd), `person: ${msg}`);
	assert.ok(await refused(tool, cwd), `crew: ${msg}`);
};

const put = (root: string, rel: string, text = "FAKE=1\n") => {
	mkdirSync(dirname(join(root, rel)), { recursive: true });
	writeFileSync(join(root, rel), text);
};
const link = (root: string, rel: string, to: string) => {
	mkdirSync(dirname(join(root, rel)), { recursive: true });
	symlinkSync(to, join(root, rel));
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "ignore" });
const project = (name: string) => {
	const d = join(base, name);
	mkdirSync(d, { recursive: true });
	return d;
};

describe("#67: a tool path is literal, never a glob", () => {
	const d = project("p67");
	put(d, "app/[slug]/.env");
	put(d, "app/[slug]/page.tsx", "x\n");
	put(d, "app/[id]/page.tsx", "x\n");
	put(d, "app/s/page.tsx", "x\n"); // [slug] as a glob matches this folder, not app/[slug]
	if (links) link(d, "app/[slug]/key", "../../.env");
	put(d, ".env");

	test("read of app/[slug]/.env: a person is asked, a crew role is refused; app/[slug]/page.tsx runs", async () => {
		await both(read("app/[slug]/.env"), d, "app/[slug]/.env");
		await both({ toolName: "read", input: { file_path: "app/[slug]/.env" } }, d, "file_path");
		await both(read(join(d, "app/[slug]/.env")), d, "absolute");
		for (const p of ["app/[slug]/page.tsx", "app/[id]/page.tsx", join(d, "app/[slug]/page.tsx")]) assert.ok(await runs(read(p), d), p);
	});
	test("read through a link in app/[slug], though the glob [slug] matches another folder", { skip: !links && "symlinks need admin rights on Windows" }, async () => {
		await both(read("app/[slug]/key"), d, "link to .env");
		assert.ok(await runs(read("app/s/page.tsx"), d));
	});
	test("a read of a path with * or ? is not expanded to the file it would match", async () => {
		// A file named `*` or `?` is read as itself: the glob does not reach .env, and the path is no credential.
		assert.ok(await runs(read("app/*/page.tsx"), d));
		assert.ok(await runs(read("app/[slug]/pag?.tsx"), d));
	});
	test("grep with path app/[slug] reads the .env inside: refused for crew; a folder or file with none runs", async () => {
		assert.ok(await refused(grep({ pattern: "FAKE", path: "app/[slug]" }), d));
		assert.ok(await runs(grep({ pattern: "FAKE", path: "app/[slug]", glob: "*.tsx" }), d), "a glob that leaves .env out reads none");
		assert.ok(await runs(grep({ pattern: "x", path: "app/[id]" }), d));
		assert.ok(await runs(grep({ pattern: "x", path: "app/[slug]/page.tsx" }), d));
		assert.ok(await asked(grep({ pattern: "x", path: "app/[slug]/.env" }), d), "grep on the file itself");
	});
	test("a quoted bracket word is also checked as the literal path, though the glob matches a sibling", { skip: !links && "symlinks need admin rights on Windows" }, async () => {
		put(d, "app/s/key", "x\n");
		put(d, "cfg/x/.git/config", "[core]\n");
		const c = join(d, "cfg/[x]");
		mkdirSync(c, { recursive: true });
		git(c, "init", "-q");
		git(c, "config", "remote.origin.url", "https://u:FAKE@example.invalid/c.git");
		for (const cmd of ["cat 'app/[slug]/key'", "grep url 'cfg/[x]/.git/config'", "cat 'cfg/[x]/.git/config'"]) await both(bash(cmd), d, cmd);
	});
	test("shell command words stay globs", async () => {
		// A glob that matches nothing is passed on as the word itself: bash reads app/[slug]/.env for the first.
		for (const c of ["cat app/*/.env", "cat app/[slug]/.env", "cat app/[[]slug]/.env"]) assert.ok(await asked(bash(c), d), c);
		assert.ok(await refused(bash("cat app/*/.env"), d));
	});
});

describe("#69: the path the tool really reads is checked (Pi's rewrite, and the path as written)", () => {
	// The same cases: a folder whose name Pi rewrites (U+00A0 or U+3000 to a space, a leading `@` dropped) and one with the rewritten name.
	const cases: { name: string; given: string; rewritten: string }[] = [
		{ name: "U+00A0", given: "a b", rewritten: "a b" },
		{ name: "U+3000", given: "a　b", rewritten: "a b" },
		{ name: "leading @", given: "@cfg", rewritten: "cfg" },
	];
	for (const [n, c] of cases.entries()) {
		// Folders `<given>-g` (the written name) and `<rewritten>-r` (the name Pi reads for the path `<given>-r`).
		test(`${c.name}: grep of a folder holding .env, as written or as Pi rewrites it`, async () => {
			const d = project(`p69-grep-${n}`);
			put(d, `${c.given}-g/.env`);
			put(d, `${c.rewritten}-r/.env`);
			put(d, `${c.given}-ok/page.ts`, "x\n");
			assert.ok(await refused(grep({ pattern: "FAKE", path: `${c.given}-g` }), d), "written form holds .env");
			assert.ok(await refused(grep({ pattern: "FAKE", path: `${c.given}-r` }), d), "Pi's rewritten form holds .env");
			assert.ok(await runs(grep({ pattern: "x", path: `${c.given}-ok` }), d), "no .env: runs");
		});
		test(`${c.name}: read through a link to .env, as written or as Pi rewrites it; a link to a plain file runs`, { skip: !links && "symlinks need admin rights on Windows" }, async () => {
			const d = project(`p69-read-${n}`);
			put(d, ".env");
			put(d, "plain.txt", "x\n");
			link(d, `${c.given}-g/key`, "../.env");
			link(d, `${c.rewritten}-r/key`, "../.env");
			link(d, `${c.given}-ok/key`, "../plain.txt");
			await both(read(`${c.given}-g/key`), d, "written form leads to .env");
			await both(read(`${c.given}-r/key`), d, "Pi's rewritten form leads to .env");
			assert.ok(await runs(read(`${c.given}-ok/key`), d), "a link to a plain file runs");
			// A shell reads the word as written.
			assert.ok(await asked(bash(`cat '${c.given}-g/key'`), d), "shell, written form");
		});
	}
	test("an NFD name: read of an NFC path whose NFD folder holds a link to .env (Pi tries the NFD variant)", { skip: !links && "symlinks need admin rights on Windows" }, async () => {
		const d = project("p69-nfd");
		put(d, ".env");
		put(d, "plain.txt", "x\n");
		link(d, "café/key", "../.env");
		link(d, "naïve/key", "../plain.txt");
		await both(read("café/key"), d, "NFC path, NFD folder");
		await both(read("café/key"), d, "NFD path");
		assert.ok(await runs(read("naïve/key"), d), "a link to a plain file runs");
		// A curly quote: Pi tries U+2019 for a straight apostrophe in the path.
		link(d, "it’s/key", "../.env");
		await both(read("it's/key"), d, "curly quote variant");
	});
	test("Pi's own path code: for each tool, the path it uses is the one piPath gives (candidatePaths)", async (t) => {
		let pi: typeof import("@earendil-works/pi-coding-agent");
		try {
			pi = await import("@earendil-works/pi-coding-agent");
		} catch (e) {
			if (process.env.CREW_E2E_REQUIRED === "1") throw e;
			return t.skip("Pi 1.5.2 is not installed (npm install --no-save, as ci.yml does)");
		}
		const cwd = resolve(base, "pin");
		const raws = ["a b/x", "a　b/x", "a b", "@cfg", "@@cfg", "@a b", "plain/x", "./x/../y", "~/x", "~", "file://" + join(cwd, "u/x"), "a b", "a b"];
		const seen: string[] = [];
		const stop = (p: string): never => {
			seen.push(p);
			throw new Error("stop");
		};
		const tools: Record<string, (path: string) => Promise<unknown>> = {
			read: (path) => pi.createReadToolDefinition(cwd, { operations: { access: async (p) => stop(p), readFile: async (p) => stop(p) } }).execute("1", { path }, undefined, undefined, undefined as never),
			grep: (path) => pi.createGrepToolDefinition(cwd, { operations: { isDirectory: (p) => stop(p), readFile: (p) => stop(p) } }).execute("1", { pattern: "x", path }, undefined, undefined, undefined as never),
			find: (path) => pi.createFindToolDefinition(cwd, { operations: { exists: (p) => stop(p), glob: () => [] } }).execute("1", { pattern: "*", path }, undefined, undefined, undefined as never),
			ls: (path) => pi.createLsToolDefinition(cwd, { operations: { exists: (p) => stop(p), stat: (p) => stop(p), readdir: (p) => stop(p) } }).execute("1", { path }, undefined, undefined, undefined as never),
			edit: (path) => pi.createEditToolDefinition(cwd, { operations: { access: async (p) => stop(p), readFile: async (p) => stop(p), writeFile: async (p) => stop(p) } }).execute("1", { path, edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, undefined as never),
			write: (path) => pi.createWriteToolDefinition(cwd, { operations: { mkdir: async (p) => stop(p), writeFile: async (p) => stop(p) } }).execute("1", { path, content: "x" }, undefined, undefined, undefined as never),
		};
		const missed: string[] = [];
		for (const [name, run] of Object.entries(tools)) {
			for (const raw of raws) {
				seen.length = 0;
				await run(raw).catch(() => undefined);
				if (!seen.length) {
					missed.push(`${name} ${JSON.stringify(raw)}`);
					continue;
				}
				// The path Pi hands to the file system is the gate's `piPath` form: candidatePaths' first entry (given, not yet through links).
				const rel = candidatePaths(cwd, raw)[0].rel;
				// `write` makes the parent folder first.
				assert.equal(resolve(seen[0]), name === "write" ? dirname(resolve(cwd, rel)) : resolve(cwd, rel), `${name} ${JSON.stringify(raw)}`);
			}
		}
		// A tool that never reached the file system (grep needs rg; Pi may try to download it) is not a failure of the rewrite.
		assert.ok(missed.length < Object.keys(tools).length * raws.length / 2, `Pi's tools did not run: ${missed.join(", ")}`);
		for (const name of ["read", "find", "ls", "edit", "write"]) assert.ok(!missed.some((m) => m.startsWith(`${name} `)), `${name} ran for every path`);
	});
});

describe("#70: a read tool through a link: the link's real target is checked for a token URL", { skip: !links && "symlinks need admin rights on Windows" }, () => {
	const d = project("p70");
	const clone = (name: string, url?: string) => {
		const c = join(d, "vendor", name);
		mkdirSync(c, { recursive: true });
		git(c, "init", "-q");
		if (url) git(c, "config", "remote.origin.url", url);
	};
	clone("c", "https://u:FAKE@example.invalid/c.git");
	clone("clean", "https://example.invalid/clean.git");
	put(d, "src/a.ts", "x\n");
	link(d, "cfglink", "vendor/c/.git/config");
	link(d, "abslink", join(d, "vendor/c/.git/config"));
	link(d, "d/c", "../vendor/c/.git/config");
	link(d, "gitlink", "vendor/c/.git");
	link(d, "cleanlink", "vendor/clean/.git/config");
	link(d, "cleandir", "vendor/clean/.git");

	test("read through a file link, relative or absolute, with a leading @, or through a folder link", async () => {
		for (const p of ["cfglink", "@cfglink", "abslink", "@abslink", "d/c", "@d/c", "gitlink/config", "@gitlink/config", join(d, "cfglink")]) await both(read(p), d, p);
	});
	test("grep on a link to the config file or the .git folder", async () => {
		for (const p of ["cfglink", "@cfglink", "gitlink", "@gitlink", "d/c"]) await both(grep({ pattern: "url", path: p }), d, p);
	});
	test("a shell reader of the same link is asked about too", async () => {
		for (const c of ["cat cfglink", "head -n 3 d/c", "cat gitlink/config"]) {
			assert.ok(await asked(bash(c), d), c);
			assert.ok(await refused(bash(c), d), c);
		}
	});
	test("a link to a nested clone's config with no token, and plain files, run", async () => {
		for (const p of ["cleanlink", "@cleanlink", "cleandir/config", "src/a.ts", "vendor/clean/.git/config"]) assert.ok(await runs(read(p), d), p);
		assert.ok(await runs(grep({ pattern: "x", path: "src" }), d));
	});
});

describe("#68: a positive rg glob that can match node_modules or .git", () => {
	const d = project("p68");
	git(d, "init", "-q");
	put(d, ".gitignore", "node_modules/\n.env\n");
	put(d, "src/a.ts", "FAKE\n");
	put(d, "node_modules/pkg/.env");
	git(d, "add", ".gitignore", "src/a.ts");
	git(d, "commit", "-qm", "one");
	// The same with a gitignored .env in the project: a positive glob would read it, so only plain readers run there.
	const ignored = project("p68-ignored");
	git(ignored, "init", "-q");
	put(ignored, ".gitignore", ".env\n");
	put(ignored, ".env");
	put(ignored, "src/a.ts", "FAKE\n");
	git(ignored, "add", ".gitignore", "src/a.ts");
	git(ignored, "commit", "-qm", "one");

	const refusedGlobs = ["-g '*'", "-g 'n*'", "-g '.*'", "-g '{node_modules,x}'", "--glob '*'", "--glob=*", "--iglob 'N*'", "-g'*'", "-g '!x' -g '*'", "-g '*' -g '!src'", "-g 'src/**'", "-g '**'", "-g 'node_modules'", "-g 'node_modules/'", "-g '*.ts' -g '*'", "--hidden -g '*'", "-g '!node_modules' -g '*'", "-g '*' -g '!src/node_modules' -g '!.git'", "-g '*' -g '!node_modules' -g '!src/.git'", "-g '{n*,.git}'", "-g '*' -g '!node_modules/**' -g '!.git/**'", "-g '*' -g '!/node_modules' -g '!/.git'", "-g '*' -g '!NODE_MODULES' -g '!.git'", "-g '*' -g '!Node_Modules' -g '!.GIT'", "-g '*' -g '!node_modules/*' -g '!.git/*'", "-g 'app/*'", "-g 'a\\b' ", "-g '.g[i]t'"];
	test("rg with such a glob is asked about (person) and refused (crew)", async () => {
		for (const g of refusedGlobs) await both(bash(`rg ${g} FAKE`), d, g);
		await both(bash("rg -g '*' FAKE src"), d, "with a start");
		// #71 review N1: rg obeys the last of --glob-case-insensitive / --no-glob-case-insensitive, so a later --no- keeps !NODE_MODULES case-sensitive.
		await both(bash("rg --glob-case-insensitive --no-glob-case-insensitive -g '*' -g '!NODE_MODULES' -g '!.git' FAKE"), d, "--no-glob-case-insensitive last");
	});
	test("Pi's grep tool with such a glob", async () => {
		for (const glob of ["*", "n*", ".*", "{node_modules,x}", "**", "src/**"]) await both(grep({ pattern: "FAKE", glob }), d, glob);
		await both(grep({ pattern: "FAKE", glob: "*", path: "src" }), d, "with a path");
	});
	test("globs that cannot reach those folders run: *.ts, src/*.ts, negatives, the last match wins", async () => {
		for (const g of ["-g '*.ts'", "-g 'src/*.ts'", "-g '**/*.ts'", "-g '!node_modules'", "-g '*' -g '!node_modules' -g '!.git'", "-g '*.ts' -g '!*.min.js'", "-g '*' -g '!**/node_modules' -g '!.git/'", "-g '*' -g '!**/node_modules/**' -g '!.git'", "--glob-case-insensitive -g '*' -g '!NODE_MODULES' -g '!.git'", "--iglob '*' --iglob '!NODE_MODULES' --iglob '!.GIT'", "-g '{*.ts,*.tsx}'"]) {
			assert.ok(await runs(bash(`rg ${g} FAKE`), d), g);
		}
		for (const glob of ["*.ts", "src/*.ts", "**/*.ts"]) assert.ok(await runs(grep({ pattern: "FAKE", glob }), d), glob);
	});
	test("regression: these still run", async () => {
		const ro = async (c: string) => assert.deepEqual([(await decide(bash(c), d, {}, "No")).verdict, (await decide(bash(c), d, crewEnv)).verdict], [undefined, undefined], c);
		for (const c of ["git diff -- src", "grep -rn foo src", "rg --hidden FAKE", "rg FAKE", "rg -n FAKE src", "git status"]) await ro(c);
		for (const tool of [read("src/a.ts"), grep({ pattern: "FAKE" }), grep({ pattern: "FAKE", path: "src" }), grep({ pattern: "FAKE", path: "src/a.ts" })]) assert.ok(await runs(tool, d), JSON.stringify(tool));
		// A gitignored .env: rg --hidden and Pi's grep skip it, so they run; a positive glob reads it, so it is refused.
		for (const c of ["rg --hidden FAKE", "rg FAKE", "git diff -- src", "grep -rn foo src"]) assert.deepEqual([(await decide(bash(c), ignored, {}, "No")).verdict, (await decide(bash(c), ignored, crewEnv)).verdict], [undefined, undefined], c);
		assert.ok(await runs(grep({ pattern: "FAKE" }), ignored));
		await both(bash("rg -g '*' FAKE"), ignored, "a glob over a gitignored .env");
	});
	test("regression: skills load from outside the project with Pi's read and grep", async () => {
		const skill = join(base, "skills", "demo", "SKILL.md");
		put(base, "skills/demo/SKILL.md", "---\nname: demo\n---\n");
		for (const tool of [read(skill), grep({ pattern: "name", path: join(base, "skills") }), grep({ pattern: "name", path: skill })]) assert.ok(await runs(tool, d), JSON.stringify(tool));
	});
});

