import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	type BlastExtra,
	type BlastRadiusResult,
	type BlastTier,
	queryBlastRadius,
	queryBlastRadiusDb,
} from "../../../src/lib/blast-radius.js";
import {
	type EdgeSource,
	type LinkedCall,
	walkRustCallers,
} from "../../../src/lib/blast-walk.js";
import { transcodeCacheToDb } from "../../../src/lib/cache-store-sqlite.js";
import type {
	CallEdge,
	RepoCache,
	SymbolNode,
	TraitImplRow,
} from "../../../src/lib/models.js";
import { makeTempRoot } from "../../helpers/git-repos.js";
import { indexFixture } from "../../helpers/index-fixture.js";

const W = "crates/core/src/walk.rs";

let root: string;
let cache: RepoCache;
let dbPath: string;

beforeAll(async () => {
	root = makeTempRoot("bw-");
	({ cache, dbPath } = await indexFixture("rust-workspace", root));
});
afterAll(() => {
	if (root) fs.rmSync(root, { recursive: true, force: true });
});

const tiersOf = (tiers: BlastTier[] | undefined): string[] =>
	(tiers ?? []).flatMap((t) =>
		t.hits.map(
			(h) =>
				`${h.hop} ${h.file}::${h.qualifiedName}${h.via ? ` via ${h.via}` : ""}`,
		),
	);
const tiers = (r: BlastRadiusResult): string[] => tiersOf(r.tiers);
const via = (r: BlastRadiusResult): string[] =>
	tiersOf(r.callersViaTrait?.tiers);

const key = (name: string): string =>
	name.includes("::") ? name : `a.rs::${name}`;

const call = (
	from: string,
	to: string,
	more: Partial<CallEdge> = {},
): CallEdge => ({
	from: key(from),
	to: to.startsWith("::") && !to.includes(".rs") ? to : key(to),
	kind: "call",
	...more,
});

const dyn = (from: string, to: string): CallEdge =>
	call(from, to, { traitDispatch: true });

const impl = (method: string, trait: string): TraitImplRow => ({
	methodKey: key(method),
	traitName: "Storage",
	traitMethodKey: key(trait),
});

function blast(
	target: string,
	calls: CallEdge[],
	traitImpls: TraitImplRow[] = [],
	maxHops?: number,
): BlastRadiusResult {
	const [file, qualifiedName] = key(target).split("::");
	// A target without a symbol is not indexed, and no answer about one is full.
	const nowhere = { line: 1, column: 1, endLine: 1, endColumn: 1 };
	const symbol: SymbolNode = {
		file,
		qualifiedName,
		name: qualifiedName,
		kind: "method",
		exported: false,
		isDefaultExport: false,
		isDeclarationOnly: false,
		range: nowhere,
		nameRange: nowhere,
	};
	const extra: BlastExtra = {
		symbols: [symbol],
		refs: [],
		imports: [],
		traitImpls,
	};
	return queryBlastRadius(
		{ file, qualifiedName },
		calls,
		[],
		{ maxHops },
		extra,
	);
}

const CHAIN = [
	call("mid", "base"),
	call("Disk.save", "mid"),
	dyn("run", "Storage.save"),
	call("top", "run"),
];
const SAVE = [impl("Disk.save", "Storage.save")];

it("walks through a trait at any hop", () => {
	const r = blast("base", CHAIN, SAVE);
	expect(tiers(r)).toEqual(["1 a.rs::mid", "2 a.rs::Disk.save"]);
	expect(via(r)).toEqual([
		"3 a.rs::run via Storage.save",
		"4 a.rs::top via Storage.save",
	]);
	expect(r.callersViaTrait?.totalAffected).toBe(2);
	expect(r.callersViaTrait?.tiers.map((t) => t.label)).toEqual([
		"transitive callers via trait (3 hops)",
		"transitive callers via trait (4 hops)",
	]);
	expect(r.confidence).toBe("partial");
	expect(via(blast("base", CHAIN, SAVE, 3))).toEqual([
		"3 a.rs::run via Storage.save",
	]);
});

