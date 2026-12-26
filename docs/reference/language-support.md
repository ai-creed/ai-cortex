# Language Support

Use this page to understand what ai-cortex can structurally analyze today.

ai-cortex can index any git repository at the file level, but parser-backed structural analysis is available only for specific languages.

## Summary

| Language | Extensions | Structural support |
|---|---|---|
| TypeScript / JavaScript | `.ts`, `.tsx`, `.js`, `.jsx` | imports, functions, class methods, call graph |
| Python | `.py` | imports, functions, class methods, partial call graph |
| C | `.c` | functions, call graph |
| C++ | `.cpp`, `.cc`, `.cxx`, `.c++`, `.hpp`, `.hh`, `.hxx`, `.h++`, `.h` | functions, call graph |
| Rust | `.rs` | imports, functions, methods, types, call graph of proved links |
| Other languages | any indexed file | file discovery only |

File discovery can still return unsupported-language files by path and content signals. Call graph and blast-radius analysis depend on parser-backed language adapters.

## Navigation index

Besides the call graph, the index records `symbols` (declarations with a declaration range and an identifier range) and `refs` (identifier occurrences with resolved targets). TypeScript and JavaScript are complete; Python, C-family and Rust are best effort, so omissions there are not a contract violation. The union of kinds is advertised in `meta.navCapabilities`.

| Language | Symbol kinds | Reference kinds | Coverage |
|---|---|---|---|
| TypeScript / JavaScript | `function`, `method`, `class`, `interface`, `type`, `enum`, `enum_member`, `variable`, `property`, `namespace` | `call`, `new`, `type`, `extends`, `implements`, `import`, `export`, `member`, `jsx`, `decorator` | complete |
| Python | `function`, `method`, `class`, `variable` | `call`, `import`, `extends` | best effort |
| C / C++ | `function`, `method`, `class`, `struct`, `enum`, `enum_member`, `type`, `macro`, `variable`, `property` | `call`, `new` | best effort |
| Rust | `function`, `method`, `struct`, `enum`, `enum_member`, `interface`, `type`, `variable`, `property`, `namespace`, `macro` | `call`, `new`, `type`, `extends`, `implements`, `import`, `export`, `value` | best effort |

C-family `qualified_name` values use `.` as the container separator (`ns.Foo.bar`), not `::`, matching every other language. Keys for C and C++ repos changed accordingly in 3.2. Struct and class fields are emitted as `property`.

Rust names use `.` as well. A trait is an `interface`, a union a `struct`, a `const` or `static` a `variable`, a named field a `property`, and an inline `mod` a `namespace`. Items inside function bodies and items that a macro generates are not listed.

## TypeScript And JavaScript

Supported extensions:

```text
.ts
.tsx
.js
.jsx
```

Extracted structure:

- imports
- named functions
- arrow functions assigned to names
- class methods
- default and named exports
- call edges where statically resolvable

Known limits:

- dynamic imports are limited
- computed property calls can remain unresolved
- higher-order calls are not fully resolved

## Python

Supported extension:

```text
.py
```

Extracted structure:

- imports
- module-level functions
- class methods
- self/cls method calls
- some module-qualified calls

Known limits:

- no general type inference for arbitrary `obj.method()` calls
- no `__all__` awareness
- dynamic imports are not tracked
- `from pkg import submodule; submodule.func()` can miss edges where direct module imports would resolve better

## C And C++

C extension:

```text
.c
```

C++ extensions:

```text
.cpp
.cc
.cxx
.c++
.hpp
.hh
.hxx
.h++
.h
```

Extracted structure:

- function definitions
- declaration-only functions where detected
- call edges where statically resolvable
- header/source relationships through shared file analysis

Known limits:

- macro-heavy code can hide structure
- template-heavy C++ can reduce call graph confidence
- function pointer calls are not fully resolved
- generated headers may add noise if tracked

## Rust

Supported extension:

```text
.rs
```

The Rust analysis reads the whole repo at once: `Cargo.toml` files for crates and dependencies, `Cargo.lock` for the versions of dependencies, and the module tree from each crate root. It never runs `cargo`, `rustc`, build scripts or other project code.

