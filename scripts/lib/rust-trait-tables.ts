/**
 * Writes src/lib/rust/std-names.ts and dep-traits.ts from the source of std and of common dependencies:
 *
 *   pnpm exec tsx scripts/lib/rust-trait-tables.ts <std library folder> <cargo registry src folder> [--json]
 *
 * With --json it prints what it read and writes nothing. It reads tokens, not syntax trees, because the Rust grammar
 * does not know `const trait`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import { lexRust } from "../../src/lib/rust/lexer.js";
import { STD_MODULES } from "../../src/lib/rust/prelude.js";

// The std source holds no version of its own, so it is named here and changes with the folder that is read.
const RUSTC = "1.100.1";

// The first crate gives the version; the others are the ones it is made of.
const CRATES: Record<string, string[]> = {
	anyhow: ["anyhow-1.0.105"],
	chrono: ["chrono-0.4.45"],
	clap: [
		"clap-4.6.10",
		"clap_builder-4.6.10",
		"clap_derive-4.6.9",
		"clap_lex-1.1.2",
		"anstyle-1.0.15",
	],
	serde: ["serde-1.0.230", "serde_core-1.0.230", "serde_derive-1.0.230"],
	serde_json: ["serde_json-1.0.157"],
	tempfile: ["tempfile-3.27.0"],
	thiserror: ["thiserror-2.0.21", "thiserror-impl-2.0.21"],
	toml: ["toml-0.8.23"],
	uuid: ["uuid-1.29.3"],
	"wait-timeout": ["wait-timeout-0.2.1"],
};

const STD_DIRS = ["core", "alloc", "std"];
const SKIPPED_DIRS =
	/^(tests|benches|examples|core_arch|core_simd|portable-simd)$/;
const POINTERS = [
	"Box",
	"Rc",
	"Arc",
	"Cow",
	"Pin",
	"MutexGuard",
	"RwLockReadGuard",
	"RwLockWriteGuard",
	"Ref",
	"RefMut",
	"ManuallyDrop",
	"LazyLock",
	"LazyCell",
];
// Their first generic argument is a lifetime.
const WITH_LIFETIME = new Set([
	"Cow",
	"MutexGuard",
	"RwLockReadGuard",
	"RwLockWriteGuard",
	"Ref",
	"RefMut",
]);
// Bounds that every type behind a pointer or a reference meets well enough.
const NEUTRAL = new Set(["Sized", "PointeeSized", "MetaSized", "ToOwned"]);
const ID = /^[A-Za-z_]\w*$/;

type Form = "value" | "ref" | "mut" | "other";
type Methods = Record<string, Form>;
type Lists = Record<string, string[]>;
type TraitInfo = {
	module: string;
	unstable: Set<string>;
	stableSomewhere: Set<string>;
	supers: string[];
	stable: boolean;
};
type Read = {
	traits: Record<string, Methods>;
	info: Record<string, TraitInfo>;
	blankets: [bounds: string[], trait: string][];
	uses: [path: string[], name: string][];
	modules: Set<string>;
	selfMethods: Set<string>;
};
type Holding = "always" | "whenInner" | "maybe";
type Own = {
	methods: Methods;
	maybeMethods: Methods;
	traits: Record<string, Holding>;
};

function sourceFiles(dir: string): string[] {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory())
			return SKIPPED_DIRS.test(entry.name) ? [] : sourceFiles(full);
		return entry.name.endsWith(".rs") && !/^tests?\.rs$/.test(entry.name)
			? [full]
			: [];
	});
}

const cache = new Map<string, string[]>();
function tokensOf(file: string): string[] {
	let tokens = cache.get(file);
	if (!tokens) {
		tokens = lexRust(fs.readFileSync(file, "utf8")).map((token) => token.text);
		cache.set(file, tokens);
	}
	return tokens;
}

/** The index after the bracket that closes the one at `at`. */
function close(t: string[], at: number): number {
	const open = t[at];
	const closer = { "<": ">", "(": ")", "[": "]", "{": "}" }[open];
	let depth = 0;
	let i = at;
	for (; i < t.length; i++) {
		if (t[i] === open) depth++;
		else if (
			t[i] === closer &&
			!(closer === ">" && /^[-=]$/.test(t[i - 1])) &&
			--depth === 0
		)
			return i + 1;
	}
	return i;
}

