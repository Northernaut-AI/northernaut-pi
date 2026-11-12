import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import gate, { gateMarker } from "../extensions/permission-gate.ts";
import { ALLOW_LIST, GATE_ROWS, GATE_RULES_SCHEMA, LOGIN_ACCESS, NO_GITHUB_LOGIN, NO_GIT_LOGIN, SECRET_ENV, classXBlocker, commandVerdict, parseCommandRules, unscrubbedName } from "../extensions/lib/gate-rules.ts";
import { bashTrace } from "./bash-trace.ts";

/** ADR 0008 phase 3c: class X of the allow list (runs the repo's code), behind `list: 1` and `run: 1`, and the scrubbed-environment check of a host step. */
const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-x-")));
const proj = join(root, "proj");
const crewHome = join(root, "crew-home");
const agentDir = join(root, "agent");
const outside = join(root, "outside");
/** A project with no Tier 2 file below it: a writing entry always walks its folder, so its allowed forms run here. */
const cl = join(root, "cl");
for (const d of ["app", "lib", "test", "src", "fmt/sub", "t2/auth", "at", "nopkg", "badpkg", "linkbin", "lnk", "node_modules/.bin", ".git"]) mkdirSync(join(proj, d), { recursive: true });
for (const d of [crewHome, agentDir, join(outside, "nm", ".bin"), join(cl, "src"), join(cl, "fmt/sub"), join(cl, "node_modules/.bin")]) mkdirSync(d, { recursive: true });
for (const f of ["src/a.ts", "src/b.ts", "fmt/a.rs", "fmt/sub/b.py", "node_modules/.bin/eslint", "node_modules/.bin/prettier", "node_modules/.bin/tsc", "node_modules/.bin/vitest"]) writeFileSync(join(cl, f), "x\n");
writeFileSync(join(proj, "package.json"), JSON.stringify({ scripts: { build: "tsc", lint: "eslint .", test: "node --test", add: "x", access: "x", generateLockEntry: "x", lockfile: "x", prune: "x", upgradeInteractive: "x", "dev:watch": "tsc -w", n: 1 } }));
writeFileSync(join(proj, "badpkg", "package.json"), "{");
for (const f of ["src/a.ts", "src/b.ts", "fmt/a.rs", "fmt/sub/b.py", "t2/ok.ts", "t2/auth/x.ts", "at/a.ts", "at/@resp", "lnk/a.ts", "node_modules/.bin/eslint", "node_modules/.bin/tsc", "node_modules/.bin/prettier", "node_modules/.bin/vitest", "node_modules/.bin/cowsay"]) writeFileSync(join(proj, f), "x\n");
writeFileSync(join(proj, ".git", "config"), "[core]\n");
writeFileSync(join(outside, "nm", ".bin", "tsc"), "x\n");
writeFileSync(join(outside, "o.txt"), "x\n");
// a junction on Windows (no privilege needed), a folder link elsewhere: node_modules reached through a link
symlinkSync(join(outside, "nm"), join(proj, "linkbin", "node_modules"), "junction");
const links = process.platform !== "win32";
if (links) {
	symlinkSync(join(outside, "o.txt"), join(proj, "lnk", "out.ts")); // a link below a folder a fixer is given
	symlinkSync(join(outside, "nm", ".bin", "tsc"), join(proj, "node_modules", ".bin", "jest")); // a tool file that leads out of the project
}
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => rmSync(root, { recursive: true, force: true }));

const SAFE_PATH = process.platform === "win32" ? "C:\\Windows" : "/usr/bin";
const rules = (o: Record<string, unknown> = {}) => JSON.stringify({ v: 1, list: 1, run: 1, ...o });
type Env = Record<string, string | undefined>;
/** A scrubbed host step: crew's no-git-login values, and no secret by name. */
const env = (over: Env = {}, r: string | null = rules()): Env => ({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...NO_GIT_LOGIN, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over });
/** Every command a test asserts as allowed under the default rules and environment: the differential test at the end runs each one against real bash. */
const seen = new Map<string, string>();
const verdict = (command: string, e?: Env, sandboxBash?: boolean, cwd = proj) => {
	const v = commandVerdict({ tool: "bash", input: { command }, cwd, role: "worker", env: e ?? env(), sandboxBash });
	if (e === undefined && v.verdict === "allow") seen.set(command, cwd);
	return v;
};
const outcome = (command: string, e?: Env, sandboxBash?: boolean) => {
	const v = verdict(command, e, sandboxBash);
	return v.rule === "parts" ? v.parts : [v.verdict, v.rule];
};
const unlisted = (command: string, e?: Env) => assert.notEqual(verdict(command, e).verdict, "allow", command);
const judged = (command: string, e?: Env, rule = "jev") => assert.deepEqual(outcome(command, e), ["judge", rule], command);

