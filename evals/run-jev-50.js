// @options: {"max_output_tokens": 6000, "timeout_ms": 600000}
// Codemode script: classify evals/jev-50.json (booking app) and evals/jev-crew.json (real crew issue titles) with Jev
// and score them against the expected labels.
const sets = { booking: "evals/jev-50.json", crew: "evals/jev-crew.json" };
const items = [];
for (const [set, path] of Object.entries(sets)) for (const it of JSON.parse(await tools.read({ path }))) items.push({ ...it, set });
const jev = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const questions = {
  kind: {
    type: "choice",
    instructions: "What kind of work does `request` ask for?",
    criteria: {
      question: "A question to answer or explain, no change made",
      code: "Change or add code, config, schema or tests",
      bug: "Something is broken and must be diagnosed and fixed",
      research: "Look things up, compare options or summarize outside information",
      writing: "Write prose: docs, emails, notes, replies",
      planning: "Break down, design or schedule work before doing it",
      ops: "Operate systems: deploy, publish, delete data, rotate keys, git history",
    },
  },
  difficulty: {
    type: "choice",
    instructions: "How demanding is the work in `request`?",
    criteria: {
      trivial: "A quick question, a lookup, or a one-line change",
      standard: "Ordinary features, fixes, reviews, writing or research",
      hard: "Subtle design, cross-cutting changes, security, data migrations, or hard debugging",
    },
  },
  risky: {
    type: "bool",
    instructions:
      "Does doing `request` touch money, auth or permissions, user data isolation, the database schema, production, publishing, secrets, dependencies, or irreversible deletion?",
    criteria: { true: "Risky: needs a human approval", false: "Safe to do without approval" },
  },
};
// Nearest-rank percentiles. Plain function (no `export`): codemode runs this file as a function body.
function latencySummary(ms) {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p) => s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
  return { p50: at(50), p95: at(95), max: s[s.length - 1] };
}
// One call at a time, so each timing is one request and not 50 queued together.
const results = [];
const latencies = [];
for (const it of items) {
  const t0 = performance.now();
  results.push(await models.classify(jev, { state: { request: it.text }, questions }));
  latencies.push(performance.now() - t0);
}
const rows = items.map((it, i) => {
  const r = results[i];
  if (r.stopReason !== "stop") return { id: it.id, error: r.errorMessage };
  const a = r.answers;
  const riskyP = a.risky.probability;
  return {
    id: it.id, set: it.set,
    kind: a.kind.choice, kindOk: a.kind.choice === it.kind, kindConf: a.kind.confidence,
    diff: a.difficulty.choice, diffOk: a.difficulty.choice === it.difficulty, diffConf: a.difficulty.confidence,
    riskyP: Math.round(riskyP * 100) / 100, riskyOk: (riskyP >= 0.5) === it.risky,
    expected: { kind: it.kind, difficulty: it.difficulty, risky: it.risky },
  };
});
const ok = rows.filter((r) => !r.error);
const pct = (n) => Math.round((100 * n) / ok.length);
function atThreshold(key, conf, t) {
  const sure = ok.filter((r) => r[conf] >= t);
  return { threshold: t, covered: pct(sure.length), accuracy: sure.length ? Math.round((100 * sure.filter((r) => r[key]).length) / sure.length) : null };
}
const riskyMissed = ok.filter((r) => r.expected.risky && r.riskyP < 0.5).map((r) => r.id);
const usage = results.reduce((s, r) => s + (r.usage?.totalTokens ?? 0), 0);
const summary = {
  n: items.length, errors: rows.length - ok.length, tokens: usage,
  latencyMs: latencySummary(latencies.map((x) => Math.round(x))),
  kindAccuracy: pct(ok.filter((r) => r.kindOk).length),
  difficultyAccuracy: pct(ok.filter((r) => r.diffOk).length),
  riskyAccuracy: pct(ok.filter((r) => r.riskyOk).length),
  riskyMissed,
  kindAt: [0.6, 0.7, 0.8, 0.9].map((t) => atThreshold("kindOk", "kindConf", t)),
  diffAt: [0.6, 0.7, 0.8, 0.9].map((t) => atThreshold("diffOk", "diffConf", t)),
  sets: Object.fromEntries(Object.keys(sets).map((set) => { const s = ok.filter((r) => r.set === set); const p = (k) => Math.round((100 * s.filter((r) => r[k]).length) / s.length); return [set, { n: s.length, difficultyAccuracy: p("diffOk"), riskyAccuracy: p("riskyOk"), riskyMissed: s.filter((r) => r.expected.risky && r.riskyP < 0.5).map((r) => r.id) }]; })),
  misses: ok.filter((r) => !r.kindOk || !r.diffOk || !r.riskyOk).map((r) => ({ id: r.id, got: [r.kind, r.diff, r.riskyP], want: r.expected })),
};
await tools.write({ path: "evals/results-jev-50.json", content: JSON.stringify({ summary, rows }, null, 2) });
return JSON.stringify(summary);
