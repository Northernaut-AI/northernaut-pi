import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { commandVerdict, folderWriterOperands, shellSegments } from "../extensions/lib/gate-rules.ts";

/**
 * #101 (ADR 0008 follow-up): a command that deletes, moves, empties or overwrites a folder is a Tier 2 write when the folder is the project, a Tier 2 path,
 * `.git`, or holds one; an operand the gate cannot resolve counts too (these commands only). The refusal is the `tier2` rule, with `danger:rm-rf` turned off or not.
 */
const root = mkdtempSync(join(tmpdir(), "folder-writers-"));
after(() => rmSync(root, { recursive: true, force: true }));
const crewHome = join(root, "crew-home");
mkdirSync(crewHome);
const tree = (name: string, files: string[], map?: string) => {
	const d = join(root, name);
	mkdirSync(d);
	for (const f of files) {
		mkdirSync(dirname(join(d, f)), { recursive: true });
		writeFileSync(join(d, f), "x\n");
	}
	if (map) writeFileSync(join(d, "risk-map.yml"), map);
	return d;
};
const FILES = ["lib/auth/x.ts", "lib/ok.ts", "src/a.ts", "dist/b.js", "node_modules/p/package.json", "tmp/z.txt", "build/x.js", "out/x.txt", "plain/.git/HEAD", "list.txt"];
/** A project with a risk-map.yml that lists `lib/auth/**`. */
const proj = tree("proj", FILES, "tier2:\n  - lib/auth/**\n");
/** A project with none: the defaults (`**\/auth/**`, `**\/package.json`...) apply. */
const plain = tree("plain", ["src/auth/x.ts", "src/ok.ts", "pkg/deep/er/auth/x.ts", "node_modules/p/package.json", "dist/b.js"]);
symlinkSync(join(proj, "lib"), join(proj, "shortcut"), "junction");

const OFF = JSON.stringify({ v: 1, off: ["danger:rm-rf", "danger:git-clean", "danger:find-delete", "danger:remove-item", "danger:rmdir-s"] });
const run = (command: string, cwd = proj, rules?: string, role: string | null = "worker") =>
	commandVerdict({ tool: "bash", input: { command }, cwd, role: role ?? undefined, env: { CREW_HOME: crewHome, ...(rules ? { CREW_COMMAND_RULES: rules } : {}) } });
const outcome = (command: string, cwd = proj, rules?: string) => {
	const v = run(command, cwd, rules);
	return [v.verdict, v.rule];
};

const FOLDER_WRITERS = [
	"rm -rf .", "rm -rf ./", "rm -rf `pwd`", "rm -rf ../proj", "rm -rf lib", "rm -r lib/", "rm -rf lib/auth", "rm -rf shortcut/", "rm -rf plain", "rm -R lib", "rm --recursive lib", "rm -rf -- lib",
	"rmdir lib", "mv lib x", "mv -t x lib", "mv -T lib x", "cp -r src lib", "cp -a src/ lib/", "cp -r -t lib src", "rsync -a --delete src/ lib/", "rsync -a --delete-after --exclude x src lib",
	"find lib -delete", "find . -name x -delete", "find -delete", "git clean -fd", "git clean -fdx", "git clean -fxd lib", "git -C lib clean -fd", "Remove-Item -Recurse lib",
	"bash -c 'rm -rf lib'", "cd lib && rm -rf .", "cd lib && rm -rf auth", "cd lib && git clean -fd", "true; rm -rf lib",
	"rm -rf \"$X\"", "rm -rf ~nobody/x", "rm -rf {1,2,3,4,5,6,7,8,9}{1,2,3,4,5,6,7,8,9}", "rm -rf *", "rm -rf l*",
];
// What the rules leave to Jev: no Tier 2 path in them or under them.
const NORMAL = [
	"rm -rf dist", "rm -rf node_modules", "rm -rf dist node_modules", "mv build out", "mv build dist/", "git clean -fd tmp/", "git clean -fd tmp build", "git clean -n", "git clean -fdn",
	"cp -r src dist", "rsync -a --delete src/ out/", "rm -rf lib/ok.ts", "rmdir tmp", "find tmp -delete", "find build -name '*.js' -delete", "rm -rf build/*", "cd src && ls", "cd tmp && rm -rf .", "cd src && git clean -fd", "Remove-Item -Recurse dist",
];