/** How the parameter list that opens at `at` takes `self`; null without `self`. */
function selfForm(t: string[], at: number): Form | null {
	let n = at + 1;
	while (t[n] === "#") n = close(t, n + 1);
	if (t[n] === "&") {
		n++;
		if (ID.test(t[n]) && t[n] !== "self" && t[n] !== "mut") n++;
		if (t[n] === "mut" && t[n + 1] === "self") return "mut";
		return t[n] === "self" ? "ref" : null;
	}
	if (t[n] === "mut") n++;
	if (t[n] !== "self") return null;
	return t[n + 1] === ":" ? "other" : "value";
}

/** The index of the parameter list of the `fn` at `at`, or -1. */
function parameters(t: string[], at: number): number {
	let n = at + 2;
	if (t[n] === "<") n = close(t, n);
	return t[n] === "(" ? n : -1;
}

/** The `self` form of the `fn` at `at`, or null when it is no method. */
function methodForm(t: string[], at: number): Form | null {
	if (t[at] !== "fn" || !ID.test(t[at + 1] ?? "")) return null;
	const list = parameters(t, at);
	return list > 0 ? selfForm(t, list) : null;
}

/** The trait names among the bounds in `from..to`. */
function boundNames(t: string[], from: number, to: number): string[] {
	const names: string[] = [];
	for (let n = from; n < to; n++) {
		if (t[n] === "<" || t[n] === "(") n = close(t, n) - 1;
		else if (
			ID.test(t[n]) &&
			t[n + 1] !== ":" &&
			t[n - 1] !== "?" &&
			/^[A-Z]/.test(t[n])
		)
			names.push(t[n]);
	}
	return names;
}

/** The names that a `use` tree from `at` brings, each with the path to it. */
function useLeaves(
	t: string[],
	at: number,
	prefix: string[],
): { leaves: Read["uses"]; end: number } {
	const segments = [...prefix];
	for (let i = at; ; i++) {
		if (t[i] === "{") {
			const end = close(t, i);
			const leaves: Read["uses"] = [];
			i++;
			while (i < end - 1) {
				const inner = useLeaves(t, i, segments);
				leaves.push(...inner.leaves);
				i = inner.end;
				if (t[i] === ",") i++;
			}
			return { leaves, end };
		}
		if (t[i] === "*") return { leaves: [[segments, "*"]], end: i + 1 };
		if (t[i] === "as") return { leaves: [[segments, t[i + 1]]], end: i + 2 };
		if ([";", ",", "}"].includes(t[i]) || i >= t.length)
			return {
				leaves: segments.length
					? [[segments, segments[segments.length - 1]]]
					: [],
				end: i,
			};
		if (ID.test(t[i])) segments.push(t[i]);
	}
}

/** `impl<T: A> B for T` at `at`: the bounds on the parameter and the trait. */
function blanketImpl(t: string[], at: number): [string[], string] | null {
	const generics = close(t, at + 1);
	const params = new Map<string, string[]>();
	let n = at + 2;
	while (n < generics - 1) {
		let end = n;
		while (end < generics - 1 && t[end] !== ",")
			end = "<([".includes(t[end]) ? close(t, end) : end + 1;
		const name = t[n] === "const" ? n + 1 : n;
		if (ID.test(t[name]))
			params.set(
				t[name],
				t[name + 1] === ":" ? boundNames(t, name + 2, end) : [],
			);
		n = end + 1;
	}
	let end = generics;
	while (end < t.length && !["for", "{", ";"].includes(t[end]))
		end = t[end] === "<" ? close(t, end) : end + 1;
	const target = t[end + 1];
	const after = t[end + 2];
	if (t[end] !== "for" || !params.has(target)) return null;
	if (after !== "{" && after !== "where") return null;
	let trait = end - 1;
	if (t[trait] === ">") {
		trait = generics;
		while (t[trait + 1] !== "<") trait++;
	}
	const bounds = [...params.get(target)!];
	if (after === "where") {
		for (let w = end + 3; t[w] !== "{"; w++) {
			if (t[w] !== target || t[w + 1] !== ":") continue;
			let stop = w + 2;
			while (t[stop] !== "," && t[stop] !== "{")
				stop = t[stop] === "<" ? close(t, stop) : stop + 1;
			bounds.push(...boundNames(t, w + 2, stop));
		}
	}
	return [bounds.filter((bound) => bound !== "Sized"), t[trait]];
}

