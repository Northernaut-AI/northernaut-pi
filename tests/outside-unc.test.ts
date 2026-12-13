import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { outsideCovers, type OutsideRow } from "../extensions/lib/gate-rules.ts";

// The Windows branch of outside rows, run on every platform: `real` is what `fsr.real(resolve(stem))` gives on Windows (#123, #124).
const row = (path: string, d: OutsideRow["do"]): OutsideRow => ({ id: "o", path, do: d });

describe("outside rows on Windows: UNC paths (#124)", () => {
	test("a block row on / covers a UNC path, from a drive or from a share", () => {
		for (const real of ["C:\\", "\\\\srv\\sh\\"]) {
			const covers = outsideCovers(row("/", "block"), real, true);
			for (const p of ["\\\\srv\\sh\\x", "\\\\SRV\\Sh\\x\\y", "\\\\other\\share", "D:\\x"]) assert.ok(covers(p), `${real} ${p}`);
		}
	});

	test("a block row on / with Pi at a share root with no trailing slash covers every root", () => {
		const covers = outsideCovers(row("/", "block"), "\\\\srv\\sh", true);
		for (const p of ["\\\\srv\\sh", "\\\\a\\b\\c", "C:\\x"]) assert.ok(covers(p), p);
	});

	test("an ask row on /x with Pi on a share covers /x on every root", () => {
		const covers = outsideCovers(row("/x*", "ask"), "\\\\srv\\sh\\x", true);
		for (const p of ["\\\\srv\\sh\\x\\a", "C:\\x\\a", "\\\\a\\b\\xy"]) assert.ok(covers(p), p);
		assert.ok(!covers("\\\\srv\\sh\\y"));
	});

	test("an allow row keeps its one root", () => {
		const share = outsideCovers(row("/x", "allow"), "\\\\srv\\sh\\x", true);
		assert.ok(share("\\\\srv\\sh\\x\\a"));
		for (const p of ["\\\\srv\\other\\x\\a", "\\\\srv2\\sh\\x\\a", "C:\\x\\a", "\\\\srv\\sh\\y"]) assert.ok(!share(p), p);
		// One case and `/`, as drive paths already compare (ADR 0013 amendment).
		assert.ok(share("\\\\SRV\\Sh\\X\\a"));
		const drive = outsideCovers(row("C:\\x", "allow"), "C:\\x", true);
		assert.ok(drive("c:\\X\\a"));
		for (const p of ["D:\\x\\a", "\\\\srv\\sh\\x\\a", "\\\\c\\x\\a"]) assert.ok(!drive(p), p);
	});

	test("off Windows a row keeps its path as written", () => {
		const covers = outsideCovers(row("/", "block"), "/", false);
		assert.ok(covers("/x"));
		const x = outsideCovers(row("/x", "block"), "/x", false);
		assert.ok(!x("/X/a"));
		assert.ok(!x("//srv/sh/x"));
	});
});
