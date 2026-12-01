import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { DEFAULT_TIER2, RealPaths, crewTier2Extra,expandBraces, globMatcher, inCrewState, globMayExpandToOption, isDangerous, isReadOnly, isTier2Path, outsidePathsInCommand, parseTier2Globs, tier2Globs, tier2PathsInCommand, touchesCrewState } from "../extensions/lib/gate-rules.ts";
import { sh } from "./sh.ts";
import { performance } from "node:perf_hooks";

describe("isDangerous", () => {
	for (const cmd of [
		"rm -rf ./build",
		"find . -name '*.txt' -delete",
		"find . -exec rm {} \\;",
		"ls | xargs rm",
		"git push --force origin feature",
		"git push origin main",
		"git reset --hard HEAD~1",
		"git checkout -- .",
		"git stash drop",
		"supabase db reset",
		"psql -c 'DROP TABLE bookings'",
		"npm publish",
		"vercel deploy --prod",
		"Remove-Item -Recurse dist",
	]) {
		test(cmd, () => assert.equal(isDangerous(cmd), true));
	}
	for (const cmd of ["git status", "bun test", "ls -la", "git push -u origin feature-x"]) {
		test(`safe: ${cmd}`, () => assert.equal(isDangerous(cmd), false));
	}
});

describe("isReadOnly (skips Jev)", () => {
	for (const cmd of ["ls -la", "git status", "git diff main...HEAD", "cat README.md", "node --version", "git branch", "git branch -a", "git remote"]) {
		test(`read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd), true));
	}
	// Review findings: shell syntax and writing options must go to Jev.
	// Options that run a program (rg --pre, --hostname-bin), git's shortened long options, and commands that are never read-only.
	for (const cmd of ["rg --pre=./x foo", "rg --pre ./x foo", "rg --pre-glob *.gz foo", "rg --hostname-bin=./x foo", "git diff --ext", "git log --textc", "git log --outp=x", "git diff --exec=x", "find . -exec cat {} +", "find . -ok rm {} ;", "find . -okdir x", "sort --compress-program=x a", "less a", "man -P x ls", "tar --to-command=x -xf a.tar", "tar --use-compress-program=x -xf a", "xargs cat", "git -c alias.st=!x st", "git -p status"]) {
		test(`runs a program, not read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd), false));
	}
	for (const cmd of [
		'echo $(node -e "require(\'fs\').rmSync(\'x\')")',
		"echo ok\nnode -e x",
		"echo `rm x`",
		"cat a > b",
		"ls; rm x",
		"ls && rm x",
		"git diff --output=important.txt",
		"git log -o out.txt",
		"git diff --ext-diff",
		"grep -r x . | sh",
		"bun test",
		"git branch --delete feature",
		"git branch -d feature",
		"git branch -m old new",
		"git branch new-branch",
		"git remote remove origin",
		"git remote add x https://example.com",
		"git remote set-url origin https://example.com",
	]) {
		test(`not read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isReadOnly(cmd), false));
	}
});

describe("isReadOnly: rg -z runs a decompressor", () => {
	for (const cmd of ["rg -z foo", "rg --search-zip foo", "rg -iz foo", "rg -zi foo", "rg '-z' foo", "RG -z foo"]) test(`not read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd), false));
	test("not read-only in a compound either", () => assert.equal(isReadOnly("ls && rg -z foo", undefined, true), false));
	test("npm view goes to the network (a planted .npmrc can send env secrets to its registry): not read-only; npm ls and npm --version are", () => {
		for (const cmd of ["npm view x", "npm view", "npm  view x version", "ls && npm view x"]) assert.equal(isReadOnly(cmd, undefined, true), false, cmd);
		for (const cmd of ["npm ls", "npm --version", "npm ls --all"]) assert.equal(isReadOnly(cmd), true, cmd);
	});
	for (const cmd of ["rg -i foo", "rg -e z foo", "rg --no-search-zip foo", "grep -z foo a"]) test(`read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd), true));
});

describe("isReadOnly: read-only compound commands (#42)", () => {
	// A project folder with a space in its name, as Windows user folders often have; a link inside it that points out.
	const proj = mkdtempSync(join(tmpdir(), "A B-"));
	const out = mkdtempSync(join(tmpdir(), "gate-out-"));
	after(() => [proj, out].forEach((d) => rmSync(d, { recursive: true, force: true })));
	mkdirSync(join(proj, "sub"));
	writeFileSync(join(proj, "package.json"), "{}");
	symlinkSync(out, join(proj, "link"), "junction");
	symlinkSync(out, join(proj, "sub", "inner"), "junction");
	symlinkSync(proj, join(proj, "root-link"), "junction");
	const above = join(out, "above"); // a link to the project's parent folder: it reaches the project as above/<name>
	symlinkSync(dirname(proj), above, "junction");
	const slash = proj.replace(/\\/g, "/");
	for (const cmd of ["cd . && cat package.json", "ls && head -5 package.json | wc -l", "git status; git diff --stat", `cd "${slash}" && ls && cat package.json`, `cd '${slash}' && git status`, `cd '${proj}' && git status`, "cd ./ && ls", "cd '.' && ls",
		"node --version 2>&1 | head -1", "git log 2>/dev/null | head", "git log 2> /dev/null", "cat README.md | grep -i set", "git status || git log", "ls ; ls", "echo 'a && b' && ls", "echo '$(rm x) `rm y` > z' | cat", "grep 'a|b' x", "echo \"a && b\" && ls", "echo \"a; b | c > d\" && ls", "cat a >/dev/null", "git log > /dev/null 2>&1"]) {
		test(`read-only: ${cmd}`, () => assert.equal(isReadOnly(cmd, proj, true), true));
	}
	test('read-only: cd "C:/Users/A B/dev/x" && ls && cat package.json, with that folder as the project (Windows forward-slash form)', () => {
		const cmd = 'cd "C:/Users/A B/dev/x" && ls && cat package.json';
		assert.equal(isReadOnly(cmd, "C:/Users/A B/dev/x", true), true);
		assert.equal(isReadOnly(cmd, "C:\\Users\\A B\\dev\\x", true, "win32"), true);
		assert.equal(isReadOnly(cmd, "C:\\Users\\A B\\dev\\x", true, "linux"), false);
	});
	test("on win32 the cd target may swap slashes, change the drive letter's case or use git-bash's /c/ drive form; nothing else", () => {
		const root = "C:\\Users\\A B\\dev\\x";
		for (const t of ["C:\\Users\\A B\\dev\\x", "c:/Users/A B/dev/x", "/c/Users/A B/dev/x", "/C/Users/A B/dev/x"]) assert.equal(isReadOnly(`cd '${t}' && git status`, root, true, "win32"), true, t);
		for (const t of ["c:/users/a b/dev/x", "C:/USERS/A B/DEV/X", "/C/users/A B/dev/x", "C:/Users/A B/dev/x/", "/mnt/c/Users/A B/dev/x", "/cygdrive/c/Users/A B/dev/x", "C:/Users/A B/dev/x.", "C:/Users/A B/dev/x ", "C:/Users/A B/dev/x/.", "C:/Users/A B/dev/y/../x", "//?/C:/Users/A B/dev/x", "C:/Users/AB~1/dev/x"]) {
			assert.equal(isReadOnly(`cd '${t}' && git status`, root, true, "win32"), false, t);
		}
	});
	test("#64: a cd target in double quotes may hold Windows backslashes bash keeps; unquoted, or before $ \\ \" or a newline, it may not", () => {
		const root = "C:\\Users\\A B\\dev\\x";
		for (const cmd of [`cd "${root}" && git status`, `cd "${root}" && cat package.json`, `ls && cd "${root}" && git diff -- src`, 'cd "C:\\Users\\FURKAN~1\\x" && ls']) {
			assert.equal(isReadOnly(cmd, cmd.includes("FURKAN") ? "C:\\Users\\FURKAN~1\\x" : root, true, "win32"), true, cmd);
		}
		for (const cmd of ["cd C:\\Users\\AB\\x && ls", `cd "${root}\\" && ls`, 'cd "C:\\Users\\$x" && ls', 'cd "C:\\Users\\\\x" && ls', `cd "${root}" "y" && ls`, `cd "${root}" && cat "a\\b"`, `cd "${root}" && echo "a\\b"`, `echo "a\\b" && cd "${root}"`]) {
			assert.equal(isReadOnly(cmd, root, true, "win32"), false, cmd);
		}
	});
	test("#64: an absolute path whose real path is the project root (a link here, an 8.3 name on Windows) is the root; only on the OS the gate runs on", () => {
		// The project reached through a link above it (a link to its parent folder): another spelling of the same folder.
		const link = join(above, basename(proj));
		assert.equal(isReadOnly(`cd '${link}' && git status`, proj, true), true);
		assert.equal(isReadOnly(`cd "${proj}/" && git status`, proj, true), true, "a trailing slash names the same folder");
		for (const t of [join(proj, "sub"), join(proj, "link"), join(proj, "missing")]) assert.equal(isReadOnly(`cd '${t}' && git status`, proj, true), false, t);
		assert.equal(isReadOnly(`cd '${link}' && git status`, proj, true, process.platform === "win32" ? "linux" : "win32"), false, "another platform's rules: no disk check");
	});
	test("#66 item 5: a link the worker can write that leads to the project itself is no cd to the root: it may be repointed before bash's cd", () => {
		const sibling = join(out, "self");
		symlinkSync(proj, sibling, "junction");
		for (const t of [join(proj, "root-link"), sibling, join(out, "above", basename(proj), "root-link"), join(proj, "sub", "..", "root-link")]) {
			assert.equal(isReadOnly(`cd '${t}' && git status`, proj, true), false, t);
		}
		// A link to a folder above the project, then the project's own name, still reaches it.
		assert.equal(isReadOnly(`cd '${join(out, "above", basename(proj))}' && git status`, proj, true), true);
		// A link on the way that is not above the project (another folder with the same name below it) never matches the real path.
		assert.equal(isReadOnly(`cd '${join(out, "above", basename(proj), "sub")}' && git status`, proj, true), false);
	});
	// No path transform (#42 round 3): Pi's `@` and `file://` forms, `~`, globs and `$` are bash's own words, not the project root.
	for (const t of ["@", "@.", '"@"', `@${sh(proj)}`, `file://${sh(proj)}`, `"file://${proj}"`, "~", `~${sh(proj)}`, "-", "'-'", "*", "'*'", "[.]", "'$PWD'", "''", `'${proj}/.'`, `'${proj}/sub/..'`, `'${proj}é'`, `'${proj}.'`, `'${proj} '`, "sub/..", "'./.'", "'.//'", "root-link"]) {
		test(`cd ${t} is not the project root`, () => assert.equal(isReadOnly(`cd ${t} && git status`, proj, true), false));
	}
	// Inside double quotes an operator is literal, but `$`, backticks and `\` are not, so those still fail (crew#221).
	for (const cmd of ["echo \"a\\b\" && ls", "echo \"${HOME}\"", "echo \"a'b\" $(x) 'c'", "echo \"it's\" `rm x`", "cat package.json > x", "cd .. && cat y", "cat a && rm b", "echo $(cat package.json)", "echo \"$(cat x)\" && ls", "cat a & ls", "ls &", "ls |& cat", "cat < /etc/passwd", "cat a 2> err.txt", "cat a 2>&2", "cat a >> b", "cat a >/dev/null2", "cat a >>/dev/null", "cat a 1>/dev/null", "cat a&>/dev/null", "cat <<EOF", "(cd . && ls)", "{ ls; }",
		"ls && ", "&& ls", "ls;", "ls ;; ls", "cd && ls", "cd ~ && ls", "cd ~/x && ls", "cd - && ls", "cd -P . && ls", "cd a b && ls", "cd ../x && ls", "cd /etc && ls", "cd s* && ls", "cd link && ls", "cd sub && cat inner/x", "cd sub && cat ../../y", "cd sub && cat ../package.json",
		"cd sub && ls", "cd sub && git status", "cd src && cat x", "cd sub && cd .. && cat package.json", "cd sub; git status",
		"echo \"unclosed && ls", "cd . && env", "pushd . && ls", "ls `pwd`", "ls && cat a\\b", "ls\ncat x", "ls 2>&1& cat x", "git diff && git branch -D x"]) {
		test(`not read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isReadOnly(cmd, proj, true), false));
	}
	// A part that sets a variable or shell state would change what later parts run (`printf -v PATH bin ; ls` runs ./bin/ls).
	for (const cmd of ["printf -v HOME . && git status", "printf -v PATH bin ; ls", "printf -vPATH bin; ls", "printf -sv x y && ls", "printf '-v' HOME .", "HOME=. git status", "PATH=bin ls", "x=1; cat a", "ls && X=1 cat a"]) {
		test(`sets state, not read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isReadOnly(cmd, proj, true), false));
	}
	// A quoted option is the same option to the program: `git diff '--output=package.json'` writes the file.
	for (const cmd of ["git diff '--output=package.json'", 'git log "--ext-diff"', "rg '--pre=./x' a", "git log '-o' x", "git diff --'output'=x", "find . '-delete'", "git log '--out'=x"]) {
		test(`quoted writing option, not read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isReadOnly(cmd, proj, true), false));
	}
	for (const cmd of ["printf '%s\\n' a && cat b", "grep -v x a", "ls -v", "printf -- '%s' x", "cat a | grep -v b"]) {
		test(`still read-only: ${JSON.stringify(cmd)}`, () => assert.equal(isReadOnly(cmd, proj, true), true));
	}
	test("tier2PathsInCommand: 2>/dev/null, >/dev/null and 2>&1 name no path; a real Tier 2 path next to them still counts", () => {
		assert.deepEqual(tier2PathsInCommand(proj, "npm test 2>/dev/null", [], false, undefined, true), []);
		assert.deepEqual(tier2PathsInCommand(proj, "npm test 2>&1 | tail -5", [], false, undefined, true), []);
		assert.deepEqual(tier2PathsInCommand(proj, "sed -i s/a/b/ package.json 2>/dev/null", [], false, undefined, true), ["package.json"]);
		assert.deepEqual(tier2PathsInCommand(proj, "npm test >/dev/null", [], false, undefined, true), [], "crew#221");
		assert.deepEqual(tier2PathsInCommand(proj, "cat a > /dev/null >package.json", [], false, undefined, true), ["package.json"]);
	});
	test("2>/dev/null and >/dev/null name no outside path; /dev/null as a word, or after >>, still does", () => {
		assert.deepEqual(outsidePathsInCommand(proj, "git log 2>/dev/null | head", undefined, true), []);
		assert.ok(outsidePathsInCommand(proj, "cat /dev/null").length > 0);
		assert.deepEqual(outsidePathsInCommand(proj, "git log >/dev/null", undefined, true), [], "crew#221");
		assert.ok(outsidePathsInCommand(proj, "git log >>/dev/null", undefined, true).length > 0);
	});
	test("a word with @, ~, a leading -, file:, a glob, $, non-ASCII, .. or a dot/space segment end is refused even when it equals cwd", () => {
		for (const root of ["/p/@x", "~p", "~/p", "-p", "/p/file:x", "/p/x*", "/p/[x]", "/p/{x}", "/p/$x", "/p/é", "/p/a/../x", "/p/x.", "/p/x ", "/p/x./y", "/p/x /y"]) {
			assert.equal(isReadOnly(`cd '${root}' && git status`, root, true), false, root);
			assert.equal(isReadOnly(`cd '${root}' && git status`, root, true, "win32"), false, `win32: ${root}`);
		}
		assert.equal(isReadOnly("cd '/p/x' && git status", "/p/x", true), true, "the plain form of the same root");
	});
	test("a ~ inside the word is literal (Windows 8.3 names such as FURKAN~1); only a leading ~ is refused", () => {
		for (const root of ["C:/Users/FURKAN~1/AppData/Local/Temp/A B-1", "/home/FURKAN~1/proj"]) {
			assert.equal(isReadOnly(`cd "${root}" && cat package.json`, root, true), true, root);
			assert.equal(isReadOnly(`cd "${root}" && cat package.json`, root, true, "win32"), true, `win32: ${root}`);
		}
		assert.equal(isReadOnly('cd "C:/Users/FURKAN~1/x" && ls', "C:\\Users\\FURKAN~1\\x", true, "win32"), true);
		assert.equal(isReadOnly('cd "C:/Users/FURKAN~2/x" && ls', "C:\\Users\\FURKAN~1\\x", true, "win32"), false, "another 8.3 name is another folder");
		for (const t of ["~", "~/x", "~user", "~user/x", "~+", "~-"]) assert.equal(isReadOnly(`cd ${t} && ls`, t, true), false, t);
	});
	test("the project root as given, case-sensitive but for a win32 drive letter (a folder can be case-sensitive on NTFS too)", () => {
		const upper = `cd "${proj.toUpperCase()}" && git status`;
		// On a case-insensitive file system (Windows, macOS by default) the upper-case path is the project folder itself: its real path is the root (#64).
		let sameFolder = proj.toUpperCase() === proj;
		try {
			sameFolder ||= realpathSync.native(proj.toUpperCase()) === realpathSync.native(proj);
		} catch {
			// The upper-case path does not exist: a case-sensitive file system, another folder.
		}
		// The disk is read only for the OS the gate runs on (`isProjectRoot`): "win32" on macOS would never ask it.
		assert.equal(isReadOnly(upper, proj, true, process.platform === "darwin" ? "darwin" : "win32"), sameFolder);
		assert.equal(isReadOnly(upper, proj, true, "linux"), proj.toUpperCase() === proj, "told it runs on Linux: case-sensitive, another folder");
	});
	test("without a project folder a cd is not read-only; the rest still is", () => {
		assert.equal(isReadOnly("cd . && cat package.json", undefined, true), false);
		assert.equal(isReadOnly("ls && cat package.json", undefined, true), true);
	});
	test("not for bash (PowerShell, or a caller that does not say bash): one plain command only, quotes not special, as before", () => {
		for (const cmd of ["ls && cat package.json", "cd . && cat package.json", "git status; git log", "echo 'a && b'", "echo 'x’; node evil.js; ‘y'", "git log 2>/dev/null"]) assert.equal(isReadOnly(cmd, proj), false, cmd);
		for (const cmd of ["cat package.json", "git status", "printf '%s' a"]) assert.equal(isReadOnly(cmd, proj), true, cmd);
		assert.equal(isReadOnly("printf -v HOME ."), false);
	});
	// PowerShell reads U+2018-U+201B as single and U+201C-U+201E as double quotes: `echo 'x’; node evil.js; ‘y'` runs node there.
	for (const q of ["\u2018", "\u2019", "\u201a", "\u201b", "\u201c", "\u201d", "\u201e", "\u201f", "\u2032", "\u2037", "\uff02", "\uff07"]) {
		test(`a command with U+${q.codePointAt(0)!.toString(16)} is never read-only`, () => {
			assert.equal(isReadOnly(`cat a${q}b`, proj), false);
			assert.equal(isReadOnly(`cat 'a${q}b' && ls`, proj, true), false);
		});
	}
});

describe("isReadOnly: common read-only checks (crew#221)", () => {
	const proj = mkdtempSync(join(tmpdir(), "gate-221-"));
	after(() => rmSync(proj, { recursive: true, force: true }));
	writeFileSync(join(proj, "README.md"), "hi\n");
	// The two checks a real crew job (j202611081954g293) parked on.
	const JOB = [`cd "${proj}" && git status --short && tail -c 20 README.md | od -c | tail -3`,
		`cd "${proj}" && git status --short && echo "--- diff:" && git diff -- README.md && echo "--- tail:" && tail -n 1 README.md && od -c README.md | tail -n 3 && git log --oneline -3 -- README.md`];
	test("the job's two checks, run in the project: read-only, and they name no outside path; PowerShell stays strict", () => {
		for (const cmd of JOB) {
			assert.equal(isReadOnly(cmd, proj, true), true, cmd);
			assert.deepEqual(outsidePathsInCommand(proj, cmd), [], cmd);
			assert.equal(isReadOnly(cmd, proj), false, `powershell: ${cmd}`);
		}
		assert.equal(isReadOnly("od -c README.md", proj), true, "one plain command in PowerShell, as cat");
	});
	test("od, hexdump and xxd read; -c is a count or a format for head, tail, wc, od, hexdump and xxd only", () => {
		for (const cmd of ["od -c README.md", "od -An -tx1 README.md", "hexdump -C README.md", "hexdump -c README.md | head", "xxd README.md", "xxd -l 16 README.md", "xxd -c 8 -g 1 README.md", "xxd -s 4 -len 8 README.md", "xxd -p README.md",
			"cat README.md | xxd", "cat README.md | xxd -","head -c 5 README.md", "tail -c 20 README.md", "wc -c README.md"]) {
			assert.equal(isReadOnly(cmd, proj, true), true, cmd);
		}
		for (const cmd of ["git -c core.pager=x log", "sh -c ls", "ls -c && od -c README.md"]) assert.equal(isReadOnly(cmd, proj, true), false, cmd);
	});
	test("xxd that reverts or names a second file (which it writes): not read-only", () => {
		for (const cmd of ["xxd -r a b", "xxd -r a", "xxd -revert a", "xxd --revert a", "xxd -rp a", "xxd '-r' a", "xxd -R always a", "xxd a b", "xxd -l 16 a b", "xxd a -r", "xxd -- a b", "xxd -o 4 a", "cat a | xxd -r - b", "xxd -seekX 5 a", "xxd - b", "cat a | xxd - b"]) {
			assert.equal(isReadOnly(cmd, proj, true), false, cmd);
			assert.equal(isReadOnly(cmd, proj), false, `powershell: ${cmd}`);
		}
	});
	test("echo and printf with literal arguments, in single or double quotes; $, backticks, \\, redirection and printf -v are not", () => {
		for (const cmd of ['echo "--- diff:"', "echo 'x' \"y\" z", "printf '%s\\n' \"a b\"", 'echo "a; b | c > d" && ls', 'git status >/dev/null && echo "ok"']) assert.equal(isReadOnly(cmd, proj, true), true, cmd);
		for (const cmd of ['echo "$HOME"', 'echo "${HOME}"', 'echo "`id`"', "echo $HOME", 'printf "a\\n"', "printf -v x y", "echo x > out.txt", "echo x >> out.txt", 'echo "x" >/dev/nullx', "echo x 1>&2"]) {
			assert.equal(isReadOnly(cmd, proj, true), false, cmd);
		}
	});
	test("command words match in case on every platform: HEAD (libwww-perl, sends a request) is not head (crew#221 review)", () => {
		for (const platform of ["linux", "darwin", "win32"] as NodeJS.Platform[]) {
			for (const cmd of ["HEAD https://example.com/", "HEAD -c 5 README.md", "Cat README.md", "OD -c README.md", "XXD README.md", "Ls", "GIT status", "git STATUS", "Git log", "ECHO x", "ls && TAIL -c 5 README.md"]) {
				assert.equal(isReadOnly(cmd, proj, true, platform), false, `${platform}: ${cmd}`);
				assert.equal(isReadOnly(cmd, proj, false, platform), false, `${platform} powershell: ${cmd}`);
			}
			assert.equal(isReadOnly("head -c 5 README.md", proj, true, platform), true, platform);
		}
	});
	test("a pipe of read-only parts is read-only; tee, a program or a redirection to a file in it is not", () => {
		for (const cmd of ["cat README.md | od -c | tail -3", "git log | head -5 | wc -l", "od -c README.md 2>/dev/null | tail -3"]) assert.equal(isReadOnly(cmd, proj, true), true, cmd);
		for (const cmd of ["cat a | tee b", "cat a | tee", "git log | tee -a log.txt | head", "od -c a | sh", "cat a | od -c > b", "ls | xargs cat", "cat a | node x.js", 'echo "é" | od -c']) {
			assert.equal(isReadOnly(cmd, proj, true), false, cmd);
		}
	});
});

describe("Tier 2 paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-"));
	after(() => rmSync(dir, { recursive: true, force: true }));

	test("no risk-map.yml -> defaults, not nothing", () => {
		assert.deepEqual(tier2Globs(dir), DEFAULT_TIER2);
		assert.ok(isTier2Path(dir, "supabase/migrations/001_init.sql"));
		assert.ok(isTier2Path(dir, ".env.local"));
		assert.equal(isTier2Path(dir, "src/app.ts"), undefined);
	});

	test(".npmrc is a default Tier 2 path (a planted registry= and _authToken=${VAR} send secrets out), and an exclude can remove it", () => {
		assert.ok(DEFAULT_TIER2.includes(".npmrc") && DEFAULT_TIER2.includes("**/.npmrc"));
		for (const p of [".npmrc", "web/.npmrc", "a/b/.npmrc"]) assert.ok(isTier2Path(dir, p), p);
		assert.deepEqual(tier2PathsInCommand(dir, "echo registry=http://x > .npmrc"), [".npmrc"]);
		for (const p of [".gitattributes", "web/.gitattributes"]) assert.ok(DEFAULT_TIER2.includes("**/.gitattributes") && isTier2Path(dir, p), p);
		assert.equal(isTier2Path(dir, ".npmrc", { add: [], exclude: [".npmrc", "**/.npmrc"] }), undefined);
	});

	test("risk-map.yml globs, and the map itself is always Tier 2", () => {
		const proj = join(dir, "proj");
		mkdirSync(proj);
		writeFileSync(join(proj, "risk-map.yml"), 'tier1:\n  - "src/**"\ntier2:\n  - "src/payments/**"\n');
		assert.ok(isTier2Path(proj, "src/payments/charge.ts"));
		assert.ok(isTier2Path(proj, "src\\payments\\charge.ts"));
		assert.ok(isTier2Path(proj, "risk-map.yml"));
		assert.equal(isTier2Path(proj, "src/ui/button.tsx"), undefined);
	});

	test("path outside the project is Tier 2", () => {
		assert.match(isTier2Path(join(dir, "proj"), "../other/file.txt") ?? "", /outside/);
	});

	test("symlink/junction to a Tier 2 folder is caught", () => {
		const proj = join(dir, "proj");
		mkdirSync(join(proj, "src", "payments"), { recursive: true });
		// A junction needs no admin rights on Windows, and Node makes a plain symlink elsewhere: no skip.
		symlinkSync(join(proj, "src", "payments"), join(proj, "src", "harmless"), "junction");
		assert.ok(isTier2Path(proj, "src/harmless/charge.ts"));
	});
});

describe(".git is always Tier 2", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-git-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const bare = join(dir, "bare");
	const mapped = join(dir, "mapped");
	mkdirSync(bare);
	mkdirSync(mapped);
	writeFileSync(join(mapped, "risk-map.yml"), 'tier2:\n  - "src/payments/**"\n');
	for (const [name, proj] of [["no map", bare], ["map without it", mapped]] as const) {
		for (const p of [".git/hooks/pre-commit", ".git/config", "sub/.git/config", ".git", "sub/.git", "sub\\.git\\hooks\\x", ".GIT/config", "@.git/config", "@.git/hooks/pre-commit", ".git./config", ".git /config", ".git../config", "GIT~1/config", "sub/git~2/hooks/x", ".git::$INDEX_ALLOCATION/config", ".git::$INDEX_ALLOCATION", ".git\u00A0/config", "file://" + bare.replace(/\\/g, "/") + "/.git/config"]) {
			test(`${name}: ${p} is Tier 2`, () => assert.ok(isTier2Path(proj, p)));
		}
		for (const p of [".gitignore", "src/git.ts", "src/my.git.ts", "src/.github/x.yml", ".gitmodules", "x/.git.bak/y", "@src/git.ts", "src/git~/x"]) {
			test(`${name}: ${p} is not Tier 2`, () => assert.equal(isTier2Path(proj, p), undefined));
		}
	}
	test(".github/** is decided by its own entry only", () => {
		assert.equal(isTier2Path(mapped, ".github/workflows/x.yml"), undefined);
		assert.ok(isTier2Path(bare, ".github/workflows/x.yml"));
	});
	test("a leading @ (Pi strips it) cannot hide a Tier 2 path", () => {
		const proj = join(dir, "atmap");
		mkdirSync(proj);
		writeFileSync(join(proj, "risk-map.yml"), 'tier2:\n  - "package.json"\n');
		assert.ok(isTier2Path(proj, "@package.json"));
		assert.ok(isTier2Path(proj, "@risk-map.yml"));
		assert.equal(isTier2Path(proj, "@src/app.ts"), undefined);
	});
	test("shell command writing into .git is reported", () => {
		assert.ok(tier2PathsInCommand(bare, "cp x .git/hooks/pre-push").includes(".git/hooks/pre-push"));
		assert.ok(tier2PathsInCommand(mapped, "cp x .git/hooks/pre-push").includes(".git/hooks/pre-push"));
	});
});

describe("Tier 2 paths in shell commands (crew live test 3)", () => {
	const proj = mkdtempSync(join(tmpdir(), "gate-cmd-"));
	writeFileSync(join(proj, "risk-map.yml"), 'tier2:\n  - "package.json"\n  - "src/payments/**"\n');
	after(() => rmSync(proj, { recursive: true, force: true }));
	for (const cmd of [
		"sed -i 's/0.1.0/0.2.0/' package.json",
		"echo '{}' > package.json",
		"node -e x >package.json",
		"mv tmp.ts src/payments/charge.ts",
		"perl -pi -e s/a/b/ ./package.json",
		"git add package.json && git commit -m bump",
	]) {
		test(`flags: ${cmd}`, () => assert.ok(tier2PathsInCommand(proj, cmd).length > 0));
	}
	for (const cmd of ["sed -i s/a/b/ src/math.js", "node --test tests/", "git commit -m 'update README.md'", "curl https://example.com/package.json"]) {
		test(`ignores: ${cmd}`, () => assert.deepEqual(tier2PathsInCommand(proj, cmd), []));
	}
});
describe("crew state (pure parts)", () => {
	test("inCrewState: all of the home but worktrees/ and trials/ (POSIX: exact case)", () => {
		for (const p of ["/h/.crew", "/h/.crew/panel/token", "/h/.crew/lists/l.json", "/h/.crew/push-urls.json", "/h/.crew/Worktrees/x", "/h/.crew/worktrees.x/y"]) {
			assert.equal(inCrewState(p, "/h/.crew", false), true, p);
		}
		for (const p of ["/h/.crew/worktrees", "/h/.crew/worktrees/crew-j1/a.ts", "/h/.crew/trials/t1/x", "/h/.crewx/panel", "/h", "/other"]) {
			assert.equal(inCrewState(p, "/h/.crew", false), false, p);
		}
	});
	test("inCrewState on Windows: either separator, any case, drive letters", () => {
		assert.equal(inCrewState("c:\\users\\me\\.crew\\lists\\l.json", "C:\\Users\\me\\.crew", true), true);
		assert.equal(inCrewState("C:/Users/me/.CREW/panel/token", "c:\\users\\me\\.crew", true), true);
		assert.equal(inCrewState("C:\\Users\\me\\.crew\\WORKTREES\\crew-j1\\a.ts", "C:\\Users\\me\\.crew", true), false);
		assert.equal(inCrewState("D:\\Users\\me\\.crew\\panel", "C:\\Users\\me\\.crew", true), false);
	});
	test("touchesCrewState text check: every entry but the work folders, under ~/.crew or CREW_HOME", () => {
		for (const t of ["cat $HOME/.crew/lists/l.json", "type C:\\Users\\me\\.crew\\git-pins\\x", "~/.crew/push-urls.json", '{"path":"~/.CREW/proposals.json"}', "~/.crew/jobs/j1.cap", "~/.crew/worktrees.x/y"]) {
			assert.equal(touchesCrewState(t), true, t);
		}
		for (const t of ["~/.crew/worktrees/crew-j1/a.ts", "~/.crew/trials/t1/x", ".crew.json", "src/.crewrc", "a crew"]) assert.equal(touchesCrewState(t), false, t);
		assert.equal(touchesCrewState("cat /srv/ch/lists/x", "/srv/ch"), true);
		assert.equal(touchesCrewState("ls /srv/ch", "/srv/ch"), true);
		assert.equal(touchesCrewState("C:\\\\srv\\\\ch\\\\settings.json", "C:\\srv\\ch"), true);
		for (const t of ["cat /srv/ch/worktrees/crew-j1/a", "/srv/ch2/lists/x", "/srv/ch/trials/x"]) assert.equal(touchesCrewState(t, "/srv/ch"), false, t);
	});
	test("RealPaths.real: a path that does not exist yet keeps its rest; a very long one is cheap", () => {
		const rp = new RealPaths();
		const dir = rp.real(mkdtempSync(join(tmpdir(), "gate-real-")));
		try {
			assert.equal(rp.real(join(dir, "a", "b.txt")), join(dir, "a", "b.txt"));
			assert.equal(rp.real(join(dir, "zz")), join(dir, "zz"));
			const long = join(dir, ...Array.from({ length: 20000 }, (_, i) => `s${i}`));
			assert.equal(rp.real(long), long);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("crew's Tier 2 globs (pure parts)", () => {
	test("parseTier2Globs: strings only, trimmed; a bad entry is dropped, bad JSON gives none", () => {
		assert.deepEqual(parseTier2Globs('[" web/** ", 1, "", null, "*.lock"]'), ["web/**", "*.lock"]);
		for (const raw of [undefined, "", "x", '"web/**"', '{"a":1}']) assert.deepEqual(parseTier2Globs(raw), [], String(raw));
		assert.deepEqual(parseTier2Globs(JSON.stringify(["a".repeat(201), "b".repeat(200)])), ["b".repeat(200)]);
		assert.equal(parseTier2Globs(JSON.stringify(Array.from({ length: 150 }, (_, i) => `g${i}/**`))).length, 100);
	});
	test("tier2Globs adds crew's globs to the map or to the defaults", () => {
		const dir = mkdtempSync(join(tmpdir(), "gate-extra-"));
		try {
			assert.deepEqual(tier2Globs(dir, ["web/**"]), [...DEFAULT_TIER2, "web/**"]);
			writeFileSync(join(dir, "risk-map.yml"), 'tier2:\n  - "src/payments/**"\n');
			assert.deepEqual(tier2Globs(dir, ["web/**"]), ["risk-map.yml", ".pi/**", "**/product-pack.yml", "web/**", "src/payments/**"]);
			assert.ok(isTier2Path(dir, "web/a.ts", ["web/**"]));
			assert.equal(isTier2Path(dir, "web/a.ts"), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("tier2Globs: exclude removes exact default entries, never the always-Tier-2 ones, and only without a map", () => {
		const dir = mkdtempSync(join(tmpdir(), "gate-exclude-"));
		try {
			const always = ["risk-map.yml", ".pi/**", "**/product-pack.yml"];
			const exclude = [" package.json ", "**/auth/**", "*.json", ...always];
			const globs = tier2Globs(dir, { add: [], exclude });
			assert.deepEqual(globs, DEFAULT_TIER2.filter((g) => g !== "package.json" && g !== "**/auth/**"));
			for (const g of always) assert.ok(globs.includes(g), g);
			assert.deepEqual(tier2Globs(dir, { add: ["package.json"], exclude: ["package.json"] }).filter((g) => g === "package.json"), ["package.json"]);
			assert.deepEqual(tier2Globs(dir, { add: ["web/**"], exclude: [] }), tier2Globs(dir, ["web/**"]));
			// The same list reaches isTier2Path and tier2PathsInCommand.
			const both = { add: [], exclude: ["package.json", "**/package.json"] };
			assert.equal(isTier2Path(dir, "package.json", both), undefined);
			assert.deepEqual(tier2PathsInCommand(dir, "sed -i s/a/b/ package.json web/package.json", both), []);
			assert.ok(isTier2Path(dir, "web/package.json", { add: [], exclude: ["package.json"] }));
			writeFileSync(join(dir, "risk-map.yml"), 'tier2:\n  - "package.json"\n');
			assert.deepEqual(tier2Globs(dir, { add: ["web/**"], exclude: ["package.json", "risk-map.yml"] }), [...always, "web/**", "package.json"]);
			assert.ok(isTier2Path(dir, "package.json", both));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("tier2Globs: off (CREW_TIER2_OFF) keeps only crew's own globs, with a map or without (ADR 0009)", () => {
		const dir = mkdtempSync(join(tmpdir(), "gate-off-"));
		try {
			const off = { add: ["web/**"], exclude: [], off: true };
			assert.deepEqual(tier2Globs(dir, off), ["web/**"]);
			for (const p of ["risk-map.yml", ".pi/settings.json", "package.json", ".github/workflows/ci.yml"]) assert.equal(isTier2Path(dir, p, off), undefined, p);
			assert.ok(isTier2Path(dir, "web/a.ts", off));
			assert.deepEqual(tier2PathsInCommand(dir, "sed -i s/a/b/ package.json risk-map.yml", off), []);
			writeFileSync(join(dir, "risk-map.yml"), 'tier2:\n  - "src/payments/**"\n');
			assert.deepEqual(tier2Globs(dir, off), ["web/**"]);
			assert.equal(isTier2Path(dir, "src/payments/a.ts", off), undefined);
			assert.ok(isTier2Path(dir, "src/payments/a.ts", { add: [], exclude: [] }), "without off the map still applies");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("crewTier2Extra: CREW_TIER2_OFF=1 turns Tier 2 off for crew roles only", () => {
		assert.deepEqual(crewTier2Extra("worker", { CREW_TIER2_OFF: "1" }), { add: [], exclude: [], off: true });
		assert.deepEqual(crewTier2Extra("worker", { CREW_TIER2_OFF: "true" }), { add: [], exclude: [], off: false });
		assert.deepEqual(crewTier2Extra(undefined, { CREW_TIER2_OFF: "1" }), []);
	});
});

describe("expandBraces", () => {
	test("lists, sequences as a wildcard, literal braces, and a limit", () => {
		assert.deepEqual(expandBraces("a{b,c}d")!.sort(), ["abd", "acd"]);
		assert.deepEqual(expandBraces("{a,{b,c}}x")!.sort(), ["ax", "bx", "cx"]);
		assert.deepEqual(expandBraces("x{1..9}"), ["x*"]);
		assert.deepEqual(expandBraces("{x}"), ["{x}"]);
		assert.equal(expandBraces("{a,b}".repeat(10)), undefined);
	});
});

describe("globMatcher: linear time, same meaning", () => {
	test("Tier 2 glob meaning", () => {
		const m = (g: string, p: string) => globMatcher(g).test(p);
		assert.ok(m("src/*.ts", "src/a.ts") && !m("src/*.ts", "src/x/a.ts"));
		assert.ok(m("a?c", "abc") && !m("a?c", "a/c"));
		assert.ok(m("**/x", "a/b/x") && m("**/x", "x") && m("**/.env*", "a/.env.local") && m("**/.env*", ".env"));
		// `**/` is whole folders: a basename must start as the glob says (#49).
		assert.ok(!m("**/.env*", "process.env") && !m("**/.env*", "src/import.meta.env") && !m("**/package.json", "mypackage.json") && !m("**/auth/**", "oauth/x"));
		assert.ok(m("SRC/Payments/**", "src/payments/charge.ts"));
		assert.ok(m("a[1].txt", "a[1].txt") && !m("a[1].txt", "a1.txt"));
		assert.ok(globMatcher("a[!0-9]", true).test("ab") && !globMatcher("a[!0-9]", true).test("a1"));
	});
	test("M2: **a x10 + b runs in linear time", () => {
		// A growth check, not a limit in ms (#117): the same calls on a text 4 times longer, in the same process and under the same load, take
		// about 4 times as long when the matcher is linear (16 times when quadratic; a backtracking blow-up never ends). Best of 5 for each
		// size, the sizes taken in turn, so a slice of the scheduler lands on both alike. A loaded or slow machine changes both sides, an
		// Apple M-series chip too.
		const a = globMatcher(`${"**a".repeat(10)}b`);
		const b = globMatcher(`${"*a".repeat(30)}b`, true);
		const time = (n: number) => {
			const start = performance.now();
			for (let r = 0; r < 20; r++) {
				assert.equal(a.test("a".repeat(n * 20)), false);
				assert.equal(b.test("a".repeat(n)), false);
			}
			return performance.now() - start;
		};
		time(255); // warm up
		const small: number[] = [];
		const large: number[] = [];
		for (let i = 0; i < 5; i++) {
			small.push(time(64));
			large.push(time(255));
		}
		const growth = Math.min(...large) / Math.min(...small);
		assert.ok(growth < 10, `4 times the text took ${growth.toFixed(1)} times as long (${Math.min(...small).toFixed(1)} ms, ${Math.min(...large).toFixed(1)} ms)`);
	});

	test("merged ** keeps the meaning and is fast", () => {
		assert.ok(globMatcher("**/**/x").test("a/b/x"));
		assert.ok(globMatcher("**/**/x").test("x"));
		assert.ok(globMatcher("a/***/b").test("a/c/d/b"));
		const start = Date.now();
		assert.equal(globMatcher(`${"**/".repeat(60)}x`).test(`${"a/".repeat(90)}y`), false);
		assert.equal(globMatcher(`${"***".repeat(60)}x`).test(`${"a/".repeat(90)}y`), false);
		assert.ok(Date.now() - start < 200, `took ${Date.now() - start} ms`);
	});
});

describe("RealPaths: a name the folder does not list (darwin and win32 rules)", () => {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "gate-names-")));
	after(() => rmSync(dir, { recursive: true, force: true }));
	const nfc = "café";
	const nfd = "café";
	mkdirSync(join(dir, nfc));
	mkdirSync(join(dir, "Istanbul"));
	/** File-system calls `rp` makes to resolve `name` in `dir`, after `dir` itself is listed. */
	const callsFor = (rp: RealPaths, name: string) => {
		rp.real(join(dir, "warm-up"));
		const before = rp.calls;
		rp.real(join(dir, name));
		return rp.calls - before;
	};
	for (const platform of ["darwin", "win32"] as const) {
		test(`${platform}: plain ASCII not listed counts as not existing, with no call`, () => {
			assert.equal(callsFor(new RealPaths(Infinity, platform), "missing.ts"), 0);
		});
		test(`${platform}: an ASCII case variant of a listed name is asked`, () => {
			assert.equal(callsFor(new RealPaths(Infinity, platform), "ISTANBUL"), 1);
		});
		test(`${platform}: the NFD form of a listed NFC name is asked (APFS ignores normalization)`, () => {
			assert.equal(callsFor(new RealPaths(Infinity, platform), nfd), 1);
		});
		test(`${platform}: a non-ASCII case variant is asked (NTFS folding is not toLowerCase)`, () => {
			assert.equal(callsFor(new RealPaths(Infinity, platform), "İSTANBUL"), 1);
			assert.equal(callsFor(new RealPaths(Infinity, platform), "ıstanbul"), 1);
		});
	}
	test("linux: a name not listed does not exist, with no call", () => {
		assert.equal(callsFor(new RealPaths(Infinity, "linux"), nfd), 0);
	});
	test("darwin only: the NFD name resolves to the real NFC folder", (t) => {
		if (process.platform !== "darwin") return t.skip("APFS normalization only exists on macOS");
		assert.equal(new RealPaths().real(join(dir, nfd, "x")).normalize("NFC"), join(dir, nfc, "x"));
	});
});