/** Every public trait, blanket impl, `pub use` and method name with `self` in the files under `dirs`. */
function read(
	dirs: string[],
	key: (name: string, file: string) => string = (name) => name,
): Read {
	const out: Read = {
		traits: {},
		info: {},
		blankets: [],
		uses: [],
		modules: new Set(),
		selfMethods: new Set(),
	};
	for (const dir of dirs) {
		for (const file of sourceFiles(dir)) {
			const t = tokensOf(file);
			out.modules.add(path.basename(file, ".rs"));
			out.modules.add(path.basename(path.dirname(file)));
			for (let i = 0; i < t.length; i++) {
				if (t[i] === "mod" && ID.test(t[i + 1])) out.modules.add(t[i + 1]);
				if (t[i] === "pub" && t[i + 1] === "use")
					out.uses.push(...useLeaves(t, i + 2, []).leaves);
				if (methodForm(t, i)) out.selfMethods.add(t[i + 1]);
				if (t[i] === "impl" && t[i + 1] === "<") {
					const blanket = blanketImpl(t, i);
					if (blanket) out.blankets.push(blanket);
				}
				if (t[i] === "trait") readTrait(out, t, i, dir, file, key);
			}
		}
	}
	return out;
}

function readTrait(
	out: Read,
	t: string[],
	at: number,
	dir: string,
	file: string,
	key: (name: string, file: string) => string,
): void {
	if (!ID.test(t[at + 1] ?? "") || t[at - 1] === "." || t[at - 1] === "$")
		return;
	let isPublic = false;
	let stable = false;
	for (let b = at - 1; b >= 0 && !["}", ";", "{"].includes(t[b]); b--) {
		if (t[b] === "pub") isPublic = true;
		if (t[b] === "stable") stable = true;
	}
	let j = at + 2;
	if (t[j] === "<") j = close(t, j);
	let boundsEnd = j;
	while (!["{", ";", "=", "where"].includes(t[boundsEnd]))
		boundsEnd = t[boundsEnd] === "<" ? close(t, boundsEnd) : boundsEnd + 1;
	const supers = t[j] === ":" ? boundNames(t, j + 1, boundsEnd) : [];
	let body = boundsEnd;
	while (!["{", ";", "="].includes(t[body])) body++;
	if (!isPublic) return;

	const name = key(t[at + 1], file);
	const methods = (out.traits[name] ??= {});
	const before = out.info[name];
	const info: TraitInfo = {
		module:
			before?.module ??
			path.relative(dir, file).replace(/\.rs$/, "").split(path.sep)[0],
		unstable: before?.unstable ?? new Set(),
		stableSomewhere: before?.stableSomewhere ?? new Set(),
		supers: supers.filter((bound) => bound !== "Sized"),
		stable: stable || Boolean(before?.stable),
	};
	out.info[name] = info;
	if (t[body] !== "{") return;
	const end = close(t, body);
	for (let k = body + 1; k < end - 1; k++) {
		if (t[k] === "{") {
			k = close(t, k) - 1;
			continue;
		}
		const form = methodForm(t, k);
		if (!form) continue;
		let unstable = false;
		for (let q = k; q > body && t[q] !== "}" && t[q] !== ";"; q--)
			if (t[q] === "unstable") unstable = true;
		const method = t[k + 1];
		(unstable ? info.unstable : info.stableSomewhere).add(method);
		methods[method] =
			methods[method] && methods[method] !== form ? "other" : form;
	}
}

