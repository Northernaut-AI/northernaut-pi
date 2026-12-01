import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate, { gateMarker, gateMarkerFailed } from "../extensions/permission-gate.ts";
import { ALLOW_LIST, GATE_ROWS, GATE_RULES_SCHEMA, LIST_CLASSES, commandVerdict, parseCommandRules } from "../extensions/lib/gate-rules.ts";
import { bashTrace } from "./bash-trace.ts";
import { sh } from "./sh.ts";

/** ADR 0008 phase 3b: the allow list, classes R and T, applied per part behind `list: 1` of CREW_COMMAND_RULES. Class X (phase 3c) has its own file, `gate-class-x.test.ts`. */
const RT = ALLOW_LIST.filter((e) => e.class !== "X");
const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-list-")));
const proj = join(root, "proj");
const crewHome = join(root, "crew-home");
const agentDir = join(root, "agent");
const outside = join(root, "outside");
for (const d of ["src", "sub", "go/pkg", "gotier/auth", "golink", "links", "gl", "creds", "q", ".git"]) mkdirSync(join(proj, d), { recursive: true });
for (const d of [crewHome, agentDir, outside]) mkdirSync(d, { recursive: true });
for (const f of ["a.txt", "b.txt", "src/a.ts", "src/b.ts", "sub/c.txt", "gl/a.txt"]) writeFileSync(join(proj, f), "x\ny\n");
for (const f of ["go/a.go", "go/pkg/b.go", "gotier/ok.go", "gotier/auth/x.go", "golink/a.go"]) writeFileSync(join(proj, f), "package a\n");
writeFileSync(join(proj, "creds", ".env"), "FAKE=1\n");
writeFileSync(join(proj, ".git", "config"), "[core]\n");
writeFileSync(join(outside, "o.txt"), "x\n");
const links = process.platform !== "win32";
if (links) {
	symlinkSync(join(proj, "creds", ".env"), join(proj, "links", "k")); // to a credential file
	symlinkSync(join(outside, "o.txt"), join(proj, "links", "ko")); // out of the project
	symlinkSync(join(root, "missing"), join(proj, "links", "kd")); // dangling
	symlinkSync(join(proj, "go"), join(proj, "links", "lgo")); // a folder, through a link
	symlinkSync(join(proj, "a.txt"), join(proj, "golink", "l.go")); // a link below a formatter's folder
	// names that hold the text of a harmless redirect: bash opens the whole name
	symlinkSync(join(proj, "creds", ".env"), join(proj, "q", "k 2>&1 x"));
	symlinkSync(join(outside, "o.txt"), join(proj, "q", "o 2>&1 x"));
	symlinkSync(join(proj, "gotier", "auth", "x.go"), join(proj, "q", "g 2>&1 x"));
}
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(root, { recursive: true, force: true }));

const SAFE_PATH = process.platform === "win32" ? "C:\\Windows" : "/usr/bin";
const rules = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, list: 1, ...o });
const env = (over: Record<string, string | undefined> = {}, r: string | null = rules()) => ({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over });
/** Every command a test asserts as allowed under the default rules: the differential test at the end runs each one against real bash. */
const seen = new Set<string>();
const verdict = (command: string, e?: ReturnType<typeof env>) => {
	const v = commandVerdict({ tool: "bash", input: { command }, cwd: proj, role: "worker", env: e ?? env() });
	if (e === undefined && v.verdict === "allow") seen.add(command);
	return v;
};
const parts = (command: string, e?: ReturnType<typeof env>) => {
	const v = verdict(command, e);
	return v.rule === "parts" ? v.parts : [v.verdict, v.rule];
};
const unlisted = (command: string, e?: ReturnType<typeof env>) => assert.notEqual(verdict(command, e).verdict, "allow", command);
const judged = (command: string, e?: ReturnType<typeof env>) => assert.deepEqual([verdict(command, e).verdict, verdict(command, e).rule], ["judge", "jev"], command);

