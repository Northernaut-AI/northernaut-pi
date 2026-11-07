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

test("every prompt template names a skill that exists", () => {
	const prompts = readdirSync(new URL("../prompts/", import.meta.url)).filter((f) => f.endsWith(".md"));
	assert.ok(prompts.length > 0);
	for (const file of prompts) {
		const skill = read(`prompts/${file}`).match(/Use the ([a-z0-9-]+) skill/)?.[1];
		assert.ok(skill, `${file} names no skill`);
		assert.match(read(`skills/${skill}/SKILL.md`), new RegExp(`^name: ${skill}$`, "m"), `${file}: skills/${skill}/SKILL.md`);
	}
});