const PM_NOT = (cmd: string) => [`${cmd} --prefix x`, `${cmd} --prefix=x`, `${cmd} --pre x`, `${cmd} -C x`, `${cmd} -sC x`, `${cmd} --dir x`, `${cmd} --cwd=x`, `${cmd} --userconfig x`, `${cmd} --userc=x`, `${cmd} --globalconfig=x`, `${cmd} --script-shell=sh`, `${cmd} --scr sh`, `${cmd} --node-options=--require=./x.js`, `${cmd} --use-yarnrc x`, `${cmd} --config.script-shell=sh`, `${cmd} --config x`, `${cmd} @x`, ...[`-node-options=--inspect=0.0.0.0:9229`, `-node-options=--require=./x.js`, `-node-opt=x`, `-script-shell=python3`, `-scr=x`, `-userconfig=src/a.ts`, `-userconfig x`, `-globalconfig=x`, `-prefix=app`, `-prefix app`, `-pre=app`, `-dir x`, `-cwd=x`, `-use-yarnrc x`, `-config x`, `-zz`, `-nodeoptions=x`, `-q=--node-options=--require=./x.js`, `--force=--node-options=x`, `--silent=--node-options=--inspect=0.0.0.0:9229`, `-f=--script-shell=/bin/sh`, `-y=--userconfig=src/a.ts`, `--if-present=--script-shell=python3`, `--x=1`, `-q=x`].map((o) => `${cmd} ${o}`)];
/** For each class X entry: commands it allows (its id is the rule of one part) and commands that stay unlisted, each refused option among them. */
const ENTRIES: Record<string, { ok: string[]; not: string[]; cl?: true; clNot?: string[] }> = {
	"list:npm-test": { ok: ["npm test", "npm test --silent", "npm test -- --watch", "npm test -- --prefix x -C @y --node-options=z", "npm test -- -node-options=x -prefix=y", "npm test -dd", "npm test -sq", "npm test -- --x=1", "CI=1 npm test 2>&1 | tail -20", "npm test && npm run lint"], not: [...PM_NOT("npm test"), "npm --silent test", "npm t", "npm tst", "npm install", "npm ci", "npm exec tsc", "npm x tsc", "npm install-test", "npm 'test x'", "FOO=1 npm test", "npm_config_script_shell=sh npm test", "./npm test", "npm test > out"] },
	"list:npm-run": { ok: ["npm run build", "npm run", "npm run lint -- --fix .", "npm run dev:watch --if-present", "npm run build 2>&1"], not: [...PM_NOT("npm run build"), "npm run-script build", "npm run @scope/x", "npm rum build"] },
	"list:pnpm-test": { ok: ["pnpm test", "pnpm test -- -t name", "pnpm test -- --x=1"], not: [...PM_NOT("pnpm test"), "pnpm -C x test", "pnpm dlx x", "pnpm exec tsc", "pnpm install", "pnpm t"] },
	"list:pnpm-run": { ok: ["pnpm run build", "pnpm run lint --fix"], not: [...PM_NOT("pnpm run build"), "pnpm build", "pnpm --filter x run build"] },
	"list:yarn-test": { ok: ["yarn test", "yarn test --watch"], not: [...PM_NOT("yarn test"), "yarn --cwd x test"] },
	"list:yarn-run": { ok: ["yarn run build", "yarn run lint -- --fix"], not: [...PM_NOT("yarn run build")] },
	"list:yarn": {
		ok: ["yarn build", "yarn lint --fix", "yarn dev:watch", "yarn build -- --prefix x"],
		not: [...PM_NOT("yarn build"), "yarn", "yarn nope", "yarn access", "yarn generateLockEntry", "yarn lockfile", "yarn prune", "yarn upgradeInteractive", "yarn add", "yarn add left-pad", "yarn exec tsc", "yarn dlx x", "yarn node x.js", "yarn install", "yarn n", "yarn toString", "yarn constructor", "yarn __proto__", "yarn bui*", "yarn --silent build", "yarn tsc", "cd ./nopkg && yarn build", "cd ./badpkg && yarn build", "cd ./app && yarn build"],
	},
	"list:npx": {
		ok: ["npx --no-install tsc --noEmit", "npx --no-install eslint src", "npx --no-install prettier --check src", "npx --no-install vitest run", "npx --no-install eslint --fix src"],
		cl: true,
		not: ["npx tsc", "npx -y tsc", "npx --no-install", "npx --no-install cowsay hi", "npx --no-install mocha", "npx --no-install -p tsc tsc", "npx --no-install -c 'tsc'", "npx --no tsc", "npx --no-install=true tsc", "npx tsc --no-install", "npx --no-install ts?", "npx --no-install ./tsc", "npx --no-install typescript", "cd ./app && npx --no-install tsc", "cd ./linkbin && npx --no-install tsc", "npx --no-install eslint --rulesdir x", "npx --no-install eslint --resolve-plugins-relative-to=x", "npx --no-install tsc @resp", "npx --no-install eslint --fix .", "npx --no-install eslint --fix t2", "npx --no-install eslint src", "npx --no-install prettier --write=true t2"], clNot: ["npx --no-install eslint --rulesdir x", "npx --no-install eslint --inspect-config", "npx --no-install tsc @resp", "npx --no-install prettier @x"],
	},
	"list:make": { ok: ["make", "make build test", "make -j4 build", "make -k -j 4 lib/x.o", "make -n build"], not: ["make -f x", "make -fx", "make -kf x", "make --file=x", "make --file x", "make --f=x", "make --makefile=x", "make -C app", "make --directory=app", "make --dir app", "make --eval=x", "make --ev x", "make -E x", "make -I x", "make --include-dir=x", "make V=1", "make build CC=./x", "make SHELL=./x", "make @x", "make b*", "make 'a b'", "make ../x", "gmake", "make -- V=1"] },
	"list:pytest": { ok: ["pytest", "pytest -q test", "pytest -x -k 'not slow' test/test_a.py::test_b", "pytest --tb=short -vv", "pytest --rootdir=. -c pytest.ini"], not: ["pytest -o addopts=-pfoo", "pytest -oaddopts=x", "pytest -xo x=y", "pytest --override-ini=addopts=-px", "pytest --override-ini x=y", "pytest --over=x", "pytest --basetemp=x", "pytest --basetemp x", "pytest --basetemp=.", "pytest --pastebin=all", "pytest -p x", "pytest -px", "pytest -xp x", "pytest -p no:cacheprovider", "pytest @args", "py.test"] },
	"list:python-pytest": { ok: ["python -m pytest", "python -m pytest -x test"], not: ["python -m pytest -p x", "python -m pytest -o x=y", "python -m pytest --basetemp=x", "python -m pytest --pastebin=all", "python -m pytest @args", "python -m http.server", "python -m pip install x", "python -c 'import pytest'", "python -mpytest", "python -m unittest", "python -X dev -m pytest", "python x.py"] },
	"list:python3-pytest": { ok: ["python3 -m pytest", "python3 -m pytest -q"], not: ["python3 -m pytest -p x", "python3 -m pytest -o x=y", "python3 -m pytest --basetemp=x", "python3 -m pytest --pastebin=all", "python3 -m venv x", "python3.12 -m pytest", "python3 -I -m pytest"] },
	"list:go-test": { ok: ["go test ./...", "go test -run TestX -count=1 -v ./lib", "go test -race -coverprofile=c.out ./..."], not: ["go test -exec x ./...", "go test -exec=x", "go test --exec x", "go test -toolexec x", "go test --toolexec=x", "go test -C app", "go test -fix ./...", "go test @x", "go -C app test", "go run .", "go generate ./...", "go install x@latest", "go get x", "go tool x", "go env"] },
	"list:go-vet": { ok: ["go vet ./..."], not: ["go vet -vettool=x -exec y", "go vet -toolexec x ./...", "go vet -C app", "go vet -fix ./...", "go vet --fix ./...", "go vet -fix=true ./...", "go vet ./... -fix", "go vet -fix=false ./...", "go fix ./..."] },
	"list:go-build": { ok: ["go build ./...", "go build -o lib/x ./src"], not: ["go build -toolexec x", "go build -exec x", "go build -C app", "go build -fix ./..."] },
	"list:cargo-test": { ok: ["cargo test", "cargo test --release -- --nocapture"], not: ["cargo test --manifest-path app/Cargo.toml", "cargo test --manifest-path=x", "cargo test --manifest x", "cargo --manifest-path x test", "cargo check --manifest-path x", "cargo clippy --manifest-path=x", "cargo build --manifest-path x", "cargo test -- --manifest-path x", "cargo test --config x", "cargo test --config=x", "cargo test --conf x", "cargo test -Z unstable-options", "cargo test -Zx", "cargo test -C x", "cargo test @x", "cargo --config x test", "cargo +nightly test", "cargo run", "cargo install x", "cargo fetch", "cargo publish", "cargo t"] },
	"list:cargo-check": { ok: ["cargo check", "cargo check --all-targets"], not: ["cargo check --config x", "cargo check -Z x"] },
	"list:cargo-clippy": { ok: ["cargo clippy", "cargo clippy -- -D warnings"], not: ["cargo clippy --fix", "cargo clippy --fix=true", "cargo clippy --fix --allow-dirty", "cargo clippy --config x", "cargo clippy -Zx"] },
	"list:cargo-build": { ok: ["cargo build", "cargo build --release"], not: ["cargo build --config x", "cargo build -Z x"] },
	"list:cargo-fmt": { ok: ["cargo fmt --check", "cargo fmt -- --check", "cd ./fmt && cargo fmt", "cd ./fmt && cargo fmt --all"], cl: true, clNot: ["cargo fmt --config x", "cargo fmt -Z x", "cargo fmt --manifest-path Cargo.toml", "cargo fmt --manifest x", "cargo fmt @x", "cargo fmt -- @x"], not: ["cargo fmt -- src/a.ts", "cargo fmt --manifest-path Cargo.toml", "cargo fmt --manifest-path=Cargo.toml --check", "cargo fmt --manifest x", "cargo fmt --check", "cargo fmt", "cargo fmt --all", "cargo fmt --config x", "cargo fmt -Z x", "cd ./t2 && cargo fmt"] },
	"list:rustfmt": { ok: ["rustfmt fmt/a.rs", "rustfmt --check fmt/a.rs", "rustfmt --edition 2021 fmt/a.rs", "rustfmt --check fmt"], cl: true, clNot: ["rustfmt @x", "rustfmt fmt/a.rs @x"], not: ["rustfmt --check fmt/a.rs", "rustfmt fmt/a.rs", "rustfmt", "rustfmt @x", "rustfmt fmt/a.rs @x", "cd ./t2 && rustfmt"] },
	"list:tsc": { ok: ["tsc --noEmit", "tsc -p . --noEmit", "tsc --noEmit -p tsconfig.json", "tsc --noEmit 2>&1 | head -20", "tsc --noEmit src/*.ts", "tsc --noEmit at/*", "tsc --noEmit --strict"], not: ["tsc", "tsc src/a.ts", "tsc -p .", "tsc -b", "tsc --build", "tsc -b --noEmit", "tsc --build --noEmit", "tsc --noEmit --build", "tsc --noEmit false", "tsc --noEmit=false", "tsc --noemit", "tsc --noEmit --incremental", "tsc --noEmit --composite", "tsc --noEmit --tsBuildInfoFile x", "tsc --noEmit --outDir out", "tsc --noEmit --OutDir out", "tsc --noEmit --outFile x", "tsc --noEmit --declarationDir x", "tsc --noEmit --declaration", "tsc --noEmit --init", "tsc --noEmit --generateTrace x", "tsc --noEmit -p cfg/ci.json", "tsc --noEmit -p src", "tsc --noEmit --project=x", "tsc --noEmit -p", "tsc @resp", "tsc --noEmit @resp", "cd ./at && tsc *", "cd ./at && tsc ?resp", "tsc -w", "./node_modules/.bin/tsc", "node_modules/.bin/tsc", "tsc.cmd"] },
	"list:flutter-test": { ok: ["flutter test", "cd ./app && flutter test", "flutter test --coverage test/a_test.dart", "flutter test 2>&1"], not: ["flutter test @x", "flutter run", "flutter build apk", "flutter pub get", "flutter pub run x", "flutter drive", "flutter -d x test", "flutter"] },
	"list:flutter-analyze": { ok: ["flutter analyze", "flutter analyze lib"], not: ["flutter analyze @x", "flutter format lib"] },
	"list:dart-test": { ok: ["dart test", "dart test test/a_test.dart -r expanded"], not: ["dart test @x", "dart run", "dart run x", "dart pub get", "dart compile exe x", "dart x.dart", "dart format lib", "dart format lib test 2>&1 | tail -3", "dart fix --apply"] },
	"list:dart-analyze": { ok: ["dart analyze", "dart analyze --fatal-infos lib"], not: ["dart analyze @x"] },
	"list:eslint": { ok: ["eslint .", "eslint src --ext .ts", "eslint --fix src", "eslint -c eslint.config.js src", "eslint 'src/**/*.ts'", "eslint --max-warnings=0 src 2>&1 | tail -5"], cl: true, clNot: ["eslint --rulesdir x src", "eslint --rulesdir=x src", "eslint --rules x src", "eslint --resolve-plugins-relative-to x src", "eslint --res x", "eslint --inspect-config", "eslint --inspect-config src", "eslint --inspect x", "eslint @x"], not: ["eslint src", "eslint .", "eslint --fix -c eslint.config.js", "eslint --fix=true t2", "eslint --inspect-config", "eslint --inspect x", "eslint --rulesdir x .", "eslint --rulesdir=x .", "eslint --rules x", "eslint --resolve-plugins-relative-to x .", "eslint --resolve-plugins-relative-to=x", "eslint --res x", "eslint @x", "eslint --fix .", "eslint --fix", "eslint --fix t2", "eslint --fix src t2", "eslint --fix 'src/**/*.ts'"] },
	"list:prettier": { ok: ["prettier --check .", "prettier -c src", "prettier --write src", "prettier -w src/a.ts", "prettier --write src fmt"], cl: true, clNot: ["prettier @x src", "prettier --check @x"], not: ["prettier --check src", "prettier --write=true t2", "prettier --write=1 t2", "prettier --write=true src", "prettier --write .", "prettier --write", "prettier -w t2", "prettier -wc t2", "prettier -cw t2", "prettier --write src t2", "prettier @x", "prettier --check @x"] },
	"list:mypy": { ok: ["mypy src", "mypy --strict .", "mypy --config-file=mypy.ini src"], not: ["mypy --install-types", "mypy --install-types --non-interactive src", "mypy --install-t src", "mypy @args", "mypy src @args"] },
	"list:ruff": { ok: ["ruff check .", "ruff check --fix fmt", "ruff format fmt", "ruff format --check", "ruff format --diff .", "ruff check --select E501 src", "ruff --version", "cd ./fmt && ruff format", "cd ./fmt && ruff check --fix"], cl: true, clNot: ["ruff @x", "ruff check @x"], not: ["ruff check src", "ruff --version", "ruff check --add-noqa t2", "ruff check --add-noqa src", "ruff check --fix --config ruff.toml", "ruff format --config=ruff.toml", "ruff check --fix --exclude src", "ruff check --fix t2/ok.ts --config ruff.toml", "ruff format", "ruff format .", "ruff check --fix", "ruff check --fix .", "ruff check --fix-only .", "ruff check --fix t2", "ruff format t2", "ruff @x", "ruff check @x"] },
};
const X = ALLOW_LIST.filter((e) => e.class === "X");
const firstOk = X.map((e) => ENTRIES[e.id].ok[0]);

