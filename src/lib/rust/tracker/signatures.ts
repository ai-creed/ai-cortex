import type { Node } from "web-tree-sitter";
import type { Decl } from "../declarations.js";
import { parameterAt } from "../gated-parameters.js";
import { boundsOf, byPlace, entriesOf, isReceiver } from "../lists.js";
import { type Found, parameterNames } from "../methods.js";
import { words } from "../std-table.js";
import { type Ty, typeOf } from "../types.js";
import { keptFor, resultOfAll, signatureNames } from "./repo-decls.js";
import { childrenOf } from "./scopes.js";
import type { Walk } from "./state.js";
import { fill, FREE, join, std, UNIT, UNKNOWN } from "./types.js";

const WRAPPERS = words("Box Rc Arc Mutex RwLock RefCell Cell");
const BUILDERS = words(
	"Vec VecDeque HashMap HashSet BTreeMap BTreeSet String PathBuf",
);
const BUILDS = words("new with_capacity default from");
const COLLECTIONS = words("Vec VecDeque HashSet BTreeSet");

/** The `Fn` signature that a parameter or one of its bounds writes, as a function type. */
function signatureOf(node: Node): Node | null {
	switch (node.type) {
		case "function_type":
			return node.childForFieldName("trait") ? node : null;
		case "reference_type":
		case "higher_ranked_trait_bound": {
			const inner = node.childForFieldName("type");
			return inner && signatureOf(inner);
		}
		case "abstract_type":
		case "dynamic_type": {
			const inner = node.childForFieldName("trait");
			return inner && signatureOf(inner);
		}
		case "generic_type": {
			const [inner] = childrenOf(node.childForFieldName("type_arguments"));
			return inner?.type === "dynamic_type" || inner?.type === "bounded_type"
				? signatureOf(inner)
				: null;
		}
		case "bounded_type": {
			const [inner] = childrenOf(node);
			return inner ? signatureOf(inner) : null;
		}
		default:
			return null;
	}
}

/**
 * The types that a function writes for the places of its arguments. A generic of its own is not known here, because the
 * call decides it. `method`: the receiver is passed outside the argument list, so it has no place.
 */
function parameterTypes(
	walk: Walk,
	decl: Decl,
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const { scope, self, generics } = signatureNames(walk, decl, owner, []);
	const file = walk.graph.files.get(decl.file)!;
	const own = parameterNames(
		file,
		decl.node.childForFieldName("type_parameters"),
	);
	const read = (node: Node) => typeOf(node, scope, self, generics, walk.graph);
	const parameters = entriesOf(
		decl.node.childForFieldName("parameters"),
		file.source,
	).filter(({ node }) => !method || !isReceiver(node));
	const types = parameters.map(({ node }) => {
		const type =
			node.type === "parameter" ? node.childForFieldName("type") : null;
		if (!type || isReceiver(node)) return UNKNOWN;
		const name = file.source.slice(type.startIndex, type.endIndex);
		const isOwn =
			own.includes(name) && !parameterAt(walk.graph, scope, type, name).absent;
		const signatures = (
			isOwn ? boundsOf(decl.node, name, file.source) : [type]
		).flatMap((bound) => signatureOf(bound) ?? []);
		if (signatures.length === 0) return read(type);
		return join(
			signatures.map((signature) => {
				const inputs = entriesOf(
					signature.childForFieldName("parameters"),
					file.source,
				);
				const output = signature.childForFieldName("return_type");
				return std(
					"fn",
					...inputs.map((input) => read(input.node)),
					output ? read(output) : UNIT,
				);
			}),
		);
	});
	return byPlace(parameters, types).map(join);
}

const methodTakes = new WeakMap<Decl, Ty[]>();
const pathTakes = new WeakMap<Decl, Ty[]>();

export function parametersOfAll(
	walk: Walk,
	decls: Decl[],
	owner: Ty | null,
	method: boolean,
): Ty[] {
	const all = decls.map((decl) =>
		keptFor(walk, decl, method ? methodTakes : pathTakes, () =>
			parameterTypes(walk, decl, owner, method),
		),
	);
	const length = Math.max(0, ...all.map((list) => list.length));
	return Array.from({ length }, (_, i) =>
		join(all.map((list) => list[i] ?? UNKNOWN)),
	);
}

/** What the result of a call to a function on a std or repo type is. */
export function functionResult(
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
	const [first] = args;
	if (name === "clone" && first?.k === "ref") {
		const to = first.to;
		const same =
			(type.k === "repo" && to.k === "repo" && to.decl === type.decl) ||
			(type.k === "std" && to.k === "std" && to.name === type.name);
		return same ? to : UNKNOWN;
	}
	if (type.k === "repo") return name === "default" ? type : UNKNOWN;
	if (type.k !== "std") return UNKNOWN;
	if (WRAPPERS.has(type.name) && name === "new")
		return fill(type, std(type.name, first ?? UNKNOWN));
	if (!BUILDERS.has(type.name) || !BUILDS.has(name)) return UNKNOWN;
	// What goes into a new collection is for what happens to it later to show.
	const slots = type.name.endsWith("Map")
		? 2
		: COLLECTIONS.has(type.name)
			? 1
			: 0;
	return slots > 0 &&
		name !== "from" &&
		type.args.every((a) => a.k === "unknown")
		? std(type.name, ...Array<Ty>(slots).fill(FREE))
		: type;
}