/** The names that the invocations of `fmt_refs!`, the only macro that writes impls for references, are given. */
function formatTraits(t: string[]): string[] {
	const names: string[] = [];
	for (let i = 0; i < t.length; i++) {
		if (t[i] === "fmt_refs" && t[i + 1] === "!")
			names.push(
				...t.slice(i + 3, close(t, i + 2) - 1).filter((x) => ID.test(x)),
			);
	}
	return names;
}

/** The bounds on `param` that stand in `from..to`; "?" for one that this cannot read. */
function conditionsOn(
	t: string[],
	param: string,
	trait: string,
	from: number,
	to: number,
): string[] {
	const found: string[] = [];
	for (let k = from; k < to; k++) {
		if (
			t[k] !== param ||
			![":", "::"].includes(t[k + 1]) ||
			!["<", ",", "where", "]", ">"].includes(t[k - 1])
		)
			continue;
		if (t[k + 1] === "::") {
			found.push("?");
			continue;
		}
		const part: string[] = [];
		for (let q = k + 2; q < to && t[q] !== ","; q++) {
			if (t[q] === "<") {
				part.push("<");
				q = close(t, q) - 1;
			} else if (t[q] === ">" && q >= to - 1) break;
			else part.push(t[q]);
		}
		for (const bound of part.join(" ").split(" + ")) {
			const generic = /^(?:\[ const \] |~ const )?(?:\w+ :: )*(\w+) <$/.exec(
				bound.trim(),
			)?.[1];
			if (generic === trait) found.push(trait);
			else
				found.push(/[<(]/.test(bound) ? "?" : bound.trim().split(" ").at(-1)!);
		}
	}
	return found;
}

/**
 * What std gives to `&T`, `&mut T` and each pointer for any `T`: its own methods, and the traits that hold always, when
 * `T` has them, or under another condition.
 */
function ownTraits(dirs: string[], traits: Read["traits"]) {
	const own: Record<string, Own> = Object.fromEntries(
		["&", "&mut", ...POINTERS].map((name) => [
			name,
			{ methods: {}, maybeMethods: {}, traits: {} },
		]),
	);
	const set = (holder: string, trait: string, holding: Holding): void => {
		const known = own[holder].traits;
		known[trait] = known[trait] && known[trait] !== holding ? "maybe" : holding;
	};
	const hasMethods = (trait: string): boolean =>
		Object.keys(traits[trait] ?? {}).length > 0;
	for (const dir of dirs) {
		for (const file of sourceFiles(dir)) {
			const t = tokensOf(file);
			const key = (name: string): string =>
				name !== "Write"
					? name
					: /\/fmt\//.test(file)
						? "fmt::Write"
						: "io::Write";
			const macroNames = formatTraits(t);
			for (let i = 0; i < t.length; i++) {
				if (t[i] === "derive" && t[i + 1] === "(") {
					let e = close(t, i + 1);
					const names = t.slice(i + 2, e - 1).filter((x) => ID.test(x));
					while (
						e < t.length &&
						!["struct", "enum", "union", "{", ";"].includes(t[e])
					)
						e++;
					if (
						POINTERS.includes(t[e + 1]) &&
						/(pin|manually_drop)\.rs$/.test(file)
					)
						for (const name of names)
							if (hasMethods(name)) set(t[e + 1], name, "whenInner");
				}
				if (
					t[i] !== "impl" ||
					!["}", ";", "]", "unsafe", "const", "{", undefined].includes(t[i - 1])
				)
					continue;
				const generics = t[i + 1] === "<" ? close(t, i + 1) : i + 1;
				let head = generics;
				while (head < t.length && !["for", "{", ";", "where"].includes(t[head]))
					head = t[head] === "<" ? close(t, head) : head + 1;
				const isTrait = t[head] === "for";
				const from = isTrait ? head + 1 : generics;
				let body = from;
				while (body < t.length && t[body] !== "{" && t[body] !== ";") body++;

				let holder: string;
				let param: string | null;
				if (t[from] === "&") {
					let k = from + 1;
					if (
						ID.test(t[k]) &&
						t[k] !== "mut" &&
						t[k + 1] !== "where" &&
						(ID.test(t[k + 1]) || t[k + 1] === "&")
					)
						k++;
					holder = "&";
					if (t[k] === "mut") {
						holder = "&mut";
						k++;
					}
					param = ["{", "where"].includes(t[k + 1]) ? t[k] : null;
				} else {
					let k = from;
					while (t[k + 1] === "::") k += 2;
					holder = t[k];
					if (!POINTERS.includes(holder) || t[k + 1] !== "<") continue;
					const end = close(t, k + 1);
					let a = k + 2;
					if (
						WITH_LIFETIME.has(holder) &&
						t[a + 1] === "," &&
						(t[a] === "_" || /^[a-z]\w*$/.test(t[a]))
					)
						a += 2;
					param = [",", ">"].includes(t[a + 1]) && a + 1 < end ? t[a] : null;
				}
				const params = t.slice(i + 1, generics);
				const pinned = holder === "Pin" && !params.includes(param!);
				// An impl for one std type, such as `&Vec<T>`, says nothing about any `T`.
				if (!pinned && (!param || !params.includes(param))) continue;

				let trait = head - 1;
				if (t[trait] === ">") {
					trait = generics;
					while (t[trait + 1] !== "<") trait++;
				}
				const traitName = isTrait ? t[trait] : "";
				const conditions = conditionsOn(t, param!, traitName, i + 1, generics);
				let where = from;
				while (where < body && t[where] !== "where") where++;
				for (let k = where; k < body; k++)
					if (t[k] === "for" || t[k] === "&") conditions.push("?");
				conditions.push(...conditionsOn(t, param!, traitName, where, body));
				// `Pin<&T>`, `Pin<&mut T>` and `Pin<Box<T>>` are for some `Ptr` only.
				if (pinned) conditions.push("?");
				// What a Pin holds always dereferences.
				const rest = conditions.filter(
					(c) => c && !NEUTRAL.has(c) && !(holder === "Pin" && c === "Deref"),
				);

				if (isTrait) {
					if (t.slice(generics, head).includes("!")) continue;
					const fromMacro = t[trait - 1] === "$";
					if (fromMacro && !macroNames.length)
						throw new Error(`unknown macro in ${file}`);
					for (const name of fromMacro ? macroNames : [key(t[trait])]) {
						if (!hasMethods(name) || name === "Drop") continue;
						const others = rest.filter(
							(c) => c !== name && c !== "tr" && key(c) !== name,
						);
						set(
							holder,
							name,
							others.length ? "maybe" : rest.length ? "whenInner" : "always",
						);
					}
				} else if (holder !== "&" && holder !== "&mut") {
					const end = close(t, body);
					for (let k = body + 1; k < end - 1; k++) {
						if (t[k] === "{") {
							k = close(t, k) - 1;
							continue;
						}
						const form = methodForm(t, k);
						if (!form) continue;
						let start = k;
						while (!["fn", "}", "]", ";", "{"].includes(t[start - 1])) start--;
						if (!t.slice(start, k).includes("pub")) continue;
						own[holder][rest.length ? "maybeMethods" : "methods"][t[k + 1]] =
							form;
					}
				}
			}
		}
	}
	return Object.fromEntries(
		Object.entries(own).map(([holder, o]) => {
			const holding = (kind: Holding): string[] =>
				Object.keys(o.traits)
					.filter((name) => o.traits[name] === kind)
					.sort();
			return [
				holder,
				{
					methods: o.methods,
					maybeMethods: o.maybeMethods,
					always: holding("always"),
					whenInner: holding("whenInner"),
					maybe: holding("maybe"),
				},
			];
		}),
	);
}

/** Names of the inherent methods that std writes for `dyn Any` and `dyn Error`, also behind a pointer. */
function dynMethods(dirs: string[]): string[] {
	const out = new Set<string>();
	for (const dir of dirs) {
		for (const file of sourceFiles(dir)) {
			const t = tokensOf(file);
			for (let i = 0; i < t.length; i++) {
				if (t[i] !== "impl" || !["}", ";", "]"].includes(t[i - 1])) continue;
				const g = t[i + 1] === "<" ? close(t, i + 1) : i + 1;
				if (t[g] !== "dyn" && !(POINTERS.includes(t[g]) && t[g + 2] === "dyn"))
					continue;
				let body = g;
				while (t[body] !== "{" && t[body] !== "for") body++;
				if (t[body] === "for") continue;
				const end = close(t, body);
				for (let k = body + 1; k < end - 1; k++) {
					if (t[k] === "{") k = close(t, k) - 1;
					else if (methodForm(t, k)) out.add(t[k + 1]);
				}
			}
		}
	}
	return [...out].sort();
}

/** The index after the item at `at`, which ends with a `;` or with its body. */
function itemEnd(t: string[], at: number): number {
	let i = at;
	while (i < t.length && t[i] !== ";" && t[i] !== "{")
		i = t[i] === "(" || t[i] === "[" ? close(t, i) : i + 1;
	return t[i] === "{" ? close(t, i) : i + 1;
}

/** The variants of the `enum` whose body opens at `at`. */
function variantNames(t: string[], at: number): string[] {
	const names: string[] = [];
	const end = close(t, at) - 1;
	for (let i = at + 1; i < end; i++) {
		while (t[i] === "#") i = close(t, i + 1);
		if (i < end) names.push(t[i]);
		while (i < end && t[i] !== ",")
			i = ["(", "{", "["].includes(t[i]) ? close(t, i) : i + 1;
	}
	return names;
}

/** What a glob of std can bring: the functions and C types in its modules, and the variants of its enums. */
function globbed(dirs: string[]): { lower: Lists; variants: Lists } {
	const byModule: Record<string, Set<string>> = {};
	const variants: Record<string, Set<string>> = {};
	const files = dirs.flatMap((dir) =>
		sourceFiles(dir).map((file) => ({ dir, file })),
	);
	for (const { dir, file } of files) {
		const segments = path
			.relative(dir, file)
			.replace(/\.rs$/, "")
			.split(path.sep);
		// The modules of the float types stand in `num`. The intrinsics of `arch` are in one of the skipped folders.
		const [root, inner] = segments;
		const module = root === "num" && STD_MODULES.has(inner) ? inner : root;
		if (!STD_MODULES.has(module) || ["arch", "prelude"].includes(module))
			continue;
		const lower = (byModule[module] ??= new Set());
		const t = tokensOf(file);
		for (let i = 0; i < t.length; i++) {
			if (["fn", "impl", "trait", "struct", "macro_rules"].includes(t[i]))
				i = itemEnd(t, i) - 1;
			if (t[i] !== "pub" || t[i + 1] === "(") continue;
			let k = i + 1;
			while (/^(const|unsafe|safe|async|extern|".*")$/.test(t[k])) k++;
			if (t[k] === "fn" && ID.test(t[k + 1])) lower.add(t[k + 1]);
			if (t[k] === "use")
				for (const [, name] of useLeaves(t, k + 1, []).leaves)
					if (/^[a-z]/.test(name) && !STD_MODULES.has(name)) lower.add(name);
			if (t[k] !== "enum" || !/^[A-Z]/.test(t[k + 1])) continue;
			while (t[k] !== "{") k++;
			const known = (variants[t[i + 2]] ??= new Set());
			for (const name of variantNames(t, k)) known.add(name);
			i = close(t, k) - 1;
		}
	}
	return {
		lower: sorted(sortedSets(byModule)),
		variants: sorted(sortedSets(variants)),
	};
}

const sorted = <T>(record: Record<string, T>): Record<string, T> =>
	Object.fromEntries(
		Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)),
	);