describe("names the nearest trait method", () => {
	it("is the first of two trait steps on the path", () => {
		const calls = [dyn("Far.load", "Storage.save"), dyn("top", "Loader.load")];
		const impls = [
			impl("Disk.save", "Storage.save"),
			impl("Far.load", "Loader.load"),
		];
		expect(via(blast("Disk.save", calls, impls))).toEqual([
			"1 a.rs::Far.load via Storage.save",
			"2 a.rs::top via Storage.save",
		]);
	});

	it.each([
		["the lower file", "a.rs::Zed.save", "b.rs::Ace.save", "Zed.save"],
		[
			"then the lower name",
			"a.rs::Beta.save",
			"a.rs::Alpha.save",
			"Alpha.save",
		],
	])("breaks a tie of two paths by %s", (_, one, other, want) => {
		for (const order of [
			[one, other],
			[other, one],
		]) {
			const calls = order.flatMap((trait, i) => [
				call(`Disk${i}.save`, "base"),
				dyn("run", trait),
			]);
			const impls = order.map((trait, i) => impl(`Disk${i}.save`, trait));
			expect(via(blast("base", calls, impls))).toEqual([
				`2 a.rs::run via ${want}`,
			]);
		}
	});
});

it("prefers tiers over via", () => {
	const r = blast(
		"Disk.save",
		[call("run", "Disk.save"), dyn("run", "Storage.save")],
		SAVE,
	);
	expect(tiers(r)).toEqual(["1 a.rs::run"]);
	expect(r.callersViaTrait).toBeUndefined();
	expect(r.confidence).toBe("full");
});

it("goes on via a trait past a caller that tiers already hold", () => {
	const calls = [
		call("mid", "Disk.save"),
		call("run", "mid"),
		dyn("run", "Storage.save"),
		call("top", "run"),
	];
	const r = blast("Disk.save", calls, SAVE, 2);
	expect(tiers(r)).toEqual(["1 a.rs::mid", "2 a.rs::run"]);
	expect(via(r)).toEqual(["2 a.rs::top via Storage.save"]);
});

it("ends on cycles and never lists the target", () => {
	const loop = [call("b", "a"), call("a", "b")];
	expect(tiers(blast("a", loop, [], 100))).toEqual(["1 a.rs::b"]);
	const own = blast("Tr.go", [dyn("Tr.go", "Tr.go")], [], 100);
	expect([tiers(own), via(own)]).toEqual([[], []]);
	const above = blast(
		"base",
		[call("Tr.go", "base"), dyn("Tr.go", "Tr.go")],
		[],
		100,
	);
	expect([tiers(above), via(above)]).toEqual([["1 a.rs::Tr.go"], []]);
	const through = blast(
		"base",
		[call("Disk.save", "base"), dyn("Disk.save", "Storage.save")],
		SAVE,
		100,
	);
	expect([tiers(through), via(through)]).toEqual([["1 a.rs::Disk.save"], []]);
});

it("counts every linked call at a trait's method that is reached again above itself", () => {
	const calls = [
		dyn("run", "Tr.go"),
		call("run", "Tr.go", { toDef: 0 }),
		call("Tr.go", "run"),
		dyn("Disk.go", "Tr.go"),
		call("top", "Disk.go"),
	];
	const r = blast("Tr.go", calls, [impl("Disk.go", "Tr.go")]);
	expect(tiers(r)).toEqual(["1 a.rs::Disk.go", "1 a.rs::run", "2 a.rs::top"]);
	expect(via(r)).toEqual([]);
	expect(r.unresolvedEdges).toBe(0);
});

it("lists a caller at its hop via the trait when the trait's method is reached above an implementing target", () => {
	const calls = [call("Storage.save", "Disk.save"), dyn("run", "Storage.save")];
	const r = blast("Disk.save", calls, SAVE);
	expect(tiers(r)).toEqual(["1 a.rs::Storage.save"]);
	expect(via(r)).toEqual(["1 a.rs::run via Storage.save"]);
});

it("steps only between the definitions of a call and a trait row", () => {
	const calls = [
		call("X.save", "base", { fromDef: 2 }),
		call("inherent", "X.save", { toDef: 1 }),
		call("named", "X.save", { toDef: 2 }),
		call("unsure", "X.save", { toDef: 0 }),
		dyn("run", "Storage.save"),
	];
	const r = blast("base", calls, [
		{ ...impl("X.save", "Storage.save"), methodDef: 2 },
	]);
	expect(tiers(r)).toEqual(["1 a.rs::X.save", "2 a.rs::named"]);
	expect(via(r)).toEqual(["2 a.rs::run via Storage.save"]);
	expect(r.unresolvedEdges).toBe(1);
});

