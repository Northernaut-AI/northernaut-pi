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
	"rmdir lib", "mv lib x", "mv -t x lib", "mv -T lib x", "cp -rT src lib", "cp -a src/. lib/", "cp -r -t lib/auth src/.", "rsync -a --delete src/ lib/", "rsync -a --delete-after --exclude x src/ lib",
	"find lib -delete", "find . -name x -delete", "find -delete", "git clean -fd", "git clean -fdx", "git clean -fxd lib", "git -C lib clean -fd", "Remove-Item -Recurse lib",
	"bash -c 'rm -rf lib'", "cd lib && rm -rf .", "cd lib && rm -rf auth", "cd lib && git clean -fd", "true; rm -rf lib",
	"rm -rf \"$X\"", "rm -rf ~nobody/x", "rm -rf {1,2,3,4,5,6,7,8,9}{1,2,3,4,5,6,7,8,9}", "rm -rf *", "rm -rf l*",
];
// What the rules leave to Jev: no Tier 2 path in them or under them.
const NORMAL = [
	"rm -rf dist", "rm -rf node_modules", "rm -rf dist node_modules", "mv build out", "mv build dist/", "git clean -fd tmp/", "git clean -fd tmp build", "git clean -n", "git clean -fdn",
	"cp -r src dist", "cp -r src lib", "cp -r src/x .", "cp -r src dir/", "cp -rt out lib", "rsync -a --delete src/ out/", "rsync -a --delete src lib", "rsync -an --delete src/ lib/", "rsync -a --delete --dry-run src/ lib/", "git clean -fdn lib", "git clean -fd -e x tmp", "cd tmp && find -delete", "rm -rf lib/ok.ts", "rmdir tmp", "find tmp -delete", "find build -name '*.js' -delete", "rm -rf build/*", "cd src && ls", "cd tmp && rm -rf .", "cd src && git clean -fd", "Remove-Item -Recurse dist",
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
				for (const c of ["mv lib x", "mv -t x lib", "cp -rT src lib", "rsync -a --delete src/ lib/"]) assert.equal(run(c).rule, "tier2", c);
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
		const big = tree("big", Array.from({ length: 5100 }, (_, i) => `all/d${i}/f.txt`));
		assert.deepEqual(outcome("rm -rf all", big, OFF), ["refuse", "tier2"], "a crew role: the walk's own limit (5000 folders), not the 500-call budget");
		assert.deepEqual(outcome("rm -rf all/d1", big, OFF), ["judge", "jev"]);
		const mid = tree("mid", Array.from({ length: 1200 }, (_, i) => `all/d${i}/f.txt`));
		assert.deepEqual(outcome("rm -rf all", mid, OFF), ["judge", "jev"], "1200 folders are walked (the crew call's own 500-call budget does not bound it)");
		assert.equal(run("mv all out", big, undefined, null).rule, "tier2", "a person's session has no budget: the walk's own limit");
	});
});

