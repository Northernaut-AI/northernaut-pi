import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { GATE_ROWS, RealPaths, commandVerdict, isReadOnly, nestedRepoCommand, worktreeDelete, type CommandGateInput } from "../extensions/lib/gate-rules.ts";

/** crew#338, crew#335 and crew#389 (ADR 0010). */

const root = mkdtempSync(join(tmpdir(), "crew-repo-delete-"));
const crewHome = join(root, "crew-home");
const wt = join(crewHome, "worktrees", "j1");
const plain = join(root, "plain");
const outside = join(root, "outside");
for (const d of [wt, plain, outside, join(wt, "build", "deep"), join(wt, "cfg"), join(wt, "pkg"), join(wt, "main"), join(wt, ".git-real")]) mkdirSync(d, { recursive: true });
writeFileSync(join(wt, ".git"), "gitdir: /somewhere/.git/worktrees/j1\n"); // a linked worktree's .git is a file
mkdirSync(join(plain, ".git"));
writeFileSync(join(wt, "build", "deep", "a.js"), "x");
writeFileSync(join(wt, "cfg", ".env"), "KEY=1\n");
writeFileSync(join(wt, "pkg", "package.json"), "{}");
writeFileSync(join(wt, "main", "x.py"), "x\n");
writeFileSync(join(wt, "main", "tests.py"), "x\n");
writeFileSync(join(wt, ".env.example"), "");
writeFileSync(join(outside, "keep.txt"), "x");
let links = true;
try {
	symlinkSync(outside, join(wt, "out"), "junction");
} catch {
	links = false;
}
after(() => rmSync(root, { recursive: true, force: true }));

const env = { CREW_HOME: crewHome };
const verdict = (command: string, cwd = wt, role: string | null = "worker", more: Partial<CommandGateInput> = {}) =>
	commandVerdict({ tool: "bash", input: { command }, cwd, role: role ?? undefined, env, ...more });
const deletes = (command: string, cwd = wt, bash = true) => worktreeDelete(cwd, command, crewHome, [], new RealPaths(Infinity), bash);

describe("crew#338: sed -n <N[,M]>p and a grep pattern with \\| are read-only", () => {
	const ro = (c: string) => isReadOnly(c, wt, true, process.platform, new RealPaths(Infinity), true);
	test("the job's command, part by part and whole", () => {
		for (const c of ["sed -n 1,30p main/x.py", "sed -n '500,640p' main/x.py", 'grep -n "^class \\|^import" main/tests.py', 'grep -n "a\\(b\\)\\{2\\}\\+\\?" main/tests.py', "ls .env* 2>/dev/null"]) assert.equal(ro(c), true, c);
		const job = 'sed -n 1,30p main/x.py && sed -n 500,640p main/x.py && ls && grep -n "^class \\|^import" main/tests.py | head -60 && wc -l main/tests.py && ls .env* 2>/dev/null';
		assert.equal(ro(job), true);
		assert.deepEqual([verdict(job).verdict, verdict(job).rule], ["allow", "readonly"], "no Tier 2 refusal for ls .env* in a read-only compound");
	});
	test("every other sed and every other backslash in double quotes is not", () => {
		for (const c of ["sed -i s/a/b/ main/x.py", "sed -n 1p -i main/x.py", "sed -n 1w out main/x.py", "sed 1p main/x.py", "sed -n '/x/p' main/x.py", "sed -n -e 1p main/x.py"]) assert.equal(ro(c), false, c);
		// A kept `\` before `$`, a backtick, `"`, `\` or a newline is not kept by bash; before a letter, `.` or `/` it is a Windows path separator.
		for (const c of ['grep "a\\$b" main/x.py', 'grep "a\\`id\\`" main/x.py', 'grep "a\\.b" main/x.py', 'cat "cfg\\.env"', 'grep "a\\w" main/x.py', 'grep "a\\/b" main/x.py', 'grep a\\|b main/x.py']) assert.equal(ro(c), false, c);
	});
	test("sed's file words get cat's checks: a credential file stays refused", () => {
		for (const c of ["sed -n 1p cfg/.env", "cat cfg/.env"]) assert.equal(verdict(c).verdict, "refuse", c);
	});
});

describe("crew#335: a git repository inside the project is refused at the start for a crew role", () => {
	test("which commands make one", () => {
		for (const [c, want] of [["git clone https://x/y.git y", "git clone"], ["git init", "git init"], ["git -C sub init", "git init"], ["git worktree add .review-base HEAD", "git worktree add"], ["git -c core.x=1 worktree add -f .b HEAD", "git worktree add"], ["git submodule add https://x/y", "git submodule add"], ["ls && git init x", "git init"]] as const) assert.equal(nestedRepoCommand(c), want, c);
		for (const c of ["git clone --help", "git worktree add -h", "git commit -m init", "git log --grep clone", "git worktree list", "git worktree remove x", "git submodule status", "git status", "echo git init"]) assert.equal(nestedRepoCommand(c), undefined, c);
	});
	test("a crew role is refused with rule nested-repo; a person's session is not", () => {
		const v = verdict("git worktree add .review-base HEAD");
		assert.deepEqual([v.verdict, v.rule], ["refuse", "nested-repo"]);
		assert.match(v.note ?? "", /Nested repository \(git worktree add makes a git repository a step cannot remove again\)/);
		assert.notEqual(verdict("git worktree add .review-base HEAD", wt, null).rule, "nested-repo");
		assert.ok(GATE_ROWS.some((r) => r.id === "nested-repo" && r.locked && r.kind === "repo"));
	});
});