const sortedSets = (record: Record<string, Set<string>>): Lists =>
	Object.fromEntries(
		Object.entries(record).map(([name, set]) => [name, [...set].sort()]),
	);

/** The traits that a type has because it has another one, both stable. */
function implied(std: Read): { supers: Lists; blankets: Lists } {
	const supers: Record<string, Set<string>> = {};
	const blankets: Record<string, Set<string>> = {};
	const stable = (name: string) => std.info[name]?.stable;
	const add = (
		to: Record<string, Set<string>>,
		from: string,
		trait: string,
	): void => {
		if (
			from !== trait &&
			stable(trait) &&
			Object.keys(std.traits[trait]).length &&
			(from === "*" || stable(from))
		)
			(to[from] ??= new Set()).add(trait);
	};
	for (const [name, info] of Object.entries(std.info))
		for (const bound of info.supers) add(supers, name, bound);
	for (const [bounds, trait] of std.blankets) {
		if (!bounds.length) add(blankets, "*", trait);
		else if (bounds.length === 1 && std.info[bounds[0]])
			add(blankets, bounds[0], trait);
	}
	return { supers: sortedSets(supers), blankets: sortedSets(blankets) };
}

function dependencies(registry: string) {
	const deps: Record<
		string,
		{ version: string; traits: Record<string, Methods>; foreign: string[] }
	> = {};
	for (const [name, folders] of Object.entries(CRATES)) {
		for (const folder of folders)
			if (!fs.existsSync(`${registry}/${folder}/src`))
				throw new Error(`missing ${folder}`);
		const found = read(folders.map((folder) => `${registry}/${folder}/src`));
		const own = new Set([
			"crate",
			"self",
			"super",
			...STD_DIRS,
			...folders.map((f) => f.replace(/-[\d.]+$/, "").replaceAll("-", "_")),
		]);
		const foreign = new Set<string>();
		for (const [from, leaf] of found.uses)
			if (from.length && !own.has(from[0]) && !found.modules.has(from[0]))
				foreign.add(leaf === "*" ? `${from.join("::")}::*` : leaf);
		deps[name] = {
			version: /[\d.]+$/.exec(folders[0])![0],
			traits: sorted(found.traits),
			foreign: [...foreign].sort(),
		};
	}
	return deps;
}