describe("#101 folder writers above a Tier 2 path", () => {
	test("each is refused under the tier2 rule with the danger rows turned off (an operand that cannot be resolved may be named outside or crew-state first, which refuse as well)", () => {
		for (const c of FOLDER_WRITERS) {
			const [verdict, rule] = outcome(c, proj, OFF);
			assert.deepEqual([verdict, ["tier2", "outside", "crew-state"].includes(String(rule))], ["refuse", true], `${c}: ${verdict} ${rule}`);
		}
		for (const c of ["rm -rf .", "rm -rf ./", "rm -rf `pwd`", "rm -rf ../proj", "rm -rf lib", "mv lib x", "rsync -a --delete src/ lib/", "git clean -fdx", "find lib -delete", "rm -rf $(pwd)"]) {
			assert.equal(run(c, proj, OFF).verdict, "refuse", c);
		}
		for (const c of ["rm -rf .", "rm -rf ./", "rm -rf `pwd`", "rm -rf ../proj", "rm -rf lib", "mv lib x", "rsync -a --delete src/ lib/", "git clean -fdx", "find lib -delete"]) assert.equal(run(c, proj, OFF).rule, "tier2", c);
	});
	test("each is refused with the danger rows on (rm -rf, git clean and find -delete keep their own rule; mv, cp and rsync are tier2)", () => {
		for (const c of FOLDER_WRITERS) assert.equal(run(c).verdict, "refuse", c);
				for (const c of ["mv lib x", "mv -t x lib", "cp -r src lib", "rsync -a --delete src/ lib/"]) assert.equal(run(c).rule, "tier2", c);
	});
	test("the same commands in a project with no risk-map.yml (default globs; a person's session too)", () => {
		for (const c of ["rm -rf src", "rm -rf src/auth", "rm -rf pkg", "mv src x", "rm -rf ."]) {
			assert.deepEqual(outcome(c, plain, OFF), ["refuse", "tier2"], c);
			assert.equal(run(c, plain, undefined, null).verdict, "refuse", c);
		}
		for (const c of ["rm -rf node_modules", "rm -rf dist", "mv dist out"]) assert.deepEqual(outcome(c, plain, OFF), ["judge", "jev"], c);
		assert.equal(run("rm -rf dist", plain, OFF, null).verdict, "refuse", "a person's session keeps asking for rm -rf (the rule row is the owner's, for crew only)");
	});
	test("normal cases keep going to Jev (danger rows off), and what is not a folder writer is unchanged", () => {
		for (const c of NORMAL) assert.deepEqual(outcome(c, proj, OFF), ["judge", "jev"], c);
		for (const c of ["ls lib", "cat lib/ok.ts", "git status", "echo `pwd`", "mkdir -p out/x"]) assert.notEqual(run(c, proj, OFF).rule, "tier2", c);
	});
	test("a folder writer after a cd that cannot be followed fails closed; one that can runs from there", () => {
		assert.equal(run("cd - && mv build out", proj, undefined, null).rule, "tier2", "a person's session (a crew role is stopped by crew-state first)");
		assert.equal(run("cd $X && rm -rf dist", proj, OFF).verdict, "refuse");
		for (const c of ["cd . && rm -rf lib", "cd lib/.. && git clean -fd"]) assert.equal(run(c, proj, OFF).rule, "tier2", `${c}: a cd that ends in the project folder`);
	});
	test("a folder too large to walk is a hit, not a pass", () => {
		const big = tree("big", Array.from({ length: 600 }, (_, i) => `all/d${i}/f.txt`));
		assert.equal(run("rm -rf all/d1", big, OFF).verdict, "judge");
		assert.equal(run("rm -rf all", big, OFF).verdict, "refuse", "a crew role is over its 500-call budget: asked about, not sent to Jev");
		assert.equal(run("mv all out", big, undefined, null).rule, "tier2", "a person's session has no budget: the walk's own limit");
	});
});

describe("folderWriterOperands", () => {
	const ops = (c: string) => folderWriterOperands(shellSegments(c)[0]);
	test("reads the folders each program writes", () => {
		assert.deepEqual(ops("rm -rf a b"), ["a", "b"]);
		assert.deepEqual(ops("rm -rf -- -a"), ["-a"]);
		assert.deepEqual(ops("mv a b c"), ["a", "b"]);
		assert.deepEqual(ops("mv -t d a b"), ["a", "b"]);
		assert.deepEqual(ops("cp -r a b"), ["b"]);
		assert.deepEqual(ops("cp a b"), []);
		assert.deepEqual(ops("rsync -a --delete --exclude x a b"), ["b"]);
		assert.deepEqual(ops("rsync -a a b"), []);
		assert.deepEqual(ops("rsync -a --delete a host:b"), []);
		assert.deepEqual(ops("find x y -name z -delete"), ["x", "y"]);
		assert.deepEqual(ops("find x -name z"), undefined);
		assert.deepEqual(ops("git clean -fd"), ["."]);
		assert.deepEqual(ops("git -C d clean -fd p"), ["d/p"]);
		assert.deepEqual(ops("git clean -n"), []);
		assert.deepEqual(ops("git status"), undefined);
		assert.deepEqual(ops("ls a"), undefined);
		assert.deepEqual(ops("sudo rm -rf a"), ["a"]);
		assert.deepEqual(ops("rd /s /q a"), ["a"]);
	});
});