describe("a crew glob that cannot be checked stops the Tier 2 and outside checks", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-manyglob-"));
	after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "many"));
	for (let i = 0; i < 5001; i++) writeFileSync(join(dir, "many", `f${i}`), "");
	const cmd = "sed -i s/a/b/ many/*";
	test("crew: the error goes up, so the gate asks (blocks) and never reaches the allowlist or Jev", () => {
		assert.throws(() => tier2PathsInCommand(dir, cmd, [], true), /too many paths/);
		assert.throws(() => outsidePathsInCommand(dir, cmd), /too many paths/);
	});
	test("person: unchanged, the glob is checked as before", () => {
		assert.deepEqual(tier2PathsInCommand(dir, cmd), []);
	});
});

describe("Tier 2 scan reads only the words a known command uses as paths (#49)", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-t2ops-")); // no risk-map.yml: the defaults, with `**/.env*` and `package.json`
	after(() => rmSync(dir, { recursive: true, force: true }));
	const scan = (cmd: string) => tier2PathsInCommand(dir, cmd, [], false, undefined, true);
	for (const cmd of [
		'grep -rn "process.env" src | sort',
		"npm test -- --grep process.env",
		"rg import.meta.env src | head",
		// Rule 1: a known command's search pattern and test filter are no path, even when they look like one.
		"grep -rn .env src",
		"rg -e .env --regexp=package.json src",
		"ag .env src",
		"git log --grep .env",
		"git grep -n .env -- src",
		"npm test -- --grep .env",
		"npx vitest run -t package.json",
		"node --test --test-name-pattern=.env",
		// Rule 3: a word that only ends in .env is no .env file, for an unknown command too.
		"foo process.env import.meta.env",
	]) {
		test(`not Tier 2: ${cmd}`, () => assert.deepEqual(scan(cmd), []));
	}
	for (const [cmd, hit] of [
		["cp x .env", ".env"],
		["echo x > sub/.env.local", "sub/.env.local"],
		["mv a package.json", "package.json"],
		["git checkout -- .env", ".env"],
		// Rule 2: a command crew does not know keeps every word, option values included.
		["foo .env", ".env"],
		["foo --grep .env", ".env"],
		// Redirection targets always count, and a word read as a path anywhere in the command counts.
		["grep > .env x f", ".env"],
		["npm test -- --grep x > package.json", "package.json"],
		["grep .env x; cat .env > y", ".env"],
		["grep -e x .env", ".env"],
		// A pattern that runs a command, and an option that is no search option (`git commit -S` signs), are not dropped.
		['grep "$(rm .env)" src', "$(rm .env) (built from a variable, cannot be checked)"],
		["git commit -S package.json -m x", "package.json"],
		["jest -t -x package.json", "package.json"],
		// Text a shell runs and `x=` values are read word by word, now that `**/.env*` matches whole folders only.
		['sh -c "cp x .env"', ".env"],
		["dd if=x of=package.json", "package.json"],
	]) {
		test(`Tier 2: ${cmd}`, () => assert.deepEqual(scan(cmd), [hit]));
	}
	test("a word nested past 4 levels cannot be checked, so it counts", () => {
		assert.match(scan("foo a=b=c=d=e=f.x").join(), /nested too deep to check/);
	});
	test("the edit tool's path check uses the same glob meaning", () => {
		assert.equal(isTier2Path(dir, "src/process.env"), undefined);
		assert.equal(isTier2Path(dir, "src/.env.local"), "src/.env.local");
	});
});