function collect(library: string, registry: string) {
	const dirs = STD_DIRS.map((name) => `${library}/${name}/src`);
	const std = read(dirs, (name, file) =>
		name !== "Write" ? name : /\/fmt\//.test(file) ? "fmt::Write" : "io::Write",
	);
	const { supers, blankets } = implied(std);
	return {
		rustc: RUSTC,
		super: supers,
		blanket: blankets,
		std: sorted(std.traits),
		unstable: Object.fromEntries(
			Object.entries(std.info)
				.map(([name, info]): [string, string[]] => [
					name,
					[...info.unstable].filter((m) => !info.stableSomewhere.has(m)).sort(),
				])
				.filter(([, methods]) => methods.length),
		),
		module: Object.fromEntries(
			Object.entries(std.info)
				.filter(([, info]) => info.stable)
				.map(([name, info]): [string, string] => [name, info.module])
				.sort(),
		),
		dyn: dynMethods(dirs),
		selfMethods: [...std.selfMethods].sort(),
		own: ownTraits(dirs, std.traits),
		globbed: globbed(dirs),
		deps: dependencies(registry),
	};
}

type Tables = ReturnType<typeof collect>;

const text = (value: unknown): string => JSON.stringify(value);
const words = (list: readonly string[]): string =>
	`words(${text(list.join(" "))})`;