const OFF2 = JSON.stringify({ v: 1, off: ["danger:rm-rf", "danger:git-clean", "danger:find-delete", "danger:remove-item", "danger:rmdir-s", "danger:xargs-rm"] });
const ps = (command: string, rules = OFF2) => commandVerdict({ tool: "powershell", input: { command }, cwd: proj, role: "worker", env: { CREW_HOME: crewHome, CREW_COMMAND_RULES: rules } });
describe("#101 round 2: git clean, operands from input, -t in clusters, PowerShell movers and copiers", () => {
	test("every git clean with -d or -x that can delete is refused under tier2, whatever -f, -e and the pathspec say", () => {
		for (const c of ["git clean -fdx -e node_modules", "git clean -fdx --exclude node_modules", "git clean -fdx --exclude=node_modules", "git clean -fdxe node_modules", "git clean -fdx -enode_modules", "git clean -fd :/", "git clean -fd ':(top)'", "git clean -fdx ':!foo'", "git clean -fdx '^foo' :/", "git -c clean.requireForce=false clean -dx", "git -c x=y clean -fd", "git clean --forc -dx", "git clean --fo -d", "git clean -dx", "git clean -X", "git clean -xe tmp"]) {
			assert.deepEqual(outcome(c, proj, OFF2), ["refuse", "tier2"], c);
		}
		for (const c of ["git clean -fd tmp/", "git clean -fdx -e keep tmp", "git clean -fdn", "git clean -fd --dry-run", "git clean -fd --dr", "git clean -f", "git clean -fe x tmp"]) assert.deepEqual(outcome(c, proj, OFF2), ["judge", "jev"], c);
	});
	test("a folder writer fed from input is refused (fail closed), with xargs-rm and remove-item off", () => {
		for (const c of ["echo lib | xargs rm -rf", "ls | xargs -I{} rm -rf {}", "find . -type d | xargs rm -rf", "ls | xargs -0 mv -t x", "ls | xargs git clean -fd", "parallel rm -rf ::: lib", "ls | parallel -j2 rm -rf", "find tmp -ok rm -r {} ;", "find tmp -ok mv {} x ;"]) assert.equal(outcome(c, proj, OFF2)[0], "refuse", c);
		for (const c of ["echo tmp | xargs echo", "ls | xargs wc -l", "find tmp -ok ls {} ;"]) assert.notEqual(outcome(c, proj, OFF2)[1], "tier2", c);
		for (const c of ["Get-ChildItem lib | Remove-Item -Recurse", "ls tmp | Remove-Item -Recurse -Force", "gci | Move-Item -Destination x", "ls | ForEach-Object { Remove-Item $_ -Recurse }", "ls | % { Remove-Item -Recurse $_.FullName }"]) assert.equal(ps(c).verdict, "refuse", c);
		assert.deepEqual([ps("Remove-Item -Recurse dist").verdict, ps("Get-ChildItem tmp | Select-Object -First 1").verdict], ["judge", "judge"]);
	});
	test("-t and --target-directory in clusters, abbreviated and with =", () => {
		for (const c of ["mv -ft x lib", "mv -vt x lib", "mv --targ x lib", "mv --target-directory=x lib", "mv --t=x lib", "cp -rt lib/auth src/.", "cp -r --target=lib/auth src/.", "cp -rvt lib/auth src/.", "cp -r --target-directory lib/auth src/."]) assert.deepEqual(outcome(c, proj, OFF2), ["refuse", "tier2"], c);
		for (const c of ["cp -rt out lib", "cp -r --target=out lib", "mv -ft lib x", "mv --targ lib x", "cp -rt lib src"]) assert.deepEqual(outcome(c, proj, OFF2), ["judge", "jev"], c);
	});
	test("PowerShell Move-Item, Rename-Item and Copy-Item -Recurse (aliases, abbreviations, names and positions)", () => {
		for (const c of ["Move-Item lib x", "move-item -Path lib -Destination x", "MOVE lib x", "mi -Lit lib -Dest x", "mi -Destination x lib", "mi -Dest x lib", "Move-Item -LiteralPath:lib x", "Rename-Item lib x", "ren lib x", "rni -Path lib -NewName x", "Copy-Item -Recurse src lib/auth", "Copy-Item -Rec src/* lib -Destination lib/auth", "cpi -r src/. lib", "copy -r -Path src -Destination lib/auth", "Copy-Item src lib/auth -Recurse -Force"]) assert.deepEqual([ps(c).verdict, ps(c).rule === "tier2" || ps(c).rule === "outside"], ["refuse", true], c);
		for (const c of ["Move-Item build out", "mi build dist/x", "Rename-Item build b2", "Copy-Item -Recurse src lib", "Copy-Item -Recurse src out", "cpi src lib", "Copy-Item lib out", "Move-Item -Path build -Destination out"]) assert.deepEqual([ps(c).verdict, ps(c).rule], ["judge", "jev"], c);
	});
});

describe("folderWriterOperands", () => {
	const ops = (c: string) => folderWriterOperands(shellSegments(c)[0]);
	test("reads the folders each program writes", () => {
		assert.deepEqual(ops("rm -rf a b"), ["a", "b"]);
		assert.deepEqual(ops("rm -rf -- -a"), ["-a"]);
		assert.deepEqual(ops("mv a b c"), ["a", "b"]);
		assert.deepEqual(ops("mv -t d a b"), ["a", "b"]);
		assert.deepEqual(ops("cp -r a b"), ["b/a"]);
		assert.deepEqual(ops("cp -r a/ b/"), ["b/a"]);
		assert.deepEqual(ops("cp -r a/. b"), ["b"]);
		assert.deepEqual(ops("cp -rT a b"), ["b"]);
		assert.deepEqual(ops("cp -rt d a b"), ["d/a", "d/b"]);
		assert.deepEqual(ops("cp a b"), []);
		assert.deepEqual(ops("rsync -a --delete --exclude x a b"), ["b/a"]);
		assert.deepEqual(ops("rsync -a --delete a/ b"), ["b"]);
		assert.deepEqual(ops("rsync -an --delete a b"), []);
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
