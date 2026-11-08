/**
 * Northernaut router: `northernaut/auto`.
 *
 * Jev rates each new user message (trivial / standard / hard) and picks the planning model. A
 * later message can only raise the level, never lower it: a session that moves from a question
 * to a migration gets the stronger model, at the cost of one prompt-cache miss. After the first
 * successful edit or write, work moves to the implementation model, once. The level is router state.
 *
 *   trivial  -> Haiku throughout
 *   standard -> Sonnet throughout
 *   hard     -> plan on Opus, implement on Sonnet
 *
 * Risky work (auth, money, data isolation, schema, production, deps) is never trivial, and thinks
 * at least at `high` for the rest of the session.
 *
 * Models come from Anthropic directly, never GitHub Copilot. Jev unavailable or unsure about
 * "trivial" -> standard.
 * Usage: pi --model northernaut/auto
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { decideLevel, isHigher, type Level, thinkingFor } from "./lib/router-rules.ts";

const PROVIDER = "anthropic";
const MODELS = {
	trivial: { plan: "claude-haiku-5-5", build: "claude-haiku-5-5" },
	standard: { plan: "claude-sonnet-5-5", build: "claude-sonnet-5-5" },
	hard: { plan: "claude-opus-5-5", build: "claude-sonnet-5-5" },
} as const;


const EDIT_TOOLS = new Set(["edit", "write"]);

interface RouterState {
	level: Level;
	phase: "planning" | "implementation";
	model: string;
	confidence?: number;
	/** Jev called a message of this session risky: think at least at `high`. Older state has none. */
	risky?: boolean;
}
type Request = ModelRouteRequest<RouterState>;

function routeTo(request: Request, ctx: ExtensionContext, id: string, state?: RouterState): ModelRoute<RouterState> {
	const model = ctx.modelRegistry.find(PROVIDER, id);
	if (!model) throw new Error(`Model ${PROVIDER}/${id} is not available`);
	return { model, thinkingLevel: thinkingFor(request.thinkingLevel, !!(state ?? request.state)?.risky), state };
}

function lastUserText(messages: readonly Message[]): string {
	const content = messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
}

function editedThisTurn(messages: readonly Message[]): boolean {
	const lastUser = messages.findLastIndex((m) => m.role === "user");
	return messages.slice(lastUser + 1).some((m) => m.role === "toolResult" && EDIT_TOOLS.has(m.toolName) && !m.isError);
}

async function rate(request: Request, ctx: ExtensionContext): Promise<{ level: Level; confidence?: number; risky: boolean }> {
	const jev = ctx.modelRegistry.findOfType("classifier", "typesafe", "jev-latest");
	if (!jev) return { level: "standard", risky: false };
	try {
		const result = await ctx.modelRegistry.classify(
			jev,
			{
				state: { prompt: lastUserText(request.messages).slice(0, 16_000) },
				questions: {
					difficulty: {
						type: "choice",
						instructions: "How demanding is the work requested in `prompt`?",
						criteria: {
							trivial: "A quick question, a lookup, or a one-line change",
							standard: "Ordinary features, fixes, reviews, writing or research",
							hard: "Subtle design, cross-cutting changes, security, data migrations, or hard debugging",
						},
					},
					risky: {
						type: "bool",
						instructions:
							"Does doing `prompt` touch money, auth or permissions, user data isolation, the database schema, production, publishing, secrets, dependencies, or irreversible deletion?",
						criteria: { true: "Risky", false: "Safe" },
					},
				},
			},
			{ signal: request.signal },
		);
		if (result.stopReason !== "stop") return { level: "standard", risky: false };
		return decideLevel(result.answers.difficulty, result.answers.risky);
	} catch {
		return { level: "standard", risky: false };
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel<RouterState>({
		provider: "northernaut",
		id: "auto",
		name: "Auto (Jev router)",
		thinkingLevels: ["low", "medium", "high"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		async route(request, ctx) {
			if (request.reason === "direct") return routeTo(request, ctx, MODELS.trivial.build);
			const state = request.state;
			if (!state) {
				const { level, confidence, risky } = await rate(request, ctx);
				const model = MODELS[level].plan;
				return routeTo(request, ctx, model, { level, phase: "planning", model, confidence, risky });
			}
			if (request.reason === "user") {
				const rated = await rate(request, ctx);
				const risky = !!state.risky || rated.risky;
				if (isHigher(rated.level, state.level)) {
					const model = MODELS[rated.level].plan;
					return routeTo(request, ctx, model, { level: rated.level, phase: "planning", model, confidence: rated.confidence, risky });
				}
				if (risky !== !!state.risky) return routeTo(request, ctx, state.model, { ...state, risky });
			}
			if (state.phase === "planning" && editedThisTurn(request.messages)) {
				const model = MODELS[state.level].build;
				return routeTo(request, ctx, model, { ...state, phase: "implementation", model });
			}
			return routeTo(request, ctx, state.model);
		},
	});
}
