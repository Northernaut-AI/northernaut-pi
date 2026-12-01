import { performance } from "node:perf_hooks";

/** A fixed workload of the gate's kind: split a long command into words and test each with a regex. */
const work = () => {
	const words = "src/a.ts ".repeat(20000);
	let n = 0;
	for (let i = 0; i < 10; i++) n += words.split(" ").filter((w) => /^src\/[a-z]+\.ts$/.test(w)).length;
	return n;
};

/** One unit: the best of 3 runs of `work`, in ms. About 15-20 ms on a fast idle machine; more on a slow or loaded one. */
export function speedUnit(): number {
	const took: number[] = [];
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		work();
		took.push(performance.now() - start);
	}
	return Math.min(...took);
}

/**
 * Runs `fn` and gives its time in units of this machine's speed, measured just before and just after it, so the load that slows the
 * call slows the unit too (#117). A fixed limit in ms fails on a loaded Windows runner; a limit in units fails only when the code is
 * slower. The ratio differs by OS and CPU (up to about 2 times), so each test sets its limit at about 4 times the highest ratio
 * seen on Linux, Windows and an Apple M-series Mac, and below 10 times the lowest: a version 10 times slower still fails. A test
 * whose code differs in kind from this workload (the glob matcher's typed-array loop) checks growth with input size instead.
 */
export async function timeInUnits<T>(fn: () => T | Promise<T>): Promise<{ result: T; ms: number; units: number }> {
	const before = speedUnit();
	const start = performance.now();
	const result = await fn();
	const ms = performance.now() - start;
	const unit = Math.max(before, speedUnit());
	return { result, ms, units: ms / unit };
}
