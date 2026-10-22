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
 */
export function decideLevel(difficulty: Answer, risky: Answer): { level: Level; confidence?: number } {
	if (difficulty?.type !== "choice") return { level: "standard" };
	const choice = difficulty.choice;
	if (choice !== "trivial" && choice !== "standard" && choice !== "hard") return { level: "standard" };
	const confidence = difficulty.confidence;
	if (choice === "trivial") {
		if (risky?.type !== "bool" || risky.probability >= RISKY_PROBABILITY) return { level: "standard", confidence };
		if (confidence < TRIVIAL_CONFIDENCE) return { level: "standard", confidence };
	}
	return { level: choice, confidence };
}
