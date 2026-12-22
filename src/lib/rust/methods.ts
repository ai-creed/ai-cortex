import type { Node } from "web-tree-sitter";
import {
	attributesOf,
	type Decl,
	type FileDecls,
	type ImplDecl,
} from "./declarations.js";
import { DEP_TRAITS } from "./dep-traits.js";
import { memberKey } from "./module-graph.js";
import { implTypes } from "./module-lookup.js";
import { conditionsOf } from "./module-tree.js";
import {
	canSee,
	type ModuleGraph,
	outsideImports,
	resolvePath,
	type Scope,
	type TraitName,
	traitScope,
} from "./modules.js";
import { STD_CRATES } from "./prelude.js";
import {
	BLANKET_TRAITS,
	OWN_TRAITS,
	STD_DYN_METHODS,
	STD_SELF_METHODS,
	STD_TRAIT_MODULES,
	STD_TRAITS,
	STD_UNSTABLE,
} from "./std-names.js";
import { hasStdMethod, POINTERS, words } from "./std-table.js";
import {
	dependencyFits,
	printTy,
	type SelfForm,
	type Ty,
	typeOf,
} from "./types.js";

export type Outcome =
	// candidates: the definitions that may run, one when the source decides it
	| {
			kind: "linked";
			key: string;
			candidates: Decl[];
			traitDispatch: boolean;
	  }
	| { kind: "local" }
	| { kind: "outside" }
	| { kind: "unproved"; name: string }; // original name, not the alias

export type Found = {
	outcome: Outcome;
	// For an outside method: the types whose method was chosen, one for each number of references that was tried.
	chosen: Ty[];
	// For a linked method: the type that has it.
	owner: Ty | null;
};

type Form = SelfForm | null; // null: an associated function

type Method = { decl: Decl; form: Form; conditions: readonly string[] };

type InherentImpl = {
	target: Ty;
	bounded: boolean;
	methods: Map<string, Method[]>;
};

type TraitRef =
	| { k: "repo"; decl: Decl }
	| { k: "std"; name: string }
	| { k: "other" };

type TraitImpl = {
	trait: TraitRef;
	traitName: string; // as written, without its path
	target: Ty;
	bounded: boolean;
	conditions: readonly string[];
	written: Map<string, Form>;
	derefTarget: Ty | null; // `type Target`, of a `Deref`
};

/** An `impl` that the declarations do not hold: in a body, or for a type that they cannot name. */
type LooseImpl = {
	words: ReadonlySet<string>; // of the type
	blanket: boolean;
	methods: Set<string>;
};

export type MethodIndex = {
	graph: ModuleGraph;
	inherent: Map<Decl, InherentImpl[]>;
	traitImpls: TraitImpl[];
	// The impls that write a method of the name, or whose trait declares one.
	byMethod: Map<string, TraitImpl[]>;
	loose: LooseImpl[];
	traits: Map<Decl, Map<string, Form>>;
	derives: Map<
		Decl,
		{ name: string; conditions: readonly string[]; generic: boolean }[]
	>;
	methodNames: Set<string>;
	scopes: Map<string, string>; // answers of traitScope and outsideImports
	imports: Map<string, ReturnType<typeof outsideImports>>;
};

type Candidate = {
	target: Decl[] | "outside" | "unknown";
	sure: boolean;
	inherent: boolean;
	unseen?: "dependency" | "std";
	receiver: Ty; // the type that has the method
};

type Fit = "yes" | "maybe" | "no";

type Query = {
	index: MethodIndex;
	name: string;
	scope: Scope;
	conditions: ReadonlySet<string>;
	around?: TraitName | null; // of the `impl` or trait around the call
};

const UNKNOWN: Ty = { k: "unknown" };

const PARAMETER = "$";

/** Stands for a generic parameter of an `impl` in its target. */
export const parameterType = (name: string): Ty => ({
	k: "std",
	name: `${PARAMETER}${name}`,
	args: [],
});

const isParameter = (t: Ty): boolean =>
	t.k === "std" && t.name.startsWith(PARAMETER);

const isPointer = (t: Ty): t is Ty & { k: "std" } =>
	t.k === "std" && POINTERS.has(t.name);

const ref = (to: Ty, mut: boolean): Ty => ({ k: "ref", mut, to });

const peel = (t: Ty): Ty => (t.k === "ref" ? peel(t.to) : t);

const DERIVABLE = words(
	"Clone Copy Debug Default PartialEq Eq PartialOrd Ord Hash",
);

// The functions without `self` that a derive gives.
const DERIVED_FUNCTIONS = words("Default.default Clone.clone");