describe("every class X entry: allowed with `list: 1` and `run: 1` on a scrubbed host step, and only without its refused options", () => {
	test("the entries are the ADR's v1 X row, each with cases here and a row an owner may turn off", () => {
		assert.deepEqual(X.map((e) => e.id), [
			"list:npm-test", "list:npm-run", "list:pnpm-test", "list:pnpm-run", "list:yarn-test", "list:yarn-run", "list:yarn", "list:npx", "list:make", "list:pytest", "list:python-pytest", "list:python3-pytest", "list:go-test", "list:go-vet", "list:go-build",
			"list:cargo-test", "list:cargo-check", "list:cargo-clippy", "list:cargo-build", "list:cargo-fmt", "list:rustfmt", "list:tsc", "list:flutter-test", "list:flutter-analyze", "list:dart-test", "list:dart-analyze", "list:eslint", "list:prettier", "list:mypy", "list:ruff",
		]);
		assert.deepEqual(Object.keys(ENTRIES), X.map((e) => e.id));
		for (const e of X) {
			const row = GATE_ROWS.find((r) => r.id === e.id);
			assert.deepEqual([row?.kind, row?.locked, /^[A-Za-z0-9._:-]{1,64}$/.test(e.id), !!row?.reason.includes("run: 1")], ["list", false, true, true], e.id);
		}
		assert.ok(!ALLOW_LIST.some((e) => /dart.format|black|shfmt/.test(e.id)), "dart format is not class X (its pin fails, it stays out)");
	});
	for (const [id, { ok, not }] of Object.entries(ENTRIES)) {
		test(id, () => {
			for (const command of ok) {
				const v = verdict(command, undefined, undefined, ENTRIES[id].cl ? cl : proj);
				assert.deepEqual([v.verdict, v.rule, v.parts?.includes(id)], ["allow", "parts", true], `${command}: ${JSON.stringify(v)}`);
			}
			for (const command of not) unlisted(command);
			// a writer is unlisted at the root whatever its words: its refused options are tested in the clean project, where the same words without them are listed
			for (const command of ENTRIES[id].clNot ?? []) assert.notEqual(verdict(command, undefined, undefined, cl).verdict, "allow", command);
		});
	}
	test("the rule of each part, in order", () => {
		assert.deepEqual(outcome("cd ./app && flutter test"), ["cd", "list:flutter-test"]);
		assert.deepEqual(outcome("npm run lint && npm test 2>&1 | tail -3"), ["list:npm-run", "list:npm-test", "readonly"]);
		assert.deepEqual(outcome("uname -s; tsc --noEmit"), ["list:uname", "list:tsc"]);
		judged("npm test; node x.js");
		unlisted("npm test | sh");
		judged("npm test && npm install");
	});
	test("a glob that may expand to an `@file` response file: unlisted", () => {
		// project roots with no Tier 2 file, so step 6 does not refuse the `*` first
		const [plain, planted] = ["glob-plain", "glob-at"].map((d) => join(root, d));
		for (const d of [plain, planted]) {
			mkdirSync(d);
			writeFileSync(join(d, "a.ts"), "x\n");
		}
		writeFileSync(join(planted, "@resp"), "--outDir /tmp\n");
		const at = (cwd: string, command: string) => commandVerdict({ tool: "bash", input: { command }, cwd, role: "worker", env: env() });
		for (const command of ["tsc --noEmit *", "tsc --noEmit ?resp", "eslint [@a]*", "tsc --noEmit *.ts"]) {
			assert.deepEqual(at(plain, command).parts?.length, 1, command);
			assert.deepEqual([at(planted, command).verdict, at(planted, command).rule], ["judge", "jev"], command);
		}
		assert.deepEqual(at(planted, "tsc --noEmit a.ts").parts, ["list:tsc"]);
		assert.deepEqual(at(planted, "tsc --noEmit '*'").parts, ["list:tsc"], "a quoted glob is not expanded by bash");
	});
	test("a refused option after `--` is plain only for npm, pnpm and yarn", () => {
		for (const command of ["npm test -- --prefix x", "pnpm run build -- -C x @y", "yarn build -- --cwd x"]) assert.equal(verdict(command).rule, "parts", command);
		for (const command of ["cargo test -- --config x", "go test ./... -- -exec x", "pytest -- -p x", "make -- -f x", "eslint -- --rulesdir x", "tsc --noEmit -- @resp"]) unlisted(command);
	});
});