const source = (calls: LinkedCall[], asked: string[] = []): EdgeSource => ({
	callsTo: (to) => {
		asked.push(to);
		return calls.filter((c) => c.to === to);
	},
	traitImplsOf: () => [],
});

const linked = (from: string, to: string, more: Partial<LinkedCall> = {}) => ({
	from: key(from),
	to: key(to),
	traitDispatch: false,
	...more,
});

it("lists the calls it keeps out, the shared names up to maxHops", () => {
	const shared = linked("s", "mid", { toDef: 0 });
	const both = linked("d", "mid", { toDef: 0, traitDispatch: true });
	const kept = linked("k", "base", { traitDispatch: true });
	const calls = source([
		linked("base", "t"),
		linked("mid", "base"),
		shared,
		both,
		kept,
		linked("u", "t", { toDef: 0 }),
	]);
	const walk = walkRustCallers(key("t"), calls, 3);
	// `mid` is at hop 2, so what calls it is a hop too far for `maxHops` 2.
	expect(walkRustCallers(key("t"), calls, 2).sharedName).toEqual([]);
	expect(walk.sharedName).toEqual([shared, both]);
	expect(walk.keptOut).toEqual([kept]);
	expect(walk.proved.map((r) => r.key)).toEqual(["base", "u", "mid"].map(key));
});

it("asks for the calls of a definition once, however many paths reach it", () => {
	const calls: LinkedCall[] = [];
	for (let i = 0; i < 20; i++)
		for (const from of ["l", "r"])
			for (const to of ["l", "r"])
				calls.push(linked(`${from}${i + 1}`, `${to}${i}`));
	calls.push(linked("l0", "t"), linked("r0", "t"));
	const asked: string[] = [];
	walkRustCallers(key("t"), source(calls, asked), 100);
	expect(asked).toHaveLength(new Set(asked).size);
});

it("goes through a trait method's calls once a hop, however many implement it", () => {
	const impls = Array.from({ length: 20 }, (_, i) =>
		impl(`T${i}.save`, "Storage.save"),
	);
	let reads = 0;
	const calls: LinkedCall[] = Array.from({ length: 30 }, (_, i) => ({
		...linked(`run${i}`, "Storage.save"),
		get traitDispatch() {
			reads++;
			return true;
		},
	}));
	for (let i = 0; i < 20; i++) calls.push(linked(`T${i}.save`, "t"));
	const walk = walkRustCallers(
		key("t"),
		{
			callsTo: (to) => calls.filter((c) => c.to === to),
			traitImplsOf: (method) => impls.filter((r) => r.methodKey === method),
		},
		5,
	);
	expect(walk.viaTrait).toHaveLength(30);
	expect(reads).toBe(30);
});

describe("a trait call whose definition is not known", () => {
	const unsure = linked("run", "Storage.save", {
		toDef: 0,
		traitDispatch: true,
	});
	const known = linked("knows", "Storage.save", {
		toDef: 1,
		traitDispatch: true,
	});
	const walk = (
		target: string,
		calls: LinkedCall[],
		impls: TraitImplRow[] = SAVE,
		maxHops = 5,
	) => {
		const found = walkRustCallers(
			key(target),
			{
				...source(calls),
				traitImplsOf: (method) => impls.filter((r) => r.methodKey === method),
			},
			maxHops,
		);
		const names = (reached: { key: string; hop: number }[]) =>
			reached.map((r) => `${r.hop} ${r.key.slice(6)}`);
		return {
			proved: names(found.proved),
			via: names(found.viaTrait),
			shared: found.sharedName,
		};
	};
	const calls = [
		linked("Disk.save", "helper"),
		linked("Mem.save", "helper"),
		unsure,
		known,
		linked("top", "run"),
	];

	it("ends the walk above the target, as one shared name", () => {
		const impls = [...SAVE, impl("Mem.save", "Storage.save")];
		expect(walk("helper", calls, impls)).toEqual({
			proved: ["1 Disk.save", "1 Mem.save"],
			via: ["2 knows"],
			shared: [unsure],
		});
		expect(walk("helper", calls, impls, 1).shared).toEqual([]);
	});

	it("is followed from the target, and is then no shared name", () => {
		const above = [
			...calls,
			linked("Mem.save", "Disk.save"),
			linked("Storage.save", "Disk.save", { fromDef: 1 }),
		];
		for (const all of [calls, above]) {
			const impls = [...SAVE, impl("Mem.save", "Storage.save")];
			const found = walk("Disk.save", all, impls);
			expect(found.via).toEqual(["1 run", "1 knows", "2 top"]);
			expect(found.shared).toEqual([]);
		}
	});

	it("is a proved caller of the trait's method, and no shared name above it", () => {
		const own = [...calls, linked("Disk.save", "Storage.save")];
		const found = walk("Storage.save", own);
		expect(found.proved).toEqual(["1 run", "1 knows", "1 Disk.save", "2 top"]);
		expect(found.shared).toEqual([]);
	});

	it("is one shared name when the trait's method is reached as well", () => {
		const both = [...calls, linked("Storage.save", "helper", { fromDef: 1 })];
		expect(walk("helper", both).shared).toEqual([unsure]);
	});
});

