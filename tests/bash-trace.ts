import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readOnlyParts, shellWords } from "../extensions/lib/gate-rules.ts";

const HARMLESS = /(?<=[ \t])(2>&1|2?>[ \t]*\/dev\/null)(?=[ \t\n;&|]|$)/g;
const assignment = (w: string, i: number, all: string[]) => /^[A-Z_]+=/.test(w) && all.slice(0, i).every((x) => /^[A-Z_]+=/.test(x));

/** A part's words as bash passes them: quotes dropped, and a word with `*`, `?` or `[` outside quotes replaced by what it matches in `dir` (itself when nothing matches). Read apart from the gate's own word code. */
function argv(part: string, dir: string): string[] {
	const out: string[] = [];
	let [cur, quote, glob, inWord] = ["", "", false, false];
	for (const c of `${part} `) {
		if (quote) quote === c ? (quote = "") : (cur += c);
		else if (c === "'" || c === '"') [quote, inWord] = [c, true];
		else if (c === " " || c === "\t") {
			const found = glob ? globSync(cur, { cwd: dir }).map((p) => p.replace(/\\/g, "/")).sort() : [];
			if (inWord) out.push(...(found.length ? found : [cur]));
			[cur, glob, inWord] = ["", false, false];
		} else {
			glob ||= /[*?[]/.test(c);
			cur += c;
			inWord = true;
		}
	}
	return out;
}

/**
 * The splitter differential of ADR 0008 decision 5: a fake `PATH` of stubs that print their argv and folder, so the parts real bash runs can be compared with the parts the gate allowed.
 * `root`: a folder for the stubs and the trace; `proj`: where the command runs.
 */
export function bashTrace(root: string, proj: string) {
	const bin = join(root, "stubs");
	const bash = process.platform === "win32" ? "bash" : (spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim() || "bash");
	mkdirSync(bin, { recursive: true });
	/** A stub for `name` that records `<folder> <program> <args>` in $TRACE and exits with $STUB_EXIT. */
	const stub = (name: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\nt=$(printf '\\t')\nl="ARGV$t$PWD$t\${0##*/}"\nfor a in "$@"; do l="$l$t$a"; done\nprintf '%s\\n' "$l" >>"$TRACE"\nexit "\${STUB_EXIT:-0}"\n`);
		chmodSync(join(bin, name), 0o755);
	};
	/** What the gate checked, as bash must run it: `ARGV <folder> <program> <args...>` for each part, following the cds as the gate does (by text). */
	function expected(command: string): string[] {
		let dir = proj;
		const out: string[] = [];
		for (const part of readOnlyParts(command.replace(HARMLESS, " "))!) {
			const words = argv(part, dir).filter((w, i, all) => !assignment(w, i, all));
			if (words[0] === "cd") dir = resolve(dir, words[1]);
			else out.push(["ARGV", dir, ...words].join("\t"));
		}
		return out.sort();
	}
	const trace = (command: string, exit: string) => {
		const file = join(root, "trace.txt");
		writeFileSync(file, "");
		spawnSync(bash, ["--noprofile", "--norc", "-c", command], { cwd: proj, encoding: "utf8", env: { PATH: bin, HOME: root, TRACE: file, STUB_EXIT: exit, LC_ALL: "C" } });
		return readFileSync(file, "utf8").split("\n").filter(Boolean).sort();
	};
	/**
	 * Whether the gate allowed `command` (`allowed`), and then: bash accepts it; with stubs that succeed bash runs exactly the gate's parts in the gate's folders (a `||` right side
	 * does not run, so only a subset there); with stubs that fail (exit 1, so `&&` and `||` take their other paths) it runs no part the gate did not check.
	 * A part bash runs in another folder than the gate followed (a `cd` that fails where the gate resolved the text) shows as an unexpected line.
	 */
	function agrees(command: string, allowed: (command: string) => boolean): boolean {
		if (!allowed(command)) return false;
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
	return { expected, trace, agrees };
}