describe("when class X applies (decision 4.5): never without `list: 1` and `run: 1`", () => {
	test("run: 0, no run, list: 0 or no rules: every class X command is judged as before; classes R and T do not need run", () => {
		for (const r of [rules({ run: 0 }), JSON.stringify({ v: 1, list: 1 }), rules({ list: 0 }), JSON.stringify({ v: 1, run: 1 }), null]) {
			for (const command of [...firstOk, "cd ./app && flutter test", "uname -s; npm test"]) judged(command, env({}, r));
		}
		assert.deepEqual(outcome("uname -s", env({}, rules({ run: 0 }))), ["list:uname"]);
		assert.deepEqual([classXBlocker({ list: 1, run: 0 } as never, env()), classXBlocker({ list: 0, run: 1 } as never, env()), classXBlocker({ list: 1 } as never, env()), classXBlocker({ list: 1, run: 1 } as never, env())], ["run", "run", "run", undefined]);
	});
	test("a person's session and powershell never read the list", () => {
		for (const command of firstOk) {
			assert.notEqual(commandVerdict({ tool: "bash", input: { command }, cwd: proj, env: env() }).rule, "parts", command);
			assert.notEqual(commandVerdict({ tool: "powershell", input: { command }, cwd: proj, role: "worker", env: env() }).verdict, "allow", command);
		}
	});
	test("a bad PATH or CDPATH turns per-part allowing off for class X too", () => {
		for (const over of [{ PATH: "" }, { PATH: `${SAFE_PATH}${process.platform === "win32" ? ";" : ":"}bin` }, { CDPATH: "/x" }, { BASH_ENV: "/x" }]) judged("npm test", env(over));
	});
	test("host step: the environment must be scrubbed, else every X part is unlisted and the judge's rule is env-not-scrubbed", () => {
		for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY", "DB_PASSWORD", "PGPASSWD", "GOOGLE_APPLICATION_CREDENTIALS", "OPENAI_API_KEY", "STRIPE_APIKEY", "SSH_PRIVATE_KEY", "my_token", "CREW_PANEL_TOKEN", "CREW_JEV_TOKEN_2"]) {
			assert.equal(unscrubbedName(env({ [name]: "x" })), name);
			for (const command of [...firstOk, "cd ./app && flutter test", "uname -s; npm test", "npm test 2>&1 | tail -3"]) judged(command, env({ [name]: "x" }), "env-not-scrubbed");
			judged("npm test", env({ [name]: "" }), "env-not-scrubbed");
		}
		for (const [name, value] of Object.entries(NO_GIT_LOGIN)) {
			for (const v of [undefined, "", "1", `${value} `, value.toUpperCase() === value ? "x" : value.toUpperCase()]) {
				assert.equal(unscrubbedName(env({ [name]: v })), name, `${name}=${v}`);
				judged("npm test", env({ [name]: v }), "env-not-scrubbed");
			}
		}
		for (const name of ["SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "VSCODE_GIT_ASKPASS_MAIN", "VSCODE_GIT_IPC_HANDLE", "VSCODE_IPC_HOOK_CLI", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_12", "GCM_FOO", "gcm_credential_store", "git_askpass"]) {
			assert.equal(unscrubbedName(env({ [name]: "x" })), name);
			for (const command of [...firstOk, "uname -s; npm test"]) judged(command, env({ [name]: "x" }), "env-not-scrubbed");
			judged("npm test", env({ [name]: "" }), "env-not-scrubbed");
		}
		judged("npm test", { CREW_HOME: crewHome, PATH: SAFE_PATH, CREW_COMMAND_RULES: rules() }, "env-not-scrubbed");
		assert.equal(unscrubbedName(env()), undefined);
		// what crew sets for the step itself, and names the pattern does not match
		for (const over of [{ CREW_JEV_TOKEN: "x" }, { CREW_JEV_CHANNEL: "x", CREW_GATE_LOG: join(crewHome, "g.log"), CREW_ROLE: "worker" }, { HOME: "/home/u", TOKENS: undefined }, { KEY: "x", AUTH: "y", PASS: "z" }]) assert.deepEqual(outcome("npm test", env(over)), ["list:npm-test"], JSON.stringify(over));
	});
	test("an unscrubbed environment unlists class X only: R and T parts, read-only parts and owner rows keep their rule, and nothing is refused that was not", () => {
		const dirty = env({ GITHUB_TOKEN: "x" });
		assert.deepEqual(outcome("uname -s; sed -n 1p src/a.ts", dirty), ["list:uname", "list:sed"]);
		assert.deepEqual(outcome("ls", dirty), ["allow", "readonly"]);
		judged("node x.js", dirty);
		judged("npm install", dirty);
		judged("node x.js; npm test", dirty, "jev");
		judged("npm test --prefix x", dirty, "env-not-scrubbed");
		assert.deepEqual(outcome("npm test", env({ GITHUB_TOKEN: "x" }, rules({ rows: [{ id: "t", do: "allow", cmd: "npm test" }] }))), ["allow", "row:t"]);
		assert.deepEqual(outcome("npm test | tail -3", env({ GITHUB_TOKEN: "x" }, rules({ rows: [{ id: "t", do: "allow", cmd: "npm test" }] }))), ["row:t", "readonly"]);
		judged("npm test", env({ GITHUB_TOKEN: "x" }, rules({ off: ["list:npm-test"] })), "jev");
		judged("npm test", env({ GITHUB_TOKEN: "x" }, rules({ run: 0 })), "jev");
		// the gate's own process is not the step: only the environment passed in is read
		process.env.GATE_X_TEST_TOKEN = "x";
		try {
			assert.deepEqual(outcome("npm test"), ["list:npm-test"]);
		} finally {
			delete process.env.GATE_X_TEST_TOKEN;
		}
	});
	test("with CREW_SANDBOX: class X needs the caller's sandbox-bash fact, and the host environment check does not run", () => {
		const boxed = { CREW_HOME: crewHome, PATH: SAFE_PATH, CREW_COMMAND_RULES: rules(), CREW_SANDBOX: "box", GITHUB_TOKEN: "x" };
		assert.deepEqual(outcome("npm test", boxed, true), ["list:npm-test"]);
		assert.deepEqual(outcome("cd ./app && flutter test", boxed, true), ["cd", "list:flutter-test"]);
		for (const fact of [false, undefined]) assert.deepEqual(outcome("npm test", boxed, fact), ["judge", "jev"]);
		assert.deepEqual(outcome("uname -s", boxed, false), ["list:uname"]);
		assert.deepEqual(outcome("npm test", { ...boxed, CREW_COMMAND_RULES: rules({ run: 0 }) }, true), ["judge", "jev"]);
		assert.deepEqual([classXBlocker({ list: 1, run: 1 } as never, boxed), classXBlocker({ list: 1, run: 1 } as never, boxed, true)], ["bash-not-sandbox", undefined]);
		// the sandbox fact is no pass on a host step
		assert.deepEqual(outcome("npm test", env({ GITHUB_TOKEN: "x" }), true), ["judge", "env-not-scrubbed"]);
	});
	test("the environment crew builds for a scrubbed host step (stepEnv: no secrets, no login access, noGitHubLogin, NO_GIT_LOGIN) lets class X apply; a changed or foreign login-access value does not", () => {
		// what crew's `stepEnv` returns for a step that drops tokens: the base minus secrets and `isLoginAccess` names, `GH_CONFIG_DIR` and crew's `GIT_SSH_COMMAND`, `NO_GIT_LOGIN`, then crew's own CREW_* names
		const crew: Env = { PATH: SAFE_PATH, HOME: "/home/u", GH_CONFIG_DIR: join(root, "empty-gh"), ...NO_GITHUB_LOGIN, ...NO_GIT_LOGIN, CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_JEV_CHANNEL: "c", CREW_JEV_TOKEN: "t", npm_config_script_shell: "/bin/sh", CREW_COMMAND_RULES: rules() };
		assert.equal(unscrubbedName(crew), undefined);
		assert.deepEqual(outcome("npm test", crew), ["list:npm-test"]);
		assert.deepEqual(gateMarker(crew as NodeJS.ProcessEnv).listClasses, ["R", "T", "X"]);
		for (const over of [{ GIT_SSH_COMMAND: "ssh -i /home/u/.ssh/id" }, { GIT_SSH_COMMAND: `${NO_GITHUB_LOGIN.GIT_SSH_COMMAND} ` }, { git_ssh_command: NO_GITHUB_LOGIN.GIT_SSH_COMMAND }, { SSH_AUTH_SOCK: "/tmp/agent" }, { GIT_ASKPASS: "x" }]) {
			assert.notEqual(unscrubbedName({ ...crew, ...over }), undefined, JSON.stringify(over));
			judged("npm test", { ...crew, ...over }, "env-not-scrubbed");
		}
	});
	test("the copies of crew's SECRET_ENV (src/run.ts), NO_GIT_LOGIN (src/engine.ts) and LOGIN_ACCESS (src/engines/secrets.ts) are exported, verbatim", () => {
		assert.deepEqual([SECRET_ENV.source, SECRET_ENV.flags], ["TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_KEY", "i"]);
		assert.deepEqual([LOGIN_ACCESS.source, LOGIN_ACCESS.flags], ["^(SSH_AUTH_SOCK|GIT_SSH_COMMAND|VSCODE_GIT_IPC_HANDLE|VSCODE_IPC_HOOK_CLI|GIT_CONFIG_(COUNT|KEY_\\d+|VALUE_\\d+|PARAMETERS))$|ASKPASS|^GCM_", "i"]);
		assert.deepEqual(NO_GITHUB_LOGIN, { GIT_SSH_COMMAND: "ssh -F none -o IdentitiesOnly=yes -o IdentityFile=none -o IdentityAgent=none -o BatchMode=yes" });
		assert.deepEqual(NO_GIT_LOGIN, { GIT_CONFIG_PARAMETERS: "'credential.helper=' 'core.askPass=' 'http.extraHeader='", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });
	});
});

