import type { TraitImplRow } from "../../models.js";
import { definitionNumbers } from "../definitions.js";
import type { MethodIndex } from "./method-index.js";
import type { TraitRef } from "./trait-refs.js";

export const nameOf = (trait: TraitRef): string =>
	trait.k === "repo"
		? trait.decl.name
		: trait.k === "std"
			? trait.name.replace(/^.*::/u, "")
			: trait.k === "dep"
				? trait.path.at(-1)!
				: trait.name;

/** A row for each method that an `impl` of a trait writes. */
export function traitImplRows(index: MethodIndex): TraitImplRow[] {
	const numberOf = definitionNumbers(
		[...index.graph.files.values()].flatMap((file) =>
			file.decls.map((decl) => decl.symbol),
		),
	);
	return index.traitImpls.all.flatMap(({ trait, written }) =>
		[...written].flatMap(([name, methods]) =>
			methods.map(({ decl }) => {
				const row: TraitImplRow = {
					methodKey: decl.key,
					traitName: nameOf(trait),
				};
				const methodDef = numberOf(decl);
				if (methodDef !== undefined) row.methodDef = methodDef;
				const declared =
					trait.k === "repo"
						? index.traits.get(trait.decl.key)?.methods.get(name)?.[0]
						: undefined;
				if (declared) row.traitMethodKey = declared.decl.key;
				return row;
			}),
		),
	);
}
