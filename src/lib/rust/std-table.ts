import { PRIMITIVES } from "./prelude.js";
import type { SelfForm, TraitMethods, Ty } from "./types.js";

export const words = (list: string): ReadonlySet<string> =>
	new Set(list.split(" ").filter(Boolean));

export const lists = (
	record: Record<string, string>,
): ReadonlyMap<string, readonly string[]> =>
	new Map(
		Object.entries(record).map(([name, list]) => [name, list.split(" ")]),
	);

/**
 * What std has under a name. "alias": what may be another name for a type that has a name in this file. "both": a type that
 * is a value too, or a variant. "macro": nothing but that. "untold": the source that was read does not show it.
 */
export type StdKind =
	| "module"
	| "type"
	| "trait"
	| "alias"
	| "both"
	| "value"
	| "macro"
	| "untold";

/** Stands for all the names of a module that are not listed, where there may be others. */
export const ALL_ELSE = "*";

/** What is in a module or an enum of std. */
export type StdModule = {
	kinds: ReadonlyMap<string, StdKind>;
	macros: ReadonlySet<string>; // also those with the name of something else, as `vec` and `Debug` are
};

export const stdItems = (
	record: Record<string, Partial<Record<StdKind, string>>>,
): ReadonlyMap<string, StdModule> =>
	new Map(
		Object.entries(record).map(([owner, { macro = "", ...others }]) => {
			const macros = words(macro);
			const kinds = new Map<string, StdKind>(
				[...macros].map((name) => [name, "macro"]),
			);
			for (const [kind, list] of Object.entries(others))
				for (const name of words(list)) kinds.set(name, kind as StdKind);
			return [owner, { kinds, macros }];
		}),
	);

/** "clone:ref clone_from:mut" */
export const methodForms = (list: string): ReadonlyMap<string, SelfForm> =>
	new Map(
		[...words(list)].map((entry) => entry.split(":") as [string, SelfForm]),
	);

export const traitMethods = (record: Record<string, string>): TraitMethods =>
	new Map(
		Object.entries(record).map(([name, list]) => [name, methodForms(list)]),
	);

export const POINTERS: ReadonlySet<string> = words(
	"Box Rc Arc Cow Pin MutexGuard RwLockReadGuard RwLockWriteGuard Ref RefMut ManuallyDrop LazyLock LazyCell",
);

// Name, number of type arguments, and the modules that export it. A std type that dereferences may be listed only
// when the lookup knows its target, so every other std path is left unknown.
const TYPES: [string, number, ...string[]][] = [
	["Option", 1, "option"],
	["Result", 2, "result"],
	["Box", 1, "boxed"],
	["String", 0, "string"],
	["Vec", 1, "vec"],
	["VecDeque", 1, "collections", "collections::vec_deque"],
	["LinkedList", 1, "collections", "collections::linked_list"],
	["HashMap", 2, "collections", "collections::hash_map"],
	["HashSet", 1, "collections", "collections::hash_set"],
	["BTreeMap", 2, "collections", "collections::btree_map"],
	["BTreeSet", 1, "collections", "collections::btree_set"],
	["BinaryHeap", 1, "collections", "collections::binary_heap"],
	["Rc", 1, "rc"],
	["rc::Weak", 1, "rc"],
	["Arc", 1, "sync"],
	["Weak", 1, "sync"],
	["Cow", 1, "borrow"],
	["Pin", 1, "pin"],
	["Mutex", 1, "sync", "sync::poison"],
	["RwLock", 1, "sync", "sync::poison"],
	["MutexGuard", 1, "sync", "sync::poison"],
	["RwLockReadGuard", 1, "sync", "sync::poison"],
	["RwLockWriteGuard", 1, "sync", "sync::poison"],
	["OnceLock", 1, "sync"],
	["LazyLock", 1, "sync"],
	["Cell", 1, "cell"],
	["RefCell", 1, "cell"],
	["Ref", 1, "cell"],
	["RefMut", 1, "cell"],
	["OnceCell", 1, "cell"],
	["LazyCell", 1, "cell"],
	["ManuallyDrop", 1, "mem"],
	["Path", 0, "path"],
	["PathBuf", 0, "path"],
	["OsStr", 0, "ffi", "ffi::os_str"],
	["OsString", 0, "ffi", "ffi::os_str"],
	["CStr", 0, "ffi", "ffi::c_str"],
	["CString", 0, "ffi", "ffi::c_str"],
	["Duration", 0, "time"],
	["Instant", 0, "time"],
	["SystemTime", 0, "time"],
	["File", 0, "fs"],
	["Command", 0, "process"],
	["io::Error", 0, "io"],
	["fmt::Error", 0, "fmt"],
	["Formatter", 0, "fmt"],
	["Range", 1, "ops"],
	["RangeFrom", 1, "ops"],
	["RangeFull", 0, "ops"],
	["RangeInclusive", 1, "ops"],
	["RangeTo", 1, "ops"],
	["RangeToInclusive", 1, "ops"],
];

