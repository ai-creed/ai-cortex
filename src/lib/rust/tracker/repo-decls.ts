import type { Node } from "web-tree-sitter";
import {
	type Decl,
	type FileDecls,
	type ImplDecl,
	readVisibility,
} from "../declarations.js";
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
	textOf,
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

type Field = { type: Node; visibility: Decl["visibility"] };

/** The fields that may be the one called `field`: several when `cfg` picks between them. */
function fieldsNamed(walk: Walk, owner: Decl, field: string | number): Field[] {
	const { source } = walk.graph.files.get(owner.file)!;
	const body = owner.node.childForFieldName("body");
	const found: Field[] = [];
	if (body?.type === "field_declaration_list") {
		for (const child of childrenOf(body)) {
			const name = child.childForFieldName("name");
			const type = child.childForFieldName("type");
			if (!name || !type) continue;
			const text = source.slice(name.startIndex, name.endIndex);
			if (text.replace(/^r#/u, "") === String(field))
				found.push({ type, ...readVisibility(child, source) });
		}
	} else if (
		body?.type === "ordered_field_declaration_list" &&
		typeof field === "number"
	) {
		// A field under `cfg` moves the ones behind it, so each has a range of positions.
		let surely = 0;
		let maybe = 0;
		let gated = false;
		let modifier: Node | null = null;
		for (const child of childrenOf(body)) {
			if (child.type === "attribute_item")
				gated ||= /^#\s*\[\s*cfg\s*\(/u.test(
					source.slice(child.startIndex, child.endIndex),
				);
			else if (child.type === "visibility_modifier") modifier = child;
			else {
				if (field >= surely && field <= maybe)
					found.push({
						type: child,
						visibility: modifier
							? readVisibility(modifier, source).visibility
							: ["self"],
					});
				maybe++;
				if (!gated) surely++;
				gated = false;
				modifier = null;
			}
		}
	}
	return found;
}

/** How many positional fields a constructor has; NaN when `cfg` decides it. */
export function fieldCount(walk: Walk, constructor: Decl): number {
	const body = childrenOf(constructor.node.childForFieldName("body"));
	const gated = body.some(
		(c) =>
			c.type === "attribute_item" &&
			/^#\s*\[\s*cfg\s*\(/u.test(textOf(walk, c)),
	);
	const fields = body.filter(
		(c) => !["attribute_item", "visibility_modifier"].includes(c.type),
	);
	return gated ? NaN : fields.length;
}

/** The type of a field, or null when the struct or variant has no such field that the call can see. */
export function fieldOf(
	walk: Walk,
	owner: Decl,
	field: string | number,
	args: Ty[],
	scope: Scope,
): Ty | null {
	const types: Ty[] = [];
	let without = false;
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
		without ||= fields.length === 0;
		if (fields.length === 0) continue;
		const self = made(walk, decl, args);
		const names = parameterNames(
			file,
			typeDeclOf(walk, decl).node.childForFieldName("type_parameters"),
		);
		const generics = new Map(names.map((n, i) => [n, args[i] ?? UNKNOWN]));
		for (const { type } of fields)
			types.push(
				typeOf(
					type,
					{ file: decl.file, modPath: decl.modPath, locals: [] },
					self,
					generics,
					walk.graph,
				),
			);
	}
	if (types.length === 0) return null;
	return without ? UNKNOWN : join(types);
}

export function fieldAccess(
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

/** What `Self` and the generic names stand for in the `impl` around `decl`, given the type it was found on. */
export function implNames(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
): { scope: Scope; self: Ty; generics: Map<string, Ty> } {
	const file = walk.graph.files.get(decl.file)!;
	const impl = implOf(walk, decl);
	const scope = { file: decl.file, modPath: decl.modPath, locals: [] };
	if (!impl) return { scope, self: UNKNOWN, generics: new Map() };
	const names = parameterNames(file, impl.generics);
	const markers = new Map(names.map((n) => [n, parameterType(n)]));
	const pattern = typeOf(impl.type, scope, UNKNOWN, markers, walk.graph);
	const bound = owner ? bindings(pattern, peel(owner)) : new Map();
	const generics = new Map(names.map((n) => [n, bound.get(n) ?? UNKNOWN]));
	const self = typeOf(impl.type, scope, UNKNOWN, generics, walk.graph);
	return { scope, self, generics };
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
	const { scope, self, generics } = implNames(walk, decl, owner);
	const file = walk.graph.files.get(decl.file)!;
	parameterNames(file, decl.node.childForFieldName("type_parameters")).forEach(
		(name, i) => generics.set(name, explicit[i] ?? UNKNOWN),
	);
	return declaredResult(decl.node, (type) =>
		typeOf(type, scope, self, generics, walk.graph),
	);
}

export const resultOfAll = (
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	explicit: Ty[],
): Ty => join(decls.map((d) => returnType(walk, d, owner, explicit)));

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
