import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { RealPaths, isReadOnly, recursiveCredentialRead, shellWords } from "../extensions/lib/gate-rules.ts";
import { bareNativePath, sh } from "./sh.ts";

/**
 * #62: on Windows the temp folder is reached as `C:\Users\FURKAN~1\...` (8.3) while the OS names it `C:\Users\Furkan Kaya\...`. A symlinked
 * temp root is the Linux stand-in: one folder, two spellings. Windows CI (an 8.3 temp as well) is the real case.
 */
const links = process.platform !== "win32";
const skip = !links && "symlinks need admin rights on Windows; the Windows job has a real 8.3 temp folder";
const real = mkdtempSync(join(realpathSync(tmpdir()), "gate-spell-real-"));
const root = mkdtempSync(join(realpathSync(tmpdir()), "gate-spell-link-"));
after(() => rmSync(real, { recursive: true, force: true }));
after(() => rmSync(root, { recursive: true, force: true }));
const link = join(root, "alias");
if (links) symlinkSync(real, link);
// The project reached as `real/proj` and as `link/proj`: a link above it, as an 8.3 folder name is.
const proj = join(real, "proj");
const alias = join(link, "proj");
mkdirSync(join(proj, "sub"), { recursive: true });
writeFileSync(join(proj, ".env"), "FAKE=1\n");
writeFileSync(join(proj, "sub", ".npmrc"), "FAKE=1\n");

const COMMANDS: [string, string][] = [["grep -r KEY .", ".env"], ["rg --hidden KEY", ".env"], ["grep -rn KEY sub", "sub/.npmrc"], ["rg -uu KEY sub", "sub/.npmrc"]];

describe("one folder by two spellings gets one verdict and one reported name (#62)", { skip }, () => {
	test("a recursive read reports `.env`, not a path up and down between the spellings", () => {
		for (const [c, name] of COMMANDS) {
			assert.equal(recursiveCredentialRead(proj, shellWords(c), new RealPaths()), name, `real: ${c}`);
			assert.equal(recursiveCredentialRead(alias, shellWords(c), new RealPaths()), name, `alias: ${c}`);
		}
	});
	test("nothing refused by the real spelling runs by the other one (fails closed)", () => {
		for (const [c] of COMMANDS) {
			for (const cwd of [proj, alias]) {
				assert.equal(isReadOnly(c, cwd, true, process.platform, undefined, true), false, `${cwd}: ${c}`);
				assert.equal(isReadOnly(`cd ${alias} && ${c}`, cwd, true, process.platform, undefined, true), false, `cd alias, ${cwd}: ${c}`);
			}
		}
		for (const c of ["git status", "ls -la"]) assert.equal(isReadOnly(`cd ${alias} && ${c}`, proj, true), true, c); // the same folder: still a plain read
	});
});

describe("the credential suites with a symlinked temp root (#62)", { skip }, () => {
	test("credential-readers and env-readers pass with TMPDIR at a link", () => {
		const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: link };
		delete env.NODE_TEST_CONTEXT; // set, the child would not start a test run of its own and pass with no test
		const out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", "tests/credential-readers.test.ts", "tests/env-readers.test.ts"], { env, encoding: "utf8", timeout: 600_000 });
		assert.match(out, /# tests [1-9]\d{2,}\b/, "the child ran the suites"); // a run with no test would pass too; TAP asked for by name, since Node 23+ picks the spec reporter even on a pipe
		assert.match(out, /# fail 0\b/);
	});
});

describe("test commands spell a native Windows path for bash (#77)", () => {
	const root = "C:\\Users\\Furkan Kaya\\AppData\\Local\\Temp\\gate-x";
	test("sh: `/` for `\\`, a name with a space quoted", () => {
		assert.equal(sh("C:\\a\\b.env"), "C:/a/b.env");
		assert.equal(sh(`${root}\\.env`), `"C:/Users/Furkan Kaya/AppData/Local/Temp/gate-x/.env"`);
		assert.equal(sh("/tmp/x/.env"), "/tmp/x/.env");
	});
	test("a native path outside quotes is found on win32 only; quoted, sh()-spelled and POSIX paths are not", () => {
		assert.equal(bareNativePath(`cat ${root}\\.env`, [root], "win32"), root);
		assert.equal(bareNativePath(`cd ${root} && cat .env`, [root], "win32"), root);
		assert.equal(bareNativePath(`cat ${root}\\.env`, [root], "linux"), undefined);
		assert.equal(bareNativePath(`cat ${sh(`${root}\\.env`)}`, [root], "win32"), undefined);
		assert.equal(bareNativePath(`cd "${root}" && git status`, [root], "win32"), undefined);
		assert.equal(bareNativePath(`bash -c 'cat ${root}'`, [root], "win32"), undefined);
		assert.equal(bareNativePath("cat /tmp/x/.env", ["/tmp/x"], "win32"), undefined);
	});
});
