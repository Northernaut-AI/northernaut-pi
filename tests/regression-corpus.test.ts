import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { sh } from "./sh.ts";

/**
 * #46: common read-only and build commands from crew's jobs (commands only, no output). In a normal repository, with no credential file in it, each
 * must pass the gate for a crew role and for a person with no refusal and no question: the credential and environment rules must not park them.
 * A refusal here is a regression of a rule added to the gate. Fixture text only; nothing reads a real credential file.
 */
const base = mkdtempSync(join(tmpdir(), "gate-corpus-"));
const agentDir = mkdtempSync(join(tmpdir(), "gate-corpus-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir; // the gate reads Pi's shell settings: none of the machine's own may change a test
after(() => rmSync(base, { recursive: true, force: true }));
after(() => rmSync(agentDir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();
const repo = (name: string, files: Record<string, string>) => {
	const d = join(base, name);
	mkdirSync(d, { recursive: true });
	git(d, "init", "-q");
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(d, f)), { recursive: true });
		writeFileSync(join(d, f), text);
	}
	git(d, "add", "-A");
	git(d, "commit", "-qm", "init");
	return d;
};
/** The gate with a Jev that rates every command safe; `ui` answers a question "No", so a question blocks. */
async function verdict(command: string, cwd: string, role: boolean, tool = "bash", rules?: string): Promise<{ block?: boolean; reason?: string } | undefined> {
	const ctx = {
		cwd,
		hasUI: !role,
		ui: { select: async () => "No" },
		signal: undefined,
		modelRegistry: { findOfType: () => ({}), classify: async () => ({ stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }) },
	};
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
	const saved = [process.env.CREW_ROLE, process.env.CREW_COMMAND_RULES];
	if (role) process.env.CREW_ROLE = "worker";
	else delete process.env.CREW_ROLE;
	if (rules) process.env.CREW_COMMAND_RULES = rules;
	else delete process.env.CREW_COMMAND_RULES;
	try {
		return (await h!({ toolName: tool, input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined;
	} finally {
		[process.env.CREW_ROLE, process.env.CREW_COMMAND_RULES] = saved;
		for (const k of ["CREW_ROLE", "CREW_COMMAND_RULES"] as const) if (process.env[k] === undefined) delete process.env[k];
	}
}

const d = repo("normal", {
	".gitignore": "node_modules\ndist\n",
	"package.json": '{ "name": "demo", "scripts": { "test": "node --test", "build": "tsc" } }\n',
	"README.md": "# demo\n",
	"tsconfig.json": "{}\n",
	"Makefile": "test:\n\ttrue\n",
	"src/a.ts": "export const a = 1; // foo\n",
	"src/b.ts": "export const b = 2;\n",
	"tests/a.test.ts": "// foo\n",
	".env.example": "TOKEN=\n",
	"node_modules/pkg/index.js": "foo\n",
	"node_modules/pkg/package.json": "{}\n",
	"node_modules/@scope/lib/index.js": "foo\n",
});

const CORPUS = [
	// git
	"git status", "git status --short", "git status -sb", "git diff", "git diff --stat", "git diff HEAD~1 --name-only", "git log --oneline -20", "git log --oneline", "git log -5 --format=%s", "git show HEAD --stat",
	"git show HEAD --name-only", "git branch", "git branch -a", "git remote -v", "git rev-parse HEAD", "git ls-files", "git ls-files src", "git blame src/a.ts", "git diff --cached --stat", "git status && git diff --stat",
	// search
	"rg -n foo src", "rg foo", "rg --files", "rg -l foo src tests", "rg -n 'export const' src", "rg --hidden foo src", "grep -rn foo src", "grep -n foo src/a.ts", "grep -r foo src", "grep -rn foo src tests", "grep -rl foo tests",
	"grep -c foo README.md", "git grep -n foo", "git grep foo -- src", "git grep -n foo --", "git grep foo -- .", "git log -p --", "git grep -- foo", "git grep -e -- src",
	// read
	"ls", "ls -la", "ls -la src", "ls src tests", "pwd", "cat package.json", "cat README.md", "cat src/a.ts", "cat tsconfig.json", "cat .env.example", "head -50 README.md", "tail -20 README.md", "head -n 5 src/a.ts",
	"wc -l src/*.ts", "wc -l README.md", "find src -name '*.ts'", "find . -name '*.ts' -not -path './node_modules/*'", "find tests -type f", "sort package.json",
	"ls | head -5", "cat src/a.ts | head", "sed -n 1,20p src/a.ts", "awk 'NR<5' README.md", "diff src/a.ts src/b.ts", "echo done", "which node", "wc -l package.json",
	// build, test, tools
	"node --version", "npm --version", "npm ls", "npm test", "npm run build", "npm run lint", "npm run typecheck", "npm run test -- --grep foo", "npx tsc --noEmit", "npx tsc -p tsconfig.json", "npx prettier --check src",
	"npx eslint src", "node --test tests", "node --test tests/*.test.ts", "make", "make test", "docker ps", "docker images", "tsc --noEmit", "gh pr list", "gh issue list", "gh pr view 5",
	// wrapped and compound, as crew's steps write them
	`cd ${sh(d)} && ls && cat package.json`, `cd ${sh(d)} && git status`, `cd ${sh(d)} && npm test`, "timeout 60 npm test", "nice -n 5 npm test", "bash -c 'git status'", "sh -c 'ls -a'", "timeout 5 rg foo src",
	"cd src && ls", "git log --oneline | head -5", "npm test 2>&1", "npm test 2>&1 | tail -20",
	// the fixes of the security review: tools with a recursive or archive option that read no tree, quoted text given to a program, and a shell word that is only printed
	"ls -R", "ls -R src", "sort -r src/a.ts", "sed -r 's/a/b/' src/a.ts", "tar -xzf x.tgz", "tar -tf x.tgz", "tar czf x.tgz src", "diff -rq src tests", "git diff --no-index --stat src tests", "pnpm -r run build", "pip install -r requirements.txt", "chmod -R u+r src",
	"node -r ts-node/register src/a.ts", "npm test -- -t 'reads the env file'", "docker run --rm node:20 echo 'hello world'", "gh issue list --search 'is:open label:bug'", "ps aux | grep bash", "cat README.md | grep sh", "rg -n 'env:' src", "rg -n \"env:\" .github",
	"npm exec -- tsc --noEmit", "npx -y prettier --check src", "chronic ls", "setsid npm test", "time npm test", "npx vitest run",
	// #86: jq of a plain file is read-only, and `env VAR=x cmd` runs cmd
	"jq . package.json", "cat package.json | jq .name", "jq -r .name package.json", "jq --arg a b .name package.json", "env CI=1 npm test", "env NODE_ENV=test npm run build", "env -u FOO npm test",
	// #87: one-liners that name no credential file and read no environment, process substitution of plain commands, and recursive reads of a clean tree with a clean node_modules
	"python3 -c 'print(1+1)'", "node -e 'console.log(1)'", "node -p '1+1'", "perl -e 'print 1'", "ruby -e 'puts 1'", "diff <(ls) <(ls src)", "cat <(echo hi)", "rclone ls .", "grep -rn foo .", "grep -r foo node_modules", "rg -uu foo", "cp -r src out",
	// #88: git global options, xargs and pax lists over a clean tree, quoted text and later words that are no environment reader, a folder after cd, option words with an r in them
	"git --no-pager log --oneline -3", "git -C . status", "git --no-pager diff --stat", "git -C src log --oneline -3", "find src -name '*.ts' | xargs prettier --check", "git ls-files | xargs prettier --check", "rg --files | xargs prettier --check",
	"find . -name '*.ts' -not -path './node_modules/*' | xargs prettier --check", "ls src | xargs mytool", "python3 -m venv env", "mkdir env", "go env", "concurrently 'npm:dev' 'tsc -w'", "nodemon -x 'npm test'", "yq '.a | .b' f.yml", "cd node_modules && ls", "cd src && grep -rn foo .",
	"gzip -rc src", "pax -w src", "mytool -verbose .",
	// #88 review: lists that name no file, programs that take names and not content, jq field names, PowerShell name filters
	"docker ps -q | xargs docker stop", "pgrep node | xargs kill", "lsof -ti :3000 | xargs kill", "git ls-files | xargs wc -l",
	"find . -name '*.ts' | xargs grep -l foo", "find . -name '*.ts' | xargs eslint", "find src -name '*.ts' | xargs wc -l",
	// #95: a glob over a folder with no name that starts with `-` keeps running; `git remote show -n` asks no remote
	"rg x *", "grep foo *", "cat *", "rg x src/*", "ls *", "ls src/*.ts", "git remote show -n origin",
	"jq '.env' package.json", "jq -r '.scripts.env' package.json", "jq 'has(\"env\")' package.json", "jq '.env.NODE_ENV' package.json", "pytest -rfEsx",
];
/** #88 review: the same commands for PowerShell, in a repository that holds a git-ignored `.env` at its root as well. */
const POWERSHELL = ["Get-ChildItem -Recurse -Filter *.ts | Select-String foo", "Get-ChildItem -Recurse -Include *.ts,*.tsx | Select-String foo", "Get-ChildItem src | Select-String foo", "Write-Host a -ForegroundColor Red"];

/** The usual project: a `.env` at the root that git ignores (the corpus must run there as in a clean repository). */
const real = repo("real", { ".gitignore": "node_modules\ndist\n.env\n", "package.json": '{ "name": "demo" }\n', "list.txt": "src/a.ts\n", "src/a.ts": "export const a = 1; // foo\n" });
writeFileSync(join(real, ".env"), "FAKE=1\n");

describe("regression corpus (#46): common commands in a normal repository pass the gate unasked", () => {
	for (const command of CORPUS) {
		test(command, async () => {
			assert.equal(await verdict(command, d, true), undefined, `crew refused: ${command}`);
			assert.equal(await verdict(command, d, false), undefined, `a person was asked: ${command}`);
		});
	}
});

/**
 * ADR 0008 phase 2b: a crew role that carries owner rules which none of these commands match runs the same corpus with no refusal: block and ask rows for unrelated
 * programs, an exact allow row, `off`, an outside allow row, and the shadow fields (exposes and runsCode are never acted on).
 */
const OWNER_RULES = JSON.stringify({
	v: 1, list: 1, run: 1, exposes: "shadow", runsCode: "shadow", off: ["danger:rm-rf", "danger:git-clean"],
	rows: [
		{ id: "tf", do: "block", cmd: "terraform apply*", note: "no deploys" }, { id: "kube", do: "ask", cmd: "kubectl delete*" }, { id: "dep", do: "block", cmd: "make deploy" },
		{ id: "ok", do: "allow", cmd: "npm run release" },
	],
	outside: [{ id: "apps", do: "allow", path: "/Applications" }, { id: "tmp", do: "ask", path: "/private/tmp/crewdiag*" }],
});
/** A recursive or filtered run reaches scripts that cannot be read, so a block row refuses it by design (ADR 0008 2b, fail closed). */
const WORKSPACE_WIDE = /\bpnpm (-r|--recursive|-F|--filter)\b/;
describe("regression corpus (ADR 0008 2b): the same commands pass for a crew role that carries owner rules", () => {
	for (const command of CORPUS.filter((c) => !WORKSPACE_WIDE.test(c))) {
		test(command, async () => {
			assert.equal(await verdict(command, d, true, "bash", OWNER_RULES), undefined, `crew refused: ${command}`);
		});
	}
	test("a workspace-wide run is refused by a block row, and passes with no owner rules", async () => {
		for (const command of CORPUS.filter((c) => WORKSPACE_WIDE.test(c))) {
			assert.match(String((await verdict(command, d, true, "bash", OWNER_RULES))?.reason ?? ""), /\[rule row:tf\]/, command);
			assert.equal(await verdict(command, d, true), undefined, command);
		}
	});
});

/** #101: folder writers with no Tier 2 path in them or under them keep going to Jev when the owner turned the danger rows off (`OWNER_RULES`); lib holds `auth/`, so the last two are refused. */
const folders = repo("folders", { ".gitignore": "node_modules\ndist\n", "src/a.ts": "a\n", "build/x.js": "x\n", "tmp/z.txt": "z\n", "dist/b.js": "b\n", "out/o.txt": "o\n", "lib/auth/x.ts": "x\n", "node_modules/pkg/package.json": "{}\n" });
describe("regression corpus (#101): folder writers away from Tier 2 paths pass, with the danger rows off", () => {
	for (const command of ["rm -rf dist", "rm -rf node_modules", "rm -rf dist node_modules", "mv build out", "git clean -fd tmp/", "git clean -fd tmp build", "cp -r src out", "rsync -a --delete src/ out/", "rmdir tmp", "rm -rf build/*", "cd tmp && rm -rf ."]) {
		test(command, async () => {
			assert.equal(await verdict(command, folders, true, "bash", OWNER_RULES), undefined, `crew refused: ${command}`);
		});
	}
	for (const command of ["rm -rf lib", "mv lib x", "git clean -fdx"]) {
		test(`refused: ${command}`, async () => {
			assert.match(String((await verdict(command, folders, true, "bash", OWNER_RULES))?.reason ?? ""), /\[rule tier2\]/, command);
		});
	}
});

describe("regression corpus (#88 review): the lists, jq and PowerShell commands of the review run in a repository with a git-ignored .env", () => {
	for (const command of CORPUS.slice(CORPUS.indexOf("docker ps -q | xargs docker stop"))) {
		test(command, async () => {
			assert.equal(await verdict(command, real, true), undefined, `crew refused: ${command}`);
			assert.equal(await verdict(command, real, false), undefined, `a person was asked: ${command}`);
		});
	}
	for (const command of POWERSHELL) {
		test(`powershell: ${command}`, async () => {
			for (const role of [true, false]) {
				for (const cwd of [d, real]) assert.equal(await verdict(command, cwd, role, "powershell"), undefined, `${role ? "crew" : "a person"} stopped: ${command}`);
			}
		});
	}
});

/** #88 review round 2: these ran after round 1 and ask again, as on main (the tight list holds only the producers and programs of the ruling). */
const ASKS_AS_ON_MAIN = ["cat list.txt | xargs eslint", "find . -name node_modules -prune -o -name '*.ts' -print | xargs eslint", "rg -l foo | xargs sed -i 's/foo/bar/g'", "docker images -q | xargs docker rmi", "kubectl get pods -o name | xargs kubectl delete", "xargs eslint < list.txt"];
describe("regression corpus (#88 review round 2): lists outside the tight list ask beside a git-ignored .env, as on main", () => {
	for (const command of ASKS_AS_ON_MAIN) {
		test(command, async () => {
			assert.notEqual(await verdict(command, real, true), undefined, `crew ran: ${command}`);
		});
	}
});