describe("the earlier steps still win over a class X part", () => {
	test("outside paths, Tier 2 words, block and ask rows, dangerous and outbound commands", () => {
		for (const [command, rule] of [["eslint -c /etc/x .", "outside"], ["eslint --config=../x .", "outside"], ["pytest --rootdir=/tmp", "outside"], ["prettier --write package.json", "tier2"], ["tsc --outDir ../out", "outside"], ["npm publish", "outbound"], ["npm test; rm -rf lib", "danger:rm-rf"]] as const) {
			assert.deepEqual([verdict(command).verdict, verdict(command).rule], ["refuse", rule], command);
		}
		const rows = (list: unknown[]) => env({}, rules({ rows: list }));
		assert.deepEqual(outcome("npm test", rows([{ id: "b", do: "block", cmd: "npm test" }])), ["refuse", "row:b"]);
		assert.deepEqual(outcome("npm run lint", rows([{ id: "b", do: "block", cmd: "eslint*" }])), ["refuse", "row:b"], "the script text is matched");
		assert.deepEqual(outcome("npm test", rows([{ id: "a", do: "ask", cmd: "npm test" }])), ["refuse", "row:a"]);
	});
	test("make is unlisted while a block or ask row exists (a Makefile is code the rows cannot read)", () => {
		for (const d of ["block", "ask"]) for (const command of ["make", "make build", "npm test && make build"]) judged(command, env({}, rules({ rows: [{ id: "r", do: d, cmd: "terraform apply*" }] })));
		assert.deepEqual(outcome("make build", env({}, rules({ rows: [{ id: "r", do: "allow", cmd: "terraform plan" }] }))), ["list:make"]);
		assert.deepEqual(outcome("npm test", env({}, rules({ rows: [{ id: "r", do: "block", cmd: "terraform apply*" }] }))), ["list:npm-test"]);
	});
	test("a file word that is a link out of the project, or a fixer's folder with a link below it: unlisted", { skip: !links && "no file symlinks" }, () => {
		for (const command of ["eslint lnk/out.ts", "pytest lnk/out.ts", "eslint -c lnk/out.ts src", "mypy --config-file=lnk/out.ts src", "eslint --fix lnk", "prettier --write lnk", "npx --no-install jest"]) unlisted(command);
		assert.deepEqual(outcome("tsc --noEmit lnk"), ["list:tsc"], "a form that is no writer walks nothing");
	});
});

describe("a writing entry always walks its folder and every file or folder word, whatever its options", () => {
	test("the project root holds Tier 2 files: no form of a writer is listed there, the review's spellings of a write flag included", () => {
		const writers = ["eslint", "prettier", "ruff check", "ruff format", "ruff", "cargo fmt", "rustfmt", "npx --no-install eslint", "npx --no-install prettier"];
		for (const w of writers) for (const tail of ["", " src", " t2", " --check", " --check src", " --diff t2", " src/a.ts"]) judged(`${w}${tail}`);
		for (const command of ["prettier --write=true t2", "prettier --write=1 t2", "eslint --fix=true t2", "ruff check --add-noqa t2", "npx --no-install prettier --write=true t2", "eslint --fix -c eslint.config.js", "ruff check --fix --config ruff.toml", "ruff format --config=ruff.toml", "ruff check --fix --exclude src", "eslint --fix --cache-location src", "cargo fmt -- src/a.ts", "cd ./t2 && eslint", "cd ./t2 && cargo fmt --check", "cd ./t2 && ruff --version"]) judged(command);
	});
	test("a clean folder: the same forms are listed, also after a cd; a Tier 2 file below a folder word still makes the part unlisted", () => {
		for (const command of ["eslint src", "prettier --check src", "ruff format --check", "ruff --version", "cargo fmt --check", "rustfmt --check fmt/a.rs", "cd ./src && eslint", "cd ./fmt && cargo fmt", "eslint --fix=true src", "prettier --write=true src", "ruff check --add-noqa src", "npx --no-install eslint --fix=true src"]) assert.equal(verdict(command, undefined, undefined, cl).rule, "parts", command);
		for (const command of ["eslint ../proj/t2", "prettier --write ../proj", "cd ../proj && eslint"]) assert.notEqual(verdict(command, undefined, undefined, cl).verdict, "allow", command);
	});
	test("cargo writers and rustfmt walk the whole project, not only the part's folder (the crate root can be above it)", () => {
		const rootT2 = join(root, "crate");
		for (const d of ["docs", "src/auth"]) mkdirSync(join(rootT2, d), { recursive: true });
		for (const f of ["Cargo.toml", "src/main.rs", "src/auth/mod.rs", "docs/a.md"]) writeFileSync(join(rootT2, f), "x\n");
		const at = (command: string) => commandVerdict({ tool: "bash", input: { command }, cwd: rootT2, role: "worker", env: env(), sandboxBash: undefined });
		for (const command of ["cd ./docs && cargo fmt", "cd ./docs && cargo fmt --all", "cd ./docs && cargo clippy --fix --allow-dirty", "cd ./docs && cargo build --fix", "cd ./docs && rustfmt", "cd ./docs && rustfmt a.rs", "cd ./docs && cargo fmt --check"]) assert.deepEqual([at(command).verdict, at(command).rule], ["judge", "jev"], command);
		for (const command of ["cd ./docs && cargo clippy", "cd ./docs && cargo test", "cd ./docs && tsc --noEmit"]) assert.equal(at(command).rule, "parts", command);
	});
	test("crew's own Tier 2 globs count, and a script's words start no walk", () => {
		const extra = env({ CREW_TIER2_GLOBS: JSON.stringify(["fmt/sub/**"]) });
		const inCl = (command: string) => verdict(command, extra, undefined, cl);
		assert.equal(inCl("cd ./src && ruff format").rule, "parts");
		for (const command of ["ruff format fmt", "eslint --fix fmt", "cd ./fmt && ruff format"]) assert.deepEqual([inCl(command).verdict, inCl(command).rule], ["judge", "jev"], command);
		assert.deepEqual(outcome("npm run lint -- --fix", extra), ["list:npm-run"]);
		assert.deepEqual(outcome("make -w build"), ["list:make"]);
	});
});