/** The path of a std type without its crate, such as "sync::Arc", to its name and number of type arguments. */
export const STD_TYPES: ReadonlyMap<string, { name: string; arity: number }> =
	new Map(
		TYPES.flatMap(([name, arity, ...modules]) =>
			modules.map(
				(module) =>
					[
						`${module}::${name.slice(name.lastIndexOf(":") + 1)}`,
						{ name, arity },
					] as const,
			),
		),
	);

// Aliases of std types in the dependencies of dep-traits.ts: the path, the package, the version read, the definition
// in its source, and the type, with A and B for the written arguments.
const ALIASES: [string, string, string, string, string][] = [
	[
		"anyhow::Result",
		"anyhow",
		"1.0.105",
		"pub type Result<T, E = Error> = core::result::Result<T, E>",
		"Result<A,B>",
	],
	...["serde_json::Result", "serde_json::error::Result"].map(
		(path): [string, string, string, string, string] => [
			path,
			"serde_json",
			"1.0.157",
			"pub type Result<T> = result::Result<T, Error>",
			"Result<A,?>",
		],
	),
	[
		"clap::error::Result",
		"clap",
		"4.6.10",
		"pub type Result<T, E = Error> = StdResult<T, E>", // in clap_builder, which clap re-exports
		"Result<A,B>",
	],
	...["chrono::ParseResult", "chrono::format::ParseResult"].map(
		(path): [string, string, string, string, string] => [
			path,
			"chrono",
			"0.4.45",
			"pub type ParseResult<T> = Result<T, ParseError>",
			"Result<A,?>",
		],
	),
	[
		"toml::value::Array",
		"toml",
		"0.8.23",
		"pub type Array = Vec<Value>",
		"Vec<?>",
	],
	["uuid::Bytes", "uuid", "1.29.3", "pub type Bytes = [u8; 16]", "array<u8>"],
];

export const DEP_ALIASES: ReadonlyMap<
	string,
	{ crate: string; version: string; definition: string; type: string }
> = new Map(
	ALIASES.map(([path, crate, version, definition, type]) => [
		path,
		{ crate, version, definition, type },
	]),
);

const semver = (version: string): number[] | null =>
	/^(\d+)\.(\d+)\.(\d+)(?:\+.*)?$/u.exec(version)?.slice(1).map(Number) ?? null;

/**
 * Whether what was read from version `read` holds for a package locked to `versions`: each is semver-compatible with it,
 * as Cargo counts that, and not newer. False without a lock file.
 */
export function versionFits(
	read: string,
	versions: readonly string[],
): boolean {
	const [major, minor, patch] = semver(read)!;
	return (
		versions.length > 0 &&
		versions.every((version) => {
			const locked = semver(version);
			if (!locked || locked[0] !== major) return false;
			if (major > 0)
				return locked[1] < minor || (locked[1] === minor && locked[2] <= patch);
			if (locked[1] !== minor) return false;
			return minor > 0 ? locked[2] <= patch : locked[2] === patch;
		})
	);
}

// Method names that share a result, then the result and after "|" the types of a closure's parameters.
// A and B: the receiver's type arguments. R: the closure's result. S: the receiver. ~X: X behind references.
type Methods = Record<string, string>;

