// In which crates of the repo the text of a macro may be written, and which of them can call it.
import type { Node } from "web-tree-sitter";
import { attributesIn, runsMacro } from "./attributes.js";
import { broughtFiles } from "./brought-files.js";
import { attributesOf, type FileDecls } from "./declarations.js";
import {
	type CrateContext,
	type FilesNamed,
	type ModuleGraph,
	textIn,
} from "./module-graph.js";
import { around, nest, type Nested } from "./nested.js";
import { nodesOf } from "./nodes.js";

/** The crates that the text of a macro may be written into. A file that no crate reaches may belong to any of them. */
export type Area = {
	crates: ReadonlySet<CrateContext>;
	files: ReadonlySet<string>;
};

/** Whether what is written into the one may be written into the other. */
export function isShared(a: Area, b: Area): boolean {
	const [few, many] = a.crates.size < b.crates.size ? [a, b] : [b, a];
	for (const crate of few.crates) if (many.crates.has(crate)) return true;
	return false;
}

/** A macro or an attribute that no other one is around. */
interface Outermost extends Nested<Outermost> {
	area: Area; // of what it holds
}

/** Whether a macro may be called from other crates, or may write one that is. */
function mayBeExported(macro: Node, source: string): boolean {
	const text = textIn(source, macro);
	return (
		/\bmacro_export\b/u.test(text) ||
		text.lastIndexOf("macro_rules") > 0 ||
		attributesOf(macro)
			.flatMap((attribute) => attributesIn(textIn(source, attribute)))
			.some((a) => a.name === "macro_export" || runsMacro(a))
	);
}

export class Areas {
	/** The whole repo. */
	readonly all: Area;
	private readonly known = new Map<string, Area>();
	private readonly filesOf = new Map<CrateContext, Set<string>>();
	private readonly cratesOf = new Map<string, Set<CrateContext>>();
	private readonly wider = new Map<Area, Area>(); // with the crates that can call an exported macro
	private readonly macros = new Map<FileDecls, readonly Outermost[]>();

	constructor(private readonly graph: ModuleGraph) {
		for (const { file, crate } of graph.modules) {
			const files = this.filesOf.get(crate) ?? new Set();
			this.filesOf.set(crate, files.add(file));
			if (!crate.crate) continue;
			const crates = this.cratesOf.get(file) ?? new Set();
			this.cratesOf.set(file, crates.add(crate));
		}
		if (!graph.named || graph.named.mayBeAny) this.addAll();
		else while (this.addBrought(graph.named));
		this.all = this.of(new Set(this.filesOf.keys()));
	}

	/** Where what stands in a file outside the rules of macros is written; `other` for a file that no crate reaches. */
	ofFile({ file }: FileDecls, other = this.all): Area {
		const own = this.cratesOf.get(file);
		return own ? this.of(own) : other;
	}

	/** Whether a proc macro may write what stands in the macros and strings of a file. */
	writesTokens({ file }: FileDecls): boolean {
		const own = [...(this.cratesOf.get(file) ?? [])];
		return own.some(({ crate }) => crate?.writesTokens);
	}

	/** Where what stands in the rules of a macro at an offset of a file is written. */
	ofRules(file: FileDecls, at: number, other = this.all): Area {
		if (!this.cratesOf.has(file.file)) return other;
		if (this.writesTokens(file)) return this.withCallers(this.ofFile(file));
		return this.outermostAt(file, at)?.area ?? this.ofFile(file);
	}

	/** The crates that can call the macro whose definition starts at an offset of a file; all where that does not show. */
	ofCalls(file: FileDecls, at: number): Area {
		return this.outermostAt(file, at) ? this.ofRules(file, at) : this.all;
	}

	private outermostAt(file: FileDecls, at: number): Outermost | null {
		// `at` may be where the macro starts.
		return around(this.macrosIn(file), at + 0.5);
	}

	private macrosIn(file: FileDecls): readonly Outermost[] {
		let found = this.macros.get(file);
		if (!found) {
			const own = this.ofFile(file);
			const list: Outermost[] = [];
			let end = 0;
			for (const node of nodesOf(
				file.tree,
				"macro_definition",
				"macro_invocation",
				"attribute_item",
			)) {
				const { startIndex: from, endIndex: to } = node;
				if (from < end) continue;
				end = to;
				const isExported = mayBeExported(node, file.source);
				const area = isExported ? this.withCallers(own) : own;
				list.push({ from, to, area, outer: null });
			}
			found = nest(list);
			this.macros.set(file, found);
		}
		return found;
	}

	/** Adds each file to each crate, for a name of a file that does not show where it leads. */
	private addAll(): void {
		const files = new Set(this.cratesOf.keys());
		const crates = new Set(
			[...this.filesOf.keys()].filter(({ crate }) => crate),
		);
		for (const crate of crates) this.filesOf.set(crate, files);
		for (const file of files) this.cratesOf.set(file, crates);
	}

	/** Adds to the crates of a file those that have it without a module of it. Tells whether there was one. */
	private addBrought({ by: named }: FilesNamed): boolean {
		let isChanged = false;
		const add = (to: string, crate: CrateContext): void => {
			const crates = this.cratesOf.get(to);
			if (!crates || crates.has(crate)) return;
			crates.add(crate);
			this.filesOf.get(crate)!.add(to);
			isChanged = true;
		};
		for (const [crate, files] of this.filesOf) {
			if (!crate.crate) continue;
			const reached = new Set(files);
			// The set grows while it is read.
			for (const file of reached)
				for (const to of named.get(file) ?? []) {
					reached.add(to);
					add(to, crate);
				}
		}
		const brought = broughtFiles(this.graph.files, this.cratesOf);
		for (const [{ file, source }, files] of brought) {
			const own = this.cratesOf.get(file)!;
			// The macro that brings them may be called from another crate.
			const isExported = /\bmacro_export\b/u.test(source);
			for (const crate of isExported ? this.callersOf(own) : own)
				for (const to of files) add(to, crate);
		}
		return isChanged;
	}

	/** `crates`, and all that depend on one of them, also through another one. */
	private callersOf(
		crates: ReadonlySet<CrateContext>,
	): ReadonlySet<CrateContext> {
		const found = new Set(crates);
		const mayCall = ({ crate }: CrateContext): boolean =>
			crate !== null &&
			(crate.unclear.size > 0 ||
				[...crate.names.values()].some((root) => {
					const library = this.graph.libraries.get(root);
					return library !== undefined && found.has(library);
				}));
		for (let size = -1; size !== found.size; ) {
			size = found.size;
			for (const crate of this.filesOf.keys())
				if (mayCall(crate)) found.add(crate);
		}
		return found;
	}

	private withCallers(area: Area): Area {
		const wider = this.wider.get(area) ?? this.of(this.callersOf(area.crates));
		this.wider.set(area, wider);
		return wider;
	}

	private of(crates: ReadonlySet<CrateContext>): Area {
		const ids = [...crates].map(({ root }) => root.id);
		const key = ids.sort((a, b) => a - b).join();
		let area = this.known.get(key);
		if (!area) {
			const files = [...this.filesOf].flatMap(([crate, files]) =>
				crates.has(crate) || !crate.crate ? [...files] : [],
			);
			area = { crates, files: new Set(files) };
			this.known.set(key, area);
		}
		return area;
	}
}