describe("off, runs-code, the rows, the schema and the marker", () => {
	test("a class X id in `off` removes the entry", () => {
		const off = (ids: string[]) => env({}, rules({ off: ids }));
		judged("npm test", off(["list:npm-test"]));
		judged("uname -s; npm test", off(["list:npm-test"]));
		assert.deepEqual(outcome("npm run build", off(["list:npm-test"])), ["list:npm-run"]);
		judged("yarn test", off(["list:yarn-test"]));
		judged("yarn run build", off(["list:yarn-run"]));
		assert.deepEqual(outcome("yarn build", off(["list:yarn-run", "list:yarn-test"])), ["list:yarn"]);
		for (const [i, e] of X.entries()) judged(firstOk[i], off([e.id]));
		const read = parseCommandRules(rules({ off: [...X.map((e) => e.id), "env-not-scrubbed", "list:dart-format", "list:jest"] }), { CREW_HOME: crewHome });
		assert.ok(read.status === "ok");
		assert.deepEqual([read.rules.off, read.offIgnored], [X.map((e) => e.id), ["env-not-scrubbed", "list:dart-format", "list:jest"]]);
	});
	test("env-not-scrubbed is a locked row; the schema is 5", () => {
		assert.deepEqual(GATE_ROWS.filter((r) => r.id === "env-not-scrubbed").map((r) => [r.kind, r.locked]), [["environment", true]]);
		assert.equal(GATE_RULES_SCHEMA, 5);
	});
	test("runs-code stays shadow only: with run 1 no part is counted, with run 0 a class X part is counted as before", () => {
		const shadow = (command: string, o: Record<string, unknown>, over: Env = {}) => verdict(command, env(over, rules(o))).shadow?.runsCode;
		for (const mode of ["shadow", 1]) {
			assert.equal(shadow("npm test; node x.js", { runsCode: mode }), false, "run 1: not a step with no run");
			assert.equal(shadow("npm test", { runsCode: mode }, { GITHUB_TOKEN: "x" }), false);
			assert.equal(shadow("npm test", { runsCode: mode, run: 0 }), true);
			assert.equal(shadow("flutter test", { runsCode: mode, run: 0 }), true);
			assert.equal(shadow("uname -s; whoami", { runsCode: mode, run: 0, off: ["list:uname"] }), false);
			assert.deepEqual(outcome("npm test", env({}, rules({ runsCode: mode, run: 0 }))), ["judge", "jev"], "never acted on");
			assert.deepEqual(outcome("npm test", env({}, rules({ runsCode: mode }))), ["list:npm-test"]);
		}
	});
	test("the marker's listClasses names X only when class X applies at session start", () => {
		const m = (over: Env, r: string | null = rules(), sandboxBash?: boolean) => gateMarker({ CREW_HOME: crewHome, PATH: SAFE_PATH, ...NO_GIT_LOGIN, ...(r === null ? {} : { CREW_COMMAND_RULES: r }), ...over } as NodeJS.ProcessEnv, sandboxBash);
		assert.deepEqual([m({}).schema, m({}).run, m({}).listLive, m({}).listClasses], [5, 1, true, ["R", "T", "X"]]);
		assert.deepEqual(m({}, rules({ run: 0 })).listClasses, ["R", "T"]);
		assert.deepEqual(m({}, JSON.stringify({ v: 1, list: 1 })).listClasses, ["R", "T"]);
		assert.deepEqual(m({ GITHUB_TOKEN: "x" }).listClasses, ["R", "T"]);
		assert.deepEqual(m({ GIT_TERMINAL_PROMPT: undefined }).listClasses, ["R", "T"]);
		assert.deepEqual(m({ GCM_INTERACTIVE: "auto" }).listClasses, ["R", "T"]);
		assert.deepEqual(m({ CREW_JEV_TOKEN: "x" }).listClasses, ["R", "T", "X"]);
		assert.deepEqual(m({ CREW_SANDBOX: "box", GITHUB_TOKEN: "x" }).listClasses, ["R", "T"], "a sandboxed step with no sandbox-bash fact");
		assert.deepEqual(m({ CREW_SANDBOX: "box", GITHUB_TOKEN: "x" }, rules(), true).listClasses, ["R", "T", "X"]);
		assert.deepEqual(m({}, rules(), true).listClasses, ["R", "T", "X"]);
		assert.deepEqual(m({ GITHUB_TOKEN: "x" }, rules(), true).listClasses, ["R", "T"], "the fact is no pass on a host step");
		for (const dead of [m({ PATH: "" }), m({ CDPATH: "/x" }), m({}, rules({ list: 0 })), m({}, null), m({}, "{")]) assert.deepEqual([dead.listLive, dead.listClasses], [false, []]);
	});
});

