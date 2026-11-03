// Test helper, not product code: a Pi extension that replaces the model with a scripted one.
// Copied on purpose from crew's tests/e2e/faux.ts (each repo tests alone).
import { readFileSync } from "node:fs";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Reply = { text: string } | { tool: string; args: Record<string, unknown> };

export default function (pi: ExtensionAPI) {
	const script: Record<string, Reply[]> = JSON.parse(readFileSync(process.env.CREW_FAUX_SCRIPT ?? "", "utf8"));
	const replies = script[process.env.CREW_ROLE ?? ""] ?? [];
	for (const provider of ["fauxa", "fauxb"]) {
		const core = createFauxCore({ api: "faux", provider, models: [{ id: "m1" }] });
		core.setResponses(
			replies.map((r) =>
				"tool" in r
					? fauxAssistantMessage(fauxToolCall(r.tool, r.args), { stopReason: "toolUse" } as never)
					: fauxAssistantMessage(r.text),
			),
		);
		pi.registerProvider(provider, {
			baseUrl: "http://faux.invalid",
			apiKey: "faux",
			api: "faux" as never,
			streamSimple: core.streamSimple as never,
			models: [{ id: "m1", name: "m1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }] as never,
		});
	}
}