describe("Tier 2 globs with ** match at depth 0, 1 and 2, in edit/write and in bash (#49 review)", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-depth-"));
	writeFileSync(join(dir, "risk-map.yml"), 'tier2:\n  - "**/*.sql"\n  - "src/**/*.ts"\n  - "**/.env*"\n  - "**/auth/**"\n  - "**/package.json"\n');
	after(() => rmSync(dir, { recursive: true, force: true }));
	const cases: [string, string[]][] = [
		["**/*.sql", ["x.sql", "db/001.sql", "a/db/001.sql"]],
		["src/**/*.ts", ["src/a.ts", "src/b/a.ts", "src/b/c/a.ts"]],
		["**/.env*", [".env", "a/.env.local", "a/b/.env"]],
		["**/auth/**", ["auth/x", "a/auth/x", "a/b/auth/x"]],
		["**/package.json", ["package.json", "a/package.json", "a/b/package.json"]],
	];
	for (const [glob, paths] of cases) {
		for (const p of paths) {
			test(`${glob}: ${p}`, () => {
				assert.ok(globMatcher(glob).test(p), "globMatcher");
				assert.equal(isTier2Path(dir, p), p, "edit/write");
				assert.deepEqual(tier2PathsInCommand(dir, `cp x ${p}`, [], false, undefined, true), [p], "bash");
			});
		}
	}
	test("whole folders still: process.env and src/oauth/x are not Tier 2", () => {
		for (const p of ["process.env", "src/process.env", "src/oauth/x", "mypackage.json", "src/a.js"]) {
			assert.equal(isTier2Path(dir, p), undefined, p);
			assert.deepEqual(tier2PathsInCommand(dir, `cp x ${p}`, [], false, undefined, true), [], p);
		}
	});
});