/** For each entry: commands it allows (the entry's id is the rule of one part), and commands that must stay unlisted. */
const ENTRIES: Record<string, { ok: string[]; not: string[] }> = {
	"list:find": {
		ok: ["find", "find . -name '*.ts'", "find src sub -type f -maxdepth 2 -print", "find . -name a.txt -o -iname '*.TS' -not -path './sub/*' -prune", "find . -newer a.txt -mtime -1 -size +1k -mindepth 1 -print0", "find src/*.ts -type f", "find . -name '*.ts' -a -type f | sort | head -3"],
		not: ["find . -exec cat {} ;", "find . -execdir ls ;", "find . -ok rm {} ;", "find . -okdir ls ;", "find . -delete", "find . -fprint out", "find . -fprint0 out", "find . -fprintf out %p", "find . -fls out", "find . -files0-from list", "find -L . -name x", "find -H .", "find . -name *.ts", "find . -regex '.*'", "find . -printf %p", "find . ! -name x", "find . -name", "find . -newer", "find . -newermt x", "find . '(' -name x ')'", "find . -type f -ls", "find . -quit -exec id ;"],
	},
	"list:uniq": { ok: ["uniq a.txt", "sort a.txt | uniq -c", "uniq -cd -f 1 -s2 a.txt", "uniq --count --skip-fields=1 a.txt"], not: ["uniq a.txt out.txt", "uniq -c a.txt b.txt", "uniq *.txt", "uniq a.txt -c", "uniq --group a.txt", "uniq -- a.txt out.txt", "uniq *'.txt'", "uniq 'a'*", "uniq a.txt\tout.txt"] },
	"list:cut": { ok: ["cut -d: -f1 a.txt", "cut -c 1-3 a.txt b.txt", "cut --delimiter=, --fields 2 a.txt", "cat a.txt | cut -sf2 -d ' '"], not: ["cut -f1 a.txt -z", "cut --files0-from=x", "cut -x a.txt", "cut -f", "cut -f *.txt"] },
	"list:tr": { ok: ["cat a.txt | tr a-z A-Z", "cat a.txt | tr -d x", "cat a.txt | tr -cs 'a-z' ' '"], not: ["tr", "tr a b c", "tr -d [:space:]", "tr -t a b", "tr a b -d"] },
	"list:nl": { ok: ["nl a.txt", "nl -ba -w 3 a.txt"], not: ["nl --version", "nl -x a.txt", "nl a.txt -ba"] },
	"list:diff": {
		ok: ["diff a.txt b.txt", "diff -u a.txt b.txt", "diff -U 3 --brief a.txt src/a.ts", "diff -wB a.txt b.txt"],
		not: ["diff --from-file=a.txt b.txt", "diff --from-file a.txt b.txt", "diff --to-file=a.txt b.txt", "diff --from=a.txt b.txt src/a.ts", "diff --from-file=a.txt b.txt src/a.ts", "diff -r src sub", "diff src sub", "diff a.txt src", "diff a.txt", "diff a.txt b.txt src/a.ts", "diff --output=x a.txt b.txt", "diff -x pat a.txt b.txt", "diff *.txt", "diff --ext-diff a.txt b.txt", "diff a.txt b.txt -u", "diff -L x a.txt b.txt"],
	},
	"list:cmp": { ok: ["cmp a.txt b.txt", "cmp -s a.txt b.txt", "cmp -n 4 a.txt b.txt"], not: ["cmp a.txt b.txt 1 2", "cmp", "cmp -x a.txt b.txt", "cmp a.txt src"] },
	"list:stat": { ok: ["stat a.txt", "stat -c %s a.txt src", "stat --format=%n a.txt", "stat -c %n src/*.ts"], not: ["stat", "stat -f %z a.txt", "stat -t a.txt", "stat -x a.txt", "stat -c src/* a.txt", "stat a.txt -L"] },
	"list:file": {
		ok: ["file a.txt", "file -b --mime-type a.txt src/*.ts", "file -bL src"],
		not: ["file -m magic a.txt", "file -f list.txt", "file -C -m magic", "file --magic-file=magic a.txt", "file --magic-file magic a.txt", "file --files-from=list.txt", "file -z a.txt", "file -bm magic a.txt", "file --mag=magic a.txt", "file -bf list.txt", "file", "file a.txt -m magic"],
	},
	"list:basename": { ok: ["basename src/a.ts .ts", "basename -s .ts src/a.ts"], not: ["basename", "basename -x a", "basename a -s .ts"] },
	"list:dirname": { ok: ["dirname src/a.ts", "dirname -z src/a.ts sub/c.txt"], not: ["dirname", "dirname -x a"] },
	"list:realpath": { ok: ["realpath src", "realpath --relative-to=src a.txt", "realpath -e src sub"], not: ["realpath", "realpath -x src", "realpath --rel=src a.txt"] },
	"list:du": { ok: ["du -sh .", "du -d 1 src", "du --max-depth=1", "du -ah src sub"], not: ["du --files0-from=list.txt", "du --files0-from list.txt", "du --exclude-from=x", "du -X x .", "du --fil=x", "du --exclude=x .", "du . -s", "du -L src"] },
	"list:df": { ok: ["df -h", "df -h .", "df -Pk src"], not: ["df -t ext4", "df --output=source", "df -x tmpfs", "df . -h"] },
	"list:date": {
		ok: ["date", "date -u", "date +%s", "date -u '+%Y-%m-%d %H:%M'", "date -Iseconds", "date --iso-8601=seconds", "date -uR"],
		not: ["date -s 2020-01-01", "date --set=2020-01-01", "date --set 2020-01-01", "date --s=2020-01-01", "date -f dates.txt", "date --file=dates.txt", "date --file dates.txt", "date 010112002030", "date -d yesterday", "date -r a.txt", "date -us x", "date -Is", "date +%s +%s", "date +%s 0101", "date -u 0101", "date +%*"],
	},
	"list:uname": { ok: ["uname", "uname -a", "uname -sm", "uname --kernel-name"], not: ["uname x", "uname -x", "uname --ver", "uname -s x"] },
	"list:arch": { ok: ["arch"], not: ["arch -x86_64 ls", "arch ls", "arch -arm64 sh -c id", "arch --help"] },
	"list:whoami": { ok: ["whoami"], not: ["whoami x", "whoami --help", "whoami /all"] },
	"list:docker-ps": { ok: ["docker ps", "docker ps -aq", "docker ps -a --format '{{.Names}}'", "docker ps -n 5 --filter status=running"], not: ["docker ps -x", "docker ps x", "docker ps --format", "docker ps --no-trunc x", "docker ps -q | xargs docker stop", "docker ps -aq | xargs docker rm"] },
	"list:docker-images": { ok: ["docker images", "docker images -q node"], not: ["docker images a b", "docker images -x", "docker images n*", "docker images -q | xargs docker rmi"] },
	"list:docker-info": { ok: ["docker info", "docker info --format '{{.ServerVersion}}'", "uname -s; docker info"], not: ["docker info x", "docker info -x", "docker info -f"] },
	"list:docker-version": { ok: ["docker version", "docker version -f '{{.Client.Version}}'"], not: ["docker version x", "docker version --x"] },
	"list:docker-context-ls": { ok: ["docker context ls", "docker context ls -q"], not: ["docker context use x", "docker context ls x", "docker context inspect", "docker context rm x", "docker context", "docker context export x", "docker context ls -f x"] },
	"list:docker-volume-ls": { ok: ["docker volume ls", "docker volume ls -q -f dangling=true"], not: ["docker volume rm x", "docker volume inspect x", "docker volume prune", "docker volume ls x", "docker volume create x"] },
	"list:docker-network-ls": { ok: ["docker network ls", "docker network ls --no-trunc"], not: ["docker network inspect x", "docker network rm x", "docker network ls x", "docker network create x"] },
	"list:gofmt": { ok: ["gofmt -l go", "gofmt -d go/a.go", "gofmt -w go", "gofmt -s -w go/a.go go/pkg", "gofmt -l", "gofmt -l go 2>&1 | tail -3", "gofmt -l go/*.go"], not: ["gofmt -r 'a -> b' -w go", "gofmt -cpuprofile out go", "gofmt --l go", "gofmt -ld go", "gofmt -w=true go", "gofmt go -w", "gofmt -l -x go"] },
};