describe("crew#389: a plain rm inside crew's job worktree runs", () => {
	test("folders and files inside the worktree, with -r, -f and --", () => {
		for (const c of ["rm -r build", "rm -rf build/deep", "rm -fr build main/x.py", "rm -R -f build", "rm -r -- build", "rm -rf nothing-here"]) {
			assert.equal(deletes(c), true, c);
			assert.deepEqual([verdict(c).verdict, verdict(c).rule], ["allow", "worktree-delete"], c);
		}
		assert.ok(GATE_ROWS.some((r) => r.id === "worktree-delete" && r.locked && r.kind === "repo"));
		// The long options pass this check, and `isDangerous` matches them since #114, so they run here as the short ones do.
		assert.equal(deletes("rm --recursive --force build"), true);
		assert.deepEqual([verdict("rm --recursive --force build").verdict, verdict("rm --recursive --force build").rule], ["allow", "worktree-delete"]);
		assert.equal(verdict("rm --rec build").rule, "danger:rm-rf", "an abbreviation is not one of the plain options: it stays dangerous");
	});
	test(".git, a credential file, a Tier 2 path, the worktree itself or anything outside stays dangerous", () => {
		for (const c of ["rm -rf .git", "rm -rf .git-real/../.git", "rm -r cfg", "rm cfg/.env", "rm -r pkg", "rm -rf .", "rm -rf ..", "rm -rf /", `rm -rf ${outside}`, "rm -rf ../plain", "rm -rf build/", "rm -rf *", "rm -rf ~/x", "rm -rf $HOME", "rm -rf 'build'", "rm -rf build && ls", "rm -rf build; rm -rf ..", "rm -rf --no-preserve-root build", "rm -ri build", "rm -rf -d build", "rm -rf .env.example", "rm -rf"]) {
			assert.equal(deletes(c), false, c);
			assert.equal(verdict(c).verdict, "refuse", c);
		}
	});
	test("a link folder that leads out of the worktree", { skip: !links && "no symlinks" }, () => {
		assert.equal(deletes("rm -rf out/keep.txt"), false);
		assert.equal(deletes("rm -f out"), false, "the Tier 2 check reads where the link leads: out of the worktree, so it stays dangerous (fails closed)");
	});
	test("not in a crew worktree, or for a person: as before", () => {
		assert.equal(deletes("rm -rf build", plain), false, "a repo that is not under <CREW_HOME>/worktrees");
		assert.equal(verdict("rm -rf build", plain).rule, "danger:rm-rf");
		assert.equal(verdict("rm -rf build", wt, null).rule, "danger:rm-rf", "a person's session asks as before");
		assert.equal(worktreeDelete(wt, "rm -rf build", join(root, "other-home"), [], new RealPaths(Infinity), true), false, "another crew home");
	});
	test("crew's Tier 2 globs count, also with CREW_TIER2_OFF", () => {
		assert.equal(worktreeDelete(wt, "rm -rf build", crewHome, ["build/**"], new RealPaths(Infinity), true), false);
		assert.equal(worktreeDelete(wt, "rm -rf build", crewHome, { add: ["build/deep/*.js"], exclude: [], off: true }, new RealPaths(Infinity), true), false);
		assert.equal(worktreeDelete(wt, "rm -r cfg", crewHome, { add: [], exclude: [], off: true }, new RealPaths(Infinity), true), false, "a credential file needs no Tier 2 glob");
	});
	test("review C1: no . or .. segment, so a link followed by .. cannot leave the worktree", () => {
		for (const c of ["rm -rf build/../main", "rm -rf ./build", "rm -rf build/./deep", "rm -rf build//deep", "rm -rf out/../victim"]) {
			assert.equal(deletes(c), false, c);
			assert.equal(verdict(c).verdict, "refuse", c);
		}
	});
	test("review C2 and I2: the powershell tool gets neither the delete nor a read-only sed", () => {
		assert.equal(deletes("rm -r build", wt, false), false);
		assert.equal(verdict("rm -r build", wt, "worker", { tool: "powershell" }).rule, "danger:rm-rf");
		assert.equal(verdict("rm -r x,../../z", wt, "worker", { tool: "powershell" }).verdict, "refuse");
		assert.equal(isReadOnly("sed -n 1p x,-e,1wpackage.json", wt, false, process.platform, new RealPaths(Infinity), true), false);
		assert.equal(isReadOnly("sed -n 1p main/x.py", wt, false, process.platform, new RealPaths(Infinity), true), false, "no sed for PowerShell at all");
	});
	test("review I1: not while the owner's rules are unreadable, and not over an owner's ask row", () => {
		const unreadable = verdict("rm -r build", wt, "worker", { env: { ...env, CREW_COMMAND_RULES: JSON.stringify({ v: 2 }) } });
		assert.equal(unreadable.rule, "danger:rm-rf");
		const asked = verdict("rm -r build", wt, "worker", { env: { ...env, CREW_COMMAND_RULES: JSON.stringify({ v: 1, rows: [{ id: "rm", do: "ask", cmd: "rm *" }] }) } });
		assert.equal(asked.rule, "danger:rm-rf", "an ask row on rm keeps the person in the loop");
		const blocked = verdict("rm -r build", wt, "worker", { env: { ...env, CREW_COMMAND_RULES: JSON.stringify({ v: 1, rows: [{ id: "rm", do: "block", cmd: "rm *" }] }) } });
		assert.deepEqual([blocked.verdict, blocked.rule], ["refuse", "row:rm"]);
		const fine = verdict("rm -r build", wt, "worker", { env: { ...env, CREW_COMMAND_RULES: JSON.stringify({ v: 1 }) } });
		assert.equal(fine.rule, "worktree-delete", "readable rules with no row on rm: allowed");
	});
	test("a folder too large to walk stays dangerous (fails closed)", () => {
		assert.equal(worktreeDelete(wt, "rm -rf build", crewHome, [], new RealPaths(1), true), false);
	});
});
