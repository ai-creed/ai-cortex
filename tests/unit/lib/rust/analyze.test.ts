import { describe, expect, it, onTestFinished, vi } from "vitest";
import { analyze, targets } from "../../../helpers/rust-analyze.js";

const BAD = "src/bad.rs";

// Stands for a defect that only the code of one file sets off.
const failOn = vi.hoisted(() => ({ step: "" }));
const failing = <A extends [{ file: string }, ...unknown[]], R>(
	step: string,
	real: (...args: A) => R,
): ((...args: A) => R) => {
	return (...args) => {
		if (failOn.step === step && args[0].file === "src/bad.rs")
			throw new RangeError("Maximum call stack size exceeded");
		return real(...args);
	};
};

vi.mock("../../../../src/lib/rust/tracker.js", async (original) => {
	const real =
		await original<typeof import("../../../../src/lib/rust/tracker.js")>();
	return { ...real, trackFile: failing("tracker", real.trackFile) };
});
vi.mock("../../../../src/lib/rust/sweep.js", async (original) => {
	const real =
		await original<typeof import("../../../../src/lib/rust/sweep.js")>();
	return { ...real, sweepCalls: failing("calls", real.sweepCalls) };
});
vi.mock("../../../../src/lib/rust/values.js", async (original) => {
	const real =
		await original<typeof import("../../../../src/lib/rust/values.js")>();
	return { ...real, sweepValues: failing("values", real.sweepValues) };
});
vi.mock("../../../../src/lib/rust/refs.js", async (original) => {
	const real =
		await original<typeof import("../../../../src/lib/rust/refs.js")>();
	return { ...real, syntaxRefs: failing("syntax", real.syntaxRefs) };
});

describe("a step that throws on one file", () => {
	// The tracker says nothing, since the sweeps then show the calls of the file as unproved.
	it.each<[string, string | null]>([
		["tracker", null],
		["calls", "call sweep"],
		["values", "value sweep"],
		["syntax", "reference pass"],
	])(
		"leaves the rows of the other files, and names what was lost: %s",
		async (step, named) => {
			failOn.step = step;
			const written = vi
				.spyOn(process.stderr, "write")
				.mockImplementation(() => true);
			onTestFinished(() => written.mockRestore());
			const b = await analyze({
				"src/lib.rs":
					"mod bad;\npub fn go() {}\nstruct S;\nfn f(s: S) { go(); }\n",
				[BAD]: "pub fn g() {}\n",
			});
			expect(targets(b, "src/lib.rs::f", "go")).toEqual(["src/lib.rs::go"]);
			expect(b.refs!.some((r) => r.kind === "type")).toBe(true);
			expect(b.symbols.map((s) => s.name)).toContain("g");
			expect(written.mock.calls.map(([line]) => line)).toEqual(
				named
					? [
							`ai-cortex: Rust ${named} failed in ${BAD}: RangeError: Maximum call stack size exceeded\n`,
						]
					: [],
			);
		},
	);
});
