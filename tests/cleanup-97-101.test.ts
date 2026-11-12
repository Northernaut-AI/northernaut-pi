import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { after, describe, test } from "node:test";
import { gateMarker, gateMarkerFailed } from "../extensions/permission-gate.ts";
import { FS_BUDGET, GATE_ROWS, RealPaths, commandVerdict, isDangerous, isTier2Path, parseCommandRules, withoutWindowsAliases } from "../extensions/lib/gate-rules.ts";
import { sh } from "./sh.ts";

/** The items of #97 and #101 that were still open: one test per fix. */
const root = mkdtempSync(join(tmpdir(), "cleanup-97-101-"));
after(() => rmSync(root, { recursive: true, force: true }));
const crewHome = join(root, "crew-home");
mkdirSync(crewHome);
const tree = (name: string, files: Record<string, string>) => {
	const d = join(root, name);
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(d, f)), { recursive: true });
		writeFileSync(join(d, f), text);
	}
	return d;
};
const TOKEN_CONFIG = '[remote "origin"]\n\turl = https://user:FAKETOKEN@example.com/x.git\n';
const diff = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-x\n+y\n`;
/** A project with a risk-map.yml that lists `lib/auth/**`. */
const proj = tree("proj", {
	"risk-map.yml": "tier2:\n  - lib/auth/**\n  - my docs/**\n  - src/gen.ts\n", "src/gen.ts": "x\n",
	"rel.patch": diff("auth/x.ts"), "lib/rel.patch": diff("auth/x.ts"),
	"spaced.patch": "diff --git a/src/a.ts b/my docs/a.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to my docs/a.ts\n",
	"lib/auth/x.ts": "x\n", "lib/ok.ts": "x\n", "src/a.ts": "x\n", "out/o.txt": "x\n", "list.txt": "a\n", ".env": "FAKE=1\n", "release.sh": "terraform apply\n",
	"package.json": JSON.stringify({ scripts: { ship: "terraform apply -auto-approve" } }),
	"partial/.git/config": TOKEN_CONFIG, "partial/f.txt": "x\n",
});
/** A project with none: the defaults (`**\/.gitattributes`, `**\/package.json`, `**\/auth/**`...) apply. */
const plain = tree("plain", {
	"src/a.ts": "x\n", "src/auth/x.ts": "x\n",
	"ok.patch": diff("src/a.ts"),
	"t2.patch": diff("src/a.ts") + diff("src/auth/x.ts"),
	"attrs.patch": "diff --git a/.gitattributes b/.gitattributes\nnew file mode 100644\nindex 0000000..e69de29\n",
	"rename.patch": "diff --git a/src/a.ts b/package.json\nsimilarity index 100%\nrename from src/a.ts\nrename to package.json\n",
	"quoted.patch": 'diff --git "a/src/\\303\\251.ts" "b/src/\\303\\251.ts"\n--- "a/src/\\303\\251.ts"\n+++ "b/src/\\303\\251.ts"\n',
	"noname.patch": "just text\n",
	"ts.patch": "--- /dev/null\n+++ b/.gitattributes 2020-01-01 00:00:00 +0000\n@@ -0,0 +1 @@\n+* text\n",
	"qp.patch": `From 0000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\nContent-Transfer-Encoding: quoted-printable\n\n---\ndiff --git a/=2Egitattributes b/=2Egitattributes\nnew file mode 100644\n--- /dev/null\n+++ b/=2Egitattributes\n@@ -0,0 +1 @@\n+* text\n`,
	"multi.patch": `From 0000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\nContent-Type: multipart/mixed; boundary="b"\n\n--b\nContent-Type: text/plain\n\n${diff("src/a.ts")}--b\nContent-Type: text/x-patch\nContent-Transfer-Encoding: base64\n\nZGlmZiAtLWdpdCBhLy5naXRhdHRyaWJ1dGVzIGIvLmdpdGF0dHJpYnV0ZXMK\n--b--\n`,
	"bin.patch": "diff --git a/src/a.bin b/src/a.bin\nnew file mode 100644\nindex 0000000..e69de29\nGIT binary patch\nliteral 0\nHcmV?d00001\n",
	"big.patch": diff("src/a.ts") + "#".repeat((1 << 20) + 1),
	"mail.patch": `From 0000000 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n src/auth/x.ts | 2 +-\n\n${diff("src/auth/x.ts")}`,
});

