import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dockerExecArgs } from "../extensions/lib/sandbox-args.ts";

describe("dockerExecArgs", () => {
	test("maps the project root to /work", () => {
		assert.deepEqual(dockerExecArgs("c", "/r", "/r", "ls"), ["exec", "-i", "-w", "/work", "c", "bash", "-c", "ls"]);
	});

	test("maps a subfolder", () => {
		assert.deepEqual(dockerExecArgs("c", "/r", "/r/a/b", "ls").slice(2, 4), ["-w", "/work/a/b"]);
	});

	test("maps a Windows path with spaces", () => {
		const args = dockerExecArgs("c", "C:\\Users\\Furkan Kaya\\dev\\x", "C:\\Users\\Furkan Kaya\\dev\\x\\src", "ls");
		assert.deepEqual(args.slice(2, 4), ["-w", "/work/src"]);
	});

	test("refuses a folder outside the project", () => {
		assert.throws(() => dockerExecArgs("c", "/r", "/other", "ls"), /cwd outside the sandboxed project: \/other/);
		assert.throws(() => dockerExecArgs("c", "/r", "/r/../other", "ls"), /cwd outside the sandboxed project/);
		assert.throws(() => dockerExecArgs("c", "C:\\p", "D:\\p", "ls"), /cwd outside the sandboxed project/);
	});

	test("keeps the command as one argument (no host shell)", () => {
		assert.equal(dockerExecArgs("c", "/r", "/r", "echo a; rm -rf /").at(-1), "echo a; rm -rf /");
	});

	describe("one folder under two spellings (#78)", () => {
		const real = realpathSync.native(mkdtempSync(join(tmpdir(), "npi78-")));
		const proj = join(real, "proj");
		const sub = join(proj, "a", "b");
		mkdirSync(sub, { recursive: true });
		mkdirSync(join(real, "sibling"));
		const link = join(real, "link");
		const outLink = join(proj, "out");
		let canLink = true;
		try {
			symlinkSync(proj, link, "junction");
			symlinkSync(join(real, "sibling"), outLink, "junction");
		} catch {
			canLink = false; // Windows without the right to make links
		}
		const cwdOf = (args: string[]) => args.slice(2, 4);

		test("a root given through a link maps to /work", { skip: !canLink }, () => {
			assert.deepEqual(cwdOf(dockerExecArgs("c", link, sub, "ls")), ["-w", "/work/a/b"]);
			assert.deepEqual(cwdOf(dockerExecArgs("c", link, proj, "ls")), ["-w", "/work"]);
		});

		test("a cwd given through a link maps to /work", { skip: !canLink }, () => {
			assert.deepEqual(cwdOf(dockerExecArgs("c", proj, join(link, "a", "b"), "ls")), ["-w", "/work/a/b"]);
		});

		test("a folder that does not exist yet maps through its real parent", { skip: !canLink }, () => {
			assert.deepEqual(cwdOf(dockerExecArgs("c", link, join(sub, "new"), "ls")), ["-w", "/work/a/b/new"]);
		});

		test("a sibling folder still throws, also through a link", { skip: !canLink }, () => {
			assert.throws(() => dockerExecArgs("c", link, join(real, "sibling"), "ls"), /cwd outside the sandboxed project/);
			assert.throws(() => dockerExecArgs("c", proj, join(proj, "..", "sibling"), "ls"), /cwd outside the sandboxed project/);
		});

		test("a link inside the root that leads outside it still throws", { skip: !canLink }, () => {
			assert.throws(() => dockerExecArgs("c", proj, outLink, "ls"), /cwd outside the sandboxed project/);
			assert.throws(() => dockerExecArgs("c", link, join(outLink, "x"), "ls"), /cwd outside the sandboxed project/);
		});

		test("a Windows root differing only in case maps", () => {
			assert.deepEqual(cwdOf(dockerExecArgs("c", "C:\\Proj", "c:\\proj\\src", "ls")), ["-w", "/work/src"]);
		});
	});
});
