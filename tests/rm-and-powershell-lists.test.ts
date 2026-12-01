import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { DANGEROUS, GATE_ROWS, commandVerdict, isDangerous, isReadOnly } from "../extensions/lib/gate-rules.ts";

const proj = mkdtempSync(join(tmpdir(), "npi-rm-ps-"));
after(() => rmSync(proj, { recursive: true, force: true }));
const rule = (command: string) => commandVerdict({ tool: "bash", input: { command }, cwd: proj, role: undefined, env: { CREW_HOME: join(proj, "crew-home") } }).rule;

describe("#112: `git rm --cached` keeps the files, so it is not the rm row", () => {
	test("git rm -r --cached is not dangerous", () => {
		for (const c of ["git rm -r --cached -- a b", "git rm -r --cached a", "git rm --cached -rf a", "git  rm -r a --cached"]) assert.equal(isDangerous(c), false, c);
		assert.equal(isDangerous("git rm -r '--cached' a"), true, "a quoted --cached is read as typed too, so it stays dangerous (fails closed)");
	});
	test("git rm that deletes files is its own row", () => {
		for (const c of ["git rm -r a", "git rm -rf a", "git rm -f a", "git rm --force a", "git rm --recursive a", "git rm -r -- --cached", "git rm -rf a; echo --cached", "git rm -rf a && git rm --cached b"]) {
			assert.equal(isDangerous(c), true, c);
			assert.equal(rule(c), "danger:git-rm", c);
		}
		assert.ok(GATE_ROWS.some((r) => r.id === "danger:git-rm" && r.kind === "danger"));
	});
	test("plain rm stays the rm row, also next to a git rm --cached", () => {
		for (const c of ["rm -rf a", "/bin/rm -rf a", "\\rm -rf a", "git rm --cached a && rm -rf b"]) {
			assert.equal(isDangerous(c), true, c);
			assert.equal(rule(c), "danger:rm-rf", c);
		}
	});
	test("an option that only ends in rm is not the rm command", () => assert.equal(isDangerous("docker run --rm -f x"), false));
});

describe("#114: rm with a long option, or an option after the operands", () => {
	for (const c of ["rm --recursive x", "rm --force x", "rm x --rec", "rm x -rf", "rm --r x", "rm --fo x", "RM -R x"]) {
		test(c, () => {
			assert.equal(isDangerous(c), true);
			assert.equal(rule(c), "danger:rm-rf");
		});
	}
	test("rm without -r or -f is not dangerous, as before", () => {
		for (const c of ["rm a.txt", "rm -i a", "rm -v a"]) assert.equal(isDangerous(c), false, c);
	});
	test("the rows still cover exactly what `DANGEROUS` covers", () => assert.equal(DANGEROUS.length, GATE_ROWS.filter((r) => r.kind === "danger").length - 3));
});

describe("#115: PowerShell reads `,` as an array and `@` as a splat", () => {
	test("a `,` or `@` outside quotes is not read-only in PowerShell", () => {
		for (const c of ["rg x a,--pre=prog", "rg x a, --pre=prog", "cat a,b", "rg x @a", "ls a@b"]) assert.equal(isReadOnly(c, proj, false), false, c);
	});
	test("inside quotes, or in bash, they stay text", () => {
		for (const c of ["rg x a", "rg 'a,b' x", 'rg "a@b" x']) assert.equal(isReadOnly(c, proj, false), true, c);
		assert.equal(isReadOnly("rg x a,b", proj, true), true, "bash reads a,b as one word");
	});
	// Windows PowerShell 5.1 passes `a,--pre=prog` as typed, but `a, --pre=prog` (and PowerShell 7, per the issue) as two words.
	test("real PowerShell gives a native program the two words", { skip: process.platform !== "win32" && "Windows only" }, () => {
		const script = join(proj, "argv.js");
		writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)))");
		const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `& '${process.execPath}' '${script}' a, --pre=prog`], { encoding: "utf8", timeout: 60_000 });
		assert.equal(r.status, 0, r.stderr);
		assert.deepEqual(JSON.parse(r.stdout.trim()), ["a", "--pre=prog"]);
		assert.equal(isReadOnly("rg x a, --pre=prog", proj, false), false);
	});
});
