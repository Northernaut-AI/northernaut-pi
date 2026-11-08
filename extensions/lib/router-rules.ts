/**
 * Pure routing decision for jev-router, unit-tested in tests/router-rules.test.ts.
 * Lives in lib/ so Pi does not load it as an extension.
 */

export type Level = "trivial" | "standard" | "hard";

type Answer =
	| { type: "choice"; choice: string; confidence: number; probabilities?: Record<string, number> }
	| { type: "bool"; probability: number }
	| { type: "score"; score: number; confidence: number }
	| undefined;

export const TRIVIAL_CONFIDENCE = 0.8;
export const RISKY_PROBABILITY = 0.5;

/**
 * Picks the level from Jev's answers. Never trivial when the answer is missing, unsure,
 * risky, or the risky answer is missing. Anything unexpected falls back to standard.
 * `risky` is true only when Jev said so; a missing answer does not raise the reasoning level.
 */
export function decideLevel(difficulty: Answer, risky: Answer): { level: Level; confidence?: number; risky: boolean } {
	const isRisky = risky?.type === "bool" && risky.probability >= RISKY_PROBABILITY;
	if (difficulty?.type !== "choice") return { level: "standard", risky: isRisky };
	const choice = difficulty.choice;
	if (choice !== "trivial" && choice !== "standard" && choice !== "hard") return { level: "standard", risky: isRisky };
	const confidence = difficulty.confidence;
	if (choice === "trivial") {
		if (risky?.type !== "bool" || isRisky) return { level: "standard", confidence, risky: isRisky };
		if (confidence < TRIVIAL_CONFIDENCE) return { level: "standard", confidence, risky: isRisky };
	}
	return { level: choice, confidence, risky: isRisky };
}

const RANK: Record<Level, number> = { trivial: 0, standard: 1, hard: 2 };

/** True when `next` is a harder level than `current`. A session only moves up: a step down costs a cache miss for no gain. */
export const isHigher = (next: Level, current: Level): boolean => RANK[next] > RANK[current];

const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING)[number];

/** Risky work thinks at least at `high`; otherwise the level the person picked stays. */
export function thinkingFor(selected: Thinking, risky: boolean): Thinking {
	if (!risky) return selected;
	return THINKING.indexOf(selected) < THINKING.indexOf("high") ? "high" : selected;
}
