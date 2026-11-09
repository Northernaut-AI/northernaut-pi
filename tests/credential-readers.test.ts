import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate from "../extensions/permission-gate.ts";
import { MAX_READ_CHARS, printsCredentials, printsEnvironment, readsEnvironment } from "../extensions/lib/gate-rules.ts";

/** Fixture strings only: no test here runs a token or credential command, or reads a real credential file. */
const proj = mkdtempSync(join(tmpdir(), "gate-cred-"));
after(() => rmSync(proj, { recursive: true, force: true }));

/** The real gate with a fake Jev that rates every command `rating` and records what it was asked. */
async function gateWith(command: string, env: Record<string, string>, opts: { rating?: number; ui?: "Yes" | "No" } = {}, cwd = proj) {
	const asked: string[] = [];
	const ctx = {
		cwd,
		hasUI: opts.ui !== undefined,
		ui: { select: async () => opts.ui },
		signal: undefined,
		modelRegistry: {
			findOfType: () => ({}),
			classify: async (_m: unknown, req: { state: { command: string } }) => {
				asked.push(req.state.command);
				return { stopReason: "stop", answers: { destructive: { type: "bool", probability: opts.rating ?? 0 } } };
			},
		},
	};
	let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; } } as never);
	const keys = ["CREW_ROLE", "CREW_GRANTED_COMMANDS", "CREW_ALLOWED_COMMANDS", "CREW_HOME"];
	const saved = keys.map((k) => process.env[k]);
	for (const k of keys) delete process.env[k];
	Object.assign(process.env, env);
	try {
		return { verdict: (await h!({ toolName: "bash", input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined, asked };
	} finally {
		keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
	}
}

/** #52: every command the issue and the brief list, and the other spellings of the same tools. */
const PRINTERS = [
	"gh auth token", "gh auth token --hostname github.com", "gh auth status -t", "gh auth status --show-token", "gh auth status -h github.com -t", "gh auth status -at", "gh config get oauth_token -h github.com", "glab auth status --show-token",
	"git credential fill", "git credential get", "printf 'host=github.com\\n' | git credential fill", "git credential-store get", "echo host=github.com | git credential-store get", "git credential-osxkeychain get", "git credential-manager get", "git credential-cache get",
	"/usr/lib/git-core/git-credential-libsecret get", "git-credential-store get",
	"git config --get credential.helper", "git config --get-all credential.https://github.com.username", "git config --get-regexp credential", "git config --get-regexp '^http'", "git config --get http.https://github.com/.extraheader", "git config http.extraheader", "git config --list", "git config -l", "git config list", "git config --get-urlmatch http https://github.com", "git -C . config --get credential.helper",
	"npm token list", "npm token ls", "npm token create", "npm --registry https://r.example token list", "npm config get //registry.npmjs.org/:_authToken", "npm config get _authToken", "npm get //r.example/:_auth", "npm config get //r.example/:_password",
	"pnpm config get //registry.npmjs.org/:_authToken", "yarn config get npmAuthToken", "yarn config get npmScopes.acme.npmAuthToken", "yarn config --no-redacted", "bun pm config get _authToken",
	"docker-credential-desktop get", "docker-credential-osxkeychain list", "echo https://index.docker.io/v1/ | docker-credential-pass get",
	"aws configure get aws_secret_access_key", "aws configure get aws_session_token", "aws configure get default.aws_secret_access_key", "aws configure get profile.ci.aws_session_token", "aws configure export-credentials", "aws configure export-credentials --format env", "aws ecr get-login-password | docker login --password-stdin x",
	"gcloud auth print-access-token", "gcloud auth print-identity-token", "gcloud auth application-default print-access-token", "gcloud config config-helper --format=json",
	"az account get-access-token", "az account get-access-token --resource https://x", "heroku auth:token", "vercel tokens", "vercel tokens create ci", "vc tokens list", "fly auth token", "flyctl auth token",
	"security find-generic-password -s github -w", "security find-generic-password -ws github", "security find-internet-password -g -s github.com", "security dump-keychain -d",
	"Get-StoredCredential -Target github", "(Get-StoredCredential -Target x).Password", "$p | ConvertFrom-SecureString -AsPlainText", "$c.GetNetworkCredential().Password",
];
/** Wrappers and nested shells, as for crew's person-only commands: anywhere, at any depth (#45). */
const WRAPPED = [
	"sudo gh auth token", "timeout 5 gh auth token", "env GH_HOST=x gh auth token", "nohup git credential fill", "xargs git credential fill < q", "find . -name gh -exec gh auth token \\;", "npm test && gh auth token", "true; npm token list",
	"bash -c 'gh auth token'", "sh -c \"git credential fill\"", "sh -c \"sh -c 'gh auth token'\"", "eval 'gh auth token'", "env -S'gh auth token'", "pwsh -Command Get-StoredCredential", "cmd /c gh auth token", "ssh host gh auth token",
	"echo \"$(gh auth token)\"", "echo $(gh auth token)", "echo `gh auth token`", "cat <(gh auth token)", "bash <<EOF\ngh auth token\nEOF", "g\\h auth token", "\"gh\" auth token", "$'\\x67h' auth token", "C:\\bin\\gh.exe auth token", "/usr/bin/gh auth token",
	"echo x;\u3000gh auth token", "gh auth to\rken",
];
/** Not printers: `gh auth status` without `-t`, `yarn npm whoami --json`, quoted text, other config keys and commands. */
const NOT_PRINTERS = [
	"gh auth status", "gh auth status -h github.com", "gh auth status --hostname github.com", "gh pr list", "gh config get editor", "yarn npm whoami --json", "yarn npm whoami",
	"git status", "git config user.name", "git config --get user.email", "git config core.autocrlf false", "git -c credential.helper= status", "git commit -m \"gh auth token\"", "git log --grep 'git credential fill'", "grep -rn 'gh auth token' docs", "printf '%s' 'npm token list'",
	"npm test", "npm test -- --grep token", "npm install", "npm config get registry", "pnpm config get registry", "yarn config get npmRegistryServer", "npm run test_auth", "docker login --password-stdin x", "docker ps",
	"aws s3 ls", "aws configure get region", "aws configure list", "gcloud config list", "gcloud auth list", "az account show", "heroku apps", "security find-generic-password -s github", "security find-generic-password -sgithub", "security find-generic-password -a w",
	"echo ConvertTo-SecureString",
];

describe("printsCredentials (#52)", () => {
	for (const c of [...PRINTERS, ...WRAPPED]) test(`prints a credential: ${JSON.stringify(c)}`, () => assert.equal(printsCredentials(c), true));
	for (const c of NOT_PRINTERS) test(`no printer: ${JSON.stringify(c)}`, () => assert.equal(printsCredentials(c), false));
	test("deeper than 4 levels, over MAX_READ_CHARS, or one it throws on: counts (fails closed); a long command is read in time", () => {
		let nested = "true";
		for (let i = 0; i < 6; i++) nested = `sh -c ${JSON.stringify(nested)}`;
		assert.equal(printsCredentials(nested), true);
		assert.equal(printsCredentials(`echo ${"a".repeat(MAX_READ_CHARS)}`), true);
		assert.equal(printsCredentials(undefined as unknown as string), true);
		const started = Date.now();
		assert.equal(printsCredentials("gh ".repeat(6600)), false);
		assert.ok(Date.now() - started < 2000, "a long command is read in time");
	});
	test("a printer is an environment reader and on the true-reader list (`printsEnvironment`); `gh auth status` is neither", () => {
		for (const c of ["gh auth token", "sudo git credential fill", "bash -c 'npm token list'"]) {
			assert.equal(readsEnvironment(c), true, c);
			assert.equal(printsEnvironment(c), true, c);
		}
		assert.equal(readsEnvironment("gh auth status"), false);
		assert.equal(printsEnvironment("gh auth status"), false);
	});
});

describe("the gate: a credential printer never reaches Jev (#52)", () => {
	const SAMPLE = ["gh auth token", "gh auth status --show-token", "echo host=github.com | git credential-store get", "git config --get credential.helper", "npm token list", "aws configure export-credentials", "gcloud auth print-access-token", "security find-generic-password -s x -w", "timeout 5 gh auth token", "bash -c 'git credential fill'"];
	test("crew role: refused, Jev never asked, even when Jev would rate it safe, even when granted or on the allowed list", async () => {
		for (const c of SAMPLE) {
			for (const env of [{}, { CREW_GRANTED_COMMANDS: JSON.stringify([c]) }, { CREW_ALLOWED_COMMANDS: JSON.stringify([c]) }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, { CREW_ROLE: "worker", ...env });
				assert.equal(verdict?.block, true, c);
				assert.deepEqual(asked, [], c);
			}
		}
		assert.equal((await gateWith("gh auth token", { CREW_ROLE: "worker" })).verdict?.reason, "Unchecked command (blocked: no UI to confirm): gh auth token");
	});
	test("person session: asked, never Jev; Yes runs it, No blocks it", async () => {
		for (const c of SAMPLE) {
			const yes = await gateWith(c, {}, { ui: "Yes" });
			assert.deepEqual([yes.verdict, yes.asked], [undefined, []], c);
			const no = await gateWith(c, {}, { ui: "No" });
			assert.deepEqual([no.verdict?.reason, no.asked], ["Unchecked command: not approved", []], c);
		}
	});
	test("`gh auth status` without -t and `yarn npm whoami --json` go to Jev as before", async () => {
		for (const c of ["gh auth status", "yarn npm whoami --json"]) {
			for (const env of [{}, { CREW_ROLE: "worker" }] as Record<string, string>[]) {
				const { verdict, asked } = await gateWith(c, env, { rating: 0 });
				assert.deepEqual([verdict, asked], [undefined, [c]], c);
			}
		}
	});
});
