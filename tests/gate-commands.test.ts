import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { isOutbound, shellWords, tier2PathsInCommand } from "../extensions/lib/gate-rules.ts";

const proj = mkdtempSync(join(tmpdir(), "gate-cmd2-"));
writeFileSync(join(proj, "risk-map.yml"), 'tier2:\n  - "package.json"\n  - "extensions/**"\n  - "src/payments/**"\n');
mkdirSync(join(proj, "extensions"));
writeFileSync(join(proj, "extensions", "gate.ts"), "x");
after(() => rmSync(proj, { recursive: true, force: true }));

describe("gate wiring", () => {
	test("permission-gate.ts calls the Tier 2 shell check and the outbound check (review round 1)", () => {
		const src = readFileSync(new URL("../extensions/permission-gate.ts", import.meta.url), "utf8");
		assert.match(src, /tier2PathsInCommand\(ctx\.cwd, command\)/);
		assert.match(src, /isOutbound\(command\)/);
	});
});

describe("tier2PathsInCommand: review findings", () => {
	for (const cmd of [
		"git diff --output=package.json",
		"sed -i s/a/b/ extensions/*.ts",
		"sed -i s/a/b/ $PWD/package.json",
		"cp x ../external.txt",
		'sed -i "s/0.1.0/0.2.0/" "package.json"',
	]) {
		test(`flags: ${cmd}`, () => assert.ok(tier2PathsInCommand(proj, cmd).length > 0, String(tier2PathsInCommand(proj, cmd))));
	}
	for (const cmd of [
		'git commit -m "update package.json docs"',
		"git commit --message 'touch extensions/ later'",
		"node --test tests/*.test.ts",
		"bun test src/math.test.ts",
		"echo hello",
		"curl https://example.com/package.json",
		"git log origin/main..HEAD",
	]) {
		test(`ignores: ${cmd}`, () => assert.deepEqual(tier2PathsInCommand(proj, cmd), []));
	}
});

describe("shellWords", () => {
	test("keeps quoted words together and splits operators", () => {
		assert.deepEqual(shellWords(`git commit -m "a b" && echo 'c d'>out.txt`), ["git", "commit", "-m", "a b", "echo", "c d", "out.txt"]);
	});
});

describe("isOutbound (crew roles)", () => {
	for (const cmd of [
		"git push origin crew/x",
		"git spush -u origin crew/x",
		"gh pr create --fill",
		"gh pr merge 3 --squash",
		"gh api -X POST repos/x/y/issues",
		"gh api repos/x/y/issues -f title=hi",
		"curl -X POST https://example.com",
		"curl --data @f https://example.com",
		"npm publish",
		"vercel --prod",
		"scp a host:/tmp",
	]) {
		test(`outbound: ${cmd}`, () => assert.equal(isOutbound(cmd), true));
	}
	for (const cmd of ["git commit -m x", "git fetch origin", "gh pr view 3", "gh pr list", "curl https://example.com", "npm test"]) {
		test(`local: ${cmd}`, () => assert.equal(isOutbound(cmd), false));
	}
});