const forms = (methods: Methods): string =>
	text(
		Object.entries(methods)
			.map(([name, form]) => `${name}:${form}`)
			.join(" "),
	);
const object = <T>(
	record: Record<string, T>,
	value: (item: T) => string,
): string =>
	`{${Object.entries(record)
		.map(([name, item]) => `${text(name)}: ${value(item)}`)
		.join(",\n")}}`;

const header = (source: string) =>
	[
		"// Generated by scripts/lib/rust-trait-tables.ts; do not edit.",
		"// pnpm exec tsx scripts/lib/rust-trait-tables.ts <std library folder> <cargo registry src folder>",
		`// ${source}`,
	].join("\n");

function stdNames(tables: Tables): string {
	const lists = (record: Lists) =>
		`lists(${object(record, (list) => text(list.join(" ")))})`;
	const unstable = Object.entries(tables.unstable).flatMap(([trait, methods]) =>
		methods.map((method) => `${trait}.${method}`),
	);
	return `${header(`Read from the source of Rust ${tables.rustc}: core, alloc and std.`)}
import { lists, methodForms, traitMethods, words } from "./std-table.js";
import type { OwnTraits, TraitMethods } from "./types.js";

export const STD_TRAITS: TraitMethods = traitMethods(${object(tables.std, forms)});

export const STD_TRAIT_MODULES: ReadonlyMap<string, string> = new Map(Object.entries(${text(tables.module)}));

export const STD_UNSTABLE: ReadonlySet<string> = ${words(unstable)};

export const STD_SELF_METHODS: ReadonlySet<string> = ${words(tables.selfMethods)};

export const STD_DYN_METHODS: ReadonlySet<string> = ${words(tables.dyn)};

/** For each module at the root of std, the names in lower case in it and below besides modules: functions and C types. */
export const STD_LOWER_NAMES: ReadonlyMap<string, readonly string[]> = ${lists(tables.globbed.lower)};

/** The variants of the public enums, together for enums of one name. */
export const STD_VARIANTS: ReadonlyMap<string, readonly string[]> = ${lists(tables.globbed.variants)};

export const SUPERTRAITS: ReadonlyMap<string, readonly string[]> = ${lists(tables.super)};

export const BLANKET_TRAITS: ReadonlyMap<string, readonly string[]> = ${lists(tables.blanket)};

export const OWN_TRAITS: ReadonlyMap<string, OwnTraits> = new Map(Object.entries(${object(
		tables.own,
		(own) =>
			`{methods: methodForms(${forms(own.methods)}), maybeMethods: methodForms(${forms(own.maybeMethods)}), always: ${text(own.always)}, whenInner: ${text(own.whenInner)}, maybe: ${text(own.maybe)}}`,
	)}));
`;
}