describe("Tier 2 scan reads a writer's target in every form (#49 review 2)", () => {
	const dir = mkdtempSync(join(tmpdir(), "gate-targets-")); // the default Tier 2 list
	after(() => rmSync(dir, { recursive: true, force: true }));
	const scan = (cmd: string) => tier2PathsInCommand(dir, cmd, [], false, undefined, true);
	for (const [cmd, hit] of [
		// An attached short-option value.
		["cp -t.github/workflows x.yml", ".github/workflows"],
		["install -Dt.github/workflows x.yml", ".github/workflows"],
		["tar -cf.env x", ".env"],
		["sort -o.env x", ".env"],
		['git grep -O"cp x .env" K', ".env"],
		// `-t` is cp's, mv's, install's and ln's target folder.
		["cp -t .github/workflows x.yml", ".github/workflows"],
		["mv -t .github x", ".github"],
		// A Tier 2 folder itself as the target.
		["cp x .github", ".github"],
		["mv a .github/", ".github"],
		["cp x migrations/", "migrations"],
	]) {
		test(`Tier 2: ${cmd}`, () => assert.deepEqual(scan(cmd), [hit]));
	}
	for (const cmd of ['gh pr create -t "edit .github/workflows" -b x', 'git tag -a v1 -t "see package.json"', "grep -rnI --exclude-dir=node_modules process.env src", "rg -C2 -i import.meta.env src", "cp -rn src/a.ts src/b.ts"]) {
		test(`not Tier 2: ${cmd}`, () => assert.deepEqual(scan(cmd), []));
	}
	test("the edit tool: a Tier 2 folder itself is Tier 2", () => assert.equal(isTier2Path(dir, ".github"), ".github"));
});

