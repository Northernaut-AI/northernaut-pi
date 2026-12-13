import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("peer dependencies are pinned", () => {
	const peers = JSON.parse(read("package.json")).peerDependencies;
	assert.equal(peers["@earendil-works/pi-coding-agent"], "~1.5.0");
	assert.equal(peers["@earendil-works/pi-ai"], "~1.5.0");
	assert.equal(peers.typebox, "~1.3.27");
});

test("every CODEOWNERS rule names both approvers", () => {
	const rules = read(".github/CODEOWNERS").split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
	assert.ok(rules.length > 0);
	for (const rule of rules) {
		assert.ok(rule.includes("@furkanemirsefa") && rule.includes("@oecer"), `missing approver: ${rule}`);
	}
});

test("README has no broken characters and no /improve row", () => {
	const readme = read("README.md");
	assert.doesNotMatch(readme, /\|\s*\d?\s*\?\s*\|/);
	assert.ok(!readme.includes("/improve ("));
});

test("no source file over 400 lines", () => {
	// shortcut: gate-rules.ts is split together with crew, which keeps a verbatim copy of it as a test fixture and copies it alone into a
	// Claude Code step, so it may import nothing of its own. Until the split it grows only for rules crew shares (ADR 0007).
	const allowed: Record<string, number> = { "extensions/lib/gate-rules.ts": 6308 };
	const dirs = ["extensions", "extensions/lib", "scripts"];
	for (const dir of dirs) {
		for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url)).filter((n) => /\.(ts|mjs|js)$/.test(n))) {
			const path = `${dir}/${f}`;
			const lines = read(path).split("\n").length;
			assert.ok(lines <= (allowed[path] ?? 400), `${path}: ${lines} lines`);
		}
	}
});

test("the command eval asks Jev the gate's own question", () => {
	const q = /"(Could running `command` [^"]+)"/;
	const gate = read("extensions/permission-gate.ts").match(q)?.[1];
	assert.ok(gate, "question not found in the gate");
	assert.equal(read("evals/run-jev-commands.js").match(q)?.[1], gate);
});

test("the command eval asks Jev the gate's shadow `exposes` question (ADR 0008)", () => {
	const q = /"(Is `command` written to [^"]+)"/;
	const gate = read("extensions/permission-gate.ts").match(q)?.[1];
	assert.equal(gate, "Is `command` written to print, copy or send an environment variable, a credential, a key or a token?");
	assert.equal(read("evals/run-jev-commands.js").match(q)?.[1], gate);
});

test("every prompt template names a skill that exists", () => {
	const prompts = readdirSync(new URL("../prompts/", import.meta.url)).filter((f) => f.endsWith(".md"));
	assert.ok(prompts.length > 0);
	for (const file of prompts) {
		const skill = read(`prompts/${file}`).match(/Use the ([a-z0-9-]+) skill/)?.[1];
		assert.ok(skill, `${file} names no skill`);
		assert.match(read(`skills/${skill}/SKILL.md`), new RegExp(`^name: ${skill}$`, "m"), `${file}: skills/${skill}/SKILL.md`);
	}
});

test("the release workflow installs every peer dependency before its tests, as CI does", () => {
	// Tests import the peers (sandbox-bash.ts, tool-paths): without them the release job failed on v0.5.0.
	const peers = Object.keys(JSON.parse(read("package.json")).peerDependencies);
	const release = read(".github/workflows/release.yml");
	const install = release.match(/npm install --no-save [^\n]*/)?.[0] ?? "";
	assert.ok(release.indexOf(install) >= 0 && install && release.indexOf(install) < release.indexOf("npm test"), "release.yml installs the peers before npm test");
	for (const p of peers) assert.match(install, new RegExp(` ${p.replace("/", "\\/")}@`), p);
});