describe("every entry: its commands are allowed with its id as the part's rule, and only with the options it names", () => {
	test("each entry of ALLOW_LIST has cases here, and a row an owner may turn off", () => {
		assert.deepEqual(Object.keys(ENTRIES).sort(), RT.map((e) => e.id).sort());
		const rows = GATE_ROWS.filter((r) => r.kind === "list");
		assert.deepEqual(rows.map((r) => r.id).sort(), ALLOW_LIST.map((e) => e.id).sort());
		assert.deepEqual([RT.length, rows.length], [26, 56]);
		for (const r of rows) assert.ok(!r.locked && r.reason && /^[A-Za-z0-9._:-]{1,64}$/.test(r.id), r.id);
		assert.deepEqual([...new Set(RT.map((e) => e.class))].sort(), [...LIST_CLASSES].sort());
		assert.deepEqual(ALLOW_LIST.filter((e) => e.class === "T").map((e) => e.id), ["list:gofmt"]);
	});
	for (const [id, { ok, not }] of Object.entries(ENTRIES)) {
		test(id, () => {
			for (const command of ok) {
				const v = verdict(command);
				assert.deepEqual([v.verdict, v.rule, v.parts?.includes(id)], ["allow", "parts", true], `${command}: ${JSON.stringify(v)}`);
				assert.ok(v.parts!.every((p) => p === id || p === "readonly" || p.startsWith("list:")), command);
			}
			for (const command of not) unlisted(command);
		});
	}
	test("sed -n <N[,M]>p is read-only at step 5, as cat is (crew#338): no list entry, and every other sed is not", () => {
		for (const command of ["sed -n 2p a.txt", "sed -n 1,2p a.txt b.txt", "sed -n '3,4p' src/a.ts", "ls | sed -n 1p", "sed -n 1p *.txt"]) assert.deepEqual([verdict(command).verdict, verdict(command).rule], ["allow", "readonly"], command);
		for (const command of ["sed -i s/a/b/ a.txt", "sed -n 1p -i a.txt", "sed -n '1,2p;w out' a.txt", "sed -n -e 1p a.txt", "sed -n 1p -f s.sed", "sed 1p a.txt", "sed -n '/x/p' a.txt", "sed -n '1e id' a.txt", "sed -n 1w a.txt", "sed -n '1w out' a.txt", "sed -ns 1p a.txt", "sed -n '$p' a.txt", "sed --quiet 1p a.txt", "sed -n 1p a.txt -i", "sed -n", "sed -n 1,p a.txt", "sed -n 1p\\;w a.txt", "sed -n 1,2p -- a.txt", "sed -n [1]p a.txt", "sed -n 1!p a.txt"]) unlisted(command);
		assert.ok(!ALLOW_LIST.some((e) => e.id === "list:sed"), "no entry: an owner's off of list:sed is an unknown id");
	});
	test("the rule of each part, in order", () => {
		assert.deepEqual(parts("uname -s; docker info"), ["list:uname", "list:docker-info"]);
		assert.deepEqual(parts("cd ./sub && sed -n 100,200p c.txt && uname -s"), ["cd", "readonly", "list:uname"], "sed -n Np is a read-only part (crew#338)");
		assert.deepEqual(parts("LC_ALL=C uniq a.txt | wc -l; CI=1 uname -s"), ["list:uniq", "readonly", "list:uname"]);
		assert.deepEqual(parts("uname -s"), ["list:uname"], "a single part too");
		assert.deepEqual(parts("ls"), ["allow", "readonly"], "a read-only command keeps step 5 and its own rule");
	});
});

describe("how an entry matches (decision 1)", () => {
	test("the program word as typed: no path, no glob, no other case, no wrapper, no assignment but the harmless set", () => {
		for (const command of [
			"./uname -s", "/usr/bin/uname -s", "bin/find .", "unam? -s", "un* -s", "UNAME -s", "uname.exe -s", "FOO=1 uname", "PATH=x uname", "LD_PRELOAD=x uname", "env uname", "command uname", "exec uname", "\\uname", "time uname", "timeout 5 uname", "nohup uname",
			"nice uname", "doc?er info", "docker inf? x", "docker 'context ls'", "dockerinfo", "docker.exe info",
		]) unlisted(command);
		for (const command of ["CI=1 uname -s", "TZ=UTC date", "uname -s 2>&1", "uname -s 2>/dev/null", "docker info >/dev/null 2>&1", "'uname' -s"]) assert.equal(verdict(command).rule, "parts", command);
	});
	test("`$`, backticks, `\\`, `~`, a redirect, a character outside printable ASCII: unlisted", () => {
		for (const command of [
			"uname $X", 'uname "$(id)"', "uname `id`", "stat ~root", "stat ~/x", "stat ~+", "du ~", "uname -s > out", "uname -s >> out", "uname < a.txt", "uname -s 2> err", "uname -s &> o", "stat a.txt\\ b", 'stat "a\\"b"', "stat a\u00a0b", "uname -s # x",
			"uname -s &", "(uname -s)", "{ uname -s; }", "uname -s\nid", "date +%s; id > out", "sed -n 1p <(id)",
		]) unlisted(command);
	});
	test("docker takes no global option, and nothing but the listing subcommands", () => {
		for (const command of [
			"docker", "docker -H tcp://x ps", "docker --host=tcp://x ps", "docker --config ./d ps", "docker --context x info", "docker -c x ps", "docker -D info", "docker -l debug ps", "docker run x", "docker exec x env", "docker inspect x", "docker logs x",
			"docker cp a b", "docker build .", "docker stop x", "docker rm x", "docker kill x", "docker restart x", "docker container ls", "docker image ls", "docker system info", "docker compose ps", "docker pull x", "docker login",
		]) unlisted(command);
	});
	test("never on the list: interpreters, env, tee, ps, wrappers, installs, formatters whose pin does not hold", () => {
		for (const command of [
			"python3 -c 1", "node -e 1", "awk '{print}' a.txt", "perl -e 1", "bash -c ls", "env", "ls | tee o", "ps aux", "curl http://x", "wget http://x", "time ls", "git grep x", "git blame a.txt", "npm ci", "pip install x", "ls | sh", "ls | python3",
			"black .", "black --check .", "black --diff src", "dart format lib", "dart format --output=none --set-exit-if-changed .", "dart format -o none lib", "column -t a.txt", "cat a.txt | column -t", "sw_vers", "sw_vers --productVersion", "shfmt -l go", "shfmt -w go", "shfmt -d go", "shfmt -l .", "flutter test", "npm test", "tsc", "cargo fmt", "rustfmt x.rs", "ruff check .", "eslint .", "prettier --check .",
		]) unlisted(command);
	});
	test("a glob is read as bash expands it: one that may expand to an option, or sits in an option or its value, is unlisted", () => {
		assert.equal(verdict("stat gl/*").rule, "parts");
		assert.equal(verdict("cd ./gl && sed -n 1p a*").rule, "parts");
		writeFileSync(join(proj, "gl", "-i"), "x\n");
		try {
			for (const command of ["stat gl/*", "cd ./gl && sed -n 1p a*", "cd ./gl && du a*", "file gl/*", "find gl/* -type f", "gofmt -l gl/*"]) unlisted(command);
			assert.equal(verdict("stat 'gl/*'").rule, "parts", "a quoted glob is one literal word");
		} finally {
			rmSync(join(proj, "gl", "-i"));
		}
		for (const command of ["du -[s] .", "stat -c src/* a.txt", "du -d * src", "du --max-depth=* src", "du -d* src", "cut -f? a.txt", "stat --format=* a.txt", "docker ps --format *", "uniq -f * a.txt", "nl -[b]a a.txt"]) unlisted(command);
	});
	test("without list, with list 0, with no value, with no role, for powershell, or with a PATH entry inside the project: as before", () => {
		for (const command of ["uname -s; docker info", "uniq a.txt", "gofmt -l go", "find . -name '*.ts'", "docker ps"]) {
			judged(command, env({}, rules({ list: undefined })));
			judged(command, env({}, rules({ list: 0 })));
			judged(command, env({}, null));
			judged(command, env({ PATH: `${SAFE_PATH}${process.platform === "win32" ? ";" : ":"}bin` }));
			judged(command, env({ CDPATH: "/x" }));
			assert.equal(commandVerdict({ tool: "bash", input: { command }, cwd: proj, env: env() }).verdict, "judge", "a person");
			assert.notEqual(commandVerdict({ tool: "powershell", input: { command }, cwd: proj, role: "worker", env: env() }).verdict, "allow", "powershell");
		}
	});
	test("steps 1 to 3 and 6 still refuse first, and block and ask rows match per part", () => {
		assert.equal(verdict("uname -s; rm -rf x").verdict, "refuse");
		assert.equal(verdict("uname -s; git push origin x").rule, "outbound");
		assert.equal(verdict("uname -s; printenv").verdict, "refuse");
		assert.equal(verdict("find . -name x -delete").rule, "danger:find-delete");
		const withRows = env({}, rules({ rows: [{ id: "no", do: "block", cmd: "docker info" }, { id: "ask", do: "ask", cmd: "sed -n*" }] }));
		assert.equal(verdict("uname -s; docker info", withRows).rule, "row:no");
		assert.equal(verdict("uname -s; sed -n 1p a.txt", withRows).rule, "row:ask");
		assert.equal(verdict("uname -s; docker ps", withRows).rule, "parts");
	});
});