describe("the replayed cases (success bar 1, the X half), through the gate with a Jev that fails the test when called for an allowed command", () => {
	async function run(command: string, e: Env = {}, tools?: { name: string; sourceInfo: { path: string } }[]) {
		let jev = 0;
		const ctx = {
			cwd: proj, hasUI: false, ui: { select: async () => "No" }, signal: undefined,
			modelRegistry: { findOfType: () => ({}), classify: async () => { jev++; return { stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }; } },
		};
		let h: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
		gate({ on: (name: string, fn: typeof h) => { if (name === "tool_call") h = fn; }, getAllTools: () => tools ?? [] } as never);
		// The gate reads the step's environment from its own process: scrub it as crew does for a host step with run 1, and restore it after.
		const saved = { ...process.env };
		for (const k of Object.keys(process.env)) if (SECRET_ENV.test(k) || LOGIN_ACCESS.test(k) || /^(CREW_|CDPATH$|BASH_ENV$|GIT_CONFIG_)/.test(k)) delete process.env[k];
		Object.assign(process.env, { CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_COMMAND_RULES: rules(), PATH: SAFE_PATH, ...NO_GIT_LOGIN, ...e });
		for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k];
		try {
			const out = (await h!({ toolName: "bash", toolCallId: "t1", input: { command } }, ctx)) as { block?: boolean; reason?: string } | undefined;
			return { blocked: out?.block === true, reason: out?.reason, jev };
		} finally {
			for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
		}
	}
	const log = join(root, "gate.log");
	const lines = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { decision: string; rule: string; parts: string[] | null });
	test("`cd app && flutter test` with run 1 on a scrubbed host step: allowed, rule parts, no Jev call", async () => {
		writeFileSync(log, "");
		assert.deepEqual(await run("cd ./app && flutter test", { CREW_GATE_LOG: log }), { blocked: false, reason: undefined, jev: 0 });
		assert.deepEqual(await run("npm test 2>&1 | tail -20", { CREW_GATE_LOG: log }), { blocked: false, reason: undefined, jev: 0 });
		assert.deepEqual(lines().map((l) => [l.decision, l.rule, l.parts]), [["allow", "parts", ["cd", "list:flutter-test"]], ["allow", "parts", ["list:npm-test", "readonly"]]]);
	});
	test("the same with run 0: not allowed by the list, Jev judges", async () => {
		writeFileSync(log, "");
		assert.deepEqual(await run("cd ./app && flutter test", { CREW_GATE_LOG: log, CREW_COMMAND_RULES: rules({ run: 0 }) }), { blocked: false, reason: undefined, jev: 1 });
		assert.deepEqual(lines().map((l) => [l.decision, l.rule, l.parts]), [["judge-allow", "jev", null]]);
	});
	test("#273's `dart format lib test 2>&1 | tail -3; flutter test 2>&1` with run 1: still judged, because dart format is not listed (its pin fails, ADR decision 1)", async () => {
		writeFileSync(log, "");
		assert.deepEqual(await run("dart format lib test 2>&1 | tail -3; flutter test 2>&1", { CREW_GATE_LOG: log }), { blocked: false, reason: undefined, jev: 1 });
		assert.deepEqual(lines().map((l) => [l.decision, l.rule]), [["judge-allow", "jev"]]);
		assert.deepEqual(await run("flutter test 2>&1"), { blocked: false, reason: undefined, jev: 0 }, "the flutter half alone is listed");
		// with the owner's exact row for the formatter, the whole command runs with no Jev call
		assert.deepEqual(await run("dart format lib test 2>&1 | tail -3; flutter test 2>&1", { CREW_COMMAND_RULES: rules({ rows: [{ id: "df", do: "allow", cmd: "dart format lib test" }] }) }), { blocked: false, reason: undefined, jev: 0 });
	});
	test("`npm test` with an unscrubbed environment: env-not-scrubbed in the gate log, not allowed by the list (Jev judges, and its ask names the rule)", async () => {
		writeFileSync(log, "");
		for (const over of [{ GITHUB_TOKEN: "x" }, { MY_API_KEY: "x" }, { GIT_TERMINAL_PROMPT: undefined }, { GIT_CONFIG_PARAMETERS: "'credential.helper=osxkeychain'" }]) {
			assert.deepEqual(await run("npm test", { CREW_GATE_LOG: log, ...over }), { blocked: false, reason: undefined, jev: 1 }, JSON.stringify(over));
		}
		assert.deepEqual(lines().map((l) => [l.decision, l.rule, l.parts]), Array(4).fill(["judge-allow", "env-not-scrubbed", null]));
		assert.deepEqual(await run("npm test", { CREW_JEV_TOKEN: "x" }), { blocked: false, reason: undefined, jev: 0 }, "crew's own Jev token is no leak");
	});
	test("with CREW_SANDBOX the gate passes its own sandbox-bash check on to the list; a foreign bash is refused before it", async () => {
		const own = { name: "bash", sourceInfo: { path: fileURLToPath(new URL("../extensions/sandbox-bash.ts", import.meta.url)) } };
		assert.deepEqual(await run("npm test", { CREW_SANDBOX: "box", GITHUB_TOKEN: "x", GIT_TERMINAL_PROMPT: undefined }, [own]), { blocked: false, reason: undefined, jev: 0 });
		const foreign = await run("npm test", { CREW_SANDBOX: "box" }, [{ name: "bash", sourceInfo: { path: join(root, "other.ts") } }]);
		assert.deepEqual([foreign.blocked, foreign.jev, /\[rule bash-not-sandbox\]$/.test(foreign.reason ?? "")], [true, 0, true]);
	});
});

