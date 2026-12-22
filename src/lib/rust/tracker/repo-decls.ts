import type { Node } from "web-tree-sitter";
import {
	type Decl,
	type FileDecls,
	type ImplDecl,
	readVisibility,
} from "../declarations.js";
import { byPlace, entriesOf, genericsIn, rangesOf } from "../lists.js";
import {
	bindings,
	nextStep,
	parameterNames,
	parameterType,
} from "../methods.js";
import { canSee, type ModuleGraph, type Scope } from "../modules.js";
import { STD_CRATES } from "../prelude.js";
import { namedType, type Ty, typeOf } from "../types.js";
import {
	childrenOf,
	lookupName,
	resolve,
	scopeOf,
	segmentsOf,
} from "./scopes.js";
import type { Constructor, Context, Frame, Walk } from "./state.js";
import { argOf, join, NEVER, peel, std, UNIT, UNKNOWN } from "./types.js";

const variants = new WeakMap<ModuleGraph, Map<string, Decl>>();

/** The enum of a variant; the declaration itself for anything else. */
export function typeDeclOf(walk: Walk, decl: Decl): Decl {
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
export function made(walk: Walk, constructor: Decl, args: Ty[] = []): Ty {
	const decl = typeDeclOf(walk, constructor);
	if (decl.kind !== "struct" && decl.kind !== "enum") return UNKNOWN;
	const file = walk.graph.files.get(decl.file)!;
	const names = parameterNames(
		file,
		decl.node.childForFieldName("type_parameters"),
	);
	return { k: "repo", decl, args: names.map((_, i) => args[i] ?? UNKNOWN) };
}

const byKey = new WeakMap<FileDecls, Map<string, Decl[]>>();

/** `decl` and the other declarations that `cfg` may pick in its place. */
function variantDecls(walk: Walk, decl: Decl): Decl[] {
	const file = walk.graph.files.get(decl.file)!;
	let map = byKey.get(file);
	if (!map) {
		map = new Map();
		for (const d of file.decls) {
			const key = `${d.kind} ${d.key}`;
			const list = map.get(key);
			if (list) list.push(d);
			else map.set(key, [d]);
		}
		byKey.set(file, map);
	}
	return map.get(`${decl.kind} ${decl.key}`) ?? [decl];
}

type Field = { type: Node; visibility: Decl["visibility"]; gated: boolean };

/** The fields that may be the one called `field`: several when `cfg` picks between them. */
function fieldsNamed(walk: Walk, owner: Decl, field: string | number): Field[] {
	const { source } = walk.graph.files.get(owner.file)!;
	const body = owner.node.childForFieldName("body");
	const entries = entriesOf(body, source);
	if (body?.type === "field_declaration_list")
		return entries.flatMap(({ node, gated }) => {
			const name = node.childForFieldName("name");
			const type = node.childForFieldName("type");
			if (!name || !type) return [];
			const text = source.slice(name.startIndex, name.endIndex);
			return text.replace(/^r#/u, "") === String(field)
				? [{ type, gated, ...readVisibility(node, source) }]
				: [];
		});
	if (
		body?.type !== "ordered_field_declaration_list" ||
		typeof field !== "number"
	)
		return [];
	const count = entries.filter((entry) => !entry.gated).length;
	return (byPlace(entries, entries)[field] ?? []).map(({ node, modifier }) => ({
		type: node,
		gated: field >= count,
		visibility: modifier
			? readVisibility(modifier, source).visibility
			: ["self"],
	}));
}

/** How many positional fields a constructor has; NaN when `cfg` decides it. */
export function fieldCount(walk: Walk, constructor: Decl): number {
	const counts = variantDecls(walk, constructor).map((decl) => {
		const { source } = walk.graph.files.get(decl.file)!;
		const fields = entriesOf(decl.node.childForFieldName("body"), source);
		return fields.some((field) => field.gated) ? NaN : fields.length;
	});
	return counts.every((count) => count === counts[0]) ? counts[0] : NaN;
}

/**
 * The type of a field, or null when the struct or variant has no such field that the call can see. `sure`: it is there
 * whatever `cfg` decides.
 */
export function fieldOf(
	walk: Walk,
	owner: Decl,
	field: string | number,
	args: Ty[],
	scope: Scope,
): { type: Ty; sure: boolean } | null {
	const types: Ty[] = [];
	let sure = true;
	for (const decl of variantDecls(walk, owner)) {
		const file = walk.graph.files.get(decl.file)!;
		const fields = fieldsNamed(walk, decl, field).filter(
			({ visibility }) =>
				// The fields of a variant are as visible as its enum.
				decl.kind === "enum_member" ||
				canSee(walk.graph, scope, {
					file: decl.file,
					modPath: decl.modPath,
					visibility,
				}),
		);
		sure &&= fields.some(({ gated }) => !gated);
		const self = made(walk, decl, args);
		const names = parameterNames(
			file,
			typeDeclOf(walk, decl).node.childForFieldName("type_parameters"),
		);
		const generics = new Map(names.map((n, i) => [n, args[i] ?? UNKNOWN]));
		for (const { type } of fields)
			types.push(typeOf(type, scopeAt(decl), self, generics, walk.graph));
	}
	return types.length > 0 ? { type: join(types), sure } : null;
}

export function fieldAccess(
	walk: Walk,
	receiver: Ty,
	field: string | number,
	scope: Scope,
): Ty {
	// Fields that `cfg` may leave out, and then one of the same name behind a `Deref` is meant.
	const passed: Ty[] = [];
	let step: Ty | null = receiver;
	for (let i = 0; step && i < 16; i++) {
		const base = peel(step);
		if (base.k === "repo" && base.decl.kind === "struct") {
			const found = fieldOf(walk, base.decl, field, base.args, scope);
			if (found) passed.push(found.type);
			if (found?.sure) return join(passed);
		}
		if (base.k === "std" && base.name === "tuple" && typeof field === "number")
			return join([...passed, argOf(base, field)]);
		step = nextStep(walk.index, base, scope);
	}
	return step ? UNKNOWN : join(passed);
}

const impls = new WeakMap<FileDecls, Map<number, ImplDecl>>();

/** The `impl` around a method or associated item. */
function implOf(walk: Walk, decl: Decl): ImplDecl | undefined {
	const file = walk.graph.files.get(decl.file)!;
	let byMember = impls.get(file);
	if (!byMember) {
		byMember = new Map();
		for (const impl of file.impls)
			for (const member of impl.members)
				byMember.set(member.node.startIndex, impl);
		impls.set(file, byMember);
	}
	return byMember.get(decl.node.startIndex);
}

/** The scope of what is written in `decl`. */
export const scopeAt = (decl: Decl): Scope => ({
	file: decl.file,
	modPath: decl.modPath,
	locals: [],
});

const patterns = new WeakMap<ImplDecl, { names: string[]; pattern: Ty }>();

/** The generic names of an `impl`, and its type with them left open. */
function patternOf(
	walk: Walk,
	impl: ImplDecl,
	scope: Scope,
): { names: string[]; pattern: Ty } {
	let known = patterns.get(impl);
	if (!known) {
		const file = walk.graph.files.get(scope.file)!;
		const names = parameterNames(file, impl.generics);
		const markers = new Map(names.map((n) => [n, parameterType(n)]));
		const pattern = typeOf(impl.type, scope, UNKNOWN, markers, walk.graph);
		known = { names, pattern };
		patterns.set(impl, known);
	}
	return known;
}

/** What `Self` and the generic names stand for in the `impl` around `decl`, given the type it was found on. */
export function implNames(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
): { scope: Scope; self: Ty; generics: Map<string, Ty> } {
	const impl = implOf(walk, decl);
	const scope = scopeAt(decl);
	if (!impl) return { scope, self: UNKNOWN, generics: new Map() };
	const { names, pattern } = patternOf(walk, impl, scope);
	if (names.length === 0) return { scope, self: pattern, generics: new Map() };
	const bound = owner ? bindings(pattern, peel(owner)) : new Map();
	const generics = new Map(names.map((n) => [n, bound.get(n) ?? UNKNOWN]));
	const self = typeOf(impl.type, scope, UNKNOWN, generics, walk.graph);
	return { scope, self, generics };
}

/** `implNames` with the generics of the function itself. `explicit`: the types that a turbofish gives them. */
export function signatureNames(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
	explicit: Ty[],
): ReturnType<typeof implNames> {
	const names = implNames(walk, decl, owner);
	const file = walk.graph.files.get(decl.file)!;
	const own = decl.node.childForFieldName("type_parameters");
	const ranges = rangesOf(genericsIn(own, file.source));
	parameterNames(file, own).forEach((name, i) => {
		const [first, last] = ranges[i];
		const type = first === last ? explicit[first] : undefined;
		names.generics.set(name, type ?? UNKNOWN);
	});
	return names;
}

/**
 * `make()`, kept for a function whose signature reads the same in every call without a turbofish: one that is in no
 * generic `impl`.
 */
export function keptFor<T>(
	walk: Walk,
	decl: Decl,
	store: WeakMap<Decl, T>,
	make: () => T,
): T {
	const known = store.get(decl);
	if (known) return known;
	const value = make();
	const impl = implOf(walk, decl);
	if (!impl || patternOf(walk, impl, scopeAt(decl)).names.length === 0)
		store.set(decl, value);
	return value;
}

const isAsync = (node: Node): boolean =>
	childrenOf(node).some(
		(child) =>
			child.type === "function_modifiers" &&
			child.children.some((c) => c?.type === "async"),
	);

/** What a function gives back, its return type read by `read`. */
export function declaredResult(node: Node, read: (type: Node) => Ty): Ty {
	const type = node.childForFieldName("return_type");
	const result = !type ? UNIT : type.type === "never_type" ? NEVER : read(type);
	return isAsync(node) ? std("Future", result) : result;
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
	if (decl.kind === "method" && !implOf(walk, decl)) return UNKNOWN;
	const { scope, self, generics } = signatureNames(walk, decl, owner, explicit);
	return declaredResult(decl.node, (type) =>
		typeOf(type, scope, self, generics, walk.graph),
	);
}

const results = new WeakMap<Decl, Ty>();

export const resultOfAll = (
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	explicit: Ty[],
): Ty =>
	join(
		decls.map((decl) => {
			const read = () => returnType(walk, decl, owner, explicit);
			return explicit.length > 0 ? read() : keptFor(walk, decl, results, read);
		}),
	);

export function constructorOf(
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
		const self = context.self.decl;
		if (rest.length === 0) return { decl: self };
		// Under the type of the `impl`, whose name may mean something else here.
		const key = `${self.key}.${rest.join(".")}`;
		const variant = walk.graph.files
			.get(self.file)!
			.decls.find((d) => d.kind === "enum_member" && d.key === key);
		return variant ? { decl: variant } : null;
	}
	if (lookupName(frame, head, "type")) return null;
	for (const ns of ["value", "type"] as const) {
		const found = resolve(walk, segments, ns, frame, context);
		if (found.kind === "outside") {
			const name = found.path.at(-1);
			if (
				STD_CRATES.has(found.path[0]) &&
				(name === "Some" || name === "Ok" || name === "Err")
			)
				return { std: name };
			// A struct with named fields is no value, so a glob may have answered in its place.
			continue;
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
