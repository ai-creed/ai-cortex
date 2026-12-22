import type { Node } from "web-tree-sitter";
import { rangeFromNode } from "../adapters/_range.js";
import type { CallEdge, Range } from "../models.js";
import {
	type Decl,
	type FileDecls,
	type ImplDecl,
	readVisibility,
	type UseDecl,
} from "./declarations.js";
import {
	bindings,
	findFunction,
	findMethod,
	type Found,
	type MethodIndex,
	nextStep,
	type Outcome,
	parameterNames,
	parameterType,
} from "./methods.js";
import { conditionsOf } from "./module-tree.js";
import {
	canSee,
	type ModuleGraph,
	type Resolution,
	resolvePath,
	type Scope,
} from "./modules.js";
import { PRIMITIVES, STD_CRATES } from "./prelude.js";
import { stdMethod, words } from "./std-table.js";
import { boundOf, bringsSized, namedType, type Ty, typeOf } from "./types.js";

export type { Outcome } from "./methods.js";

export type TrackedCall = {
	file: string;
	from: Decl | null;
	writtenName: string;
	nameStart: number;
	nameRange: Range;
	site: Range;
	kind: CallEdge["kind"];
	outcome: Outcome;
};

type BodyItem = { value?: Node; type?: Node };

/** The names that a block, a function or a match arm adds. */
type Frame = {
	parent: Frame | null;
	boundary: boolean; // a function body, which the variables outside do not reach
	vars: Map<string, Ty>;
	items: Map<string, BodyItem>;
	uses: Set<string>; // names that the `use` lines of the block bind
	glob: boolean;
	locals: readonly UseDecl[]; // of this block and of the ones around it
};

type Context = {
	from: Decl | null;
	modPath: readonly string[];
	self: Ty;
	generics: ReadonlyMap<string, Ty>;
	conditions: ReadonlySet<string>;
	poisoned: boolean; // the source around did not parse, so bindings may be missing
};

type Constructor = { decl: Decl } | { std: "Some" | "Ok" | "Err" };

type Walk = {
	file: FileDecls;
	graph: ModuleGraph;
	index: MethodIndex;
	visited: Set<number>;
	calls: TrackedCall[];
	decls: Map<number, Decl>; // by the start of the node
	uses: Map<number, UseDecl[]>; // `use` lines in blocks, by the start of the node
};

const UNKNOWN: Ty = { k: "unknown" };
// The type of an expression that does not return. A branch of this type leaves the others to decide.
const NEVER: Ty = { k: "unknown" };

const std = (name: string, ...args: Ty[]): Ty => ({ k: "std", name, args });

const UNIT = std("tuple");
const BOOL = std("bool");
const STR: Ty = { k: "ref", mut: false, to: std("str") };

const CONTAINERS = words("Option Vec VecDeque array HashSet BTreeSet");
const SLICES = words("Vec array slice");
const WRAPPERS = words("Box Rc Arc Mutex RwLock RefCell Cell");
const BUILDERS = words(
	"Vec VecDeque HashMap HashSet BTreeMap BTreeSet String PathBuf",
);
const BUILDS = words("new with_capacity default from");
const NEVER_MACROS = words("panic todo unimplemented unreachable bail");
const UNIT_MACROS = words(
	"assert assert_eq assert_ne debug_assert debug_assert_eq debug_assert_ne print println eprint eprintln ensure",
);
const COMPARISONS = words("== != < > <= >= && ||");
const INTEGERS = words("u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize");

const childrenOf = (node: Node | null | undefined): Node[] =>
	(node?.namedChildren ?? []).filter(
		(child): child is Node => child !== null && !child.type.includes("comment"),
	);

/** The sub-patterns in their places: `_` is a token without a name. */
const positions = (node: Node): Node[] =>
	node.children.filter(
		(c): c is Node =>
			c !== null &&
			(c.isNamed || c.type === "_") &&
			!c.type.includes("comment") &&
			c.type !== "mutable_specifier",
	);

const peel = (t: Ty): Ty =>
	t.k === "ref" || t.k === "maybeRef" ? peel(t.to) : t;

/** `t` behind references whose number is not known. */
function behind(t: Ty): Ty {
	if (t.k === "ref") return behind(t.to);
	return t.k === "maybeRef" || t.k === "unknown" ? t : { k: "maybeRef", to: t };
}

const argOf = (t: Ty, at = 0): Ty =>
	t.k === "std" || t.k === "repo" ? (t.args[at] ?? UNKNOWN) : UNKNOWN;

const settled = (t: Ty): Ty => (t === NEVER ? UNKNOWN : t);

function keyOf(t: Ty): string {
	switch (t.k) {
		case "repo":
			return `${t.decl.key}<${t.args.map(keyOf)}>`;
		case "std":
			return `${t.name}<${t.args.map(keyOf)}>`;
		case "ref":
			return `&${t.mut ? "mut " : ""}${keyOf(t.to)}`;
		case "maybeRef":
			return `~${keyOf(t.to)}`;
		case "outside":
			return `::${t.name}`;
		case "bound":
			return `dyn ${t.traits.map((d) => d.key)} ${t.outside} ${t.dyn} ${t.target && keyOf(t.target)}`;
		case "unknown":
			return "?";
	}
}

/** The type of branches that must agree. */
function join(types: Ty[]): Ty {
	const live = types.filter((t) => t !== NEVER);
	if (live.length === 0) return types.length > 0 ? NEVER : UNKNOWN;
	const [first] = live;
	if (live.every((t) => keyOf(t) === keyOf(first))) return first;
	const base = keyOf(peel(first));
	return live.every((t) => keyOf(peel(t)) === base)
		? behind(peel(first))
		: UNKNOWN;
}

/** The written type, with what the value shows for the parts written as `_`. */
function fill(written: Ty, value: Ty): Ty {
	if (written.k === "unknown") return value;
	if (written.k === "ref" && value.k === "ref")
		return { ...written, to: fill(written.to, value.to) };
	if (
		(written.k === "std" && value.k === "std" && written.name === value.name) ||
		(written.k === "repo" && value.k === "repo" && written.decl === value.decl)
	)
		return {
			...written,
			args: written.args.map((a, i) => fill(a, value.args[i] ?? UNKNOWN)),
		};
	return written;
}

/** What a `for` loop over `t` gives. */
function itemOf(t: Ty): Ty {
	if (t.k === "std") {
		if (CONTAINERS.has(t.name) || t.name === "Iterator" || t.name === "Range")
			return argOf(t);
		if (t.name === "HashMap" || t.name === "BTreeMap")
			return behind(std("tuple", behind(argOf(t)), behind(argOf(t, 1))));
		return UNKNOWN;
	}
	if (
		t.k === "ref" &&
		t.to.k === "std" &&
		(CONTAINERS.has(t.to.name) || t.to.name === "slice")
	) {
		const item = argOf(t.to);
		return item.k === "unknown" ? item : { k: "ref", mut: t.mut, to: item };
	}
	return t.k === "ref" || t.k === "maybeRef" ? behind(itemOf(t.to)) : UNKNOWN;
}

const resultOfTry = (t: Ty): Ty =>
	t.k === "std" && (t.name === "Option" || t.name === "Result")
		? argOf(t)
		: UNKNOWN;

function awaited(t: Ty): Ty {
	const future = peel(t);
	return future.k === "std" && future.name === "Future"
		? argOf(future)
		: UNKNOWN;
}

const isInteger = (t: Ty): boolean => {
	const base = peel(t);
	return base.k === "std" && INTEGERS.has(base.name);
};

const textOf = (walk: Walk, node: Node): string =>
	walk.file.source.slice(node.startIndex, node.endIndex);