const OPTION: Methods = {
	"unwrap expect unwrap_or unwrap_or_default unwrap_unchecked unwrap_or_else":
		"A",
	as_ref: "Option<~A>",
	as_mut: "Option<~A>",
	"as_deref as_deref_mut": "Option<~target(A)>",
	take: "S",
	"replace xor or or_else": "S",
	"insert get_or_insert get_or_insert_with": "~A",
	ok_or: "Result<A,?>",
	ok_or_else: "Result<A,R>",
	map: "Option<R> | A",
	and_then: "R | A",
	"map_or map_or_else": "? | A",
	filter: "S | ~A",
	inspect: "S | ~A",
	"is_some_and is_none_or": "bool | A",
	"is_some is_none": "bool",
	iter: "Iterator<~A>",
	iter_mut: "Iterator<~A>",
	into_iter: "Iterator<~A>",
	"cloned copied": "Option<peel(A)>",
	flatten: "Option<some(A)>",
	transpose: "Result<Option<ok(A)>,err(A)>",
	clone: "copy(S)",
	to_owned: "copy(S)",
};

const RESULT: Methods = {
	"unwrap expect unwrap_or unwrap_or_default unwrap_unchecked": "A",
	unwrap_or_else: "A | B",
	"unwrap_err expect_err": "B",
	ok: "Option<A>",
	err: "Option<B>",
	"as_ref as_mut": "Result<~A,~B>",
	"as_deref as_deref_mut": "Result<~target(A),~B>",
	map: "Result<R,B> | A",
	map_err: "Result<A,R> | B",
	and_then: "Result<ok(R),B> | A",
	or_else: "Result<A,err(R)> | B",
	map_or: "? | A",
	map_or_else: "?",
	inspect: "S | ~A",
	inspect_err: "S | ~B",
	is_ok_and: "bool | A",
	is_err_and: "bool | B",
	"is_ok is_err": "bool",
	"iter iter_mut into_iter": "Iterator<~A>",
	"cloned copied": "Result<peel(A),B>",
	transpose: "Option<Result<some(A),B>>",
	clone: "copy(S)",
	to_owned: "copy(S)",
};

const ITERATOR: Methods = {
	"next last nth max min next_back": "Option<A>",
	"rev skip take step_by peekable fuse cycle chain into_iter": "S",
	"filter skip_while take_while inspect": "S | ~A",
	by_ref: "~S",
	map: "Iterator<R> | A",
	"filter_map map_while": "Iterator<some(R)> | A",
	flat_map: "Iterator<item(R)> | A",
	flatten: "Iterator<item(A)>",
	enumerate: "Iterator<tuple<usize,A>>",
	zip: "Iterator<tuple<A,?>>",
	"cloned copied": "Iterator<peel(A)>",
	find: "Option<A> | ~A",
	find_map: "Option<some(R)> | A",
	"max_by_key min_by_key": "Option<A> | ~A",
	"max_by min_by": "Option<A> | ~A, ~A",
	reduce: "Option<A> | A, A",
	"position rposition": "Option<usize> | A",
	"count len": "usize",
	"any all": "bool | A",
	for_each: "tuple | A",
	fold: "? | ?, A",
};

const SLICE: Methods = {
	len: "usize",
	"is_empty contains starts_with ends_with": "bool",
	"iter iter_mut into_iter": "Iterator<~A>",
	"first last first_mut last_mut": "Option<~A>",
	"split_first split_last": "Option<tuple<~A,~slice<A>>>",
	"chunks windows chunks_exact": "Iterator<~slice<A>>",
	split_at: "tuple<~slice<A>,~slice<A>>",
	to_vec: "Vec<A>",
	to_owned: "own(S)",
	"sort sort_unstable reverse swap": "tuple",
	"sort_by sort_unstable_by": "tuple | ~A, ~A",
	"sort_by_key sort_unstable_by_key": "tuple | ~A",
	binary_search: "Result<usize,usize>",
	"binary_search_by binary_search_by_key": "Result<usize,usize> | ~A",
	partition_point: "usize | ~A",
};

const VEC: Methods = {
	...SLICE,
	"pop pop_if": "Option<A>",
	"remove swap_remove": "A",
	"push insert clear truncate extend append dedup": "tuple",
	retain: "tuple | ~A",
	drain: "Iterator<A>",
	split_off: "Vec<A>",
	into_boxed_slice: "Box<slice<A>>",
	"as_slice as_mut_slice": "~slice<A>",
	"clone to_owned": "copy(S)",
};