Extracted structure:

- import edges from `use` and `mod name;`
- functions, methods, types, constants, fields, inline modules and `macro_rules!`
- traits and their implementations (`trait_impls`)
- calls, struct literals and constructors, in `calls`, or in `module_calls` when no symbol is around them
- functions named without being called (`value` references), such as `.map(parse)`

What is proved, and so linked:

- a path or bare call that resolves to one function of the repo, through `use`, `pub use` chains, globs and workspace path dependencies
- a method call whose receiver type the source writes down: parameter, `let`, field and return types, constructors, patterns, closures, `?`, `.await`, smart pointers and common standard library methods
- a call through `dyn Trait`, `impl Trait` or a generic bound, linked to the trait's method and marked `trait_dispatch`

What is shown as unproved:

- A call that may be meant for the repo but cannot be settled has `to_key` `::name`. This covers two or more candidates, a receiver of unknown type, a type or trait that a macro may add methods to, a name that a macro in the same block or module may give another meaning, a name that only some `cfg` configurations take from the repo, and names used in macros that are not read as code. A call through an alias has the original name there. Where the alias can stand for several functions, because `cfg` picks between renames or because the rename stands in a macro, the call has one row for each of them, so `blast_radius` lists the site under each.
- A call that is certainly outside the repo has no `calls` row, and neither has a call of a closure, a local `fn`, a function parameter or a function stored in a field. Where such a call has a `refs` row, the row stays unresolved.

Matching by name alone never creates a link.

Known limits:

- Code that a macro or an attribute generates is not seen. The arguments of these macros are read as code: the `assert!` and `debug_assert!` families, `format!`, `print!`, `println!`, `eprint!`, `eprintln!`, `write!`, `writeln!`, `panic!`, `todo!`, `unimplemented!`, `unreachable!`, `dbg!`, `vec!`, `anyhow!`, `bail!`, `ensure!`, and the first argument of `matches!`. In other macros, a call to a repo name is unproved.
- A repo whose `.rs` files hold more than 15,000,000 bytes or more than 4,000,000 tokens in total gets no Rust analysis: the analysis parses all of them at once, and more would not fit in memory. The other languages are indexed as usual.
  - Ordinary code reaches the limit of bytes first. Dense code reaches the limit of tokens first: a table of one-digit numbers without spaces does so at about 4 MB.
  - Some things count as more than one token, because the parser needs more memory for them: a comment as three, a string as three and two more for each escape, and each token in a macro call, a `macro_rules!` body or an attribute as two.
  - `index` and `rehydrate` name the size and the limit in one line on stderr whenever they analyze Rust anew. They print nothing when the cache is fresh or when only files of other languages changed.
  - Just below the limits, an index takes about 10 to 30 seconds and 1 to 3.5 GB of memory on an Apple M4. Ordinary code is at the low end, generated or very dense code at the high end.
