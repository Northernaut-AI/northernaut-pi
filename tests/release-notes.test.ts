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

// The eval is a codemode script (no `export`), so the test loads the function from its source.
test("latency summary: nearest-rank p50, p95 and max", () => {
	const src = read("evals/run-jev-50.js");
	const fn = src.match(/function latencySummary[\s\S]*?\n}\n/)?.[0];
	assert.ok(fn, "latencySummary not found in evals/run-jev-50.js");
	const latencySummary = new Function(`${fn}; return latencySummary;`)();
	assert.deepEqual(latencySummary([100, 200, 300, 400]), { p50: 200, p95: 400, max: 400 });
	assert.deepEqual(latencySummary([400, 100, 300, 200]), { p50: 200, p95: 400, max: 400 });
	assert.deepEqual(latencySummary([5]), { p50: 5, p95: 5, max: 5 });
});