const ARRAY: Methods = {
	...SLICE,
	map: "array<R> | A",
	"each_ref each_mut": "array<~A>",
	"as_slice as_mut_slice": "~slice<A>",
	"clone to_owned": "copy(S)",
};

const VEC_DEQUE: Methods = {
	"pop_front pop_back remove": "Option<A>",
	"front back front_mut back_mut get get_mut": "Option<~A>",
	"push_front push_back insert clear truncate": "tuple",
	retain: "tuple | ~A",
	len: "usize",
	"is_empty contains": "bool",
	"iter iter_mut into_iter": "Iterator<~A>",
	drain: "Iterator<A>",
	"clone to_owned": "copy(S)",
};

const MAP: Methods = {
	"get get_mut": "Option<~B>",
	get_key_value: "Option<tuple<~A,~B>>",
	"insert remove": "Option<B>",
	remove_entry: "Option<tuple<A,B>>",
	contains_key: "bool",
	is_empty: "bool",
	len: "usize",
	clear: "tuple",
	retain: "tuple | ~A, ~B",
	keys: "Iterator<~A>",
	"values values_mut": "Iterator<~B>",
	into_keys: "Iterator<A>",
	into_values: "Iterator<B>",
	"iter iter_mut into_iter": "Iterator<tuple<~A,~B>>",
	"clone to_owned": "copy(S)",
};

const SET: Methods = {
	"insert remove contains is_empty": "bool",
	get: "Option<~A>",
	take: "Option<A>",
	len: "usize",
	clear: "tuple",
	retain: "tuple | ~A",
	"iter into_iter union intersection difference symmetric_difference":
		"Iterator<~A>",
	"clone to_owned": "copy(S)",
};

const CELL: Methods = {
	"replace take into_inner": "A",
	get_mut: "~A",
};

const ONCE: Methods = {
	"get get_mut": "Option<~A>",
	get_or_init: "~A",
	set: "Result<tuple,A>",
	"into_inner take": "Option<A>",
};

const LOCK: Methods = {
	into_inner: "Result<A,?>",
	get_mut: "Result<~A,?>",
	is_poisoned: "bool",
};

const STR: Methods = {
	"trim trim_start trim_end trim_matches trim_start_matches trim_end_matches":
		"~str",
	"split split_whitespace split_ascii_whitespace lines splitn rsplit rsplitn split_terminator matches":
		"Iterator<~str>",
	chars: "Iterator<char>",
	bytes: "Iterator<u8>",
	char_indices: "Iterator<tuple<usize,char>>",
	match_indices: "Iterator<tuple<usize,~str>>",
	"to_lowercase to_uppercase to_ascii_lowercase to_ascii_uppercase replace replacen repeat to_owned":
		"String",
	len: "usize",
	"is_empty starts_with ends_with contains eq_ignore_ascii_case": "bool",
	"find rfind": "Option<usize>",
	"strip_prefix strip_suffix get": "Option<~str>",
	"split_once rsplit_once": "Option<tuple<~str,~str>>",
	split_at: "tuple<~str,~str>",
	as_bytes: "~slice<u8>",
};

const STRING: Methods = {
	...STR,
	"push push_str insert insert_str clear truncate": "tuple",
	pop: "Option<char>",
	remove: "char",
	as_str: "~str",
	into_bytes: "Vec<u8>",
	into_boxed_str: "Box<str>",
	split_off: "String",
	drain: "Iterator<char>",
	clone: "S",
};

const PATH: Methods = {
	"join to_path_buf with_extension with_file_name to_owned": "PathBuf",
	parent: "Option<~Path>",
	"file_name file_stem extension": "Option<~OsStr>",
	to_str: "Option<~str>",
	to_string_lossy: "Cow<str>",
	as_os_str: "~OsStr",
	strip_prefix: "Result<~Path,?>",
	canonicalize: "Result<PathBuf,?>",
	"exists is_file is_dir is_absolute is_relative starts_with ends_with": "bool",
};