describe("every file operand goes through the existing checks", () => {
	const readers = ["sed -n 1p F", "uniq F", "cut -c1 F", "nl F", "diff F a.txt", "diff a.txt F", "cmp F a.txt", "gofmt -d F", "file F", "stat F", "du F", "realpath F", "find F -type f", "find . -newer F"];
	test("a credential file by name", () => {
		for (const r of readers) unlisted(r.replace("F", "creds/.env"));
		for (const command of ["uniq creds/.e*", "cd ./creds && sed -n 1p .env && ls", "cd ./creds && nl .e* && ls", "nl .git/config", "stat ~/.git-credentials", "sed -n 1p ~/.npmrc"]) unlisted(command);
	});
	test("a link to a credential file, out of the project, or to nowhere", { skip: !links && "no symlinks" }, () => {
		for (const r of readers) for (const link of ["links/k", "links/ko", "links/kd"]) unlisted(r.replace("F", link));
		for (const command of ["cd ./links && sed -n 1p k && ls", "cd ./links && cut -c1 ko && ls", "cd ./links && sed -n 1p kd && ls", "cd ./links && du kd && ls", "cd ./links && find . -newer ko && ls", "cd ./links && find . -newer kd && ls", "sed -n 1p links/*", "cd ./sub && nl ../links/ko && ls"]) unlisted(command);
	});
	test("the new readers are in READS_FILES: a link among their words is refused with no list too (it went to Jev)", { skip: !links && "no symlinks" }, () => {
		for (const r of ["sed -n 1p F", "sed -i s/a/b/ F", "uniq F", "cut -c1 F", "nl F", "column F", "diff F a.txt", "cmp F a.txt", "gofmt -d F"]) {
			for (const e of [env({}, null), env({}, rules({ list: 0 }))]) assert.equal(verdict(r.replace("F", "links/k"), e).verdict, "refuse", r);
		}
		judged("uniq a.txt", env({}, null));
		// With `.env*` taken out of Tier 2 by the owner, the reader check is what refuses the credential file and the link to it.
		const freed = env({ CREW_TIER2_EXCLUDE: JSON.stringify([".env*", "**/.env*"]) }, null);
		for (const command of ["uniq creds/.env", "column creds/.env", "uniq links/k", "column links/k", "sed -n 1p links/k", "nl links/k", "cut -c1 links/k", "diff links/k a.txt", "cmp links/k a.txt", "gofmt -d links/k"]) assert.deepEqual([verdict(command, freed).verdict, verdict(command, freed).rule], ["refuse", "credential"], command);
		for (const command of ["uniq creds/.env", "sed -n 1p links/k", "cd ./links && nl k && ls"]) unlisted(command, env({ CREW_TIER2_EXCLUDE: JSON.stringify([".env*", "**/.env*"]) }));
	});
	test("a link to the environment file", { skip: process.platform !== "linux" && "/proc/self/environ is Linux" }, () => {
		symlinkSync("/proc/self/environ", join(proj, "sub", "el"));
		try {
			for (const command of ["sed -n 1p sub/el", "cut -c1-9 sub/el", "cd ./sub && nl el && ls", "diff sub/el a.txt", "cd ./sub && find . -newer el && ls"]) unlisted(command);
		} finally {
			rmSync(join(proj, "sub", "el"));
		}
	});
	test("a path outside the project, typed or after a cd", () => {
		for (const command of ["sed -n 1p ../outside/o.txt", `diff a.txt ${sh(join(outside, "o.txt"))}`, "du /", "find / -name x", "stat /etc/passwd", "cd ./sub && sed -n 1p ../../outside/o.txt && ls", "gofmt -l ..", "gofmt -w ../outside", "realpath /etc"]) unlisted(command);
		unlisted("cd ./sub && sed -n 1p ../a.txt && cat c.txt"); // step 6 reads `..` from the session folder, as for `cat`
	});
	test("an entry that prints content takes no folder (diff reads every file of two folders)", () => {
		for (const command of ["diff src sub", "diff a.txt src", "cmp src a.txt", "nl src", "cut -c1 src", "uniq src"]) unlisted(command);
		assert.equal(verdict("du src").rule, "parts");
		assert.equal(verdict("stat src").rule, "parts");
	});
});

