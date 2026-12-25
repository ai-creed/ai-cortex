export const PRELUDE_TRAITS: ReadonlyMap<string, string> = new Map(
	[
		"Copy Send Sync Sized Unpin Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce Clone PartialEq Eq PartialOrd Ord AsRef AsMut Into From Default Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator ToOwned ToString",
		"TryInto TryFrom FromIterator",
		"Future IntoFuture",
	].flatMap((names, group) =>
		names
			.split(" ")
			.map((name) => [name, ["2015", "2021", "2024"][group]] as const),
	),
);

const byModule = (modules: Record<string, string>): [string, string][] =>
	Object.entries(modules).flatMap(([module, names]) =>
		names.split(" ").map((name): [string, string] => [name, module]),
	);

export const PRELUDE_TRAIT_MODULES = new Map(
	byModule({
		marker: "Copy Send Sync Sized Unpin",
		ops: "Drop Fn FnMut FnOnce AsyncFn AsyncFnMut AsyncFnOnce",
		clone: "Clone",
		cmp: "PartialEq Eq PartialOrd Ord",
		convert: "AsRef AsMut Into From TryInto TryFrom",
		default: "Default",
		iter: "Iterator Extend IntoIterator DoubleEndedIterator ExactSizeIterator FromIterator",
		borrow: "ToOwned",
		string: "ToString",
		future: "Future IntoFuture",
	}),
);

export const PRELUDE: Record<
	"type" | "value",
	ReadonlyMap<string, readonly string[]>
> = {
	type: new Map<string, readonly string[]>([
		["Option", ["std", "option", "Option"]],
		["Result", ["std", "result", "Result"]],
		["Box", ["std", "boxed", "Box"]],
		["String", ["std", "string", "String"]],
		["Vec", ["std", "vec", "Vec"]],
		...[...PRELUDE_TRAIT_MODULES].map(
			([name, module]) => [name, ["std", module, name]] as const,
		),
	]),
	value: new Map<string, readonly string[]>([
		...["drop", "size_of", "size_of_val", "align_of", "align_of_val"].map(
			(name) => [name, ["std", "mem", name]] as const,
		),
		["Some", ["std", "option", "Option", "Some"]],
		["None", ["std", "option", "Option", "None"]],
		["Ok", ["std", "result", "Result", "Ok"]],
		["Err", ["std", "result", "Result", "Err"]],
	]),
};

export const PRIMITIVES = new Set(
	"bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f16 f32 f64 f128".split(
		" ",
	),
);

// The macros that every crate can call by their names alone. rustc rejects a call by one of these names as ambiguous where
// a macro has given it to another macro.
export const CORE_MACROS = new Set(
	"assert assert_eq assert_ne cfg column compile_error concat debug_assert debug_assert_eq debug_assert_ne env file format_args include include_bytes include_str line matches module_path option_env panic stringify todo try unimplemented unreachable write writeln".split(
		" ",
	),
);
// Those that a crate with `#![no_std]` lacks.
export const STD_ONLY_MACROS = new Set(
	"dbg eprint eprintln format print println thread_local vec".split(" "),
);

export const STD_CRATES = new Set(["std", "core", "alloc"]);
export const BUILT_IN_CRATES = new Set([...STD_CRATES, "proc_macro"]);