// What a blanket implementation of std needs, by the trait that it gives.
const BLANKET_PREMISES: [string, string | null][] = [
	...BLANKET_TRAITS.get("*")!.map((given): [string, null] => [given, null]),
	...[...BLANKET_TRAITS]
		.filter(([premise]) => premise !== "*")
		.flatMap(([premise, given]) =>
			given.map((name): [string, string] => [name, premise]),
		),
];

const DEREF_TARGETS: Record<string, string> = {
	String: "str",
	PathBuf: "Path",
	OsString: "OsStr",
	CString: "CStr",
};

function selfForm(node: Node, source: string): Form {
	const first = node
		.childForFieldName("parameters")
		?.namedChildren.find(
			(p) => p && p.type !== "attribute_item" && !p.type.includes("comment"),
		);
	if (!first) return null;
	const text = (n: Node) => source.slice(n.startIndex, n.endIndex);
	if (first.type === "self_parameter") {
		const written = text(first);
		if (!written.startsWith("&")) return "value";
		return /\bmut\b/u.test(written) ? "mut" : "ref";
	}
	const pattern = first.childForFieldName("pattern");
	const type = first.childForFieldName("type");
	if (!pattern || !type || text(pattern) !== "self") return null;
	const written = text(type).replace(/'\w+|\s/gu, "");
	if (written === "Self") return "value";
	if (written === "&Self") return "ref";
	return written === "&mutSelf" ? "mut" : "other";
}

const hasBounds = (impl: ImplDecl): boolean => {
	const parameters = impl.generics?.namedChildren ?? [];
	const owner = impl.type.parent;
	return (
		parameters.some((p) => p?.childForFieldName("bounds")) ||
		Boolean(owner?.namedChildren.some((c) => c?.type === "where_clause"))
	);
};

export const parameterNames = (
	file: FileDecls,
	generics: Node | null,
): string[] =>
	(generics?.namedChildren ?? []).flatMap((parameter) => {
		const name = parameter?.childForFieldName("name");
		return name && !parameter!.type.includes("lifetime")
			? [file.source.slice(name.startIndex, name.endIndex)]
			: [];
	});

/** The names of the `fn` items written in a token tree. */
const functionsIn = (text: string): string[] =>
	[...text.matchAll(/\bfn\s+(?:r#)?(\w+)/gu)].map((match) => match[1]);

function traitRef(
	graph: ModuleGraph,
	file: FileDecls,
	impl: ImplDecl,
): { trait: TraitRef; traitName: string } {
	const node = impl.trait!;
	const text = file.source.slice(node.startIndex, node.endIndex);
	const segments = text
		.split("<")[0]
		.split("::")
		.map((s) => s.trim().replace(/^r#/u, ""));
	const traitName = segments.at(-1)!;
	const scope = { file: file.file, modPath: impl.modPath, locals: [] };
	const found = resolvePath(graph, scope, segments, "type");
	if (
		found.kind === "decls" &&
		found.decls.length === 1 &&
		found.decls[0].kind === "interface"
	)
		return { trait: { k: "repo", decl: found.decls[0] }, traitName };
	if (found.kind === "outside" && STD_CRATES.has(found.path[0])) {
		const last = found.path.at(-1)!;
		const name = last === "Write" ? `${found.path.at(-2)}::Write` : last;
		if (STD_TRAITS.has(name))
			return { trait: { k: "std", name }, traitName: last };
	}
	return { trait: { k: "other" }, traitName };
}

export function buildMethodIndex(
	files: ReadonlyMap<string, FileDecls>,
	graph: ModuleGraph,
): MethodIndex {
	const index: MethodIndex = {
		graph,
		inherent: new Map(),
		traitImpls: [],
		byMethod: new Map(),
		loose: [],
		traits: new Map(),
		derives: new Map(),
		methodNames: new Set(),
		scopes: new Map(),
		imports: new Map(),
	};
	for (const file of files.values()) addFile(index, file);
	for (const impl of index.traitImpls) {
		const declared =
			impl.trait.k === "repo"
				? index.traits.get(impl.trait.decl)
				: impl.trait.k === "std"
					? STD_TRAITS.get(impl.trait.name)
					: undefined;
		for (const name of new Set([
			...impl.written.keys(),
			...(declared?.keys() ?? []),
		])) {
			const list = index.byMethod.get(name);
			if (list) list.push(impl);
			else index.byMethod.set(name, [impl]);
		}
	}
	return index;
}

const implsWith = (index: MethodIndex, name: string): TraitImpl[] =>
	index.byMethod.get(name) ?? [];

/** The form of a method of an impl: as written, or as the trait declares it. */
function formIn(
	index: MethodIndex,
	impl: TraitImpl,
	name: string,
): Form | undefined {
	const written = impl.written.get(name);
	if (written !== undefined) return written;
	if (impl.trait.k === "repo")
		return index.traits.get(impl.trait.decl)?.get(name);
	return impl.trait.k === "std"
		? STD_TRAITS.get(impl.trait.name)?.get(name)
		: undefined;
}

function addFile(index: MethodIndex, file: FileDecls): void {
	const { graph } = index;
	const methodOf = (decl: Decl): Method => ({
		decl,
		form: selfForm(decl.node, file.source),
		conditions: conditionsOf(decl.node, file.source),
	});
	const known = new Set<number>();
	for (const impl of file.impls) {
		known.add(impl.type.startIndex);
		const generics = new Map(
			parameterNames(file, impl.generics).map((n) => [n, parameterType(n)]),
		);
		const scope = { file: file.file, modPath: impl.modPath, locals: [] };
		const target = typeOf(impl.type, scope, UNKNOWN, generics, graph);
		const methods = impl.methods.map(methodOf);
		for (const method of methods) index.methodNames.add(method.decl.name);
		if (impl.trait) {
			// `cfg` may pick between several targets, and then they have to agree.
			const targets = impl.members
				.filter((m) => m.kind === "type" && m.name === "Target")
				.flatMap((m) => m.node.childForFieldName("type") ?? [])
				.map((node) => typeOf(node, scope, target, generics, graph));
			const agreed = new Set(targets.map(printTy)).size === 1;
			index.traitImpls.push({
				...traitRef(graph, file, impl),
				derefTarget:
					targets.length === 0 ? null : agreed ? targets[0] : UNKNOWN,
				target,
				bounded: hasBounds(impl),
				conditions: conditionsOf(impl.type.parent!, file.source),
				written: new Map(methods.map((m) => [m.decl.name, m.form])),
			});
			continue;
		}
		const byName = new Map<string, Method[]>();
		for (const method of methods) {
			const list = byName.get(method.decl.name);
			if (list) list.push(method);
			else byName.set(method.decl.name, [method]);
		}
		const entry = { target, bounded: hasBounds(impl), methods: byName };
		for (const type of implTypes(graph, file, impl)) {
			const list = index.inherent.get(type);
			if (list) list.push(entry);
			else index.inherent.set(type, [entry]);
		}
	}
	addRest(index, file, known);
	addTypes(index, file);
}

/** The `impl` blocks that `file.impls` lacks, and the methods that macros write. */
function addRest(
	index: MethodIndex,
	file: FileDecls,
	known: ReadonlySet<number>,
): void {
	const text = (node: Node) =>
		file.source.slice(node.startIndex, node.endIndex);
	const found = file.tree.rootNode.descendantsOfType([
		"impl_item",
		"macro_definition",
		"macro_invocation",
	]);
	for (const node of found) {
		if (!node) continue;
		if (node.type !== "impl_item") {
			for (const name of functionsIn(text(node))) index.methodNames.add(name);
			continue;
		}
		const type = node.childForFieldName("type");
		if (!type || known.has(type.startIndex)) continue;
		const methods = new Set<string>();
		for (const child of node.childForFieldName("body")?.namedChildren ?? []) {
			const name = child?.childForFieldName("name");
			if (child?.type === "function_item" && name) methods.add(text(name));
		}
		for (const name of methods) index.methodNames.add(name);
		const named = text(type).match(/\w+/gu) ?? [];
		const parameters = parameterNames(
			file,
			node.childForFieldName("type_parameters"),
		);
		index.loose.push({
			words: new Set(named),
			blanket: parameters.includes(text(type).replace(/^[&\s]+/u, "")),
			methods,
		});
	}
}

function addTypes(index: MethodIndex, file: FileDecls): void {
	for (const decl of file.decls) {
		if (decl.kind === "interface") {
			const members =
				index.graph.members.get(
					memberKey(decl.file, decl.modPath, decl.symbol.qualifiedName),
				) ?? [];
			const methods = new Map<string, Form>();
			for (const member of members) {
				if (member.kind !== "method") continue;
				methods.set(member.name, selfForm(member.node, file.source));
				index.methodNames.add(member.name);
			}
			index.traits.set(decl, methods);
		}
		if (decl.kind !== "struct" && decl.kind !== "enum") continue;
		const generic = decl.node.childForFieldName("type_parameters") !== null;
		const derives = attributesOf(decl.node).flatMap((attribute) => {
			const written = file.source.slice(
				attribute.startIndex,
				attribute.endIndex,
			);
			const list = /\bderive\s*\(([^)]*)\)/u.exec(written)?.[1];
			const conditions = written.startsWith("cfg_attr") ? [written] : [];
			return (list?.split(",") ?? [])
				.map((path) => path.trim().split("::").at(-1)!)
				.filter((name) => DERIVABLE.has(name))
				.map((name) => ({ name, conditions, generic }));
		});
		if (derives.length > 0) index.derives.set(decl, derives);
	}
}

/** Whether an `impl` for `pattern` covers the type `actual`. */
function fit(pattern: Ty, actual: Ty): Fit {
	if (isParameter(pattern)) return "yes";
	if (pattern.k === "unknown" || actual.k === "unknown") return "maybe";
	if (actual.k === "maybeRef" || pattern.k === "maybeRef") return "maybe";
	const all = (a: Ty[], b: Ty[]): Fit => {
		const fits = a.map((t, i) => fit(t, b[i] ?? UNKNOWN));
		if (fits.includes("no")) return "no";
		return fits.includes("maybe") ? "maybe" : "yes";
	};
	switch (pattern.k) {
		case "repo":
			return actual.k === "repo" && actual.decl === pattern.decl
				? all(pattern.args, actual.args)
				: "no";
		case "std":
			return actual.k === "std" && actual.name === pattern.name
				? all(pattern.args, actual.args)
				: "no";
		case "ref":
			return actual.k === "ref" && actual.mut === pattern.mut
				? fit(pattern.to, actual.to)
				: "no";
		case "outside":
			return actual.k === "outside" ? "maybe" : "no";
		case "bound":
			return actual.k === "bound" ? "maybe" : "no";
	}
}

const scopeOf = (scope: Scope): string =>
	`${scope.file}\0${scope.modPath.join(".")}\0${scope.locals.map((u) => u.node.startIndex)}`;

/** Whether two names stand for the same trait of the repo or of std. */
function isSameTrait(a: TraitName, b: TraitName): boolean {
	if ("decl" in a) return "decl" in b && a.decl.key === b.decl.key;
	return (
		"path" in b &&
		STD_CRATES.has(a.path[0]) &&
		STD_CRATES.has(b.path[0]) &&
		a.path.slice(-2).join("::") === b.path.slice(-2).join("::")
	);
}

function inScope(query: Query, trait: TraitName): "in" | "out" | "unknown" {
	const { index, scope, around } = query;
	// rustc has the trait of the `impl` or trait around in scope there.
	if (around && isSameTrait(around, trait)) return "in";
	const key = `${scopeOf(scope)}\0${"decl" in trait ? trait.decl.key : trait.path.join("::")}`;
	let answer = index.scopes.get(key);
	if (!answer) {
		answer = traitScope(index.graph, scope, trait);
		index.scopes.set(key, answer);
	}
	return answer as "in" | "out" | "unknown";
}

const stdTrait = (name: string): TraitName => ({
	path: ["std", STD_TRAIT_MODULES.get(name)!, name.replace(/^.*::/u, "")],
});

const under = (query: Query, conditions: readonly string[]): boolean =>
	conditions.every((c) => query.conditions.has(c));

/** Whether an import may bring a trait of a dependency that has the method. */
function mayImport(query: Query): boolean {
	const { index, scope, name } = query;
	const key = scopeOf(scope);
	let imports = index.imports.get(key);
	if (!imports) {
		imports = outsideImports(index.graph, scope);
		index.imports.set(key, imports);
	}
	return imports.some((brought) => {
		if (!brought) return true;
		const [crate] = brought.path;
		if (STD_CRATES.has(crate)) return false;
		const table = DEP_TRAITS.get(crate);
		if (
			!table ||
			!dependencyFits({ graph: index.graph, scope }, crate, table.version)
		)
			return true;
		return (
			(brought.glob
				? table.foreign.size > 0
				: table.foreign.has(brought.path.at(-1)!)) ||
			[...table.traits.values()].some((methods) => methods.has(name))
		);
	});
}

/** Whether a type has a std trait. */
function hasStd(index: MethodIndex, type: Ty, trait: string): Fit {
	if (type.k === "ref" || isPointer(type)) {
		const own = OWN_TRAITS.get(
			type.k === "ref" ? (type.mut ? "&mut" : "&") : type.name,
		)!;
		if (own.always.includes(trait)) return "yes";
		if (own.whenInner.includes(trait))
			return hasStd(
				index,
				type.k === "ref" ? type.to : (type.args[0] ?? UNKNOWN),
				trait,
			);
		if (own.maybe.includes(trait)) return "maybe";
		return index.traitImpls.some(
			(i) => i.trait.k === "std" && i.trait.name === trait,
		)
			? "maybe"
			: "no";
	}
	if (type.k !== "repo") return "maybe";
	const derives = index.derives.get(type.decl) ?? [];
	if (
		derives.some(
			(d) => d.name === trait || (trait === "Clone" && d.name === "Copy"),
		)
	)
		return "yes";
	const fits = index.traitImpls
		.filter((i) => i.trait.k !== "repo" && i.traitName === trait)
		.map((i) => fit(i.target, type));
	if (fits.includes("yes")) return "yes";
	return fits.includes("maybe") ? "maybe" : "no";
}

const inherentOf = (query: Query, type: Ty): [Method, Fit][] => {
	if (type.k !== "repo") return [];
	return (query.index.inherent.get(type.decl) ?? []).flatMap((impl) => {
		const fits = fit(impl.target, type);
		if (fits === "no") return [];
		return (impl.methods.get(query.name) ?? [])
			.filter((m) => canSee(query.index.graph, query.scope, m.decl))
			.map((method): [Method, Fit] => [
				method,
				impl.bounded || !under(query, method.conditions) ? "maybe" : fits,
			]);
	});
};

/** The methods of `type` itself whose `self` is written as `form`. */
function inherentCandidates(
	query: Query,
	type: Ty,
	form: SelfForm,
): Candidate[] {
	const { name, index } = query;
	const outside = (sure: boolean): Candidate => ({
		target: "outside",
		sure,
		inherent: true,
		receiver: type,
	});
	if (isPointer(type)) {
		const own = OWN_TRAITS.get(type.name)!;
		if (own.methods.get(name) === form) return [outside(true)];
		const maybe = own.maybeMethods.get(name);
		return maybe === form || maybe === "other" ? [outside(false)] : [];
	}
	if (type.k === "bound") {
		const unsure = (target: "outside" | "unknown"): Candidate => ({
			...outside(false),
			target,
		});
		return [
			...type.traits
				.filter((t) => index.traits.get(t)?.get(name) === form)
				.map(() => unsure("unknown")),
			...type.outside.flatMap((path) => {
				if (!STD_CRATES.has(path[0])) return [unsure("unknown")];
				const trait = path.at(-1)!;
				if (STD_TRAITS.get(trait)?.get(name) !== form) return [];
				// What stands behind the bound may be a type of the repo, and then its `impl` runs.
				const repo = implsWith(index, name).some(
					(impl) => impl.trait.k === "std" && impl.trait.name === trait,
				);
				return [unsure(repo ? "unknown" : "outside")];
			}),
		];
	}
	return inherentOf(query, type)
		.filter(([method]) => method.form === form)
		.map(([method, fits]) => ({
			target: [method.decl],
			sure: fits === "yes",
			inherent: true,
			receiver: type,
		}));
}

/** The methods that traits give to `type` with `self` written as `form`. */
function traitCandidates(query: Query, type: Ty, form: SelfForm): Candidate[] {
	const { index, name } = query;
	const found: Candidate[] = [];
	const add = (
		target: "outside" | "unknown",
		trait: TraitName,
		sure: boolean,
	): void => {
		const scope = inScope(query, trait);
		if (scope === "out") return;
		found.push({
			target,
			sure: sure && scope === "in",
			inherent: false,
			receiver: type,
		});
	};
	// A std method that std marks unstable is passed over when anything else fits.
	const addStd = (trait: string, sure: boolean): void => {
		if (STD_TRAITS.get(trait)?.get(name) === form)
			add(
				"outside",
				stdTrait(trait),
				sure && !STD_UNSTABLE.has(`${trait}.${name}`),
			);
	};

	for (const impl of implsWith(index, name)) {
		const written = impl.written.get(name);
		const { trait } = impl;
		if (formIn(index, impl, name) !== form) continue;
		const fits = fit(impl.target, type);
		if (fits === "no") continue;
		if (trait.k === "repo") add("unknown", { decl: trait.decl }, false);
		else if (trait.k === "other") found.push(unknownCandidate(type));
		else if (written !== undefined) add("unknown", stdTrait(trait.name), false);
		else
			addStd(
				trait.name,
				fits === "yes" && !impl.bounded && under(query, impl.conditions),
			);
	}
	if (type.k === "repo") {
		for (const derive of index.derives.get(type.decl) ?? [])
			addStd(derive.name, !derive.generic && under(query, derive.conditions));
	}
	if (type.k === "repo" || type.k === "ref" || isPointer(type)) {
		for (const [given, premise] of BLANKET_PREMISES) {
			if (STD_TRAITS.get(given)?.get(name) !== form) continue;
			const has = premise ? hasStd(index, type, premise) : "yes";
			if (has !== "no") addStd(given, has === "yes");
		}
	}
	if (type.k === "ref" || isPointer(type)) {
		const own = OWN_TRAITS.get(
			type.k === "ref" ? (type.mut ? "&mut" : "&") : type.name,
		)!;
		const inner = type.k === "ref" ? type.to : (type.args[0] ?? UNKNOWN);
		for (const trait of own.always) addStd(trait, true);
		for (const trait of own.whenInner) {
			if (STD_TRAITS.get(trait)?.get(name) !== form) continue;
			const has = hasStd(index, inner, trait);
			if (has !== "no") addStd(trait, has === "yes");
		}
		for (const trait of own.maybe) addStd(trait, false);
	}
	return found;
}

const unknownCandidate = (receiver: Ty): Candidate => ({
	target: "unknown",
	sure: false,
	inherent: false,
	receiver,
});

const namesOf = (type: Ty): string | null =>
	type.k === "repo" ? type.decl.name : type.k === "std" ? type.name : null;

/** Whether an `impl` that the index could not read may add to `type`. */
const looseImpls = (index: MethodIndex, type: Ty): LooseImpl[] => {
	const name = namesOf(peel(type));
	return index.loose.filter(
		(impl) => impl.blanket || (name !== null && impl.words.has(name)),
	);
};

/** What may be in every place of a step, without the source showing it. */
function unseen(query: Query, step: Ty): Candidate[] {
	const { name } = query;
	const found: Candidate[] = [];
	if (mayImport(query))
		found.push({ ...unknownCandidate(step), unseen: "dependency" });
	if (looseImpls(query.index, step).some((i) => i.methods.has(name)))
		found.push(unknownCandidate(step));
	const inner = isPointer(step) ? peel(step.args[0] ?? UNKNOWN) : step;
	const fromStd =
		(inner.k === "std" && !isPointer(inner) && STD_SELF_METHODS.has(name)) ||
		(inner.k === "bound" &&
			inner.dyn &&
			inner.outside.some((p) => ["Any", "Error"].includes(p.at(-1)!)) &&
			STD_DYN_METHODS.has(name));
	if (fromStd)
		found.push({
			target: "outside",
			sure: false,
			inherent: true,
			unseen: "std",
			receiver: step,
		});
	return found;
}

/** A method written as `self: Rc<Self>` and the like. */
function wrappedCandidates(query: Query, place: Ty): Candidate[] {
	const wrapper = peel(place);
	if (!isPointer(wrapper)) return [];
	const inner = peel(wrapper.args[0] ?? UNKNOWN);
	const { index, name } = query;
	const byTrait =
		implsWith(index, name).some(
			(impl) =>
				formIn(index, impl, name) === "other" &&
				fit(impl.target, inner) !== "no",
		) ||
		// A `dyn` or a bounded generic has the methods of its bounds.
		(inner.k === "bound" &&
			(inner.traits.some((t) => index.traits.get(t)?.get(name) === "other") ||
				inner.outside.some(
					(path) =>
						!STD_CRATES.has(path[0]) ||
						STD_TRAITS.get(path.at(-1)!)?.get(name) === "other",
				)));
	return [
		...(byTrait ? [unknownCandidate(inner)] : []),
		...inherentOf(query, inner)
			.filter(([method]) => method.form === "other")
			.map(([method]) => ({
				target: [method.decl],
				sure: false,
				inherent: true,
				receiver: inner,
			})),
	];
}

function candidatesAt(query: Query, place: Ty): Candidate[] {
	const implementors: [Ty, SelfForm][] = [[place, "value"]];
	if (place.k === "ref")
		implementors.push([place.to, place.mut ? "mut" : "ref"]);
	return [
		...implementors.flatMap(([type, form]) => [
			...inherentCandidates(query, type, form),
			...traitCandidates(query, type, form),
		]),
		...wrappedCandidates(query, place),
	];
}

/** What the parameters in `pattern` stand for when it covers `actual`. */
export function bindings(pattern: Ty, actual: Ty): Map<string, Ty> {
	const into = new Map<string, Ty>();
	bind(pattern, actual, into);
	return into;
}

function bind(pattern: Ty, actual: Ty, into: Map<string, Ty>): void {
	if (isParameter(pattern))
		into.set((pattern as { name: string }).name.slice(1), actual);
	else if (pattern.k === "ref" && actual.k === "ref")
		bind(pattern.to, actual.to, into);
	else if (
		(pattern.k === "repo" || pattern.k === "std") &&
		(actual.k === "repo" || actual.k === "std")
	)
		pattern.args.forEach((arg, i) =>
			bind(arg, actual.args[i] ?? UNKNOWN, into),
		);
}

/** `type` with each parameter replaced by what `bound` has for it. */
function substitute(type: Ty, bound: ReadonlyMap<string, Ty>): Ty {
	if (isParameter(type))
		return bound.get((type as { name: string }).name.slice(1)) ?? UNKNOWN;
	if (type.k === "ref") return ref(substitute(type.to, bound), type.mut);
	return type.k === "repo" || type.k === "std"
		? { ...type, args: type.args.map((arg) => substitute(arg, bound)) }
		: type;
}

/** The type that a repo type dereferences to; null when it does not. */
function derefTarget(query: Query, type: Ty & { k: "repo" }): Ty | null {
	let target: Ty | null = null;
	for (const impl of query.index.traitImpls) {
		if (impl.traitName !== "Deref" || impl.trait.k === "repo") continue;
		const fits = fit(impl.target, type);
		if (fits === "no") continue;
		if (target || fits === "maybe" || impl.bounded || !impl.derefTarget)
			return UNKNOWN;
		if (!under(query, impl.conditions)) return UNKNOWN;
		target = substitute(impl.derefTarget, bindings(impl.target, type));
	}
	return target;
}

/** Where rustc looks after `step`; null when it looks no further. */
export const nextStep = (
	index: MethodIndex,
	step: Ty,
	scope: Scope,
): Ty | null =>
	derefOf({ index, scope, conditions: new Set(), name: "" }, step);

function derefOf(query: Query, step: Ty): Ty | null {
	switch (step.k) {
		case "ref":
			return step.to;
		case "std": {
			if (step.name === "Pin") {
				const pointer = step.args[0] ?? UNKNOWN;
				return pointer.k === "std" && pointer.name === "Pin"
					? UNKNOWN
					: (derefOf(query, pointer) ?? UNKNOWN);
			}
			if (POINTERS.has(step.name)) return step.args[0] ?? UNKNOWN;
			if (step.name === "Vec")
				return { k: "std", name: "slice", args: [step.args[0] ?? UNKNOWN] };
			if (step.name === "array")
				return { k: "std", name: "slice", args: step.args };
			return Object.hasOwn(DEREF_TARGETS, step.name)
				? { k: "std", name: DEREF_TARGETS[step.name], args: [] }
				: null;
		}
		case "repo":
			return derefTarget(query, step);
		case "bound": {
			if (step.target) return step.target;
			const deref = step.outside.some(
				(path) =>
					!STD_CRATES.has(path[0]) ||
					["Deref", "DerefMut"].includes(path.at(-1)!),
			);
			return deref ? UNKNOWN : null;
		}
		default:
			return UNKNOWN;
	}
}

const MAX_STEPS = 16;

const sameTarget = (
	a: Candidate["target"],
	b: Candidate["target"],
): boolean => {
	if (typeof a === "string" || typeof b === "string")
		return a === b && a === "outside";
	return a[0].key === b[0].key && a.every((d) => d.key === a[0].key);
};

const found = (
	outcome: Outcome,
	chosen: Ty[] = [],
	owner: Ty | null = null,
): Found => ({ outcome, chosen, owner });

const unproved = (name: string): Found => found({ kind: "unproved", name });

/** The one outcome that all the candidates lead to; `deciding` are those of the place that decided. */
function agreed(query: Query, all: Candidate[], deciding: Candidate[]): Found {
	const { name } = query;
	const [first] = deciding.length > 0 ? deciding : all;
	const { target } = first;
	if (![...all, ...deciding].every((c) => sameTarget(c.target, target)))
		return unproved(name);
	if (target === "unknown") return unproved(name);
	if (target === "outside") {
		const chosen = [...all, ...deciding]
			.map((c) => c.receiver)
			.find((t) => hasStdMethod(t, name));
		return found({ kind: "outside" }, [chosen ?? first.receiver]);
	}
	const decls = [
		...new Set([...deciding, ...all].flatMap((c) => c.target as Decl[])),
	];
	return found(
		{
			kind: "linked",
			key: target[0].key,
			candidates: decls,
			traitDispatch: false,
		},
		[],
		first.receiver,
	);
}

/** Whether std gives the method to whatever has no other one of the name, such as `into`. */
const fromBlanket = (query: Query): boolean =>
	BLANKET_PREMISES.some(
		([given]) =>
			STD_TRAITS.get(given)?.has(query.name) &&
			inScope(query, stdTrait(given)) === "in",
	);

function chain(query: Query, receiver: Ty): Found {
	const { index, name } = query;
	const passed: Candidate[] = [];
	let repoReceiver = false;
	let incomplete = false;
	const elsewhere = (): Found =>
		!repoReceiver && !index.methodNames.has(name)
			? found({ kind: "outside" })
			: unproved(name);
	let step: Ty | null = receiver;
	for (let i = 0; step; i++) {
		if (i === MAX_STEPS || step.k === "unknown" || step.k === "outside")
			return elsewhere();
		repoReceiver ||=
			step.k === "repo" || (step.k === "bound" && step.traits.length > 0);
		incomplete ||= step.k !== "ref" && looseImpls(index, step).length > 0;
		const hidden = step.k === "ref" ? [] : unseen(query, step);
		for (const place of [step, ref(step, false), ref(step, true)]) {
			const here = [...candidatesAt(query, place), ...hidden];
			// The `&self` methods of a std type fit the reference to it.
			if (place === step && step.k === "ref" && step.to.k !== "ref")
				here.push(...unseen(query, step.to).filter((c) => c.unseen === "std"));
			const inherent = here.filter((c) => c.inherent && c.sure);
			const traits = here.filter((c) => !c.inherent && c.sure);
			if (inherent.length > 0) return agreed(query, passed, inherent);
			if (traits.length > 0) {
				// A method of the type itself would win over the trait's, and one that may not be there could be a second
				// candidate, so none of them may differ.
				const beside = here.filter((c) => !traits.includes(c));
				return agreed(query, [...passed, ...beside], traits);
			}
			passed.push(...here);
		}
		step = derefOf(query, step);
	}
	const seen = passed.filter((c) => !c.unseen);
	const hidden = passed.filter((c) => c.unseen);
	if (hidden.length === 0 && seen.length > 0) return agreed(query, seen, []);
	if (hidden.length > 0) {
		if (seen.some((c) => c.target !== "outside")) return unproved(name);
		const std = [...seen, ...hidden].filter((c) => c.target === "outside");
		if (std.length > 0) return agreed(query, std, []);
	}
	if (!incomplete && fromBlanket(query)) return found({ kind: "outside" });
	return elsewhere();
}

const refDepth = (t: Ty): number => (t.k === "ref" ? 1 + refDepth(t.to) : 0);

/** Whether an `impl` for two or more references around the type may have the method. */
function deeperImpl(query: Query, type: Ty): boolean {
	return implsWith(query.index, query.name).some(
		(impl) =>
			refDepth(impl.target) >= 2 && fit(peel(impl.target), peel(type)) !== "no",
	);
}

const same = (a: Outcome, b: Outcome): boolean =>
	a.kind === b.kind && (a.kind !== "linked" || a.key === (b as typeof a).key);

// The source does not show how many references stand around the type, so these numbers and kinds are all tried.
const CHAINS: boolean[][] = [
	[],
	[false],
	[true],
	[false, false],
	[false, true],
	[true, false],
	[true, true],
];

/** What `receiver.name(...)` calls. `conditions`: the `cfg` predicates that the call is under. */
export function findMethod(
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
	conditions: ReadonlySet<string> = new Set(),
	around: TraitName | null = null,
): Found {
	const query = { index, name, scope, conditions, around };
	if (receiver.k !== "maybeRef") return chain(query, receiver);
	if (deeperImpl(query, receiver.to)) return unproved(name);
	const all = CHAINS.map((refs) =>
		chain(
			query,
			refs.reduceRight<Ty>((to, mut) => ref(to, mut), receiver.to),
		),
	);
	const [first] = all;
	if (!all.every((f) => same(f.outcome, first.outcome))) return unproved(name);
	return found(
		first.outcome,
		all.flatMap((f) => (f.chosen.length > 0 ? f.chosen : [UNKNOWN])),
		first.owner,
	);
}

export const lookupMethod = (
	index: MethodIndex,
	receiver: Ty,
	name: string,
	scope: Scope,
): Outcome => findMethod(index, receiver, name, scope).outcome;

const linked = (decls: Decl[], name: string): Outcome =>
	decls.every((d) => d.key === decls[0].key)
		? {
				kind: "linked",
				key: decls[0].key,
				candidates: decls,
				traitDispatch: false,
			}
		: { kind: "unproved", name };

/** Whether a repo `impl` of a trait may put a function of this name on the type, or writes it for the trait. */
function repoMayHave(query: Query, type: Ty, trait: string | null): boolean {
	const { index, name } = query;
	return (
		looseImpls(index, type).some((i) => i.methods.has(name)) ||
		implsWith(index, name).some(
			(impl) =>
				impl.trait.k !== "std" &&
				(impl.traitName === trait || fit(impl.target, type) !== "no"),
		) ||
		implsWith(index, name).some(
			(impl) =>
				impl.trait.k === "std" &&
				impl.written.has(name) &&
				(impl.traitName === trait || fit(impl.target, type) !== "no"),
		)
	);
}

/**
 * What `Type::name(...)` calls. `trait`: the name of a std trait or type from the path, whose repo impls may be meant.
 */
export function findFunction(
	index: MethodIndex,
	type: Ty,
	name: string,
	scope: Scope,
	conditions: ReadonlySet<string>,
	trait: string | null = null,
): Found {
	const query = { index, name, scope, conditions };
	if (type.k === "repo") {
		const inherent = inherentOf(query, type).map(([method]) => method.decl);
		if (inherent.length > 0) return found(linked(inherent, name), [], type);
		if (repoMayHave(query, type, null)) return unproved(name);
		const derived = (index.derives.get(type.decl) ?? []).some(
			(d) =>
				DERIVED_FUNCTIONS.has(`${d.name}.${name}`) &&
				under(query, d.conditions),
		);
		return derived ? found({ kind: "outside" }, [type]) : unproved(name);
	}
	if (type.k === "std" || type.k === "outside")
		return repoMayHave(query, type, trait)
			? unproved(name)
			: found({ kind: "outside" }, [type]);
	if (type.k === "ref")
		return findFunction(index, type.to, name, scope, conditions);
	return unproved(name);
}