const nameOf = (walk: Walk, node: Node): string =>
	textOf(walk, node).replace(/^r#/u, "");

/** Whether `node` stands where the arguments of the listed macro `name!` stood. */
function followsMacro(walk: Walk, node: Node, name: string): boolean {
	const { source } = walk.file;
	let end = node.startIndex;
	const back = () => {
		while (/\s/u.test(source[end - 1] ?? "")) end--;
	};
	back();
	if (source[end - 1] !== "!") return false;
	end--;
	back();
	return source.slice(end - name.length, end) === name;
}

/** The segments of a path without generic arguments; null for `<T>::name` and the like. */
function segmentsOf(walk: Walk, node: Node): string[] | null {
	switch (node.type) {
		case "generic_type":
		case "generic_type_with_turbofish":
		case "generic_function": {
			const inner =
				node.childForFieldName("type") ?? node.childForFieldName("function");
			return inner && segmentsOf(walk, inner);
		}
		case "identifier":
		case "type_identifier":
		case "primitive_type":
		case "self":
		case "super":
		case "crate":
		case "metavariable":
			return [nameOf(walk, node)];
		case "scoped_identifier":
		case "scoped_type_identifier": {
			const head = node.childForFieldName("path");
			const name = node.childForFieldName("name");
			const before = head ? segmentsOf(walk, head) : [""];
			return before && name ? [...before, nameOf(walk, name)] : null;
		}
		default:
			return null;
	}
}

const scopeOf = (walk: Walk, frame: Frame, context: Context): Scope => ({
	file: walk.file.file,
	modPath: context.modPath,
	locals: frame.locals,
});

const written = (walk: Walk, node: Node, frame: Frame, context: Context): Ty =>
	typeOf(
		node,
		scopeOf(walk, frame, context),
		context.self,
		context.generics,
		walk.graph,
	);

const newFrame = (parent: Frame | null, boundary = false): Frame => ({
	parent,
	boundary,
	vars: new Map(),
	items: new Map(),
	uses: new Set(),
	glob: false,
	locals: parent?.locals ?? [],
});

type Named =
	| { k: "variable"; type: Ty }
	| { k: "item"; item: BodyItem }
	| { k: "doubt" }
	| null; // the module decides

/** What a name means inside the function, as a value or as the head of a path. */
function lookupName(frame: Frame, name: string, ns: "value" | "type"): Named {
	let outside = false;
	let glob = false;
	for (let at: Frame | null = frame; at; at = at.parent) {
		if (ns === "value" && !outside) {
			const type = at.vars.get(name);
			// A glob of an inner block ranks above the variable.
			if (type) return glob ? { k: "doubt" } : { k: "variable", type };
		}
		const item = at.items.get(name);
		if (item?.[ns]) return { k: "item", item };
		if (at.uses.has(name)) return null;
		glob ||= at.glob;
		outside ||= at.boundary;
	}
	return null;
}

function resolve(
	walk: Walk,
	segments: string[],
	ns: "value" | "type",
	frame: Frame,
	context: Context,
): Resolution {
	return resolvePath(walk.graph, scopeOf(walk, frame, context), segments, ns);
}

/** The name that a call through an alias calls. */
function originalName(
	walk: Walk,
	name: string,
	found: Resolution | null,
	frame: Frame,
	context: Context,
): string {
	if (found?.kind === "decls") {
		const [first] = found.decls;
		return found.decls.every((d) => d.name === first.name) ? first.name : name;
	}
	const here = context.modPath.join(".");
	const originals = new Set(
		[
			...frame.locals,
			...walk.file.uses.filter((u) => u.modPath.join(".") === here),
		]
			.filter((u) => u.alias === name)
			.map((u) => u.path.at(-1)!),
	);
	const [original] = originals;
	return originals.size === 1 ? original : name;
}

function record(
	walk: Walk,
	name: Node,
	site: Node,
	kind: CallEdge["kind"],
	outcome: Outcome,
	context: Context,
): void {
	walk.visited.add(name.startIndex);
	const writtenName = nameOf(walk, name);
	walk.calls.push({
		file: walk.file.file,
		from: context.from,
		writtenName,
		nameStart: name.startIndex,
		nameRange: rangeFromNode(name),
		site: rangeFromNode(site),
		kind,
		outcome: context.poisoned
			? {
					kind: "unproved",
					name: outcome.kind === "unproved" ? outcome.name : writtenName,
				}
			: outcome,
	});
}

// ---- types of repo declarations

const variants = new WeakMap<ModuleGraph, Map<string, Decl>>();

/** The enum of a variant; the declaration itself for anything else. */
function typeDeclOf(walk: Walk, decl: Decl): Decl {
	if (decl.kind !== "enum_member") return decl;
	let enums = variants.get(walk.graph);
	if (!enums) {
		enums = new Map();
		for (const file of walk.graph.files.values())
			for (const d of file.decls) if (d.kind === "enum") enums.set(d.key, d);
		variants.set(walk.graph, enums);
	}
	return enums.get(decl.key.slice(0, decl.key.lastIndexOf("."))) ?? decl;
}

/** The type that a constructor makes, with `args` as far as they are known. */
function made(walk: Walk, constructor: Decl, args: Ty[] = []): Ty {
	const decl = typeDeclOf(walk, constructor);
	if (decl.kind !== "struct" && decl.kind !== "enum") return UNKNOWN;
	const file = walk.graph.files.get(decl.file)!;
	const names = parameterNames(
		file,
		decl.node.childForFieldName("type_parameters"),
	);
	return { k: "repo", decl, args: names.map((_, i) => args[i] ?? UNKNOWN) };
}

/** The type of a field, or null when the struct or variant has no such field that the call can see. */
function fieldOf(
	walk: Walk,
	owner: Decl,
	field: string | number,
	args: Ty[],
	scope: Scope,
): Ty | null {
	const file = walk.graph.files.get(owner.file)!;
	const body = owner.node.childForFieldName("body");
	let type: Node | null = null;
	let visibility: Decl["visibility"] = "pub";
	if (body?.type === "field_declaration_list") {
		for (const child of childrenOf(body)) {
			const name = child.childForFieldName("name");
			if (!name) continue;
			const text = file.source.slice(name.startIndex, name.endIndex);
			if (text.replace(/^r#/u, "") !== String(field)) continue;
			type = child.childForFieldName("type");
			visibility = readVisibility(child, file.source).visibility;
			break;
		}
	} else if (body?.type === "ordered_field_declaration_list") {
		let position = 0;
		let modifier: Node | null = null;
		for (const child of childrenOf(body)) {
			if (child.type === "attribute_item") continue;
			if (child.type === "visibility_modifier") {
				modifier = child;
				continue;
			}
			if (position++ === field) {
				type = child;
				visibility = modifier
					? readVisibility(modifier, file.source).visibility
					: ["self"];
				break;
			}
			modifier = null;
		}
	}
	if (!type) return null;
	// The fields of a variant are as visible as its enum.
	if (
		owner.kind !== "enum_member" &&
		!canSee(walk.graph, scope, {
			file: owner.file,
			modPath: owner.modPath,
			visibility,
		})
	)
		return null;
	const self = made(walk, owner, args);
	const names = parameterNames(
		file,
		typeDeclOf(walk, owner).node.childForFieldName("type_parameters"),
	);
	const generics = new Map(names.map((n, i) => [n, args[i] ?? UNKNOWN]));
	return typeOf(
		type,
		{ file: owner.file, modPath: owner.modPath, locals: [] },
		self,
		generics,
		walk.graph,
	);
}

function fieldAccess(
	walk: Walk,
	receiver: Ty,
	field: string | number,
	scope: Scope,
): Ty {
	let step: Ty | null = receiver;
	for (let i = 0; step && i < 16; i++) {
		const base = peel(step);
		if (base.k === "repo" && base.decl.kind === "struct") {
			const type = fieldOf(walk, base.decl, field, base.args, scope);
			if (type) return type;
		}
		if (base.k === "std" && base.name === "tuple" && typeof field === "number")
			return argOf(base, field);
		step = nextStep(walk.index, base, scope);
	}
	return UNKNOWN;
}

const impls = new WeakMap<FileDecls, Map<number, ImplDecl>>();

/** The `impl` around a method. */
function implOf(walk: Walk, decl: Decl): ImplDecl | undefined {
	const file = walk.graph.files.get(decl.file)!;
	let byMethod = impls.get(file);
	if (!byMethod) {
		byMethod = new Map();
		for (const impl of file.impls)
			for (const method of impl.methods)
				byMethod.set(method.node.startIndex, impl);
		impls.set(file, byMethod);
	}
	return byMethod.get(decl.node.startIndex);
}

/** The result of a call to a repo function. `owner`: the type that the method or function was found on. */
function returnType(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
	explicit: Ty[],
): Ty {
	if (
		decl.node.type !== "function_item" &&
		decl.node.type !== "function_signature_item"
	)
		return UNKNOWN;
	const file = walk.graph.files.get(decl.file)!;
	const impl = implOf(walk, decl);
	if (decl.kind === "method" && !impl) return UNKNOWN;
	const scope = { file: decl.file, modPath: decl.modPath, locals: [] };
	let generics = new Map<string, Ty>();
	let self = UNKNOWN;
	if (impl) {
		const names = parameterNames(file, impl.generics);
		const markers = new Map(names.map((n) => [n, parameterType(n)]));
		const pattern = typeOf(impl.type, scope, UNKNOWN, markers, walk.graph);
		const bound = owner ? bindings(pattern, peel(owner)) : new Map();
		generics = new Map(names.map((n) => [n, bound.get(n) ?? UNKNOWN]));
		self = typeOf(impl.type, scope, UNKNOWN, generics, walk.graph);
	}
	parameterNames(file, decl.node.childForFieldName("type_parameters")).forEach(
		(name, i) => generics.set(name, explicit[i] ?? UNKNOWN),
	);
	const node = decl.node.childForFieldName("return_type");
	const result = node ? typeOf(node, scope, self, generics, walk.graph) : UNIT;
	const isAsync = childrenOf(decl.node).some(
		(child) =>
			child.type === "function_modifiers" &&
			child.children.some((c) => c?.type === "async"),
	);
	return isAsync ? std("Future", result) : result;
}

const resultOfAll = (
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	explicit: Ty[],
): Ty => join(decls.map((d) => returnType(walk, d, owner, explicit)));

// ---- patterns

/** Whether a capitalised name in a pattern is a constant or a variant, which binds nothing. */
function isConstant(
	walk: Walk,
	name: string,
	frame: Frame,
	context: Context,
): boolean {
	if (!/^[A-Z]/u.test(name)) return false;
	if (lookupName(frame, name, "value")?.k === "item") return true;
	const found = resolve(walk, [name], "value", frame, context);
	return found.kind === "outside" || found.kind === "decls";
}

function constructorOf(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Constructor | null {
	const segments = segmentsOf(walk, node);
	if (!segments) return null;
	const [head, ...rest] = segments;
	if (head === "Self") {
		if (context.self.k !== "repo") return null;
		if (rest.length === 0) return { decl: context.self.decl };
		const found = resolve(
			walk,
			[context.self.decl.name, ...rest],
			"value",
			frame,
			context,
		);
		return found.kind === "decls" ? { decl: found.decls[0] } : null;
	}
	if (lookupName(frame, head, "type")) return null;
	for (const ns of ["value", "type"] as const) {
		const found = resolve(walk, segments, ns, frame, context);
		if (found.kind === "outside") {
			const name = found.path.at(-1);
			return STD_CRATES.has(found.path[0]) &&
				(name === "Some" || name === "Ok" || name === "Err")
				? { std: name }
				: null;
		}
		if (found.kind !== "decls") continue;
		const [decl] = found.decls;
		if (!found.decls.every((d) => d.key === decl.key)) return null;
		if (decl.kind === "struct" || decl.kind === "enum_member") return { decl };
		if (decl.kind === "type") {
			const type = namedType(
				node,
				scopeOf(walk, frame, context),
				context.self,
				context.generics,
				walk.graph,
			);
			return type.k === "repo" ? { decl: type.decl } : null;
		}
	}
	return null;
}

/** The type of a field of the constructor in a pattern, given the value that is matched. */
function partOf(
	walk: Walk,
	constructor: Constructor | null,
	field: string | number,
	value: Ty,
	scope: Scope,
): Ty {
	if (!constructor) return UNKNOWN;
	const base = peel(value);
	if ("std" in constructor) {
		const name = constructor.std === "Some" ? "Option" : "Result";
		return base.k === "std" && base.name === name
			? argOf(base, constructor.std === "Err" ? 1 : 0)
			: UNKNOWN;
	}
	const { decl } = constructor;
	const args =
		base.k === "repo" && base.decl === typeDeclOf(walk, decl) ? base.args : [];
	return fieldOf(walk, decl, field, args, scope) ?? UNKNOWN;
}

/** Adds what a pattern binds. `whole`: the pattern is all there is, so a name has the type of the value. */
function bindPattern(
	walk: Walk,
	node: Node,
	type: Ty,
	whole: boolean,
	frame: Frame,
	context: Context,
): void {
	const value = settled(type);
	const inner = (child: Node, t: Ty) =>
		bindPattern(walk, child, t, false, frame, context);
	const bindName = (name: Node, t: Ty) => frame.vars.set(nameOf(walk, name), t);
	const scope = scopeOf(walk, frame, context);
	switch (node.type) {
		case "identifier":
		case "shorthand_field_identifier":
			if (!isConstant(walk, nameOf(walk, node), frame, context))
				bindName(node, whole ? value : behind(value));
			return;
		case "mut_pattern": {
			const [pattern] = positions(node);
			if (pattern) bindPattern(walk, pattern, value, whole, frame, context);
			return;
		}
		case "ref_pattern": {
			const [pattern] = positions(node);
			if (pattern) inner(pattern, behind(value));
			return;
		}
		case "captured_pattern": {
			const [name, pattern] = positions(node);
			bindName(name, whole ? value : behind(value));
			if (pattern?.type === "remaining_field_pattern") {
				const base = peel(value);
				const sliced =
					base.k === "std" && SLICES.has(base.name)
						? behind(std("slice", argOf(base)))
						: UNKNOWN;
				bindName(name, sliced);
			} else if (pattern) inner(pattern, value);
			return;
		}
		case "reference_pattern": {
			const [pattern] = positions(node);
			const target =
				value.k === "ref" ? value.to : value.k === "maybeRef" ? value : UNKNOWN;
			if (pattern) inner(pattern, target);
			return;
		}
		case "tuple_pattern": {
			const items = positions(node);
			if (items.length === 1 && !node.children.some((c) => c?.type === ",")) {
				bindPattern(walk, items[0], value, whole, frame, context);
				return;
			}
			const base = peel(value);
			const parts = base.k === "std" && base.name === "tuple" ? base.args : [];
			bindList(items, (i, fromEnd) =>
				fromEnd ? (parts[parts.length - i] ?? UNKNOWN) : (parts[i] ?? UNKNOWN),
			);
			return;
		}
		case "slice_pattern": {
			const base = peel(value);
			const item =
				base.k === "std" && SLICES.has(base.name) ? argOf(base) : UNKNOWN;
			for (const pattern of positions(node)) {
				if (
					pattern.type === "captured_pattern" &&
					pattern.namedChildren.some(
						(c) => c?.type === "remaining_field_pattern",
					)
				) {
					const [name] = positions(pattern);
					bindName(
						name,
						item.k === "unknown" ? item : behind(std("slice", item)),
					);
				} else inner(pattern, item);
			}
			return;
		}
		case "tuple_struct_pattern": {
			const path = node.childForFieldName("type")!;
			const constructor = constructorOf(walk, path, frame, context);
			const last =
				path.type === "scoped_identifier"
					? path.childForFieldName("name")!
					: path;
			walk.visited.add(last.startIndex);
			const items = positions(node).filter(
				(c) => c.startIndex !== path.startIndex,
			);
			const count =
				constructor && "decl" in constructor
					? childrenOf(constructor.decl.node.childForFieldName("body")).filter(
							(c) =>
								!["attribute_item", "visibility_modifier"].includes(c.type),
						).length
					: 1;
			bindList(items, (i, fromEnd) =>
				partOf(walk, constructor, fromEnd ? count - i : i, value, scope),
			);
			return;
		}
		case "struct_pattern": {
			const path = node.childForFieldName("type")!;
			const constructor = constructorOf(walk, path, frame, context);
			for (const field of childrenOf(node)) {
				if (field.type !== "field_pattern") continue;
				const name = field.childForFieldName("name");
				const pattern = field.childForFieldName("pattern");
				if (!name) continue;
				const part = partOf(
					walk,
					constructor,
					nameOf(walk, name),
					value,
					scope,
				);
				if (pattern) inner(pattern, part);
				else if (name.type === "shorthand_field_identifier")
					bindName(name, behind(part));
			}
			return;
		}
		case "or_pattern": {
			const alternatives = positions(node).map((pattern) => {
				const local = newFrame(frame);
				bindPattern(walk, pattern, value, whole, local, context);
				return local.vars;
			});
			const names = new Set(alternatives.flatMap((vars) => [...vars.keys()]));
			for (const name of names)
				frame.vars.set(
					name,
					join(alternatives.map((vars) => vars.get(name) ?? UNKNOWN)),
				);
			return;
		}
	}

	/** Binds the patterns of a list, where `..` may leave out any number in the middle. */
	function bindList(
		items: Node[],
		typeAt: (i: number, fromEnd: boolean) => Ty,
	): void {
		const rest = items.findIndex((c) => c.type === "remaining_field_pattern");
		items.forEach((pattern, i) => {
			if (i === rest) return;
			const fromEnd = rest >= 0 && i > rest;
			inner(pattern, typeAt(fromEnd ? items.length - i : i, fromEnd));
		});
	}
}

// ---- expressions

/** The part that is evaluated first. Following these without recursion keeps long chains off the stack. */
function firstPart(node: Node): Node | null {
	switch (node.type) {
		case "field_expression":
			return node.childForFieldName("value");
		case "call_expression": {
			let callee = node.childForFieldName("function");
			if (callee?.type === "generic_function")
				callee = callee.childForFieldName("function");
			if (!callee) return null;
			if (callee.type === "field_expression")
				return callee.childForFieldName("field")?.type === "field_identifier"
					? callee.childForFieldName("value")
					: callee;
			return ["identifier", "scoped_identifier"].includes(callee.type)
				? null
				: callee;
		}
		case "try_expression":
		case "await_expression":
		case "index_expression":
		case "parenthesized_expression":
		case "unary_expression":
			return childrenOf(node)[0] ?? null;
		case "reference_expression":
		case "type_cast_expression":
			return node.childForFieldName("value");
		case "binary_expression":
			return node.childForFieldName("left");
		default:
			return null;
	}
}

function expression(
	walk: Walk,
	node: Node | null | undefined,
	frame: Frame,
	context: Context,
): Ty {
	if (!node) return UNKNOWN;
	const chain = [node];
	for (let part = firstPart(node); part; part = firstPart(part))
		chain.push(part);
	let type = leaf(walk, chain.pop()!, frame, context);
	while (chain.length > 0)
		type = combine(walk, chain.pop()!, type, frame, context);
	return type;
}

/** A node whose first part has the type `first`. */
function combine(
	walk: Walk,
	node: Node,
	first: Ty,
	frame: Frame,
	context: Context,
): Ty {
	const value = settled(first);
	const scope = () => scopeOf(walk, frame, context);
	switch (node.type) {
		case "field_expression": {
			const field = node.childForFieldName("field");
			if (!field) return UNKNOWN;
			const name = nameOf(walk, field);
			return fieldAccess(
				walk,
				value,
				field.type === "integer_literal" ? Number(name) : name,
				scope(),
			);
		}
		case "call_expression":
			return call(walk, node, value, frame, context);
		case "try_expression":
			return resultOfTry(value);
		case "await_expression":
			return awaited(value);
		case "index_expression": {
			const index = childrenOf(node)[1];
			const type = expression(walk, index, frame, context);
			return indexed(value, index, type);
		}
		case "parenthesized_expression":
			return followsMacro(walk, node, "matches") ? BOOL : first;
		case "unary_expression": {
			const operator = node.child(0)?.type;
			if (operator === "*") return dereferenced(walk, value, scope());
			return operator === "!" && value.k === "std" && value.name === "bool"
				? value
				: UNKNOWN;
		}
		case "reference_expression":
			if (value.k === "maybeRef") return value;
			return {
				k: "ref",
				mut: node.children.some((c) => c?.type === "mutable_specifier"),
				to: value,
			};
		case "type_cast_expression": {
			const type = node.childForFieldName("type");
			return type ? written(walk, type, frame, context) : UNKNOWN;
		}
		case "binary_expression": {
			expression(walk, node.childForFieldName("right"), frame, context);
			const operator = node.childForFieldName("operator")?.type ?? "";
			return COMPARISONS.has(operator) ? BOOL : UNKNOWN;
		}
		default:
			return UNKNOWN;
	}
}

function indexed(value: Ty, index: Node | undefined, type: Ty): Ty {
	const isRange =
		index?.type === "range_expression" ||
		(type.k === "std" && type.name === "Range");
	const isPosition = index?.type === "integer_literal" || isInteger(type);
	let base = peel(value);
	while (base.k === "std" && ["Box", "Rc", "Arc"].includes(base.name))
		base = peel(argOf(base));
	if (base.k !== "std") return UNKNOWN;
	if (SLICES.has(base.name)) {
		if (isPosition) return argOf(base);
		return isRange ? std("slice", argOf(base)) : UNKNOWN;
	}
	if (base.name === "VecDeque") return isPosition ? argOf(base) : UNKNOWN;
	if (base.name === "str" || base.name === "String")
		return isRange ? std("str") : UNKNOWN;
	return base.name === "HashMap" || base.name === "BTreeMap"
		? argOf(base, 1)
		: UNKNOWN;
}

function dereferenced(walk: Walk, value: Ty, scope: Scope): Ty {
	if (value.k === "ref") return value.to;
	if (value.k === "maybeRef")
		return nextStep(walk.index, value.to, scope) ? UNKNOWN : value;
	if (value.k === "std" && value.name === "pointer") return argOf(value);
	return nextStep(walk.index, value, scope) ?? UNKNOWN;
}

function literal(walk: Walk, node: Node): Ty {
	const text = textOf(walk, node);
	switch (node.type) {
		case "string_literal":
		case "raw_string_literal":
			if (text.startsWith("c"))
				return { k: "ref", mut: false, to: std("CStr") };
			return text.startsWith("b")
				? { k: "ref", mut: false, to: std("array", std("u8")) }
				: STR;
		case "char_literal":
			return std(text.startsWith("b") ? "u8" : "char");
		case "boolean_literal":
			return BOOL;
		default: {
			// A number without a suffix takes its type from what happens to it later.
			const digits = text.startsWith("0x")
				? /[iu](8|16|32|64|128|size)$/u
				: /([iu](8|16|32|64|128|size)|f(32|64))$/u;
			const suffix = digits.exec(text)?.[0];
			return suffix ? std(suffix) : UNKNOWN;
		}
	}
}

/** A name or path used as a value. */
function pathValue(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const segments = segmentsOf(walk, node);
	if (!segments) return UNKNOWN;
	const [head] = segments;
	if (head === "Self") {
		if (segments.length === 1) return context.self;
		const constructor = constructorOf(walk, node, frame, context);
		return constructor && "decl" in constructor
			? made(walk, constructor.decl)
			: UNKNOWN;
	}
	const named = lookupName(
		frame,
		head,
		segments.length === 1 ? "value" : "type",
	);
	if (named) {
		if (segments.length > 1) return UNKNOWN;
		if (named.k === "variable") return named.type;
		if (named.k !== "item") return UNKNOWN;
		const item = named.item.value!;
		const type = item.childForFieldName("type");
		return ["const_item", "static_item"].includes(item.type) && type
			? written(walk, type, frame, context)
			: UNKNOWN;
	}
	const found = resolve(walk, segments, "value", frame, context);
	if (found.kind === "outside")
		return found.path.at(-1) === "None" && STD_CRATES.has(found.path[0])
			? std("Option", UNKNOWN)
			: UNKNOWN;
	if (found.kind !== "decls") return UNKNOWN;
	return join(
		found.decls.map((decl) => {
			if (decl.kind === "variable") {
				const type = decl.node.childForFieldName("type");
				return type
					? typeOf(
							type,
							{ file: decl.file, modPath: decl.modPath, locals: [] },
							UNKNOWN,
							new Map(),
							walk.graph,
						)
					: UNKNOWN;
			}
			// A name alone is a value only for a unit struct or a unit variant; with fields it is a function.
			const isUnit =
				(decl.kind === "struct" || decl.kind === "enum_member") &&
				!decl.node.childForFieldName("body");
			return isUnit ? made(walk, decl) : UNKNOWN;
		}),
	);
}

/** A node that does not start with a part that is evaluated first. */
function leaf(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const each = (nodes: Node[]): Ty[] =>
		nodes.map((child) => expression(walk, child, frame, context));
	switch (node.type) {
		case "identifier":
		case "scoped_identifier":
			return pathValue(walk, node, frame, context);
		case "self": {
			const named = lookupName(frame, "self", "value");
			return named?.k === "variable" ? named.type : UNKNOWN;
		}
		case "string_literal":
		case "raw_string_literal":
		case "char_literal":
		case "boolean_literal":
		case "integer_literal":
		case "float_literal":
			return literal(walk, node);
		case "unit_expression":
			return UNIT;
		case "tuple_expression":
			return std(
				"tuple",
				...each(
					childrenOf(node).filter((c) => c.type !== "attribute_item"),
				).map(settled),
			);
		case "array_expression": {
			const length = node.childForFieldName("length");
			const items = childrenOf(node).filter(
				(c) =>
					c.type !== "attribute_item" && c.startIndex !== length?.startIndex,
			);
			const types = each(items);
			if (length) expression(walk, length, frame, context);
			return std(
				followsMacro(walk, node, "vec") ? "Vec" : "array",
				settled(join(types)),
			);
		}
		case "struct_expression":
			return structLiteral(walk, node, frame, context);
		case "call_expression":
			return call(walk, node, UNKNOWN, frame, context);
		case "block":
			return block(walk, node, frame, context);
		case "unsafe_block":
		case "const_block":
		case "try_block":
		case "gen_block": {
			const body = childrenOf(node).find((c) => c.type === "block");
			const type = block(walk, body, frame, context);
			return node.type === "unsafe_block" || node.type === "const_block"
				? type
				: UNKNOWN;
		}
		case "async_block": {
			const body = childrenOf(node).find((c) => c.type === "block");
			const type = block(walk, body, frame, context);
			return std(
				"Future",
				/\breturn\b/u.test(textOf(walk, node)) ? UNKNOWN : settled(type),
			);
		}
		case "if_expression":
			return branches(walk, node, frame, context);
		case "match_expression":
			return match(walk, node, frame, context);
		case "while_expression": {
			const local = newFrame(frame);
			condition(walk, node.childForFieldName("condition"), local, context);
			block(walk, node.childForFieldName("body"), local, context);
			return UNIT;
		}
		case "loop_expression": {
			const body = node.childForFieldName("body");
			block(walk, body, frame, context);
			return /\bbreak\b/u.test(textOf(walk, node)) ? UNKNOWN : NEVER;
		}
		case "for_expression": {
			const value = expression(
				walk,
				node.childForFieldName("value"),
				frame,
				context,
			);
			const local = newFrame(frame);
			const pattern = node.childForFieldName("pattern");
			if (pattern)
				bindPattern(
					walk,
					pattern,
					itemOf(settled(value)),
					true,
					local,
					context,
				);
			block(walk, node.childForFieldName("body"), local, context);
			return UNIT;
		}
		case "closure_expression":
			return closure(walk, node, [], frame, context);
		case "range_expression": {
			const ends = each(childrenOf(node)).map(settled);
			return std("Range", ends.find((t) => t.k !== "unknown") ?? UNKNOWN);
		}
		case "return_expression":
		case "break_expression":
		case "continue_expression":
			each(childrenOf(node).filter((c) => c.type !== "label"));
			return NEVER;
		case "assignment_expression":
		case "compound_assignment_expr":
			each(childrenOf(node));
			return UNIT;
		case "let_condition":
		case "let_chain":
			condition(walk, node, frame, context);
			return BOOL;
		case "macro_invocation":
			hideByMacro(walk, node, frame);
			return UNKNOWN;
		case "generic_function":
		case "metavariable":
			return UNKNOWN;
		default:
			// Also regions that did not parse.
			each(childrenOf(node));
			return UNKNOWN;
	}
}

/** A macro may bind the names that it is given, so what they were before no longer holds. */
function hideByMacro(walk: Walk, node: Node, frame: Frame): void {
	for (const name of textOf(walk, node).match(/\w+/gu) ?? []) {
		const named = lookupName(frame, name, "value");
		if (named?.k === "variable") frame.vars.set(name, UNKNOWN);
	}
}

function structLiteral(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty {
	const path = node.childForFieldName("name");
	for (const field of childrenOf(node.childForFieldName("body"))) {
		const value =
			field.type === "field_initializer"
				? field.childForFieldName("value")
				: childrenOf(field)[0];
		expression(walk, value, frame, context);
	}
	if (!path) return UNKNOWN;
	const scoped =
		path.type === "generic_type_with_turbofish" || path.type === "generic_type"
			? path.childForFieldName("type")!
			: path;
	const name = scoped.childForFieldName("name") ?? scoped;
	const segments = segmentsOf(walk, path);
	const constructor = constructorOf(walk, path, frame, context);
	let outcome: Outcome;
	if (constructor && "decl" in constructor) {
		outcome = {
			kind: "linked",
			key: constructor.decl.key,
			candidates: [constructor.decl],
			traitDispatch: false,
		};
	} else {
		const [head] = segments ?? [""];
		const local = lookupName(frame, head, "type");
		const found =
			segments && !local && head !== "Self"
				? resolve(walk, segments, "type", frame, context)
				: null;
		outcome =
			found?.kind === "outside"
				? { kind: "outside" }
				: local && segments!.length === 1
					? { kind: "local" }
					: {
							kind: "unproved",
							name: originalName(
								walk,
								nameOf(walk, name),
								found,
								frame,
								context,
							),
						};
	}
	record(walk, name, node, "new", outcome, context);
	if (constructor && "decl" in constructor) return made(walk, constructor.decl);
	return path.type === "type_identifier" && nameOf(walk, path) === "Self"
		? context.self
		: UNKNOWN;
}

// ---- calls

type Target = {
	outcome: Outcome;
	type: (args: Ty[]) => Ty;
	kind: CallEdge["kind"];
};

const unprovedTarget = (name: string): Target => ({
	outcome: { kind: "unproved", name },
	type: () => UNKNOWN,
	kind: "call",
});

/** What a path that the module tree resolves calls. */
function resolved(
	walk: Walk,
	found: Resolution,
	name: string,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const unproved = () =>
		unprovedTarget(originalName(walk, name, found, frame, context));
	if (found.kind === "outside") {
		const last = found.path.at(-1)!;
		const wrap = ["Some", "Ok", "Err"].includes(last) ? last : null;
		return {
			outcome: { kind: "outside" },
			kind: /^[A-Z]/u.test(last) ? "new" : "call",
			type: ([arg = UNKNOWN]) => {
				if (found.path.join("::") === "std::process::exit") return NEVER;
				if (!STD_CRATES.has(found.path[0]) || !wrap) return UNKNOWN;
				if (wrap === "Some") return std("Option", arg);
				return wrap === "Ok"
					? std("Result", arg, UNKNOWN)
					: std("Result", UNKNOWN, arg);
			},
		};
	}
	if (found.kind !== "decls") return unproved();
	const { decls } = found;
	const [first] = decls;
	if (!decls.every((d) => d.key === first.key)) return unproved();
	const link: Outcome = {
		kind: "linked",
		key: first.key,
		candidates: decls,
		traitDispatch: false,
	};
	if (first.kind === "function" || first.kind === "method")
		return {
			outcome: link,
			kind: "call",
			type: () => resultOfAll(walk, decls, null, explicit),
		};
	if (first.kind === "struct" || first.kind === "enum_member")
		return { outcome: link, kind: "new", type: () => made(walk, first) };
	// A `const` or `static` holds a function.
	return first.kind === "variable"
		? { outcome: { kind: "local" }, type: () => UNKNOWN, kind: "call" }
		: unproved();
}

/** What the result of a call to a function on a std or repo type is. */
function functionResult(
	walk: Walk,
	found: Found,
	type: Ty,
	name: string,
	explicit: Ty[],
	args: Ty[],
): Ty {
	const { outcome } = found;
	if (outcome.kind === "linked")
		return resultOfAll(walk, outcome.candidates, found.owner, explicit);
	if (outcome.kind !== "outside") return UNKNOWN;
	if (type.k === "repo") return name === "default" ? type : UNKNOWN;
	if (type.k !== "std") return UNKNOWN;
	if (WRAPPERS.has(type.name) && name === "new")
		return std(type.name, args[0] ?? UNKNOWN);
	return BUILDERS.has(type.name) && BUILDS.has(name) ? type : UNKNOWN;
}

/** What a call of a name or path calls. */
function pathCall(
	walk: Walk,
	callee: Node,
	explicit: Ty[],
	frame: Frame,
	context: Context,
): Target {
	const nameNode = callee.childForFieldName("name") ?? callee;
	const name = nameOf(walk, nameNode);
	const prefix = callee.childForFieldName("path");
	const scope = scopeOf(walk, frame, context);
	const onType = (type: Ty, trait: string | null): Target => {
		const found = findFunction(
			walk.index,
			type,
			name,
			scope,
			context.conditions,
			trait,
		);
		return {
			outcome: found.outcome,
			kind: "call",
			type: (args) => functionResult(walk, found, type, name, explicit, args),
		};
	};
	const namedPrefix = () =>
		namedType(prefix!, scope, context.self, context.generics, walk.graph);

	if (prefix?.type === "bracketed_type") {
		const [inner] = childrenOf(prefix);
		if (!inner || inner.type === "qualified_type") return unprovedTarget(name);
		return onType(written(walk, inner, frame, context), null);
	}
	const segments = segmentsOf(walk, callee);
	if (!segments) return unprovedTarget(name);
	const [head] = segments;

	if (segments.length === 1) {
		const named = lookupName(frame, head, "value");
		if (named) {
			if (named.k === "doubt") return unprovedTarget(name);
			const result =
				named.k === "variable" &&
				named.type.k === "std" &&
				named.type.name === "fn"
					? named.type.args.at(-1)!
					: UNKNOWN;
			return { outcome: { kind: "local" }, kind: "call", type: () => result };
		}
		if (head === "Self")
			return context.self.k === "repo"
				? {
						outcome: {
							kind: "linked",
							key: context.self.decl.key,
							candidates: [context.self.decl],
							traitDispatch: false,
						},
						kind: "new",
						type: () => context.self,
					}
				: unprovedTarget(name);
		return resolved(
			walk,
			resolve(walk, segments, "value", frame, context),
			name,
			explicit,
			frame,
			context,
		);
	}

	if (head === "Self") {
		const constructor = constructorOf(walk, callee, frame, context);
		if (constructor && "decl" in constructor)
			return resolved(
				walk,
				{ kind: "decls", decls: [constructor.decl] },
				name,
				explicit,
				frame,
				context,
			);
		return segments.length === 2
			? onType(context.self, null)
			: unprovedTarget(name);
	}
	// What a body declares, module paths do not see.
	if (context.generics.has(head) || lookupName(frame, head, "type")) {
		return unprovedTarget(name);
	}
	const found = resolve(walk, segments, "value", frame, context);
	const whole = () => resolved(walk, found, name, explicit, frame, context);
	if (found.kind === "decls" && found.decls[0].kind === "enum_member")
		return whole();
	if (!prefix) return whole();

	const type = namedPrefix();
	const last = segments.at(-2)!;
	if (type.k !== "unknown") return onType(type, last);
	const owner = resolve(walk, segments.slice(0, -1), "type", frame, context);
	if (owner.kind === "decls") return unprovedTarget(name);
	// By convention a module is lower case and a type is not.
	if (
		owner.kind === "outside" &&
		(/^[A-Z]/u.test(last) || PRIMITIVES.has(last))
	)
		return onType({ k: "outside", name: owner.path.join("::") }, last);
	return whole();
}

/** The result of an outside method on a value of type `receiver`. */
function outsideResult(
	receiver: Ty,
	name: string,
	closureResult: Ty,
	args: Node[],
	types: Ty[],
): Ty {
	if (receiver.k === "repo" || receiver.k === "ref")
		return name === "clone" || name === "to_owned" ? receiver : UNKNOWN;
	if (
		receiver.k === "std" &&
		SLICES.has(receiver.name) &&
		(name === "get" || name === "get_mut")
	) {
		const isRange =
			args[0]?.type === "range_expression" ||
			(types[0]?.k === "std" && types[0].name === "Range");
		if (args[0]?.type === "integer_literal" || isInteger(types[0] ?? UNKNOWN))
			return std("Option", behind(argOf(receiver)));
		return isRange
			? std("Option", behind(std("slice", argOf(receiver))))
			: UNKNOWN;
	}
	return stdMethod(receiver, name, closureResult).result;
}

function methodCall(
	walk: Walk,
	node: Node,
	callee: Node,
	turbofish: Node | null,
	receiver: Ty,
	frame: Frame,
	context: Context,
): Ty {
	const nameNode = callee.childForFieldName("field")!;
	const name = nameOf(walk, nameNode);
	const found = findMethod(
		walk.index,
		receiver,
		name,
		scopeOf(walk, frame, context),
		context.conditions,
	);
	const params = found.chosen.map(
		(chosen) => stdMethod(chosen, name, UNKNOWN).params,
	);
	const hints = (params[0] ?? []).map((_, i) =>
		join(params.map((list) => list[i] ?? UNKNOWN)),
	);
	const args = childrenOf(node.childForFieldName("arguments")).filter(
		(c) => c.type !== "attribute_item",
	);
	let closureResult = UNKNOWN;
	const types = args.map((arg) => {
		if (arg.type !== "closure_expression")
			return settled(expression(walk, arg, frame, context));
		const type = closure(walk, arg, hints, frame, context);
		closureResult = type.k === "std" ? (type.args.at(-1) ?? UNKNOWN) : UNKNOWN;
		return type;
	});
	record(walk, nameNode, node, "method", found.outcome, context);
	const { outcome } = found;
	if (outcome.kind === "linked")
		return resultOfAll(
			walk,
			outcome.candidates,
			found.owner,
			childrenOf(turbofish).map((t) => written(walk, t, frame, context)),
		);
	if (outcome.kind !== "outside") return UNKNOWN;
	return join(
		found.chosen.map((chosen) =>
			outsideResult(chosen, name, closureResult, args, types),
		),
	);
}

function call(
	walk: Walk,
	node: Node,
	first: Ty,
	frame: Frame,
	context: Context,
): Ty {
	let callee = node.childForFieldName("function");
	let turbofish: Node | null = null;
	if (callee?.type === "generic_function") {
		turbofish = callee.childForFieldName("type_arguments");
		callee = callee.childForFieldName("function");
	}
	if (
		callee?.type === "field_expression" &&
		callee.childForFieldName("field")?.type === "field_identifier"
	)
		return methodCall(walk, node, callee, turbofish, first, frame, context);

	const args = childrenOf(node.childForFieldName("arguments")).filter(
		(c) => c.type !== "attribute_item",
	);
	const types = args.map((arg) =>
		settled(expression(walk, arg, frame, context)),
	);
	if (
		!callee ||
		(callee.type !== "identifier" && callee.type !== "scoped_identifier")
	)
		return first.k === "std" && first.name === "fn"
			? (first.args.at(-1) ?? UNKNOWN)
			: UNKNOWN;

	const nameNode = callee.childForFieldName("name") ?? callee;
	const name = textOf(walk, nameNode);
	// A listed macro, whose `!` the masking took into the name.
	if (name.endsWith("!")) {
		walk.visited.add(nameNode.startIndex);
		const macro = name.slice(0, -1).trim();
		if (NEVER_MACROS.has(macro)) return NEVER;
		if (UNIT_MACROS.has(macro)) return UNIT;
		if (macro === "format") return std("String");
		return macro === "dbg" && types.length === 1 ? types[0] : UNKNOWN;
	}
	const explicit = childrenOf(turbofish).map((t) =>
		written(walk, t, frame, context),
	);
	const target = pathCall(walk, callee, explicit, frame, context);
	record(walk, nameNode, node, target.kind, target.outcome, context);
	return target.type(types);
}

// ---- blocks, branches, closures

/** Binds the parameters of a closure and walks it; the result is its type as a function. */
function closure(
	walk: Walk,
	node: Node,
	hints: Ty[],
	frame: Frame,
	context: Context,
): Ty {
	const local = newFrame(frame);
	const parameters = positions(node.childForFieldName("parameters")!);
	const types = parameters.map((parameter, i) => {
		const annotation =
			parameter.type === "parameter"
				? parameter.childForFieldName("type")
				: null;
		const pattern =
			parameter.type === "parameter"
				? parameter.childForFieldName("pattern")
				: parameter;
		const type = annotation
			? written(walk, annotation, frame, context)
			: behind(hints[i] ?? UNKNOWN);
		if (pattern) bindPattern(walk, pattern, type, true, local, context);
		return type;
	});
	const body = node.childForFieldName("body");
	const inner = settled(expression(walk, body, local, context));
	const annotation = node.childForFieldName("return_type");
	let result = annotation
		? written(walk, annotation, frame, context)
		: body && /\breturn\b/u.test(textOf(walk, body))
			? UNKNOWN
			: inner;
	if (node.children.some((c) => c?.type === "async"))
		result = std("Future", result);
	return std("fn", ...types, result);
}

/** Walks the condition of an `if`, `while` or guard, and binds what its `let` parts bind. */
function condition(
	walk: Walk,
	node: Node | null,
	frame: Frame,
	context: Context,
): void {
	if (!node) return;
	if (node.type === "let_chain") {
		for (const part of childrenOf(node)) condition(walk, part, frame, context);
		return;
	}
	if (node.type !== "let_condition") {
		expression(walk, node, frame, context);
		return;
	}
	const value = expression(
		walk,
		node.childForFieldName("value"),
		frame,
		context,
	);
	const pattern = node.childForFieldName("pattern");
	if (pattern) bindPattern(walk, pattern, value, true, frame, context);
}

function branches(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const types: Ty[] = [];
	let at: Node | null = node;
	while (at?.type === "if_expression") {
		const local = newFrame(frame);
		condition(walk, at.childForFieldName("condition"), local, context);
		types.push(
			block(walk, at.childForFieldName("consequence"), local, context),
		);
		const alternative: Node | null = at.childForFieldName("alternative");
		at = alternative ? (childrenOf(alternative)[0] ?? null) : null;
	}
	if (!at) return UNIT;
	types.push(block(walk, at, frame, context));
	return join(types);
}

function match(walk: Walk, node: Node, frame: Frame, context: Context): Ty {
	const value = expression(
		walk,
		node.childForFieldName("value"),
		frame,
		context,
	);
	const types: Ty[] = [];
	for (const arm of childrenOf(node.childForFieldName("body"))) {
		if (arm.type !== "match_arm") continue;
		const local = newFrame(frame);
		const pattern = arm.childForFieldName("pattern");
		if (pattern) {
			const guard = pattern.childForFieldName("condition");
			const [matched] = positions(pattern);
			if (matched) bindPattern(walk, matched, value, true, local, context);
			condition(walk, guard, local, context);
		}
		types.push(
			expression(walk, arm.childForFieldName("value"), local, context),
		);
	}
	return join(types);
}

/** The items and `use` lines of a block, which hold in all of it, also above their line. */
function hoist(walk: Walk, statements: Node[], frame: Frame): void {
	const add = (name: Node, item: BodyItem) => {
		const key = nameOf(walk, name);
		frame.items.set(key, { ...frame.items.get(key), ...item });
	};
	for (const node of statements) {
		if (node.type === "use_declaration") {
			const uses = walk.uses.get(node.startIndex) ?? [];
			frame.locals = [...frame.locals, ...uses];
			for (const use of uses) {
				if (use.glob) frame.glob = true;
				else frame.uses.add(use.alias ?? use.path.at(-1)!);
			}
			continue;
		}
		if (node.type === "foreign_mod_item") {
			hoist(walk, childrenOf(node.childForFieldName("body")), frame);
			continue;
		}
		const name = node.childForFieldName("name");
		if (!name) continue;
		switch (node.type) {
			case "function_item":
			case "function_signature_item":
			case "const_item":
			case "static_item":
				add(name, { value: node });
				break;
			case "struct_item": {
				const body = node.childForFieldName("body");
				const constructs = body?.type !== "field_declaration_list";
				add(name, { type: node, ...(constructs ? { value: node } : {}) });
				break;
			}
			case "enum_item":
			case "union_item":
			case "trait_item":
			case "type_item":
			case "mod_item":
				add(name, { type: node });
		}
	}
}

function letStatement(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): Ty {
	const valueNode = node.childForFieldName("value");
	const value = valueNode
		? expression(walk, valueNode, frame, context)
		: UNKNOWN;
	const alternative = node.childForFieldName("alternative");
	if (alternative) block(walk, alternative, frame, context);
	const annotation = node.childForFieldName("type");
	let type = settled(value);
	if (annotation) {
		const declared = written(walk, annotation, frame, context);
		// Only a `_` is taken from the value: a type that is not known may convert the value into another one.
		type = /(^|[<([,&;\s])_($|[>)\],;\s])/u.test(textOf(walk, annotation))
			? fill(declared, type)
			: declared;
	}
	const pattern = node.childForFieldName("pattern");
	if (pattern) bindPattern(walk, pattern, type, true, frame, context);
	return value === NEVER ? NEVER : UNIT;
}

/** A block, with its own frame. */
function block(
	walk: Walk,
	node: Node | null | undefined,
	parent: Frame,
	context: Context,
): Ty {
	if (!node) return UNKNOWN;
	if (node.type !== "block") return expression(walk, node, parent, context);
	const frame = newFrame(parent);
	const statements = childrenOf(node);
	hoist(walk, statements, frame);
	let result = UNIT;
	let diverges = false;
	let labeled = false;
	for (const [i, statement] of statements.entries()) {
		let type = UNIT;
		let isValue = false;
		switch (statement.type) {
			case "label":
				labeled = true;
				continue;
			case "let_declaration":
				type = letStatement(walk, statement, frame, context);
				break;
			case "expression_statement":
				type = expression(walk, childrenOf(statement)[0], frame, context);
				isValue = walk.file.source[statement.endIndex - 1] !== ";";
				break;
			case "empty_statement":
			case "attribute_item":
			case "inner_attribute_item":
			case "use_declaration":
				continue;
			case "macro_definition":
				continue;
			case "function_item":
			case "impl_item":
			case "trait_item":
			case "mod_item":
			case "const_item":
			case "static_item":
			case "foreign_mod_item":
				bodyItem(walk, statement, frame, context);
				continue;
			case "struct_item":
			case "enum_item":
			case "union_item":
			case "type_item":
				continue;
			default:
				type = expression(walk, statement, frame, context);
				isValue = true;
		}
		diverges ||= type === NEVER;
		if (isValue && i === statements.length - 1) result = type;
	}
	if (diverges) result = result === UNIT ? NEVER : result;
	// A `break` to the label of the block gives it another value.
	if (labeled && /\bbreak\s*'/u.test(textOf(walk, node))) return UNKNOWN;
	return result;
}

// ---- items

/** The bounds of the generic parameters of an item, on top of those around it. */
function genericsOf(
	walk: Walk,
	node: Node,
	around: ReadonlyMap<string, Ty>,
	self: Ty,
	scope: Scope,
): Map<string, Ty> {
	const generics = new Map(around);
	const parameters = childrenOf(node.childForFieldName("type_parameters"));
	for (const parameter of parameters) {
		const name = parameter.childForFieldName("name");
		if (name && !parameter.type.includes("lifetime"))
			generics.set(nameOf(walk, name), UNKNOWN);
	}
	const predicates = childrenOf(node)
		.filter((child) => child.type === "where_clause")
		.flatMap(childrenOf);
	for (const parameter of parameters) {
		const name = parameter.childForFieldName("name");
		if (!name || parameter.type !== "type_parameter") continue;
		const text = nameOf(walk, name);
		const bounds = [
			parameter,
			...predicates.filter((p) => {
				const left = p.childForFieldName("left");
				return left && textOf(walk, left) === text;
			}),
		].flatMap((bounded) => childrenOf(bounded.childForFieldName("bounds")));
		generics.set(
			text,
			boundOf(bounds, false, scope, self, generics, walk.graph),
		);
	}
	return generics;
}

function fn(walk: Walk, node: Node, around: Frame, context: Context): void {
	const body = node.childForFieldName("body");
	if (!body) return;
	const scope = scopeOf(walk, around, context);
	const inner = {
		...context,
		generics: genericsOf(walk, node, context.generics, context.self, scope),
		poisoned: context.poisoned || node.hasError,
	};
	const frame = newFrame(around, true);
	for (const parameter of childrenOf(node.childForFieldName("parameters"))) {
		if (parameter.type === "self_parameter") {
			const text = textOf(walk, parameter);
			frame.vars.set(
				"self",
				text.startsWith("&")
					? { k: "ref", mut: /\bmut\b/u.test(text), to: inner.self }
					: inner.self,
			);
			continue;
		}
		if (parameter.type !== "parameter") continue;
		const pattern = parameter.childForFieldName("pattern");
		const annotation = parameter.childForFieldName("type");
		if (!pattern || !annotation) continue;
		const type = written(walk, annotation, frame, inner);
		if (pattern.type === "self") frame.vars.set("self", type);
		else bindPattern(walk, pattern, type, true, frame, inner);
	}
	block(walk, body, frame, inner);
}

/** The functions and constants of an `impl` or trait. */
function members(
	walk: Walk,
	node: Node,
	around: Frame,
	context: Context,
	callerOf: (member: Node) => Decl | null,
): void {
	const scope = scopeOf(walk, around, context);
	let self: Ty;
	let generics: Map<string, Ty>;
	if (node.type === "impl_item") {
		generics = genericsOf(walk, node, new Map(), UNKNOWN, scope);
		const type = node.childForFieldName("type");
		self = type ? typeOf(type, scope, UNKNOWN, generics, walk.graph) : UNKNOWN;
	} else {
		const trait = walk.decls.get(node.startIndex);
		self = trait
			? {
					k: "bound",
					traits: [trait],
					outside: [],
					dyn: false,
					sized: bringsSized(trait, walk.graph),
					target: null,
				}
			: UNKNOWN;
		generics = genericsOf(walk, node, new Map(), self, scope);
	}
	for (const member of childrenOf(node.childForFieldName("body"))) {
		const inner = { ...context, self, generics, from: callerOf(member) };
		if (member.type === "function_item") fn(walk, member, around, inner);
		else if (member.type === "const_item")
			expression(
				walk,
				member.childForFieldName("value"),
				newFrame(around, true),
				inner,
			);
	}
}

/** An item inside a function body; its calls belong to that function. */
function bodyItem(
	walk: Walk,
	node: Node,
	frame: Frame,
	context: Context,
): void {
	const own = { ...context, self: UNKNOWN, generics: new Map<string, Ty>() };
	switch (node.type) {
		case "function_item":
			fn(walk, node, frame, own);
			return;
		case "impl_item":
		case "trait_item":
			members(walk, node, frame, own, () => context.from);
			return;
		case "const_item":
		case "static_item":
			expression(
				walk,
				node.childForFieldName("value"),
				newFrame(frame, true),
				own,
			);
			return;
		case "foreign_mod_item":
			return;
		case "mod_item": {
			// Module paths do not reach into a module of a body.
			const hidden = { ...own, poisoned: true };
			const inner = newFrame(frame, true);
			const statements = childrenOf(node.childForFieldName("body"));
			hoist(walk, statements, inner);
			for (const child of statements) bodyItem(walk, child, inner, hidden);
		}
	}
}

/** The items of a file or of an inline module. */
function items(walk: Walk, nodes: Node[], modPath: readonly string[]): void {
	for (const node of nodes) {
		const context: Context = {
			from: walk.decls.get(node.startIndex) ?? null,
			modPath,
			self: UNKNOWN,
			generics: new Map(),
			conditions: new Set(conditionsOf(node, walk.file.source)),
			poisoned: false,
		};
		const frame = newFrame(null);
		switch (node.type) {
			case "function_item":
				fn(walk, node, frame, context);
				break;
			case "const_item":
			case "static_item":
				expression(walk, node.childForFieldName("value"), frame, context);
				break;
			case "impl_item":
			case "trait_item":
				members(
					walk,
					node,
					frame,
					context,
					(member) => walk.decls.get(member.startIndex) ?? null,
				);
				break;
			case "enum_item":
				for (const variant of childrenOf(node.childForFieldName("body")))
					expression(walk, variant.childForFieldName("value"), frame, context);
				break;
			case "mod_item": {
				const name = node.childForFieldName("name");
				const body = node.childForFieldName("body");
				if (name && body)
					items(walk, childrenOf(body), [...modPath, nameOf(walk, name)]);
				break;
			}
			case "ERROR":
				items(walk, childrenOf(node), modPath);
				break;
		}
	}
}

/**
 * Walks every body of a file and tells what each call in it calls. `visited` gets the position of every name that was
 * looked at as a call or constructor.
 */
export function trackFile(
	file: FileDecls,
	graph: ModuleGraph,
	index: MethodIndex,
	visited: Set<number> = new Set(),
): TrackedCall[] {
	const walk: Walk = {
		file,
		graph,
		index,
		visited,
		calls: [],
		decls: new Map(file.decls.map((d) => [d.node.startIndex, d])),
		uses: new Map(),
	};
	for (const use of file.localUses) {
		const list = walk.uses.get(use.node.startIndex);
		if (list) list.push(use);
		else walk.uses.set(use.node.startIndex, [use]);
	}
	const root = file.tree.rootNode;
	items(walk, root.type === "ERROR" ? [root] : childrenOf(root), []);
	return walk.calls;
}