function depTraits(tables: Tables): string {
	const versions = Object.values(CRATES).flat().join(", ");
	const entries = Object.entries(tables.deps).map(
		([name, dep]) =>
			`[${text(name)}, {version: ${text(dep.version)}, traits: traitMethods(${object(dep.traits, forms)}), foreign: ${words(dep.foreign)}}]`,
	);
	return `${header(`Read from ${versions}.`)}
import { traitMethods, words } from "./std-table.js";
import type { TraitMethods } from "./types.js";

/** foreign: names that the crate re-exports from a crate that was not read. */
export const DEP_TRAITS: ReadonlyMap<string, { version: string; traits: TraitMethods; foreign: ReadonlySet<string> }> = new Map([
${entries.join(",\n")},
]);
`;
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const [library, registry] = args.filter((arg) => arg !== "--json");
	if (!library || !registry)
		throw new Error("needs the std library folder and the cargo registry");
	const tables = collect(library, registry);
	if (args.includes("--json")) {
		process.stdout.write(`${JSON.stringify(tables)}\n`);
		return;
	}
	const target = path.join(
		path.dirname(fileURLToPath(import.meta.url)),
		"../../src/lib/rust",
	);
	for (const [name, source] of [
		["std-names.ts", stdNames(tables)],
		["dep-traits.ts", depTraits(tables)],
	]) {
		const file = path.join(target, name);
		const config = await prettier.resolveConfig(file);
		fs.writeFileSync(
			file,
			await prettier.format(source, { ...config, filepath: file }),
		);
	}
}

await main();