const OS_STR: Methods = {
	to_str: "Option<~str>",
	to_string_lossy: "Cow<str>",
	"to_os_string to_owned": "OsString",
	is_empty: "bool",
	len: "usize",
};

const C_STR: Methods = {
	to_str: "Result<~str,?>",
	to_string_lossy: "Cow<str>",
	to_owned: "CString",
};

const SHARED: Methods = { clone: "S", to_owned: "S", as_ref: "~A" };

const NUMBER: Methods = {
	"checked_add checked_sub checked_mul checked_div checked_rem checked_pow":
		"Option<S>",
	"pow saturating_add saturating_sub saturating_mul wrapping_add wrapping_sub wrapping_mul min max clamp":
		"S",
	"clone to_owned": "S",
};

const FLOAT: Methods = {
	"abs sqrt floor ceil round powi powf min max clamp clone to_owned": "S",
};

/** One entry per method name. */
const byName = (methods: Methods): ReadonlyMap<string, string> =>
	new Map(
		Object.entries(methods).flatMap(([names, result]) =>
			[...words(names)].map((name) => [name, result] as const),
		),
	);

const SIGNED: Methods = { ...NUMBER, abs: "S" };

const METHODS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(
	(
		[
			["Option", OPTION],
			["Result", RESULT],
			["Iterator", ITERATOR],
			["slice", SLICE],
			["array", ARRAY],
			["Vec", VEC],
			["VecDeque", VEC_DEQUE],
			["HashMap", { ...MAP, drain: "Iterator<tuple<A,B>>" }],
			[
				"BTreeMap",
				{
					...MAP,
					"first_key_value last_key_value": "Option<tuple<~A,~B>>",
					"pop_first pop_last": "Option<tuple<A,B>>",
					"range range_mut": "Iterator<tuple<~A,~B>>",
				},
			],
			["HashSet", { ...SET, drain: "Iterator<A>" }],
			[
				"BTreeSet",
				{ ...SET, "first last": "Option<~A>", "pop_first pop_last": SET.take },
			],
			[
				"BinaryHeap",
				{
					pop: "Option<A>",
					peek: "Option<~A>",
					push: "tuple",
					len: "usize",
					is_empty: "bool",
					into_vec: "Vec<A>",
					"iter into_iter": "Iterator<~A>",
				},
			],
			["Mutex", { ...LOCK, "lock try_lock": "Result<MutexGuard<A>,?>" }],
			[
				"RwLock",
				{
					...LOCK,
					"read try_read": "Result<RwLockReadGuard<A>,?>",
					"write try_write": "Result<RwLockWriteGuard<A>,?>",
				},
			],
			[
				"RefCell",
				{
					...CELL,
					borrow: "Ref<A>",
					borrow_mut: "RefMut<A>",
					try_borrow: "Result<Ref<A>,?>",
					try_borrow_mut: "Result<RefMut<A>,?>",
					replace_with: "A | ~A",
				},
			],
			["Cell", { ...CELL, get: "A", "set swap": "tuple" }],
			["OnceCell", ONCE],
			["OnceLock", ONCE],
			["Box", { clone: "copy(S)", to_owned: "copy(S)", "as_ref as_mut": "~A" }],
			["Rc", SHARED],
			["Arc", SHARED],
			["rc::Weak", { upgrade: "Option<Rc<A>>", "clone to_owned": "S" }],
			["Weak", { upgrade: "Option<Arc<A>>", "clone to_owned": "S" }],
			[
				"Cow",
				{ into_owned: "owned(A)", to_mut: "~owned(A)", "clone to_owned": "S" },
			],
			[
				"Pin",
				{
					as_ref: "Pin<&target(A)>",
					as_mut: "Pin<&mut target(A)>",
					"get_ref get_mut": "~target(A)",
				},
			],
			["str", STR],
			["String", STRING],
			["Path", PATH],
			[
				"PathBuf",
				{
					...PATH,
					"pop set_extension": "bool",
					"push set_file_name": "tuple",
					into_os_string: "OsString",
					as_path: "~Path",
					"clone to_owned": "S",
				},
			],
			["OsStr", OS_STR],
			[
				"OsString",
				{
					...OS_STR,
					into_string: "Result<String,OsString>",
					push: "tuple",
					as_os_str: "~OsStr",
					"clone to_owned": "S",
				},
			],
			["CStr", C_STR],
			["CString", { ...C_STR, "clone to_owned": "S", as_c_str: "~CStr" }],
			[
				"bool",
				{ then: "Option<R>", then_some: "Option<?>", "clone to_owned": "S" },
			],
			[
				"char",
				{
					"to_ascii_lowercase to_ascii_uppercase clone to_owned": "S",
					"to_lowercase to_uppercase": "Iterator<char>",
					"is_alphabetic is_alphanumeric is_numeric is_whitespace is_lowercase is_uppercase is_ascii_digit":
						"bool",
					to_digit: "Option<u32>",
				},
			],
			..."u8 u16 u32 u64 u128 usize"
				.split(" ")
				.map((name): [string, Methods] => [name, NUMBER]),
			..."i8 i16 i32 i64 i128 isize"
				.split(" ")
				.map((name): [string, Methods] => [name, SIGNED]),
			["f32", FLOAT],
			["f64", FLOAT],
		] satisfies [string, Methods][]
	).map(([name, methods]) => [name, byName(methods)]),
);