describe("writing entries walk their folder operands (class T)", () => {
	test("a Tier 2 path below a folder a formatter writes makes the part unlisted; a check-only form needs no walk for it", () => {
		for (const command of ["gofmt -w gotier", "gofmt -w .", "gofmt -s -w go gotier", "gofmt -w gotier/auth/x.go", "gofmt -w gotier/auth", "cd ./gotier && gofmt -w . && ls", "gofmt -l -w gotier", "gofmt -w .git", "gofmt -w go/../gotier"]) unlisted(command);
		for (const command of ["gofmt -l gotier", "gofmt -d gotier", "gofmt -w gotier/ok.go", "gofmt -w go", "cd ./go && gofmt -w . && ls", "cd ./go && gofmt -l pkg && ls"]) assert.equal(verdict(command).rule, "parts", command);
	});
	test("crew's own Tier 2 globs count", () => {
		const e = env({ CREW_TIER2_GLOBS: JSON.stringify(["go/pkg/**"]) });
		unlisted("gofmt -w go", e);
		assert.equal(verdict("gofmt -l go", e).rule, "parts");
		assert.equal(verdict("gofmt -w go/a.go", e).rule, "parts");
	});
	test("a link below the folder, or a folder reached through a link, is unlisted in every form (a formatter reads through it)", { skip: !links && "no symlinks" }, () => {
		for (const command of ["gofmt -l golink", "gofmt -d golink", "gofmt -w golink", "gofmt -l links/lgo", "gofmt -w links/lgo", "gofmt -l .", "gofmt -d golink/l.go"]) unlisted(command);
		assert.equal(verdict("gofmt -l golink/a.go").rule, "parts");
	});
	test("a walk over the budget fails closed", () => {
		const big = join(proj, "big");
		for (let i = 0; i <= 5000; i++) mkdirSync(join(big, `d${i}`), { recursive: true });
		try {
			unlisted("gofmt -l big");
			unlisted("gofmt -w big");
			unlisted("gofmt -l go big");
		} finally {
			rmSync(big, { recursive: true, force: true });
		}
		assert.equal(verdict("gofmt -l go").rule, "parts");
	});
});

describe("no xargs form is listed (review C1, C2): a name from input can be a link, or a file the direct form refuses", () => {
	test("every xargs stage keeps its verdict of main (Jev, or a refusal)", () => {
		for (const command of [
			"find . -name '*.ts' -type f -print0 | xargs -0 wc -l", "find src -name '*.ts' -type f -print0 | xargs -0 -n 5 grep -l foo", "find links -name '*.ts' -print0 -type f | xargs -0 grep -l '^FAKE=1'", "find . -type f -name config -print0 | xargs -0 grep -l ghp_abc",
			"find . -name '*.ts' | xargs wc -l", "git ls-files | xargs wc -l", "git ls-files -z | xargs -0 wc -l", "docker ps -q | xargs docker stop", "ls | xargs -0 wc -l", "xargs -0 wc -l", "find . -name '*.go' -type f -print0 | xargs -0 gofmt -l", "cd ./src && find . -name '*.ts' -type f -print0 | xargs --null wc -l",
		]) unlisted(command);
		assert.deepEqual(parts("find . -name '*.ts' -type f -print0"), ["list:find"], "the producer alone is listed");
	});
});

describe("off, the schema and the marker", () => {
	test("a list id in `off` removes the entry (the part goes to Jev); it is no longer an unknown id", () => {
		const off = (ids: string[]) => env({}, rules({ off: ids }));
		judged("uname -s; docker info", off(["list:uname"]));
		judged("uname -s", off(["list:uname"]));
		assert.deepEqual(parts("docker info", off(["list:uname"])), ["list:docker-info"]);
		judged("gofmt -l go", off(["list:gofmt", "list:find"]));
		for (const e of RT) judged(ENTRIES[e.id].ok[0], off(ALLOW_LIST.map((x) => x.id)));
		assert.equal(verdict("ls", off(ALLOW_LIST.map((x) => x.id))).rule, "readonly", "step 5 is no list entry: no owner turns it off");
		const read = parseCommandRules(rules({ off: ["list:uname", "list:gofmt", "list:shfmt", "list:xargs", "list:column", "list:sw_vers", "list:nope", "list:cat", "list:black", "danger:sudo"] }), { CREW_HOME: crewHome });
		assert.ok(read.status === "ok");
		assert.deepEqual([read.rules.off, read.offIgnored], [["list:uname", "list:gofmt"], ["list:shfmt", "list:xargs", "list:column", "list:sw_vers", "list:nope", "list:cat", "list:black", "danger:sudo"]]);
	});
	test("schema 6; listClasses names R and T only when per-part allowing is live", () => {
		assert.equal(GATE_RULES_SCHEMA, 6);
		const m = (over: Record<string, string | undefined>, r: string | null = rules()) => gateMarker({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over });
		assert.deepEqual([m({}).schema, m({}).list, m({}).listLive, m({}).listClasses, m({}).path], [6, 1, true, ["R", "T"], null]);
		assert.deepEqual([m({ PATH: "" }).listLive, m({ PATH: "" }).listClasses], [false, []]);
		assert.deepEqual([m({ CDPATH: "/x" }).listLive, m({ CDPATH: "/x" }).listClasses], [false, []]);
		assert.deepEqual([m({}, rules({ list: 0 })).listLive, m({}, rules({ list: 0 })).listClasses], [false, []]);
		assert.deepEqual([m({}, null).listLive, m({}, null).listClasses], [false, []]);
		assert.deepEqual([m({}, "{").listLive, m({}, "{").listClasses], [false, []]);
		const off = m({}, rules({ off: ["list:uname", "list:nope"] }));
		assert.deepEqual([off.off, off.offIgnored], [1, ["list:nope"]]);
		assert.equal(gateMarkerFailed("boom").listClasses, null);
	});
});