const rules = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, ...o });
const row = (id: string, cmd: string, d: "block" | "ask" | "allow") => ({ id, do: d, cmd });
type More = { cwd?: string; env?: Record<string, string>; tool?: "bash" | "powershell"; role?: string | null; fsr?: RealPaths };
const verdict = (command: string, r?: string, more: More = {}) =>
	commandVerdict({ tool: more.tool ?? "bash", input: { command }, cwd: more.cwd ?? proj, role: more.role === null ? undefined : (more.role ?? "worker"), env: { CREW_HOME: crewHome, ...(r ? { CREW_COMMAND_RULES: r } : {}), ...more.env }, ...(more.fsr ? { fsr: more.fsr } : {}) });
const outcome = (command: string, r?: string, more: More = {}) => {
	const v = verdict(command, r, more);
	return [v.verdict, v.rule];
};

describe("#101: `make` with a block or ask row goes to Jev, also over a grant", () => {
	const grants = { CREW_GRANTED_COMMANDS: JSON.stringify(["make deploy", "setsid make deploy", "npm test"]), CREW_ALLOWED_COMMANDS: JSON.stringify(["make", "nice make"]) };
	test("no grant and no allowed command allows make while such a row exists", () => {
		for (const d of ["block", "ask"] as const) {
			const r = rules({ rows: [row("tf", "terraform apply", d)] });
			for (const c of ["make deploy", "make test", "nice make test", "setsid make deploy"]) assert.deepEqual(outcome(c, r, { env: grants }), ["judge", "jev"], `${d}: ${c}`);
			assert.deepEqual(outcome("npm test", r, { env: grants }), ["allow", "grant"], "another program keeps its grant");
		}
	});
	test("round 2: gmake is make", () => {
		const env = { CREW_GRANTED_COMMANDS: JSON.stringify(["gmake deploy"]), CREW_ALLOWED_COMMANDS: JSON.stringify(["gmake"]) };
		const r = rules({ rows: [row("tf", "terraform apply", "block"), row("g", "gmake lint", "allow")] });
		for (const c of ["gmake deploy", "gmake test", "gmake lint"]) assert.deepEqual(outcome(c, r, { env }), ["judge", "jev"], c);
		assert.deepEqual(outcome("gmake deploy", rules(), { env }), ["allow", "grant"]);
		assert.deepEqual(outcome("gmake lint", rules({ rows: [row("g", "gmake lint", "allow")] })), ["allow", "row:g"]);
	});
	test("with no such row the grant and the allowed command still allow", () => {
		for (const r of [undefined, rules(), rules({ rows: [row("k", "npm run check", "allow")] })]) {
			assert.deepEqual(outcome("make deploy", r, { env: grants }), ["allow", "grant"]);
			assert.deepEqual(outcome("make test", r, { env: grants }), ["allow", "allowed"]);
		}
	});
});

describe("#101: launchers are read through for rows and for the credential checks; doas is dangerous", () => {
	const LAUNCHERS = ["chrt -f 10", "taskset 0x3", "taskset -c 0-3", "setsid", "setsid -w", "unbuffer", "caffeinate -i", "strace -o trace.txt", "strace -f -e trace=open", "ltrace"];
	const block = rules({ rows: [row("tf", "terraform apply", "block")] });
	test("a block or ask row matches the program a launcher runs, its package script and its shell file", () => {
		for (const l of LAUNCHERS) {
			assert.deepEqual(outcome(`${l} terraform apply`, block), ["refuse", "row:tf"], l);
			assert.deepEqual(outcome(`${l} npm run ship`, block), ["refuse", "row:tf"], `${l}: package script`);
			assert.deepEqual(outcome(`${l} bash release.sh`, block), ["refuse", "row:tf"], `${l}: shell file`);
			assert.deepEqual(outcome(`${l} terraform apply`, rules({ rows: [row("tf", "terraform apply", "ask")] })), ["refuse", "row:tf"], `${l}: ask`);
			assert.deepEqual(outcome(`${l} terraform plan`, block), ["judge", "jev"], `${l}: another command`);
		}
		assert.deepEqual(outcome("setsid chrt 1 terraform apply", block), ["refuse", "row:tf"], "nested");
	});
	test("a recursive read behind a launcher reaches the credential file", () => {
		for (const l of [...LAUNCHERS, "doas"]) assert.equal(outcome(`${l} grep -r FAKE .`)[0], "refuse", l);
		for (const l of LAUNCHERS) assert.deepEqual(outcome(`${l} grep -r FAKE .`), ["refuse", "credential"], l);
	});
	test("doas is refused with sudo's locked row, which `off` cannot turn off", () => {
		for (const c of ["doas ls", "doas -u root make install", "cd x && doas rm y"]) {
			assert.equal(isDangerous(c), true, c);
			assert.deepEqual(outcome(c, rules({ off: ["danger:sudo"] })), ["refuse", "danger:sudo"], c);
		}
		assert.equal(GATE_ROWS.find((r) => r.id === "danger:sudo")?.locked, true);
		assert.equal(isDangerous("echo doaster"), false);
	});
});