// What the written type arguments of a method say about the closure's result, where that is not just the first of them.
// U and V: the first and the second.
const WRITTEN: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(
	Object.entries<Methods>({
		Option: { and_then: "Option<U>" },
		Result: { and_then: "Result<U,?>", or_else: "Result<?,U>" },
		Iterator: { "filter_map map_while find_map": "Option<U>" },
		array: { map: "V" },
	}).map(([name, methods]) => [name, byName(methods)]),
);

const UNKNOWN: Ty = { k: "unknown" };

const std = (name: string, args: Ty[] = []): Ty => ({ k: "std", name, args });

/** `t` behind references whose number is not known. */
export function behind(t: Ty): Ty {
	if (t.k === "ref") return behind(t.to);
	return t.k === "maybeRef" || t.k === "unknown" ? t : { k: "maybeRef", to: t };
}

const argOf = (t: Ty, name: string, at = 0): Ty =>
	t.k === "std" && t.name === name ? (t.args[at] ?? UNKNOWN) : UNKNOWN;

const CLONE_ALWAYS = words(
	"String PathBuf OsString CString Rc Arc rc::Weak Weak",
);
const CLONE_BY_ARGS = words(
	"tuple array Option Result Box Vec VecDeque BTreeMap BTreeSet",
);

/** Whether the name alone shows that the type is `Clone`. */
function isClone(t: Ty): boolean {
	if (t.k === "ref") return !t.mut;
	if (t.k !== "std") return false;
	if (CLONE_ALWAYS.has(t.name)) return true;
	if (CLONE_BY_ARGS.has(t.name)) return t.args.every(isClone);
	return PRIMITIVES.has(t.name) && t.name !== "str";
}

/** Without a `Clone` impl, `clone` on a reference to the value gives the reference back. */
const copy = (t: Ty): Ty => (isClone(t) ? t : behind(t));

const OWNED: Record<string, string> = {
	str: "String",
	Path: "PathBuf",
	OsStr: "OsString",
	CStr: "CString",
};

/** `<t as ToOwned>::Owned` for a `t` that is `ToOwned`. */
function owned(t: Ty): Ty {
	if (t.k === "repo" || t.k === "ref") return t;
	if (t.k !== "std") return UNKNOWN;
	if (t.name === "slice") return std("Vec", t.args);
	return Object.hasOwn(OWNED, t.name) ? std(OWNED[t.name]) : t;
}

/** A slice of values that may not be `Clone` has `to_owned` only through a reference, which gives it back. */
const own = (t: Ty): Ty =>
	t.k === "std" && t.name === "slice" && !t.args.every(isClone)
		? UNKNOWN
		: owned(t);

const DEREF_TARGETS: Record<string, string> = {
	String: "str",
	PathBuf: "Path",
	OsString: "OsStr",
	CString: "CStr",
};