- External crates are not read, and there is no type inference beyond what the source writes.
- Method calls near an import from a dependency that is not in the table below, or in a repo without `Cargo.lock`, are often unproved, because that dependency may add methods through a trait. The table covers these crates, for the listed version and older versions that Cargo counts as compatible with it: `anyhow` 1.0.105, `chrono` 0.4.45, `clap` 4.6.10, `serde` 1.0.230, `serde_json` 1.0.157, `tempfile` 3.27.0, `thiserror` 2.0.21, `toml` 0.8.23, `uuid` 1.29.3, `wait-timeout` 0.2.1.
- The tables of standard library names and methods describe Rust 1.100.1.
- All `cfg` branches are read; no platform or feature is assumed. A call that means a repo function in one configuration and may mean something else in another is unproved, unless the `cfg` of the call rules the other meaning out. A feature counts for its own package and for those that its line in `Cargo.toml` names.
- Code under `#[test]`, and all code in `tests/` and `benches/`, counts as code under `cfg(test)`. Attribute macros such as `#[tokio::test]` are not read, so a function under one of them does not. In it, a name that has one meaning under `cfg(test)` and another one without it is unproved, unless a module around the function has that `cfg` too.
- What a call of a `macro_rules!` of the repo may define is read from the first rule that fits it. Of a macro of another crate that is called in a function, only the arguments are looked at, and the rules of a macro of the repo that they name: a name counts by where it stands, such as behind `let` or `fn`, or alone between two commas. A name that such a macro defines on its own is not seen, and neither is one that an attribute macro or a derive adds. A call of that name can then be linked to another function that the source shows.
- What a macro of the repo may add to a type is read from its rules and its arguments too. A type that is given to it, that its rules name, or whose `impl` it stands in, has unproved calls only for the methods that the macro may write. A macro of another crate may add any method to such a type, but in the `impl` of a trait whose methods are known, one of the repo, of `std` or of a dependency in the table above, only those of the trait. Most macros in a function are given code, so there a type counts as given only where its name stands alone, as in `mk!(K)` and `mk!(K<u8>)`, behind `for`, as in `mk!(Tr for K)` and `mk!(Tr for &K)`, or where the arguments hold an `impl`. A trait object, as in `mk!(dyn D)`, counts everywhere.
- `mod name;` inside an item macro such as `cfg_if!` is not followed.
- A name that a `use` line in a macro gives has no proved calls. They are unproved, under each function that the `use` lines of the repo give that name.
- A call that a macro builds from a bare name, as in `make!(a, save)`, is not seen.
- A call through a rename whose path the index cannot follow may be missed.
- Items inside function bodies are not listed, and a call to one has no `calls` row.

## Unsupported Languages

Unsupported languages still participate in:

- file tree indexing
- doc discovery
- path-based ranking
- content scan in deep suggestions

They do not produce parser-backed functions, imports, or call graph edges.

Examples:

- Go indexes as files, but no Go call graph is produced.

## Blast Radius Confidence

`blast_radius` depends on call graph quality.

Confidence can be:

| Value | Meaning |
|---|---|
| `full` | No unresolved call edges affected the result |
| `partial` | Some dynamic or unresolved call sites were present, or, for Rust, one of the points below is not met |

For a Rust target, `full` takes all of this:

- no unproved caller, no caller via a trait, and no trait from outside the repo that the target implements
- a target that the index holds as a function or method
- for a trait's method, no unrecognized `impl` that writes the trait's own name and may implement it

Anything else is `partial`. So a method that is only reached through its trait never answers "no callers" with `full`, and neither does a `Display` implementation. A constructor (a struct or an enum variant) is always `partial`: its calls are listed, but not its uses by name, as in `.map_err(Error::Io)`, or inside macros that are not read as code.

In every language, `unprovedCallers` lists the sites behind the unresolved edges. [MCP tools](./mcp-tools.md#blast_radius) describes each section of the answer.

Treat `partial` as a useful impact hint, not a complete proof. `full` has [limits](./limitations.md#blast-radius) too. Outside Rust it does not mean that every caller is listed, so search the text for the name as well.

## Adapter Model

Adapters implement the `LanguageAdapter` interface:

```ts
type LanguageAdapter = {
	extensions: string[];
	capabilities: {
		importExtraction: boolean;
		callGraph: boolean;
		symbolIndex: boolean;
	};
	symbolKinds: SymbolKind[];
	referenceKinds: RefKind[];
	extractImports(...): Promise<RawImportSite[]>;
	extractCallGraph?(...): Promise<RawCallData>;
	/** For a language whose files cannot be resolved one at a time. `contents` is keyed by repo-relative path. */
	analyzeRepo?(contents: ReadonlyMap<string, string>): RepoAnalysis;
};
```

Built-in adapters are registered on first use.

`analyzeRepo` is a hook for a language that has to see the whole repo at once. An adapter that has it receives every file of its extensions, with the `Cargo.toml` and `Cargo.lock` files, in one call, and returns the symbols, calls, references, imports, trait implementations and module-scope calls of all of them. Only the Rust adapter uses it; the other adapters work one file at a time.

## Related Docs

- [CLI reference](./cli.md): `suggest`, `suggest-deep`, and `suggest-semantic`.
- [MCP tools](./mcp-tools.md): `suggest_files` and `blast_radius`.
- [Library API](./library-api.md): exported adapter and call graph types.
- [Limitations](./limitations.md): broader system limitations.
