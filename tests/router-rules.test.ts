import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decideLevel, isHigher, thinkingFor } from "../extensions/lib/router-rules.ts";

const choice = (c: string, confidence = 0.95) => ({ type: "choice" as const, choice: c, confidence });
const bool = (p: number) => ({ type: "bool" as const, probability: p });

describe("decideLevel", () => {
	test("confident, safe trivial stays trivial", () => assert.equal(decideLevel(choice("trivial"), bool(0.1)).level, "trivial"));
	test("risky trivial becomes standard", () => assert.equal(decideLevel(choice("trivial"), bool(0.9)).level, "standard"));
	test("missing risky answer: trivial becomes standard (review finding)", () =>
		assert.equal(decideLevel(choice("trivial"), undefined).level, "standard"));
	test("unsure trivial becomes standard", () => assert.equal(decideLevel(choice("trivial", 0.6), bool(0.1)).level, "standard"));
	test("hard stays hard", () => assert.equal(decideLevel(choice("hard"), bool(0.9)).level, "hard"));
	test("standard stays standard", () => assert.equal(decideLevel(choice("standard"), undefined).level, "standard"));
	test("missing difficulty -> standard", () => assert.equal(decideLevel(undefined, bool(0.1)).level, "standard"));
	test("unknown label -> standard", () => assert.equal(decideLevel(choice("epic"), bool(0.1)).level, "standard"));
	test("wrong answer type -> standard", () => assert.equal(decideLevel(bool(0.9), bool(0.1)).level, "standard"));
});

describe("risky flag", () => {
	test("risky answer at or over 0.5 is risky", () => assert.equal(decideLevel(choice("standard"), bool(0.5)).risky, true));
	test("safe answer is not risky", () => assert.equal(decideLevel(choice("hard"), bool(0.2)).risky, false));
	test("missing risky answer does not raise thinking", () => assert.equal(decideLevel(choice("trivial"), undefined).risky, false));
	test("risky kept when difficulty is missing", () => assert.equal(decideLevel(undefined, bool(0.9)).risky, true));
});

describe("isHigher", () => {
	test("only a harder level counts", () => {
		assert.equal(isHigher("hard", "standard"), true);
		assert.equal(isHigher("standard", "trivial"), true);
		assert.equal(isHigher("trivial", "standard"), false);
		assert.equal(isHigher("standard", "standard"), false);
	});
});

describe("thinkingFor", () => {
	test("not risky keeps the picked level", () => assert.equal(thinkingFor("low", false), "low"));
	test("risky raises low and medium to high", () => {
		assert.equal(thinkingFor("low", true), "high");
		assert.equal(thinkingFor("medium", true), "high");
		assert.equal(thinkingFor("off", true), "high");
	});
	test("risky never lowers", () => {
		assert.equal(thinkingFor("high", true), "high");
		assert.equal(thinkingFor("xhigh", true), "xhigh");
	});
});
