import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { releaseNotes } from "../scripts/release-notes.mjs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("release notes: extracts the [0.2.0] body from the real CHANGELOG", () => {
	const notes = releaseNotes(read("CHANGELOG.md"), "0.2.0");
	assert.match(notes, /permission-gate/);
	assert.doesNotMatch(notes, /## \[/);
	assert.doesNotMatch(notes, /8 skills and 6 prompt templates/);
});

test("release notes: throws for a version with no section", () => {
	assert.throws(() => releaseNotes(read("CHANGELOG.md"), "9.9.9"), /no CHANGELOG section for 9\.9\.9/);
});

test("release notes: throws when the section body is blank", () => {
	assert.throws(() => releaseNotes("## [1.0.0] - 2026-01-01\n\n  \n## [0.9.0] - 2025-12-01\n- x\n", "1.0.0"), /empty CHANGELOG section for 1\.0\.0/);
});

test("release notes: refuses a section that is still unreleased or has no date", () => {
	assert.throws(() => releaseNotes("## [1.0.0] - unreleased\n- x\n", "1.0.0"), /CHANGELOG section for 1\.0\.0 is not dated/);
	assert.throws(() => releaseNotes("## [1.0.0]\n- x\n", "1.0.0"), /is not dated/);
	assert.equal(releaseNotes("## [1.0.0] - 2026-11-02\n- x\n", "1.0.0"), "- x");
});

// The eval is a codemode script (no `export`), so the test loads the function from its source.
test("latency summary: nearest-rank p50, p95 and max", () => {
	const src = read("evals/run-jev-50.js");
	const fn = src.match(/function latencySummary[\s\S]*?\r?\n}\r?\n/)?.[0];
	assert.ok(fn, "latencySummary not found in evals/run-jev-50.js");
	const latencySummary = new Function(`${fn}; return latencySummary;`)();
	assert.deepEqual(latencySummary([100, 200, 300, 400]), { p50: 200, p95: 400, max: 400 });
	assert.deepEqual(latencySummary([400, 100, 300, 200]), { p50: 200, p95: 400, max: 400 });
	assert.deepEqual(latencySummary([5]), { p50: 5, p95: 5, max: 5 });
});
