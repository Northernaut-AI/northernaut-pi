import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { sh } from "./sh.ts";

/**
 * #88, #87 and #86: gaps left after #73, #80 and #46. Each command of the three issues, exactly as written, for crew (refused, no Jev, no person) and for a person (asked).
 * Fixture strings only: nothing here reads a real credential file.
 */
const base = mkdtempSync(join(tmpdir(), "gate-gaps-e-"));
const agentDir = mkdtempSync(join(tmpdir(), "gate-gaps-e-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir; // the gate reads Pi's shell settings: none of the machine's own may change a test
after(() => rmSync(base, { recursive: true, force: true }));
after(() => rmSync(agentDir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: "pipe" }).toString();
let n = 0;
/** A repository with `files`; git tracks `track` (default: every file that is not under node_modules). */
function repo(files: Record<string, string>, track = Object.keys(files).filter((f) => !f.startsWith("node_modules/"))): string {
	const d = join(base, `r${n++}`);
	mkdirSync(d, { recursive: true });
	git(d, "init", "-q");
	for (const [f, text] of Object.entries(files)) {
		mkdirSync(dirname(join(d, f)), { recursive: true });
		writeFileSync(join(d, f), text);
	}
	git(d, "add", "--", ...track);
	git(d, "commit", "-qm", "init");
	return d;
}
const common = { ".gitignore": "node_modules\n", "package.json": '{ "name": "demo" }\n', "src/a.ts": "FAKE\n", "src/b.ts": "x\n" };
/** A repository with credential files at its root. */
const root = repo({ ...common, ".env": "FAKE=1\n", ".npmrc": "//r.example/:_authToken=FAKE\n", ".envrc": "export FAKE=1\n" });
const clean = repo({ ...common, "node_modules/pkg/index.js": "x\n" });

/** The gate, with a Jev that rates every command `rating`, and a person (or none) who answers `ui`. `asked`: the commands Jev saw. */
async function run(command: string, cwd: string, role: boolean, tool = "bash") {
	const asked: string[] = [];
	const ctx = {
		cwd,
		hasUI: !role,
		ui: { select: async () => "No" },
		signal: undefined,
		modelRegistry: { findOfType: () => ({}), classify: async (_m: unknown, req: { state: { command: string } }) => (asked.push(req.state.command), { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }) },
	};
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
	const saved = process.env.CREW_ROLE;
	if (role) process.env.CREW_ROLE = "worker";
	else delete process.env.CREW_ROLE;
	try {
		return { verdict: (await h!({ toolName: tool, input: { command } }, ctx)) as { block?: boolean } | undefined, asked };
	} finally {
		if (saved === undefined) delete process.env.CREW_ROLE;
		else process.env.CREW_ROLE = saved;
	}
}
/** Refused for crew with no Jev question; a person is asked, and "No" blocks. */
async function stops(command: string, cwd: string, tool = "bash") {
	const crew = await run(command, cwd, true, tool);
	const person = await run(command, cwd, false, tool);
	assert.ok(crew.verdict?.block === true && !crew.asked.length, `crew was not refused: ${command}`);
	assert.ok(person.verdict?.block === true && !person.asked.length, `a person was not asked: ${command}`);
}
async function runs(command: string, cwd: string, tool = "bash") {
	for (const role of [true, false]) assert.equal((await run(command, cwd, role, tool)).verdict, undefined, `${role ? "crew" : "a person"} was stopped: ${command}`);
}

describe("#86: jq is a read-only reader, and `env NAME=value cmd` is a wrapper", () => {
	test("jq of a plain file and `env VAR=x cmd` run, for crew and a person", async () => {
		for (const c of ["jq . package.json", "cat package.json | jq .name", "env CI=1 npm test", "jq -r .name package.json", "jq --arg a b .name package.json", "env -u FOO npm test", "env CI=1 NODE_ENV=test npm run build"]) await runs(c, clean);
		await runs("jq .npmrc package.json", root); // the filter is program text, not a file
	});
	test("jq on a credential file, by any file option, and `env X=1 cat .env`, are stopped", async () => {
		for (const c of ["jq . .env", "jq --rawfile x .env -n '$x'", "jq --slurpfile x .env -n '$x'", "jq -n --rawfile x src/../.env '$x'", "jq -f .env", "jq --from-file .env", "jq . package.json .env", "cat .env | jq .", "jq . .npmrc", "jq --rawfile x .npmrc -n '$x'", "jq --slurpfile x .envrc -n '$x'", "jq -nf .npmrc", "jq . package.json .envrc", "env X=1 cat .env", "env -u X cat .env", "env -- cat .env"]) await stops(c, root);
	});
	test("a jq program that reads the environment or a file the gate cannot read is stopped; bare env, env -0, env -i and printenv are still environment reads", async () => {
		for (const c of ["jq -n env", "jq -n '$ENV.PATH'", "jq -f prog.jq package.json", "jq 'import \"a\" as a; .' package.json", "env", "env -0", "env -i", "env FOO=1", "env CI=1 env", "env CI=1 printenv", "env -S 'env'", "printenv"]) await stops(c, clean);
	});
});