it("without extra data keeps today's fields and counts kept-out calls", () => {
	const r = queryBlastRadius(
		{ file: W, qualifiedName: "helper_default" },
		cache.calls,
		cache.functions,
	);
	expect(Object.keys(r).sort()).toEqual([
		"confidence",
		"overloadCount",
		"target",
		"tiers",
		"totalAffected",
		"unresolvedEdges",
	]);
	expect(tiers(r)).toEqual([`1 ${W}::Storage.sync`, `2 ${W}::known_sync`]);
	expect([r.unresolvedEdges, r.confidence]).toEqual([1, "partial"]); // run_sync
	const from = queryBlastRadius(
		{ file: "crates/core/src/shared.rs", qualifiedName: "helper_three" },
		cache.calls,
		cache.functions,
	);
	expect([from.unresolvedEdges, from.confidence]).toEqual([1, "partial"]); // entry_from
});

const plain = (r: BlastRadiusResult): unknown =>
	JSON.parse(
		JSON.stringify(r, (name, value) =>
			name === "range" || name === "callSite" ? undefined : value,
		),
	);

it.each([1, 2, 5])(
	"gives the same answer in memory and from the database for every Rust function, maxHops %i",
	(maxHops) => {
		const rust = cache.functions.filter((f) => f.file.endsWith(".rs"));
		expect(rust.length).toBeGreaterThan(50);
		for (const target of rust)
			expect(
				plain(
					queryBlastRadius(
						target,
						cache.calls,
						cache.functions,
						{ maxHops },
						cache,
					),
				),
			).toEqual(plain(queryBlastRadiusDb(dbPath, target, { maxHops })));
	},
);

it("takes the key walk for a target that is not in a .rs file", () => {
	const calls = [
		call("m.ts::mid", "t.ts::target", { toDef: 0, traitDispatch: true }),
		call("p.ts::top", "m.ts::mid", { toDef: 2, traitDispatch: true }),
	];
	const db = path.join(root, "ts.db");
	transcodeCacheToDb({ ...cache, calls, traitImpls: [] }, db);
	const target = { file: "t.ts", qualifiedName: "target" };
	const want = ["1 m.ts::mid", "2 p.ts::top"];
	for (const r of [
		queryBlastRadius(target, calls, []),
		queryBlastRadius(target, calls, [], {}, cache),
		queryBlastRadiusDb(db, target),
	]) {
		expect(tiers(r)).toEqual(want);
		expect([r.unresolvedEdges, r.confidence]).toEqual([0, "full"]);
		expect("callersViaTrait" in r).toBe(false);
	}
});

it("lists the shared names of a caller that only reaches the target through a trait", () => {
	const shared = linked("s", "v", { toDef: 0 });
	const calls = source([linked("v", "trait", { traitDispatch: true }), shared]);
	const walk = walkRustCallers(
		key("t"),
		{
			...calls,
			traitImplsOf: (of) => (of === key("t") ? [impl("t", "trait")] : []),
		},
		3,
	);
	expect(walk.viaTrait.map((r) => r.key)).toEqual([key("v")]);
	expect(walk.sharedName).toEqual([shared]);
});