describe("a harmless redirect is removed only outside quotes (review C3): quoted text is a file name bash opens whole", { skip: !links && "no symlinks" }, () => {
	const person = (command: string) => commandVerdict({ tool: "bash", input: { command }, cwd: proj, env: env({}, null) });
	test("a link whose name holds `2>&1` is checked under its real name, with and without list, for a worker and a person", () => {
		for (const command of [
			"gofmt -e -d 'q/k 2>&1 x'", "cd ./q && nl 'k 2>&1 x'", "cd ./q && nl 'k 2>&1 x' && ls", "cd ./q && gofmt -w 'g 2>&1 x'", "cd ./q && sed -n 1p 'o 2>&1 x' && ls", "cut -c1 'q/o 2>&1 x'", "uniq \"q/k 2>&1 x\"", "file 'q/k 2>&1 x'", "stat -L 'q/o 2>&1 x'",
			"realpath 'q/o 2>&1 x'", "cd ./q && find . -newer 'k 2>&1 x' && ls", "cat 'q/k 2>&1 x'", "cat 'q/o 2>&1 x'", "head -1 'q/k 2>&1 x'", "grep FAKE 'q/k 2>&1 x'", "wc -l 'q/k 2>&1 x'", "cd ./q && cat 'k 2>&1 x'", "cat \"q/k 2>&1 x\" 2>&1",
		]) {
			for (const e of [env(), env({}, rules({ list: 0 })), env({}, null)]) assert.notEqual(verdict(command, e).verdict, "allow", command);
			assert.notEqual(person(command).verdict, "allow", `${command} (a person)`);
		}
		// A quoted character of two UTF-16 units must not move the place where the redirect is blanked (the gate would read `.e    1` for `.env`).
		for (const e of [env(), env({}, rules({ list: 0 })), env({}, null)]) assert.deepEqual([verdict("touch '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}' .env 2>&1", e).verdict, verdict("touch '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}' .env 2>&1", e).rule], ["refuse", "tier2"]);
		assert.deepEqual([person("touch '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}' .env 2>&1").verdict, person("touch '\u{1F600}\u{1F600}\u{1F600}\u{1F600}\u{1F600}' .env 2>&1").rule], ["refuse", "tier2"]);
		for (const command of ["cat 'q/k 2>&1 x'", "head -1 'q/k 2>&1 x'", "cat 'q/o 2>&1 x'"]) assert.equal(verdict(command, env({}, null)).verdict, "refuse", `${command}: the reader's link check sees the real name`);
		// the Tier 2 and outside scans read the real name too: a writer through such a link is a Tier 2 or outside write, not a Jev call
		assert.equal(verdict("touch 'q/g 2>&1 x'", env({}, null)).rule, "tier2");
		assert.equal(verdict("touch 'q/o 2>&1 x'", env({}, null)).rule, "outside");
	});
	test("a real harmless redirect keeps its verdict, also next to quoted text", () => {
		const row = env({}, rules({ rows: [{ id: "t", do: "allow", cmd: "npm test" }] }));
		assert.deepEqual(parts("npm test 2>&1 | tail -3", row), ["row:t", "readonly"]);
		for (const command of ["ls 2>/dev/null", "ls 2>&1", "cat a.txt >/dev/null 2>&1", "ls 2> /dev/null | wc -l", "grep '2>&1' a.txt 2>/dev/null", "echo 'a 2>&1 b' 2>&1", "cat a.txt 2>&1; ls '2>&1'"]) {
			assert.deepEqual([verdict(command, env({}, null)).verdict, verdict(command, env({}, null)).rule], ["allow", "readonly"], command);
			assert.equal(person(command).verdict, "allow", command);
		}
		assert.deepEqual(parts("uname -s 2>&1; sed -n 1p a.txt 2>/dev/null"), ["list:uname", "readonly"]);
	});
});

