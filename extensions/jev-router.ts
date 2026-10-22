/**
 * Northernaut router: `northernaut/auto`.
 *
 * Jev rates the first user message of a session (trivial / standard / hard) and picks the
 * planning model. After the first successful edit or write, work moves to the implementation
 * model, once, so the session accepts a single prompt-cache miss. The level is router state.
 *
 *   trivial  -> Haiku throughout
 *   standard -> Sonnet throughout
 *   hard     -> plan on Opus, implement on Sonnet
 *
 * Risky work (auth, money, data isolation, schema, production, deps) is never trivial.
 *
 * Models come from GitHub Copilot. Jev unavailable or unsure about "trivial" -> standard.
 * Usage: pi --model northernaut/auto
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const PROVIDER = "github-copilot";
const MODELS = {
	trivial: { plan: "claude-haiku-5.5", build: "claude-haiku-5.5" },
	standard: { plan: "claude-sonnet-5.5", build: "claude-sonnet-5.5" },
	hard: { plan: "claude-opus-5.5", build: "claude-sonnet-5.5" },
} as const;
type Level = keyof typeof MODELS;

const EDIT_TOOLS = new Set(["edit", "write"]);

interface RouterState {
	level: Level;
	phase: "planning" | "implementation";
	model: string;
	confidence?: number;
}
type Request = ModelRouteRequest<RouterState>;

function routeTo(request: Request, ctx: ExtensionContext, id: string, state?: RouterState): ModelRoute<RouterState> {
	const model = ctx.modelRegistry.find(PROVIDER, id);
	if (!model) throw new Error(`Model ${PROVIDER}/${id} is not available`);
	return { model, thinkingLevel: request.thinkingLevel, state };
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

async function rate(request: Request, ctx: ExtensionContext): Promise<{ level: Level; confidence?: number }> {
	const jev = ctx.modelRegistry.findOfType("classifier", "typesafe", "jev-latest");
	if (!jev) return { level: "standard" };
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
		const a = result.stopReason === "stop" ? result.answers.difficulty : undefined;
		if (a?.type !== "choice") return { level: "standard" };
		const risky = result.answers.risky;
		// Incomplete or risky classification is never trivial.
		if (a.choice === "trivial" && (risky?.type !== "bool" || risky.probability >= 0.5)) return { level: "standard", confidence: a.confidence };
		if (a.choice === "trivial" && a.confidence < 0.8) return { level: "standard", confidence: a.confidence };
		return { level: a.choice as Level, confidence: a.confidence };
	} catch {
		return { level: "standard" };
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
				const { level, confidence } = await rate(request, ctx);
				const model = MODELS[level].plan;
				return routeTo(request, ctx, model, { level, phase: "planning", model, confidence });
			}
			if (state.phase === "planning" && editedThisTurn(request.messages)) {
				const model = MODELS[state.level].build;
				return routeTo(request, ctx, model, { ...state, phase: "implementation", model });
			}
			return routeTo(request, ctx, state.model);
		},
	});
}