describe("#101: a row's cmd with a `\\` or an empty word makes the value unreadable", () => {
	test("each is unreadable; the plain forms next to them are read", () => {
		for (const cmd of ["terraform\\ apply", "\\terraform apply", "C:\\tools\\x.exe run", "terraform '' apply", '"" terraform', "''"]) {
			for (const d of ["block", "ask", "allow"] as const) assert.equal(parseCommandRules(rules({ rows: [row("a", cmd, d)] }), {}).status, "unreadable", `${d}: ${cmd}`);
		}
		for (const cmd of ["terraform apply", "terraform 'a b' apply", "C:/tools/x.exe run"]) assert.equal(parseCommandRules(rules({ rows: [row("a", cmd, "block")] }), {}).status, "ok", cmd);
	});
});

describe("#101: the gate marker's counts", () => {
	test("a duplicate `off` id counts: off plus offIgnored is what crew sent", () => {
		const sent = ["danger:rm-rf", "danger:rm-rf", "danger:git-clean", "zzz", "zzz", "danger:sudo"];
		const m = gateMarker({ CREW_COMMAND_RULES: rules({ off: sent }), CREW_HOME: crewHome });
		assert.deepEqual([m.off, m.offIgnored], [3, ["zzz", "zzz", "danger:sudo"]]);
		assert.equal((m.off ?? 0) + (m.offIgnored?.length ?? 0), sent.length);
		assert.deepEqual(outcome("rm -rf out", rules({ off: sent }))[1], "jev", "a duplicated id still turns its row off");
	});
	test("an outside allow row that is dead at the gate is named in rowsIgnored and not counted", (t) => {
		// The home folder is a folder of this test: on Windows the temp folder lies inside the real one, and every allow row there is dead.
		const saved = [process.env.HOME, process.env.USERPROFILE];
		mkdirSync(join(root, "home"));
		[process.env.HOME, process.env.USERPROFILE] = [join(root, "home"), join(root, "home")];
		t.after(() => {
			for (const [k, v] of [["HOME", saved[0]], ["USERPROFILE", saved[1]]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
		});
		const dead = join(root, "row-into-crew-home");
		const live = join(root, "row-live");
		mkdirSync(join(root, "shared"));
		try {
			symlinkSync(crewHome, dead, "junction");
			symlinkSync(join(root, "shared"), live, "junction");
		} catch {
			return t.skip("this system refuses the link");
		}
		const outside = [{ id: "dead", path: dead, do: "allow" }, { id: "dead-star", path: `${dead}*`, do: "allow" }, { id: "live", path: live, do: "allow" }, { id: "asks", path: dead, do: "ask" }];
		const m = gateMarker({ CREW_COMMAND_RULES: rules({ outside }), CREW_HOME: crewHome });
		assert.deepEqual([m.rules, m.outside, m.rowsIgnored], ["ok", 2, ["dead", "dead-star"]]);
		assert.deepEqual(gateMarker({ CREW_COMMAND_RULES: rules({ outside: [outside[2]] }), CREW_HOME: crewHome }).rowsIgnored, []);
		assert.deepEqual([gateMarker({}).rowsIgnored, gateMarkerFailed("x").rowsIgnored], [[], null]);
	});
});

describe("#101: a command name split by quotes or `\\` is still its name", () => {
	const SPLIT = ["s''udo ls", 'su""do ls', '"sudo" ls', "\\sudo ls", "su\\do ls", "'s'u'd'o ls", "ls; s''udo -n true"];
	test("DANGEROUS matches after quote removal, with the row's own rule", () => {
		for (const c of SPLIT) {
			assert.equal(isDangerous(c), true, c);
			assert.deepEqual(outcome(c), ["refuse", "danger:sudo"], c);
		}
		assert.deepEqual(outcome("r''m -rf out"), ["refuse", "danger:rm-rf"]);
		assert.deepEqual(outcome("r''m -rf out", rules({ off: ["danger:rm-rf"] })), ["judge", "jev"], "an unlocked row turned off stays off for the split name");
		assert.deepEqual(outcome("g'i't p\"us\"h --force origin x")[0], "refuse");
		for (const c of ["echo sudoku", "echo 'su' 'do'", "ls su do"]) assert.equal(isDangerous(c), false, c);
	});
	test("round 2: a split name inside a script a shell runs", () => {
		for (const c of [`bash -c "s''udo ls"`, `sh -c 'su""do ls'`, `bash -c "bash -c 's\\udo ls'"`, `bash -c 'ls && d"o"as ls'`]) {
			assert.equal(isDangerous(c), true, c);
			assert.deepEqual(outcome(c), ["refuse", "danger:sudo"], c);
		}
		assert.equal(isDangerous(`bash -c "echo 'su' 'do'"`), false);
	});
	test("an owner's row matches the split name", () => {
		const r = rules({ rows: [row("tf", "terraform apply", "block")] });
		for (const c of ["terra''form apply", 'terra""form apply', '"terraform" apply', "\\terraform apply", "terra\\form apply", "terraform app''ly"]) assert.deepEqual(outcome(c, r), ["refuse", "row:tf"], c);
	});
});

describe("#101: a `.git/config` in a folder that is no complete repository is a git config a recursive read reaches", () => {
	test("grep -r and rg --hidden into it are a credential read; the folder next to it is not", () => {
		for (const c of ["grep -r url partial", "grep -rn url partial/", "rg --hidden url partial", "cd partial && grep -r url ."]) {
			assert.deepEqual(outcome(c), ["refuse", "credential"], c);
			assert.equal(verdict(c, undefined, { role: null }).verdict, "refuse", `a person is asked: ${c}`);
		}
		assert.deepEqual(outcome("grep -r url src"), ["allow", "readonly"]);
	});
});

describe("#101: cheap fail-closed cases of the folder writers", () => {
	const OFF = rules({ off: ["danger:rm-rf", "danger:remove-item", "danger:rmdir-s"] });
	test("cp without -r whose source the gate cannot read: the destination folder is checked", () => {
		assert.deepEqual(outcome("cp `cat list.txt` ."), ["refuse", "tier2"]);
		assert.deepEqual(outcome("cp `cat list.txt` lib"), ["refuse", "tier2"]);
		assert.deepEqual(outcome("cp -t lib `cat list.txt`"), ["refuse", "tier2"]);
		assert.deepEqual(outcome("cp `cat list.txt` out"), ["judge", "jev"], "a folder that holds no Tier 2 path");
		assert.deepEqual(outcome("cp src/a.ts lib"), ["judge", "jev"], "a named source is read as before");
	});
	test("PowerShell: a splat or an expression as a folder writer's operand cannot be checked", () => {
		for (const c of ["Remove-Item @p", "Remove-Item (Get-Item lib) -Recurse", "Move-Item @args", "Copy-Item -Recurse (gi src) lib", "ls | % { ri (Join-Path . x) }", "del @p"]) assert.deepEqual(outcome(c, OFF, { tool: "powershell" }), ["refuse", "tier2"], c);
		for (const c of ["Remove-Item -Recurse out", "Write-Output (Get-Date)", "Copy-Item src/a.ts out/b.ts", "Get-Item @p"]) assert.deepEqual(outcome(c, OFF, { tool: "powershell" }), ["judge", "jev"], c);
		for (const c of ["ri -Path:(gi lib)", "ri lib,(gi x)", "ri(gi lib)", "ri -Path:@p", "ri a,@p"]) assert.deepEqual(outcome(c, OFF, { tool: "powershell" }), ["refuse", "tier2"], `round 2: ${c}`);
		for (const c of ["Get-Item user@host", "git commit -m riding"]) assert.deepEqual(outcome(c, OFF, { tool: "powershell" }), ["judge", "jev"], c);
		assert.deepEqual(outcome("cp -r @scope out", OFF), ["judge", "jev"], "in bash `@scope` is a name");
	});
	test("rsync: the value of -T is not a dry run", () => {
		assert.deepEqual(outcome("rsync -a --delete -Tnew src/ lib/"), ["refuse", "tier2"]);
		assert.deepEqual(outcome("rsync -a --delete -T new src/ lib/"), ["refuse", "tier2"]);
		assert.deepEqual(outcome("rsync -a --delete -enone src/ lib/"), ["refuse", "tier2"]);
		for (const c of ["rsync -an --delete src/ lib/", "rsync -naT new --delete src/ lib/", "rsync -a --delete --dry-run src/ lib/"]) assert.deepEqual(outcome(c), ["judge", "jev"], c);
	});
});

describe("#97: Windows aliases of a Tier 2 path are Tier 2", () => {
	const win = () => new RealPaths(FS_BUDGET, "win32");
	test("trailing dots and spaces of each component and `::$DATA` are dropped (path.win32 forms)", () => {
		for (const [from, to] of [
			["C:\\proj\\.gitattributes.", "C:\\proj\\.gitattributes"], ["C:\\proj\\.github. \\workflows...\\ci.yml ", "C:\\proj\\.github\\workflows\\ci.yml"], ["C:\\proj\\package.json::$DATA", "C:\\proj\\package.json"],
["C:/proj/.env .", "C:/proj/.env"], ["C:\\proj\\.gitattributes::$DATA.", "C:\\proj\\.gitattributes"], ["C:\\proj\\.gitattributes::$DATA ", "C:\\proj\\.gitattributes"], ["C:\\proj\\.gitattributes:$DATA", "C:\\proj\\.gitattributes"],
			["C:\\proj\\.github::$INDEX_ALLOCATION\\x.yml", "C:\\proj\\.github\\x.yml"], ["C:\\proj\\.github:$I30:$INDEX_ALLOCATION\\x.yml", "C:\\proj\\.github\\x.yml"], ["C:\\proj\\.github. ::$INDEX_ALLOCATION", "C:\\proj\\.github"], ["C:\\proj\\..\\x\\.\\y", "C:\\proj\\..\\x\\.\\y"], ["C:\\proj\\a.b\\c d\\e", "C:\\proj\\a.b\\c d\\e"],
		]) {
			assert.equal(withoutWindowsAliases(from), to, from);
			assert.equal(win32.normalize(withoutWindowsAliases(from)), win32.normalize(to), from);
		}
	});
	test("with Windows name rules an alias of a Tier 2 file is Tier 2; with Linux rules it is another file", () => {
		for (const alias of [".gitattributes.", ".gitattributes ", "src/.gitattributes..", "package.json.", "package.json::$DATA", ".github./workflows /ci.yml", "src/auth. /new.ts", ".env.", ".gitattributes::$DATA.", ".gitattributes:$DATA", ".github::$INDEX_ALLOCATION/workflows/ci.yml", ".github:$I30:$INDEX_ALLOCATION/x.yml"]) {
			assert.ok(isTier2Path(plain, alias, [], win()), alias);
			if (process.platform === "linux" && !alias.startsWith(".env")) assert.equal(isTier2Path(plain, alias, [], new RealPaths(FS_BUDGET, "linux")), undefined, `linux: ${alias}`);
		}
		assert.equal(isTier2Path(plain, "src/a.ts.", [], win()), undefined);
		assert.deepEqual(outcome("echo x > .gitattributes.", undefined, { cwd: plain, fsr: win() }), ["refuse", "tier2"]);
		assert.deepEqual(outcome("echo x > src/b.ts.", undefined, { cwd: plain, fsr: win() }), ["judge", "jev"]);
	});
	test("a bare 8.3 short name as a command's write target goes through the same check (a resolver that expands it, Windows name rules)", () => {
		/** `GITATT~1` in any folder is `.gitattributes`, as NTFS resolves a short name. */
		class ShortNames extends RealPaths {
			real(abs: string) {
				return super.real(abs).replace(/GITATT~1(?=$|[\\/])/, ".gitattributes").replace(/GEN~1$/, "gen.ts");
			}
		}
		const short = () => new ShortNames(FS_BUDGET, "win32");
		assert.ok(isTier2Path(plain, "GITATT~1", [], short()));
		for (const c of ["echo x > GITATT~1", "echo x >> GITATT~1", "cp src/a.ts GITATT~1", "sed -i s/a/b/ GITATT~1", "cd src && echo x > GITATT~1", "echo x > GITATT~1."]) assert.deepEqual(outcome(c, undefined, { cwd: plain, fsr: short() }), ["refuse", "tier2"], c);
		assert.deepEqual(outcome("echo x > OTHER~1", undefined, { cwd: plain, fsr: short() }), ["judge", "jev"], "a short name of another file");
		assert.deepEqual(outcome("cd src && touch GEN~1", undefined, { fsr: short() }), ["refuse", "tier2"], "after a cd the short name is read from that folder");
		assert.deepEqual(outcome("touch GEN~1", undefined, { fsr: short() }), ["judge", "jev"]);
		assert.deepEqual(outcome("touch GITATT~1", undefined, { cwd: plain, fsr: new ShortNames(FS_BUDGET, "linux") }), ["judge", "jev"], "with Linux rules a bare word that is no redirect target is no path, as before");
		assert.deepEqual(outcome("touch GITATT~1", undefined, { cwd: plain, fsr: short() }), ["refuse", "tier2"]);
	});
	test("on Windows: the 8.3 short name of an existing Tier 2 file is Tier 2", { skip: process.platform !== "win32" && "8.3 short names exist on Windows only" }, (t) => {
		const dir = tree("short", { ".gitattributes": "* text\n", "src/a.ts": "x\n" });
		const short = String(spawnSync("cmd", ["/d", "/c", `for %I in ("${join(dir, ".gitattributes")}") do @echo %~snxI`], { windowsVerbatimArguments: true }).stdout ?? "").trim();
		if (!short || short.toLowerCase() === ".gitattributes") return t.skip("this volume makes no 8.3 short names");
		assert.ok(isTier2Path(dir, short), short);
		assert.ok(isTier2Path(dir, `${short}.`), `${short}.`);
		assert.deepEqual(outcome(`echo x > ${short}`, undefined, { cwd: dir }), ["refuse", "tier2"]);
	});
});

describe("#97 round 3: a redirect target is always a path, read in the folder the earlier cds lead to", () => {
	const redir = tree("redir", { "risk-map.yml": "tier2:\n  - Makefile\n  - src/gen.ts\n  - 2\n", Makefile: "x\n", "src/gen.ts": "x\n", "src/.gitattributes": "x\n", "out.txt": "x\n" });
	const at = (c: string, more: More = {}) => outcome(c, undefined, { cwd: redir, ...more });
	test("a Tier 2 name with no `.` or `/` is a Tier 2 write for every redirect operator", () => {
		for (const c of ["echo x > Makefile", "echo x >> Makefile", "echo x >| Makefile", "echo x &> Makefile", "ls 2> Makefile", "ls 1> Makefile", "ls >& Makefile", "echo x >Makefile", "echo x > 'Makefile'", "ls; echo x > Makefile", "bash -c 'echo x > Makefile'"]) {
			assert.deepEqual(at(c), ["refuse", "tier2"], c);
			assert.deepEqual(at(c, { role: null }), ["refuse", "tier2"], `a person is asked: ${c}`);
		}
	});
	test("after a cd the target is read from that folder", () => {
		for (const c of ["cd src && echo x > gen.ts", "cd src; ls 2>gen.ts", "cd ./src && echo x >> gen.ts", "pushd src && echo x > gen.ts"]) assert.deepEqual(at(c), ["refuse", "tier2"], c);
		assert.deepEqual(at("echo x > gen.ts"), ["judge", "jev"], "in the project folder it is another file");
	});
	test("PowerShell's Out-File, Set-Content and Add-Content name a path the same way", () => {
		for (const c of ["echo hi | Out-File Makefile", "Set-Content -Path:Makefile x", "Add-Content Makefile x", "ac Makefile x", "echo hi | Out-File -FilePath Makefile", "cd src; echo x | Out-File gen.ts"]) assert.deepEqual(at(c, { tool: "powershell" }), ["refuse", "tier2"], c);
		assert.deepEqual(at("Set-Content out.txt hello", { tool: "powershell" }), ["judge", "jev"]);
	});
	test("with Windows name rules a short name after a cd is the file it names", () => {
		class ShortNames extends RealPaths {
			real(abs: string) {
				return super.real(abs).replace(/GITATT~1$/, ".gitattributes");
			}
		}
		assert.deepEqual(outcome("cd src && echo x > GITATT~1", undefined, { cwd: proj, fsr: new ShortNames(FS_BUDGET, "win32") }), ["judge", "jev"], "a risk-map.yml that does not list .gitattributes");
		const defaults = tree("redir-defaults", { "src/.gitattributes": "x\n", "src/a.ts": "x\n" });
		// Only the folder after the cd holds the file: the resolver expands the name there and nowhere else.
		class InSrc extends RealPaths {
			real(abs: string) {
				return super.real(abs).replace(/([\\/]src[\\/])GITATT~1$/, "$1.gitattributes");
			}
		}
		assert.deepEqual(outcome("cd src && echo x > GITATT~1", undefined, { cwd: defaults, fsr: new InSrc(FS_BUDGET, "win32") }), ["refuse", "tier2"]);
		assert.deepEqual(outcome("echo x > GITATT~1", undefined, { cwd: defaults, fsr: new InSrc(FS_BUDGET, "win32") }), ["judge", "jev"]);
	});
	test("the session folder in another spelling (a link to it, as an 8.3 short name is on Windows): the target after a cd stays inside the project", (t) => {
		// `redir~1` names the folder `redir`: the gate must compare with the real session folder, as on Windows with cwd `C:\\Users\\FURKAN~1\\...`.
		const shortCwd = join(root, "redir~1");
		try {
			symlinkSync(redir, shortCwd, "junction");
		} catch {
			return t.skip("this system refuses the link");
		}
		const run = (c: string) => verdict(c, undefined, { cwd: shortCwd, fsr: new RealPaths(FS_BUDGET, "win32") });
		for (const rules of ["linux", "darwin"] as const) assert.deepEqual(outcome("cd src && echo x > out.txt", undefined, { cwd: shortCwd, fsr: new RealPaths(FS_BUDGET, rules) }), ["judge", "jev"], rules);
		assert.deepEqual([run("cd src && echo x > out.txt").verdict, run("cd src && echo x > out.txt").rule], ["judge", "jev"]);
		const hit = run("cd src && echo x > gen.ts");
		assert.deepEqual([hit.verdict, hit.rule], ["refuse", "tier2"]);
		assert.match(hit.note ?? "", /path\(s\): src\/gen\.ts \(blocked/);
		assert.doesNotMatch(hit.note ?? "", /outside the project/);
		assert.deepEqual([run("echo x > Makefile").rule, run("echo x > out.txt").rule], ["tier2", "jev"]);
	});
	test("unchanged: a plain target, /dev/null and fd copies", () => {
		assert.deepEqual(at("echo x > out.txt"), ["judge", "jev"]);
		assert.deepEqual(at("cd src && echo x > out.txt"), ["judge", "jev"]);
		assert.deepEqual(at("ls > /dev/null"), ["allow", "readonly"]);
		assert.deepEqual(at("ls 2>/dev/null"), ["allow", "readonly"]);
		for (const c of ["npm test 2>&1", "ls >&2", "npm test 2>&1 | tail -5", "npm test > out.txt 2>&1", "exec 3>&-"]) assert.notEqual(at(c)[1], "tier2", c);
		for (const c of ["echo Makefile", "cat Makefile"]) assert.deepEqual(at(c), ["allow", "readonly"], c);
		assert.deepEqual(at("make"), ["judge", "jev"]);
		assert.deepEqual(at("echo x > 2"), ["refuse", "tier2"], "a file named 2 that the risk map lists");
		for (const c of ["echo x >&2", "npm test 2>&1"]) assert.deepEqual(at(c), ["judge", "jev"], `an fd copy names no file: ${c}`);
	});
});

describe("#97: git commands that write a Tier 2 file without naming it", () => {
	const at = (c: string, more: More = {}) => outcome(c, undefined, { cwd: plain, ...more });
	test("git lfs track and untrack write .gitattributes", () => {
		for (const c of ['git lfs track "*.bin"', "git lfs untrack '*.bin'", "git -C src lfs track x", "cd src && git lfs track x", "bash -c 'git lfs track x'"]) assert.deepEqual(at(c), ["refuse", "tier2"], c);
		for (const c of ["git lfs track", "git lfs ls-files", "git lfs status", "git lfs pull"]) assert.deepEqual(at(c), ["judge", "jev"], c);
		assert.deepEqual(outcome('git lfs track "*.bin"'), ["judge", "jev"], "a risk-map.yml that does not list .gitattributes");
		assert.deepEqual(at('git lfs track "*.bin"', { role: null }), ["refuse", "tier2"], "a person is asked");
	});
	test("git apply and git am: a patch that names a Tier 2 path is a Tier 2 write; one that names none goes to Jev", () => {
		for (const c of ["git apply ok.patch", "git apply -v --whitespace=fix ok.patch", "git apply -- ok.patch"]) assert.deepEqual(at(c), ["judge", "jev"], c);
		for (const c of ["git apply t2.patch", "git apply ok.patch t2.patch", "git am t2.patch", "git am mail.patch", "git apply attrs.patch", "git apply rename.patch", "git apply -R t2.patch", "bash -c 'git apply t2.patch'", "git apply --check --apply t2.patch"]) {
			assert.deepEqual(at(c), ["refuse", "tier2"], c);
		}
		assert.match(verdict("git apply t2.patch", undefined, { cwd: plain }).note ?? "", /src\/auth\/x\.ts \(written by git apply\)/);
		assert.match(verdict("git apply attrs.patch", undefined, { cwd: plain }).note ?? "", /\.gitattributes \(written by git apply\)/);
		assert.deepEqual(at("git apply t2.patch", { role: null }), ["refuse", "tier2"], "a person is asked");
		assert.deepEqual(outcome("git apply spaced.patch"), ["refuse", "tier2"], "a rename to a name with a space is read from its `rename to` line");
		assert.deepEqual(outcome("git apply rel.patch"), ["judge", "jev"]);
		assert.deepEqual(outcome("cd lib && git apply rel.patch"), ["refuse", "tier2"], "after a cd the names are relative to a folder the gate does not follow");
	});
	test("a patch the gate cannot read is a Tier 2 write (fails closed)", () => {
		for (const c of ["git apply", "git apply -", "git apply < ok.patch", "cat ok.patch | git apply", "git am", "git am < ok.patch", "git am --continue", "git apply missing.patch", "git apply quoted.patch", "git apply noname.patch", "git apply src",
			"git apply -p0 ok.patch", "git apply -p2 ok.patch", "git apply --directory=src/auth ok.patch", "git apply --unsafe-paths ok.patch", "git -C src apply ../ok.patch", "git --work-tree=src apply ok.patch", "cd src && git apply ../ok.patch",
			`git apply ${sh(join(root, "outside.patch"))}`]) {
			assert.equal(at(c)[0], "refuse", c);
			assert.match(verdict(c, undefined, { cwd: plain }).note ?? "", /cannot be checked|outside/, c);
		}
		assert.deepEqual(at("git apply -p1 ok.patch"), ["judge", "jev"]);
	});
	test("round 2: a name before a space and a date, a binary or encoded patch and one over 1 MiB are Tier 2 writes; git am always is", () => {
		assert.match(verdict("git apply ts.patch", undefined, { cwd: plain }).note ?? "", /\.gitattributes \(written by git apply\)/);
		for (const c of ["git apply ts.patch", "git apply qp.patch", "git apply multi.patch", "git apply bin.patch", "git apply big.patch", "git am qp.patch", "git am multi.patch", "git am ok.patch", "git am -3 ok.patch"]) assert.deepEqual(at(c), ["refuse", "tier2"], c);
		assert.match(verdict("git am ok.patch", undefined, { cwd: plain }).note ?? "", /a mailbox of patches, cannot be checked/);
		assert.deepEqual(at("git apply ok.patch"), ["judge", "jev"], "a normal patch that names no Tier 2 path keeps its verdict");
	});
	test("round 2: git-lfs, the binary git lfs runs, is read like it", () => {
		for (const c of ["git-lfs track '*.bin'", "git-lfs untrack x", "nice git-lfs track x"]) assert.deepEqual(at(c), ["refuse", "tier2"], c);
		for (const c of ["git-lfs track", "git-lfs ls-files"]) assert.deepEqual(at(c), ["judge", "jev"], c);
	});
	test("forms that write no file are not counted", () => {
		for (const c of ["git apply --check t2.patch", "git apply --stat t2.patch", "git apply --numstat --summary t2.patch", "git am --abort", "git am --quit", "git am --show-current-patch", "git am --show-current-patch=diff", "git status", "git log --oneline -3"]) {
			assert.notEqual(at(c)[1], "tier2", c);
		}
	});
	test("after `--` an option-looking word is a patch file: git applies it", () => {
		for (const c of ["git am -- --abort", "git am -- --quit", "git am -- --show-current-patch", "git apply -- --check", "git apply -- --stat", "git apply -- --numstat"]) {
			assert.deepEqual(at(c), ["refuse", "tier2"], c);
		}
	});
});