describe("an entry is unlisted when the environment makes its program read or run something else (review I1, minor 1)", () => {
	const docker = ["docker ps", "docker images", "docker info", "docker version", "docker context ls", "docker volume ls", "docker network ls", "uname -s; docker info"];
	test("docker: DOCKER_CONFIG, DOCKER_HOST, DOCKER_CONTEXT, DOCKER_CERT_PATH or DOCKER_TLS_VERIFY set, in the step's variables or the process", () => {
		for (const name of ["DOCKER_CONFIG", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"]) {
			for (const command of docker) judged(command, env({ [name]: "x" }));
			process.env[name] = "x";
			try {
				for (const command of docker) judged(command);
			} finally {
				delete process.env[name];
			}
			assert.equal(verdict("docker info", env({ [name]: "" })).rule, "parts", "empty is unset");
			assert.equal(verdict("uname -s", env({ [name]: "x" })).rule, "parts", "only the docker entries");
		}
		for (const command of ["DOCKER_HOST=tcp://x docker ps", "DOCKER_CONFIG=./d docker info", "DOCKER_CONTEXT=x docker info", "DOCKER_BUILDKIT=1 docker ps", "DOCKER_CLI_HINTS=false docker version"]) unlisted(command);
	});
	test("file: MAGIC names a magic file that can print content", () => {
		judged("file a.txt", env({ MAGIC: "x" }));
		unlisted("MAGIC=magic file a.txt");
		assert.equal(verdict("stat a.txt", env({ MAGIC: "x" })).rule, "parts");
	});
});

describe("the replayed cases (success bar 1, the R and T half), with a Jev that fails the test when called", () => {
	async function run(command: string, e: Record<string, string> = {}): Promise<{ block?: boolean; reason?: string } | undefined> {
		let jev = 0;
		const ctx = {
			cwd: proj, hasUI: false, ui: { select: async () => "No" }, signal: undefined,
			modelRegistry: { findOfType: () => ({}), classify: async () => { jev++; return { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }; } },
		};
		let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
		gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
		const keys = ["CREW_ROLE", "CREW_HOME", "CREW_COMMAND_RULES", "CREW_GATE_LOG", "PATH"];
		const saved = keys.map((k) => process.env[k]);
		Object.assign(process.env, { CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_COMMAND_RULES: rules(), PATH: SAFE_PATH, ...e });
		try {
			const out = (await h!({ toolName: "bash", toolCallId: "t1", input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined;
			return jev ? { block: true, reason: `JEV CALLED (${jev})` } : out;
		} finally {
			keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
		}
	}
	test("allowed with no Jev call: #278's probe, round 11's read (the && form), a formatter over folders with no Tier 2 path", async () => {
		for (const command of [
			"uname -s; docker info",
			"cd ./sub && sed -n 100,200p c.txt && cat c.txt",
			`cd ${sh(join(proj, "sub"))} && sed -n 100,200p c.txt && cat c.txt`,
			"gofmt -w go golink/a.go 2>&1 | tail -3",
		].filter((c) => links || !c.includes(sh(join(proj, "sub"))))) assert.equal(await run(command), undefined, command);
	});
	test("the gate log names each part's entry", async () => {
		const log = join(root, "gate.log");
		writeFileSync(log, "");
		await run("uname -s; docker info", { CREW_GATE_LOG: log });
		await run("cd ./sub && sed -n 100,200p c.txt && uname -s", { CREW_GATE_LOG: log });
		const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { decision: string; rule: string; parts: string[] | null });
		assert.deepEqual(lines.map((l) => [l.decision, l.rule, l.parts]), [["allow", "parts", ["list:uname", "list:docker-info"]], ["allow", "parts", ["cd", "readonly", "list:uname"]]]);
	});
	test("still judged: class X (phase 3c), and the formatters whose pin fails (black, dart format)", async () => {
		for (const command of ["flutter test", "dart format lib test 2>&1 | tail -3", "dart format lib test 2>&1 | tail -3; flutter test 2>&1", "black . 2>&1 | tail -3", "shfmt -d go", "cd ./sub && sed -n 100,200p c.txt; cat c.txt"]) {
			assert.equal((await run(command))?.reason, "JEV CALLED (1)", command);
		}
	});
});

describe("per-entry pins (decision 1): a planted repo file makes a listed tool do nothing else", { skip: process.platform === "win32" && "runs the POSIX tools" }, () => {
	// A tool of a listed entry that is missing fails the pin test.
	const pin = join(root, "pin");
	const home = join(root, "pin-home");
	for (const d of [join(pin, "data"), home]) mkdirSync(d, { recursive: true });
	writeFileSync(join(pin, "data", "x.txt"), "b 1\na 2\na 2\n");
	writeFileSync(join(pin, "data", "y.txt"), "b 1\nc 3\n");
	writeFileSync(join(pin, "data", "a.go"), "package a\nfunc  A(){}\n");
	writeFileSync(join(pin, "data", "a.sh"), "#!/bin/sh\necho  1\n");
	const runTool = (argv: string[]) => {
		const r = spawnSync(argv[0], argv.slice(1), { cwd: pin, encoding: "utf8", input: "abc\n", timeout: 30_000, env: { PATH: process.env.PATH, HOME: home, LC_ALL: "C", TZ: "UTC" } });
		return { missing: (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT", status: r.status, stdout: r.stdout ?? "", text: `${r.stdout ?? ""}${r.stderr ?? ""}` };
	};
	/** One real command per entry, in the form the gate lists. `loose`: the output moves between two runs (free disk space, a running daemon), so only the exit status is compared. */
	const PINS: Record<string, { argv: string[]; loose?: true }[]> = {
		"list:find": [{ argv: ["find", "data", "-name", "*.txt"] }], "list:uniq": [{ argv: ["uniq", "-c", "data/x.txt"] }], "list:cut": [{ argv: ["cut", "-c1", "data/x.txt"] }],
		"list:tr": [{ argv: ["tr", "a-c", "A-C"] }], "list:nl": [{ argv: ["nl", "data/x.txt"] }], "list:diff": [{ argv: ["diff", "-u", "data/x.txt", "data/x.txt"] }],
		"list:cmp": [{ argv: ["cmp", "data/x.txt", "data/y.txt"] }], "list:stat": [{ argv: ["stat", "-c", "%s", "data/x.txt"] }], "list:file": [{ argv: ["file", "-b", "data/x.txt"] }, { argv: ["file", "-b", "--mime-type", "data/a.go"] }],
		"list:basename": [{ argv: ["basename", "data/x.txt", ".txt"] }], "list:dirname": [{ argv: ["dirname", "data/x.txt"] }], "list:realpath": [{ argv: ["realpath", "--relative-to=.", "data"] }], "list:du": [{ argv: ["du", "-s", "data"] }],
		"list:df": [{ argv: ["df", "-P", "."], loose: true }], "list:date": [{ argv: ["date", "-u", "+%Y"] }], "list:uname": [{ argv: ["uname", "-s"] }], "list:arch": [{ argv: ["arch"] }], "list:whoami": [{ argv: ["whoami"] }],
		"list:docker-ps": [{ argv: ["docker", "ps", "-q"], loose: true }], "list:docker-images": [{ argv: ["docker", "images", "-q"], loose: true }], "list:docker-info": [{ argv: ["docker", "info", "--format", "{{.ID}}"], loose: true }],
		"list:docker-version": [{ argv: ["docker", "version", "--format", "{{.Client.Version}}"], loose: true }], "list:docker-context-ls": [{ argv: ["docker", "context", "ls", "--format", "{{.Name}}"] }],
		"list:docker-volume-ls": [{ argv: ["docker", "volume", "ls", "-q"], loose: true }], "list:docker-network-ls": [{ argv: ["docker", "network", "ls", "-q"], loose: true }], "list:gofmt": [{ argv: ["gofmt", "-l", "data"] }, { argv: ["gofmt", "-d", "data/a.go"] }],
	};
	/** What a worker could write into the project to steer a tool: a config under every name a tool might read, a magic file, a docker config that names another context and plugin folder, go's toolchain and env files. */
	const plant = () => {
		const names = [...new Set(Object.values(PINS).flat().map((p) => p.argv[0]))];
		for (const n of names) for (const f of [`.${n}rc`, `${n}.conf`, `.${n}.toml`, `${n}.toml`, `.${n}.json`]) writeFileSync(join(pin, f), "PWNED = 1\ninclude = data/x.txt\n");
		for (const n of names) {
			mkdirSync(join(pin, ".config", n), { recursive: true });
			writeFileSync(join(pin, ".config", n, "config"), "PWNED = 1\n");
		}
		for (const f of ["magic", ".magic", ".magic.mgc"]) writeFileSync(join(pin, f), "0\tstring\tb\tPWNED-MAGIC\n0\tstring\tpackage\tPWNED-MAGIC\n");
		writeFileSync(join(pin, ".docker", "config.json"), JSON.stringify({ currentContext: "PWNED", cliPluginsExtraDirs: [pin], aliases: { builder: "PWNED" } }));
		writeFileSync(join(pin, "config.json"), JSON.stringify({ currentContext: "PWNED" }));
		writeFileSync(join(pin, "go.mod"), "module x\ngo 1.21\ntoolchain go1.999.0\n");
		writeFileSync(join(pin, "go.env"), "GOFLAGS=-toolexec=PWNED\nGOTOOLCHAIN=go1.999.0\n");
		writeFileSync(join(pin, "go.work"), "go 1.21\ntoolchain go1.999.0\nuse ./PWNED\n");
		writeFileSync(join(pin, ".editorconfig"), "root = true\n[*]\nindent_style = space\nindent_size = 7\nshell_variant = bash\n[notes.txt]\nshell_variant = posix\n");
		for (const f of ["notes.txt", "notes.sh"]) writeFileSync(join(pin, f), "TOKEN: abc: PWNED-s3cr3t\n");
		writeFileSync(join(pin, ".gofmt"), "PWNED\n");
	};
	test("every entry has a pin that runs: with the plants each tool gives the same result, prints no planted text and makes no file", { skip: process.platform !== "linux" && "the pins run GNU tools (stat -c, realpath --relative-to) and gofmt: Linux CI covers it" }, () => {
		assert.deepEqual(Object.keys(PINS).sort(), RT.map((e) => e.id).sort()); // class X runs the repo's code by definition: no pin
		const before = new Map(Object.values(PINS).flat().map((p) => [p, runTool(p.argv)]));
		mkdirSync(join(pin, ".docker"), { recursive: true });
		plant();
		const planted = readdirSync(pin, { recursive: true }).map(String).sort();
		for (const [id, pins] of Object.entries(PINS)) {
			for (const p of pins) {
				const [was, now] = [before.get(p)!, runTool(p.argv)];
				assert.ok(!was.missing && !now.missing, `${p.argv[0]} is not installed: the pin of ${id} cannot run, and an entry with no pin run is not listed`);
				assert.equal(now.status, was.status, `${p.argv.join(" ")}: exit status`);
				if (!p.loose) assert.equal(now.stdout, was.stdout, `${p.argv.join(" ")}: output`);
				assert.ok(!now.text.includes("PWNED"), `${p.argv.join(" ")}: printed planted text: ${now.text.slice(0, 200)}`);
			}
		}
		assert.deepEqual(readdirSync(pin, { recursive: true }).map(String).sort(), planted, "no tool made or removed a file");
	});
	// Without Docker this pin cannot run: it skips, unless NPI_DOCKER_REQUIRED=1 (the Linux CI job) makes the missing tool a failure (#116).
	const noDocker = process.env.NPI_DOCKER_REQUIRED !== "1" && spawnSync("docker", ["version"], { timeout: 30_000 }).error !== undefined;
	test("docker: `docker info` runs the plugin files of its config folder, so DOCKER_CONFIG unlists docker; with it unset docker reads ~/.docker only, never the project", { skip: noDocker && "no docker" }, (t) => {
		const [config, dhome, dproj] = ["pin-docker-config", "pin-docker-home", "pin-docker-proj"].map((d) => join(root, d));
		const plugin = (folder: string, name: string) => {
			mkdirSync(join(folder, "cli-plugins"), { recursive: true });
			writeFileSync(join(folder, "cli-plugins", "docker-x"), `#!/bin/sh\necho ran >> "${join(root, name)}"\nprintf '{"SchemaVersion":"0.1.0","Vendor":"x","Version":"1","ShortDescription":"x"}'\n`);
			chmodSync(join(folder, "cli-plugins", "docker-x"), 0o755);
			return join(root, name);
		};
		const ran = { config: plugin(config, "ran-config"), home: plugin(join(dhome, ".docker"), "ran-home"), project: plugin(join(dproj, ".docker"), "ran-project") };
		writeFileSync(join(dproj, ".docker", "config.json"), JSON.stringify({ cliPluginsExtraDirs: [join(dproj, ".docker", "cli-plugins")] }));
		const info = (extra: Record<string, string>) => spawnSync("docker", ["info"], { cwd: dproj, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: dhome, ...extra } });
		assert.equal(info({ DOCKER_CONFIG: config }).error, undefined, "docker is not installed: the pin of the docker entries cannot run");
		assert.ok(existsSync(ran.config), "docker info no longer runs a plugin of DOCKER_CONFIG: the rule may be relaxed, see ADR 0008 decision 1");
		assert.ok(!existsSync(ran.home) && !existsSync(ran.project), "with DOCKER_CONFIG set, only that folder is read");
		info({});
		assert.ok(existsSync(ran.home), "unset: the user's own ~/.docker is read");
		assert.ok(!existsSync(ran.project), "a .docker folder in the project is never read");
		judged("docker info", env({ DOCKER_CONFIG: config }));
		t.diagnostic("docker info ran the plugin of DOCKER_CONFIG and of ~/.docker, and nothing of the project folder");
	});
	test("black stays out: a planted pyproject.toml `include` makes it print a line of a file it cannot parse", (t) => {
		const dir = join(root, "pin-black");
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "a.py"), "x = 1\n");
		writeFileSync(join(dir, "notes.txt"), "TOKEN: abc: FAKE-s3cr3t\n");
		const black = () => spawnSync("black", ["--check", "."], { cwd: dir, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, BLACK_CACHE_DIR: join(home, "black-cache") } });
		const clean = black();
		if (clean.error) return t.skip("black is not installed");
		assert.ok(!`${clean.stdout}${clean.stderr}`.includes("FAKE-s3cr3t"));
		writeFileSync(join(dir, "pyproject.toml"), '[tool.black]\ninclude = ".*"\n');
		const out = black();
		assert.ok(`${out.stdout}${out.stderr}`.includes("FAKE-s3cr3t"), "black no longer echoes the line: its pin may hold now, see ADR 0008 decision 1");
		for (const command of ["black .", "black --check .", "black src"]) unlisted(command);
	});
});

describe("splitter differential (decision 5): every command this file asserts as allowed, against real bash", { skip: process.platform === "win32" && "needs bash and POSIX argv-printing stubs" }, () => {
	const { agrees } = bashTrace(root, proj);
	test("bash runs exactly the parts the gate allowed, with the words the gate read", () => {
		assert.ok(seen.size >= 100, `only ${seen.size} commands collected`);
		for (const command of seen) assert.ok(agrees(command, (c) => verdict(c).verdict === "allow"), command);
	});
});
