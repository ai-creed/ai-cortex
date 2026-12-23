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