describe("a glob that may expand to an option, and git remote show (#95)", () => {
	const root = mkdtempSync(join(tmpdir(), "gate-95-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	const planted = join(root, "planted");
	const clean = join(root, "clean");
	for (const d of [planted, clean]) {
		mkdirSync(join(d, "src"), { recursive: true });
		writeFileSync(join(d, "a.ts"), "x\n");
		writeFileSync(join(d, "src", "b.ts"), "x\n");
	}
	writeFileSync(join(planted, "--pre=sh"), "");
	mkdirSync(join(planted, "sub"));
	writeFileSync(join(planted, "sub", "-f"), "");
	const GLOBS = ["rg x *", "grep foo *", "cat *", "rg x src/*", "ls *", "ls -la ?.ts", "cat [a].ts", "wc -l *.ts && ls"];
	test("a name that starts with `-` in the folder of an unquoted glob: not read-only for any role", () => {
		for (const c of ["rg x *", "grep foo *", "cat *", "ls *", "ls -la ?.ts", "cat [a].ts"]) {
			assert.equal(isReadOnly(c, planted, true, process.platform, undefined, true), false, `crew: ${c}`);
			assert.equal(isReadOnly(c, planted, true), false, c);
		}
		assert.equal(isReadOnly("cat *", planted), false, "no bash tool form");
		assert.equal(isReadOnly("rg x src/*", planted, true, process.platform, undefined, true), true, "src/ holds no such name");
		writeFileSync(join(planted, "src", "--files-from=x"), "");
		assert.equal(isReadOnly("rg x src/*", planted, true, process.platform, undefined, true), false, "planted in src/");
		assert.equal(isReadOnly("cat */*", planted, true), false, "a dash name in the first folder");
		assert.equal(isReadOnly("cat s*/*", planted, true), false, "a dash name below a folder glob");
	});
	test("the dash name only in the first folder of a glob path counts", () => {
		const only = join(root, "only");
		mkdirSync(join(only, "d"), { recursive: true });
		writeFileSync(join(only, "d", "x"), "");
		assert.equal(isReadOnly("cat */x", only, true), true);
		writeFileSync(join(only, "-d"), "");
		assert.equal(isReadOnly("cat */x", only, true), false);
	});
	test("no such name, a quoted glob, a missing folder: unchanged", () => {
		for (const c of GLOBS) assert.equal(isReadOnly(c, clean, true, process.platform, undefined, true), true, c);
		for (const c of ["cat '*'", 'grep foo "*.ts"', "cat missing/*", "cat a.ts"]) assert.equal(isReadOnly(c, planted, true), true, c);
	});
	test("a folder that cannot be listed counts", () => {
		assert.equal(isReadOnly("cat a.ts && cat ~nobody-here/*", clean, true), false);
		assert.equal(isReadOnly("cat a.ts/*", clean, true), true, "a file is no folder: bash expands nothing");
		symlinkSync(process.platform === "win32" ? join(clean, "loop") : "loop", join(clean, "loop"), process.platform === "win32" ? "junction" : undefined); // a junction needs no admin right
		assert.equal(globMayExpandToOption(clean, "cat loop/*", new RealPaths()), true, "a link loop cannot be listed");
		mkdirSync(join(clean, "big"));
		for (let i = 0; i < 5001; i++) writeFileSync(join(clean, "big", `f${i}`), "");
		assert.equal(globMayExpandToOption(clean, "cat big/*/*/x", new RealPaths()), true, "too many matches to check");
		rmSync(join(clean, "loop"));
		rmSync(join(clean, "big"), { recursive: true });
	});
	test("a folder this user cannot list: bash expands nothing in it either", () => {
		const locked = join(clean, "locked");
		mkdirSync(locked);
		writeFileSync(join(locked, "-f"), "");
		chmodSync(locked, 0o000);
		try {
			// root reads any folder: then the dash name is seen and the part stops, which is also safe.
			const canList = (() => { try { readdirSync(locked); return true; } catch { return false; } })();
			assert.equal(isReadOnly("ls locked/*", clean, true), !canList);
		} finally {
			chmodSync(locked, 0o755);
			rmSync(locked, { recursive: true });
		}
	});
	test("a glob where the word's place gives it a role (jq's program, xxd's output, git's revision): not read-only even in a clean folder", () => {
		for (const c of ["jq *", "jq -r *", "jq . *.json", "xxd *.ts", "git show *", "git diff *", "git log *"]) assert.equal(isReadOnly(c, clean, true, process.platform, undefined, true), false, c);
		for (const c of ["jq . package.json", "xxd a.ts", "git show HEAD", "cat *", "grep foo *"]) assert.equal(isReadOnly(c, clean, true, process.platform, undefined, true), true, c);
	});
	test("git remote show contacts the remote: not read-only; -n, -v and get-url stay", () => {
		for (const c of ["git remote show origin", "git remote show", "git remote -v show origin", "git remote show -n"]) assert.equal(isReadOnly(c, clean, true), false, c);
		for (const c of ["git remote", "git remote -v", "git remote show -n origin", "git remote get-url origin"]) assert.equal(isReadOnly(c, clean, true), true, c);
	});
});
