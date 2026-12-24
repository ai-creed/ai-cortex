/**
 * Starts a clock of the CPU time of this process, in milliseconds. A limit on it holds on a loaded machine, where one
 * on wall time fails.
 */
export function cpuTimer(): () => number {
	const started = process.cpuUsage();
	return () => {
		const { user, system } = process.cpuUsage(started);
		return (user + system) / 1000;
	};
}

/** The least CPU time that `run` takes in three rounds: what else runs, such as the garbage collector, only adds. */
export async function leastTime(run: () => unknown): Promise<number> {
	let least = Infinity;
	for (let round = 0; round < 3; round++) {
		// The test runner takes a worker for dead that does not answer for a minute.
		await new Promise((resolve) => setImmediate(resolve));
		const spent = cpuTimer();
		await run();
		least = Math.min(least, spent());
	}
	return least;
}

/**
 * How many times the CPU time of `run` grows when its size grows fourfold: about 4 when each part is read once, and 16
 * or more when each part is read once per other part.
 */
export async function growth(
	run: (size: number) => unknown,
	size: number,
): Promise<number> {
	await run(size);
	const small = await leastTime(() => run(size));
	return (await leastTime(() => run(4 * size))) / small;
}
