import { performance } from "node:perf_hooks";

/** A fixed workload of the gate's kind: split a long command into words and test each with a regex. */
const work = () => {
	const words = "src/a.ts ".repeat(20000);
	let n = 0;
	for (let i = 0; i < 10; i++) n += words.split(" ").filter((w) => /^src\/[a-z]+\.ts$/.test(w)).length;
	return n;
};

/**
 * A fixed workload of the matcher's kind (globMatcher): step a set of states, kept in typed arrays, along a long text. Its cost
 * against the regex workload differs by CPU (about 4 times on an Apple M-series chip), so a typed-array test is measured with it.
 */
const loop = () => {
	const states = 64;
	let at = new Uint8Array(states + 1);
	at[0] = 1;
	let n = 0;
	for (let r = 0; r < 6; r++) {
		for (let c = 0; c < 5000; c++) {
			const next = new Uint8Array(states + 1);
			for (let i = 0; i < states; i++) if (at[i] && (i + c) % 3 !== 0) next[i + 1] = next[i] = 1;
			at = next;
			n += at[c % states];
		}
	}
	return n;
};
export type Workload = "regex" | "loop";

/** One unit: the best of 3 runs of a workload, in ms. About 15-20 ms on a fast idle machine; more on a slow or loaded one. */
export function speedUnit(kind: Workload = "regex"): number {
	const took: number[] = [];
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		if (kind === "loop") loop();
		else work();
		took.push(performance.now() - start);
	}
	return Math.min(...took);
}

/**
 * Runs `fn` and gives its time in units of this machine's speed, measured just before and just after it, so the load that slows the
 * call slows the unit too (#117). A fixed limit in ms fails on a loaded Windows runner; a limit in units fails only when the code is
 * slower. The ratio differs by OS and CPU (up to about 2 times), so each test sets its limit at about 4 times the highest ratio
 * seen on Linux, Windows and an Apple M-series Mac, and below 10 times the lowest: a version 10 times slower still fails.
 */
export async function timeInUnits<T>(fn: () => T | Promise<T>, kind: Workload = "regex"): Promise<{ result: T; ms: number; units: number }> {
	const before = speedUnit(kind);
	const start = performance.now();
	const result = await fn();
	const ms = performance.now() - start;
	const unit = Math.max(before, speedUnit(kind));
	return { result, ms, units: ms / unit };
}