function target(t: Ty): Ty {
	if (t.k === "ref") return t.to;
	if (t.k !== "std") return UNKNOWN;
	if (t.name === "Vec") return std("slice", [t.args[0] ?? UNKNOWN]);
	if (t.name === "Pin") return target(t.args[0] ?? UNKNOWN);
	if (POINTERS.has(t.name)) return t.args[0] ?? UNKNOWN;
	return Object.hasOwn(DEREF_TARGETS, t.name)
		? std(DEREF_TARGETS[t.name])
		: UNKNOWN;
}

const ITEM_IS_ARGUMENT = words(
	"Option Vec VecDeque array HashSet BTreeSet Iterator",
);

/** What a loop over `t` gives. */
function item(t: Ty): Ty {
	if (t.k === "ref") return behind(item(t.to));
	return t.k === "std" && ITEM_IS_ARGUMENT.has(t.name)
		? (t.args[0] ?? UNKNOWN)
		: UNKNOWN;
}

const FUNCTIONS: Record<string, (t: Ty) => Ty> = {
	copy,
	own,
	owned,
	target,
	item,
	peel: (t) => (t.k === "ref" ? t.to : t.k === "maybeRef" ? t : UNKNOWN),
	some: (t) => argOf(t, "Option"),
	ok: (t) => argOf(t, "Result"),
	err: (t) => argOf(t, "Result", 1),
};

/** Reads one type of an entry from `tokens`. */
function build(tokens: string[], values: Record<string, Ty>): Ty {
	const token = tokens.shift()!;
	if (token === "?") return UNKNOWN;
	if (token === "~") return behind(build(tokens, values));
	if (token === "&") {
		const mut = tokens[0] === "mut" && Boolean(tokens.shift());
		return { k: "ref", mut, to: build(tokens, values) };
	}
	if (Object.hasOwn(values, token)) return values[token];
	const open = tokens[0];
	if (open !== "<" && open !== "(") return std(token);
	const args: Ty[] = [];
	do {
		tokens.shift();
		args.push(build(tokens, values));
	} while (tokens[0] === ",");
	tokens.shift();
	return open === "(" ? FUNCTIONS[token](args[0]) : std(token, args);
}

const tokensOf = (entry: string): string[] =>
	entry.match(/[A-Za-z0-9_:]+|\S/gu) ?? [];

/** The type that a dependency alias stands for, with the written arguments `args`. */
export const aliased = (type: string, args: Ty[]): Ty =>
	build(tokensOf(type), { A: args[0] ?? UNKNOWN, B: args[1] ?? UNKNOWN });

const entryOf = (receiver: Ty, name: string): string | undefined =>
	receiver.k !== "std"
		? undefined
		: (METHODS.get(receiver.name)?.get(name) ??
			// Whatever std method has this name is `ToString::to_string`.
			(name === "to_string" ? "String" : undefined));

export const hasStdMethod = (receiver: Ty, name: string): boolean =>
	entryOf(receiver, name) !== undefined;

/** The result of the closure of a std method that is called with the type arguments `written`. */
export function writtenResult(receiver: Ty, name: string, written: Ty[]): Ty {
	const own = receiver.k === "std" && WRITTEN.get(receiver.name)?.get(name);
	const [U = UNKNOWN, V = UNKNOWN] = written;
	return own ? build(tokensOf(own), { U, V }) : U;
}

/**
 * Result and closure parameter types of a std method; unknown when there is no entry. What std returns by value keeps
 * its type, what it returns behind a reference is maybeRef.
 * `receiver` is the type whose method the lookup chose, after its deref steps: `clone` on `&&u32` and `to_owned` on the
 * `&&str` items of an iterator are a reference's, not the ones listed for `u32` and `str`.
 */
export function stdMethod(
	receiver: Ty,
	name: string,
	closureResult: Ty,
): { result: Ty; params: Ty[] } {
	const entry = entryOf(receiver, name);
	if (receiver.k !== "std" || !entry) return { result: UNKNOWN, params: [] };
	const values = {
		A: receiver.args[0] ?? UNKNOWN,
		B: receiver.args[1] ?? UNKNOWN,
		R: closureResult,
		S: receiver,
	};
	const [result, params] = entry.split("|").map(tokensOf);
	const types: Ty[] = [];
	while (params && params.length > 0) {
		types.push(build(params, values));
		params.shift();
	}
	return { result: build(result, values), params: types };
}
