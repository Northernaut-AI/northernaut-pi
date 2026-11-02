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
});