describe("round 4: tsc is a type check only, ruff.toml `fix = true`, and Pi's shell settings or a foreign powershell extension unlist class X (marker and per-call path agree)", () => {
	const at = (cwd: string, command: string, e: Env = env()) => commandVerdict({ tool: "bash", input: { command }, cwd, role: "worker", env: e });
	const mk = (name: string, files: Record<string, string>) => {
		const dir = join(root, name);
		for (const [f, text] of Object.entries(files)) {
			mkdirSync(join(dir, f, ".."), { recursive: true });
			writeFileSync(join(dir, f), text);
		}
		return dir;
	};
	test("tsc: unlisted when a tsconfig*.json of the part's folder or the project root names an emit or build-info key, in any case; plain configs stay listed", () => {
		const plain = mk("ts-plain", { "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true}}', "tsconfig.base.json": "{}", "sub/a.ts": "x\n" });
		for (const command of ["tsc --noEmit", "tsc -p tsconfig.base.json --noEmit", "cd ./sub && tsc --noEmit", "npx --no-install tsc --noEmit"]) {
			if (command.startsWith("npx")) continue; // needs node_modules/.bin below the folder: covered with the entry's own cases
			assert.equal(at(plain, command).rule, "parts", command);
		}
		for (const key of ["incremental", "composite", "tsBuildInfoFile", "outDir", "outFile", "declarationDir", "OUTDIR", "Incremental", "extends"]) {
			for (const name of ["tsconfig.json", "tsconfig.build.json", "tsconfig.app.json"]) {
				const dir = mk(`ts-${key}-${name}`, { "tsconfig.json": "{}", [name]: `{"compilerOptions":{"${key}":true}}`, "sub/a.ts": "x\n" });
				for (const command of ["tsc --noEmit", "cd ./sub && tsc --noEmit", "tsc --noEmit src"]) assert.notEqual(at(dir, command).verdict, "allow", `${key} in ${name}: ${command}`);
			}
		}
		// a key in a comment or a string counts too (plain text match), and so does an unreadable tsconfig (a folder of that name)
		assert.notEqual(at(mk("ts-comment", { "tsconfig.json": '{ /* outDir */ }' }), "tsc --noEmit").verdict, "allow");
		const dirName = mk("ts-dir", { "sub/a.ts": "x\n" });
		mkdirSync(join(dirName, "tsconfig.x.json"));
		assert.notEqual(at(dirName, "tsc --noEmit").verdict, "allow");
		// the part's own folder alone, and the root alone
		const sub = mk("ts-sub", { "sub/tsconfig.json": '{"compilerOptions":{"incremental":true}}', "sub/a.ts": "x\n", "other/a.ts": "x\n" });
		assert.notEqual(at(sub, "cd ./sub && tsc --noEmit").verdict, "allow");
		assert.equal(at(sub, "cd ./other && tsc --noEmit").rule, "parts", "a tsconfig in a sibling folder is not read");
	});
	test("tsc: `--noEmit` is required as its own word; build mode and the emit or file-writing options are unlisted, in any case", () => {
		const plain = mk("ts-opts", { "tsconfig.json": "{}" });
		for (const command of ["tsc", "tsc -p .", "tsc -b", "tsc --build", "tsc --noEmit -b", "tsc --noEmit --build", "tsc --noEmit false", "tsc --noEmit=true", "tsc --NoEmit", "tsc --noEmit --init", "tsc --noEmit --incremental", "tsc --noEmit --OUTDIR x", "tsc --noEmit --outDir=x", "tsc --noEmit --declarationMap", "tsc --noEmit --sourceMap", "tsc --noEmit --emitDeclarationOnly", "tsc --noEmit --generateCpuProfile p", "tsc --noEmit -p ../x", "tsc --noEmit -p cfg/ci.json", "npx --no-install tsc"]) assert.notEqual(at(plain, command).verdict, "allow", command);
		assert.equal(at(plain, "tsc --noEmit --strict --skipLibCheck").rule, "parts");
	});
	test("ruff with `fix = true` in ruff.toml: ruff always walks, so a Tier 2 file below the folder makes every form unlisted; the same config in a folder with no Tier 2 file is listed (the walk is the guard)", () => {
		const tier2 = mk("ruff-t2", { "ruff.toml": "fix = true\n", "package.json": "{}", "src/a.py": "x\n" });
		const clean = mk("ruff-clean", { "ruff.toml": "fix = true\n", "src/a.py": "x\n" });
		for (const command of ["ruff check", "ruff check .", "ruff check src", "ruff check --select E", "ruff format", "ruff format --check", "ruff format --diff src", "ruff", "ruff --version"]) {
			assert.notEqual(at(tier2, command).verdict, "allow", command);
			assert.equal(at(clean, command).rule, "parts", command);
		}
	});
	/** One Pi step through the gate: its marker (before_agent_start) and one bash call, with a Jev that rates everything safe. */
	async function observe(command: string, e: Env, tools: { name: string; sourceInfo: { path: string } }[] = [], cwd = proj) {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const log = join(root, "r4.log");
		writeFileSync(log, "");
		const ctx = {
			cwd, hasUI: false, ui: { select: async () => "No" }, signal: undefined,
			modelRegistry: { findOfType: () => ({}), classify: async () => ({ stopReason: "stop", answers: { destructive: { type: "bool", probability: 0 } } }) },
		};
		const saved = { ...process.env };
		for (const k of Object.keys(process.env)) if (SECRET_ENV.test(k) || LOGIN_ACCESS.test(k) || /^(CREW_|CDPATH$|BASH_ENV$|GIT_CONFIG_)/.test(k)) delete process.env[k];
		Object.assign(process.env, { CREW_ROLE: "worker", CREW_HOME: crewHome, CREW_COMMAND_RULES: rules(), CREW_GATE_LOG: log, PATH: SAFE_PATH, ...NO_GIT_LOGIN, ...e });
		try {
			gate({ on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, fn); }, getAllTools: () => tools } as never);
			const marker = (handlers.get("before_agent_start")!({}, ctx) as { message: { details: { listClasses: string[] } } }).message.details;
			const out = (await handlers.get("tool_call")!({ toolName: "bash", toolCallId: "t1", input: { command } }, ctx)) as { block?: boolean } | undefined;
			const line = JSON.parse(readFileSync(log, "utf8").trim().split("\n").pop()!) as { decision: string; rule: string };
			return { classes: marker.listClasses.join(""), decision: line.decision, rule: line.rule, blocked: out?.block === true };
		} finally {
			for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
			Object.assign(process.env, saved);
		}
	}
	const settings = join(agentDir, "settings.json");
	const own = { name: "bash", sourceInfo: { path: fileURLToPath(new URL("../extensions/sandbox-bash.ts", import.meta.url)) } };
	const ps = { name: "powershell", sourceInfo: { path: join(root, "ps-extension.ts") } };
	const X_ON = { classes: "RTX", decision: "allow", rule: "parts", blocked: false };
	const X_OFF = { classes: "RT", decision: "judge-allow", rule: "env-not-scrubbed", blocked: false };
	test("a foreign powershell extension with CREW_SANDBOX: the marker leaves X out and the per-call path agrees (the part is judged, not allowed)", async () => {
		const box = { CREW_SANDBOX: "box" };
		assert.deepEqual(await observe("npm test", box, [own]), X_ON);
		assert.deepEqual(await observe("npm test", box, [own, { name: "powershell", sourceInfo: { path: "builtin:powershell" } }]), X_ON, "Pi's own powershell is no extension");
		assert.deepEqual(await observe("npm test", box, [own, ps]), { classes: "RT", decision: "judge-allow", rule: "jev", blocked: false });
		assert.deepEqual(await observe("uname -s; npm test", box, [own, ps]), { classes: "RT", decision: "judge-allow", rule: "jev", blocked: false });
		assert.deepEqual(await observe("uname -s", box, [own, ps]), { classes: "RT", decision: "allow", rule: "parts", blocked: false }, "R and T still apply");
	});
	test("Pi's shellCommandPrefix, or a shellPath that is not bash, or settings that cannot be read: X unlisted in the marker and per call, rule env-not-scrubbed; bash and no setting: listed", async () => {
		try {
			assert.deepEqual(await observe("npm test", {}), X_ON);
			for (const ok of [{ shellPath: "/usr/bin/bash" }, { shellPath: "C:\\Program Files\\Git\\bin\\bash.exe" }, { shellPath: "bash" }, { editor: "x" }]) {
				writeFileSync(settings, JSON.stringify(ok));
				assert.deepEqual(await observe("npm test", {}), X_ON, JSON.stringify(ok));
			}
			for (const bad of ['{"shellCommandPrefix":"export A=1"}', '{"shellCommandPrefix":"source ~/.bashrc"}', '{"shellPath":"/bin/zsh"}', '{"shellPath":"C:\\\\Windows\\\\System32\\\\cmd.exe"}', '{"shellPath":"/usr/bin/bashx"}', '{"shellPath":"/usr/bin/bash","shellCommandPrefix":"x"}', "{", "[]", '{"shellPath":5}', '{"shellCommandPrefix":false}']) {
				writeFileSync(settings, bad);
				assert.deepEqual(await observe("npm test", {}), X_OFF, bad);
				assert.deepEqual(await observe("uname -s", {}), { classes: "RT", decision: "allow", rule: "parts", blocked: false }, `${bad}: R and T still apply`);
			}
			// with CREW_SANDBOX too: the prefix is Pi's, so no step is cleaner for it
			writeFileSync(settings, '{"shellCommandPrefix":"x"}');
			assert.deepEqual(await observe("npm test", { CREW_SANDBOX: "box" }, [own]), X_OFF);
		} finally {
			rmSync(settings, { force: true });
		}
	});
	test("a project file .pi/settings.json with a prefix is read too (it can only make the gate stricter)", async () => {
		const pi = join(root, "pi-proj");
		mkdirSync(join(pi, ".pi"), { recursive: true });
		writeFileSync(join(pi, "package.json"), JSON.stringify({ scripts: {} }));
		writeFileSync(join(pi, ".pi", "settings.json"), '{"shellCommandPrefix":"x"}');
		const call = (command: string) => observe(command, {}, [], pi);
		assert.deepEqual([(await call("npm test")).rule, (await call("npm test")).decision], ["env-not-scrubbed", "judge-allow"]);
	});
	test("commandVerdict and gateMarker take the same fact: piShellChanged unlists X with rule env-not-scrubbed; absent changes nothing", () => {
		const v = (piShellChanged?: boolean) => commandVerdict({ tool: "bash", input: { command: "npm test" }, cwd: proj, role: "worker", env: env(), piShellChanged });
		assert.deepEqual([v().rule, v(false).rule, v(true).verdict, v(true).rule], ["parts", "parts", "judge", "env-not-scrubbed"]);
		assert.deepEqual([classXBlocker({ list: 1, run: 1 } as never, env(), false, true), classXBlocker({ list: 1, run: 1 } as never, env({ CREW_SANDBOX: "b" }), true, true)], ["env-not-scrubbed", "env-not-scrubbed"]);
		assert.deepEqual(gateMarker(env() as NodeJS.ProcessEnv, false, true).listClasses, ["R", "T"]);
		assert.deepEqual(gateMarker(env() as NodeJS.ProcessEnv, false, false).listClasses, ["R", "T", "X"]);
	});
});

describe("splitter differential (decision 5): every class X command this file asserts as allowed, against real bash", { skip: process.platform === "win32" && "needs bash and POSIX argv-printing stubs" }, () => {
	const traces = new Map([proj, cl].map((d) => [d, bashTrace(root, d).agrees]));
	test("bash runs exactly the parts the gate allowed, with the words the gate read", () => {
		assert.ok(seen.size >= 100, `only ${seen.size} commands collected`);
		for (const [command, dir] of seen) assert.ok(traces.get(dir)!(command, (c) => verdict(c, undefined, undefined, dir).verdict === "allow"), command);
	});
});
