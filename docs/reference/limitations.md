# Limitations

Use this page to understand where ai-cortex is intentionally bounded or incomplete today.

ai-cortex is designed as a local project knowledge substrate for coding agents. It is not a general code intelligence platform, hosted memory service, or autonomous assistant.

## Platforms

Intel Macs (darwin x64) are not supported from ai-cortex 0.20.0. 0.19.x is the last line that supports them.

The embedding runtime has no Intel Mac build, so the model fails to load there. This affects more than semantic search. `recall_memory` fails for any query with candidates. Recording a memory writes it and then reports an error. History capture with embedding fails before the session record is saved. This follows from the code and has not been run on an Intel Mac. The error message begins `failed to load embedding model ...: Intel Macs (darwin x64) are not supported from ai-cortex 0.20.0.`

Intel Mac users who stay on 0.19.x will keep being told to upgrade, because the 0.19.x update notice does not know about this change. Set `AI_CORTEX_NO_UPDATE_CHECK=1` to silence it. Any non-empty value turns the update check off.

On an Apple Silicon Mac, an x64 Node.js running under Rosetta is treated as Intel. Install an arm64 build of Node.js to fix this.

The runtime's Apple Silicon binaries are built for macOS 14.0 or newer. Older macOS versions were not tested and may fail to load the model.

On Linux x64, `npm install` runs an install script from `onnxruntime-node` that downloads GPU libraries (CUDA and TensorRT) from nuget.org. ai-cortex runs on the CPU and does not use them.

- 236 MB is downloaded and 273 MB is kept on disk.
- If the connection to nuget.org fails, the whole install fails. The script does not retry, so a brief network problem is enough. Offline and firewalled machines fail every time.
- In CI on Linux x64, one default install failed with a connection timeout and an unchanged rerun passed. That is too few runs to say how often it happens.

Use this command on Linux x64. It skips the download, and semantic search was checked with it in CI:

```bash
ONNXRUNTIME_NODE_INSTALL=skip npm install -g ai-cortex
```

Windows is not tested.

## Language Support

The structural index supports more than one language, but call graph quality varies.

| Language | Current support |
|---|---|
| TypeScript / JavaScript | File index, imports, functions, call graph |
| Python | File index, imports, functions, partial call graph |
| C / C++ | File index, functions, partial call graph |
| Go | File indexing only; no call graph |
| Rust | File index, imports, functions, methods, types, call graph of proved links ([details](./language-support.md#rust)) |
| Other languages | No parser-backed structural analysis |

Rust is analyzed only up to 15,000,000 bytes and 4,000,000 tokens of `.rs` files in a repo ([details](./language-support.md#rust)).

Python limitations:

- no type inference for arbitrary `obj.method()` calls
- no `__all__` awareness
- no dynamic import tracking for `importlib.import_module(...)` or `__import__(...)`

Dynamic calls, computed method names, and higher-order call targets can remain unresolved. Blast-radius results should be treated as partial when unresolved edges exist.

## Blast Radius

`blast_radius` reads the source. It does not run it, and a `full` answer covers only what the index can see.

In every language:

- Only functions, methods and constructors are covered. For a constructor, ask for the class or struct (`K`), not for `K.constructor`, `K.__init__` or `K.K`.
- A target is named by its file and qualified name. When several definitions share that name, the answer lists the callers of all of them.
- An unproved caller is found by the called name, so some entries are calls of something else. The list is not followed to further callers.

In TypeScript, JavaScript, Python, C and C++:

Many calls are in no list, and the answer can still be `full`. Here `full` means that no unresolved call of this name was seen, not that every caller is listed. A mistyped name gives `full` too. Search the text for the name as well before you rely on the list.

Among the calls that are left out are:

- A call at the top level of a file, or in an anonymous function there. Examples are a test case (`it("parses", () => { parse(); })`), an inline route handler, a method of an object literal and a Python `lambda`.
- In Python, a call in a nested function: `parse()` in `def inner()` inside `def outer()`.
- In C++, a call with template arguments, such as `conv<int>(1)`.
- A call of an override through `this` or `self` in the base class. `this.step()` in `Base` is listed for `Base.step`, but not for `Sub.step`.
- A method call on a property or on the result of a method call, such as `this.store.save()` or `x.open().save()`. In C and C++ `x.store.save()` is left out, but `this->store.save()` is listed.
- A place that uses a function by name without calling it, such as `.map(parse)`, a JSX element or a Python decorator.
- Some calls of a constructor: `super()` in a subclass and, in C++, a declaration (`K k(1);`), braces (`K{1}`), a base class initializer and `make_unique<K>()`. `new K()` and `K()` are listed.

Apart from these cases, calls such as `store.save()` and `open().save()` in a named function are listed, as unproved callers where the target is not known.

In Rust:

- A call outside every function and other item has no caller to show. It is listed when it reaches the target itself. The same call of a caller further up, and a place that passes such a caller by name, are not listed. The caller itself is.
- Calls through a trait from outside the repo are mostly not listed, even those in the repo, such as `.into()`, `?`, `.to_string()`, `==` and `for`. For a method that implements such a trait, `externalTraits` names it and the answer is `partial`. The list also ends at a caller that implements one: what reaches that caller through the trait is not listed, and the answer about the target can be `full`.
- `implementations` never lists an `impl` inside a function body or one that a macro writes. A trait's method that only those implement can answer `full` with no implementations. So can one with an `impl` that names the trait by an alias which the index cannot follow, such as `use Storage as St` in a macro.
- A constructor, that is, a struct or an enum variant, always answers `partial`. Its calls and struct literals are listed. Its uses by name, such as `.map_err(Error::Io)`, those inside macros that are not read as code, and patterns are not.
- Uses of macros, constants, statics, enums, traits, types, fields and modules are not recorded as calls, so such a target answers `partial`.
- A function that only `#[serde(with = "..")]` uses, the `serialize` or `deserialize` of the named module, can show no callers and `full`.
- A call that a macro builds from a bare name is not seen, such as `make!(a, save)` where the macro body writes `value.$name()`.
- A name that an attribute macro, a derive or a macro of another crate defines without being given it is not seen. A call of it can be listed for another function of the same name. The same goes for methods: a trait or an `impl` that such a macro writes without a word of it in the arguments is not seen. It goes for modules as well: where the library `app` has a function `app` at its root, and such a macro adds a `pub mod app` beside it, `app::go()` behind `use app::app;` can be listed for the `go` of the library instead of that of the module. A caller can also be missing: where such a macro writes `use crate::local::*` or an `include!` that it was not given, and the module has a line such as `use dep::style;`, a call `style()` counts as one from outside, and the answer about the `style` of `local` can be `full`.
- A proc macro of the repo may give the name `log` or `tracing` to something else. That is seen where one macro call or one string of its crate holds the whole line or the name of the module, as `quote! { use dep::log; }` does. It is not seen where the macro puts them together, as with `format!("mod {name} {{ .. }}")`. Then `log::info!(bind, x)` beside it still counts as a macro of `log`, which binds nothing, and a call `x.go()` behind it can be listed for the `go` of the type that `x` had before.
- In a function body, most macros of other crates are given values or code, so what stands in the arguments counts only in part. A type may get methods from such a macro where its name stands alone, as in `dep::mk!(K)`, `dep::mk!(pub K)` and `dep::mk!(K<u8>)`, where it stands behind `for`, also by reference, as in `dep::mk!(Tr for K)` and `dep::mk!(Tr for &K)`, or where the arguments hold an `impl`. It counts as untouched in `dep::path!(K::A)`, `dep::dot!(K.x)`, `dep::mk!(x: K)`, `dep::mk!(Vec<K>)` and `dep::mk!(Tr for Box<K>)`. If the macro adds a method `go` to `K` in such a call, `K.go()` can be listed for another `go`.
- The price of the same rule: an `impl` in a function body holds everywhere, so one call such as `dep::mk!(K<u8>)` in a test leaves the methods of `K` unproved in the whole repo. In one crate whose tests give its main types to such a macro, 3 of 10 calls that would be linked are unproved.
- A macro of another crate can add methods to a trait object unseen in two ways: it is given only the name of the trait, as in `dep::mk!(D)`, and writes `impl dyn D` itself, or it takes the object out of a type, as from `dep::mk!(Box<dyn D>)`. A call of such a method can be listed for another one of the name. `dep::mk!(dyn D)` is seen, and of a macro of the repo the rules are read.
- In the same way such a macro may define a name that stands alone, also with `pub` or an attribute in front, or behind `let` or `fn`. Three cases are not seen, so that a call can be listed for another function of the name: a name before `=` or `:`, as `D` in `dep::alias!(D = B)`; a function that is called above the macro, as in `go(); dep::define!(go);`; and a function that the macro gets only from the rules of a macro of the repo.
- The other side of that rule: a type that an assertion macro of another crate is given, as in `assert_eq_size!(K, u64)`, may be a new one in that function. Calls such as `K::new()` in it are unproved, unless a `use` line in the function brings a type `K`. A line that brings only a function of that name does not help.
- A `macro_rules!` that runs a macro it is given, as in `$m!(Map)`, may add any method to the types that its rules name, because the macro it is given may come from another crate. An alias in such rules counts for the type that it stands for, and only its name is compared. So with `type Map = HashMap<u8, u8>` in one benchmark, calls of the methods of the repo's own `HashMap` can be unproved everywhere.
- An `impl<T> Trait for T` that a macro of the repo writes for a trait of its own is not seen. A call of its method can be listed for another method of the same name.
- `*const T` and `*mut T` count as one type. Where each has a method of the same name, a call of one is listed for both.
- A function in an `extern` block is a target of its own. Calls of it are listed for that declaration, and not for the function of the repo that has the same symbol name, as with `#[no_mangle]`. The answer about that function can be `full`.
- Where `cfg_attr(.., path = "..")` gives a `mod` line several files, a build whose file is not in the repo is taken for one that does not compile. When a build script writes the missing file, calls in that build are listed for a function in one of the other files.
- Attribute macros such as `#[tokio::test]` are not read. A function under one of them does not count as code under `cfg(test)`, so some of its calls are unproved where `#[test]` would settle them.
- A macro from outside the repo that has the name of one from `std`, such as `pretty_assertions::assert_eq!`, or of another one whose arguments are read as code (`anyhow!`, `bail!` and `ensure!`), is read like that one. This also holds where a `use` line gives it the name, as in `use dep::skip as println;` or `use dep::drop_all as bail;`. A call in its arguments, such as `bail!(save())`, is then listed as certain, although the macro may drop it so that it never runs. The same goes for `derive`: `derive(dep::Clone)` counts as the derive of `std`.
- A macro of the repo may define or rename others under a name that it is given, with `macro_rules! $name` or `use q::m as $name`. That is followed through each call that can be matched to a rule. Where one cannot, because the macro that is called is not one of the repo, as `dep::run!(def bail)` may do, or because its arguments fit several rules, each word in it may be the name of such a macro, and so may each word in the rules of a macro of the repo that it may run. Calls in the arguments of macros of these names are then unproved, and so is what such a macro may define or bind. The word `def` is enough for that, also where it is a function or a variable: with a macro `def` in the repo, `dep::log!(def, println)` leaves the calls in every `println!` of the repo unproved, and `println!("{}{}", def, vec)` those in every `vec!`. The macros that every crate has from `core`, such as `assert!`, are touched only where a path, a `use` line or `#[macro_use] extern crate` may lead to the new one, because rustc rejects the bare name as ambiguous.
- A macro of another crate is taken to write the calls, `use` lines and `macro_rules!` that it is given as they stand, and to read a name before `.` or `::` as a value or a module. One that takes them apart can define a macro unseen. With a macro `def` as above, that is so for `dep::run!(def!() bail)`, `dep::run!(def.bail)`, `dep::run!(def::bail)` and `dep::run!(use q::drop_it; bail)`, and in a crate with `#![no_std]` also for `dep::run!(def println!())`. If the new `bail!` drops its arguments, a call in them is still listed as certain.
- A name in CamelCase that a dependency gives counts as a type, unless the repo has a type of that name in reach. A function with such a name is taken for a constructor from outside.
- What a name of `std` is comes from a table of Rust 1.100.1. A name that it lacks, such as one of a newer Rust, one in `std::arch` or `std::simd`, or a C type that `std` takes from `libc`, may be a function, a type, a module or a macro, so a call of a function of the repo beside an import of it is unproved. A new name that a glob brings, as in `use std::mem::*;`, is not seen. A call of it in a function with that line can be listed for a function of the repo with the same name.
- A macro of another crate at the top level of a module may define a type. It is not counted as a rival of an import under a `cfg`: beside `dep::other! { x }` and `#[cfg(not(x))] use dep::P;`, a call `P::new()` counts as one from outside.
- A call through a rename that stands inside a macro, such as `custom! { use a::parse as p; }`, is listed as unproved under `parse`. It is missing there when the macro makes the rename from its arguments, as in `rename!(a::parse, p)`, or pastes the name together, as `paste!` does. When such lines give one name to more than 64 functions, the calls are under the written name only.
- A call through a rename whose path the index cannot follow may be missing. So may a call where `cfg` or a macro arranges names in unusual ways.
- When the `macro_rules!` of a repo hand more than about a million names (2^20) to one another, each of them counts as one that may define any name. More calls are unproved then. Of 49 repos that were measured, the one with the most uses 2 percent of that.
- A `macro_rules!` that calls itself once for each entry of a list, and hands on the whole list each time, is not followed to the end of a long list. Names that a glob brings to the module of such a call are unproved when the macro may define them.
- A type that is declared twice, once for each side of a `cfg`, is not followed. Method calls on it are unproved.
- Globs can lead to one module in several ways, each under another `cfg`. Up to 16 of them are told apart. Calls that depend on one more, or on a trait that it brings, are unproved. So are calls that depend on one of several traits of the same name that globs bring to one module, also where one of them is a trait of `std` or of a [dependency whose traits are known](./language-support.md#rust), such as `anyhow::Context`. One case is missed: in `mod m { use a::*; pub use b::*; }`, where `a` and `b` each have a trait `T`, rustc may keep the one of the private glob, and `use m::*;` then brings no `T`. Calls that rest on `b::T` are listed as certain there.
- A type of more than 256 parts, such as a tuple of 300 fields, is not followed. Method calls on it are unproved, and so are calls that only an `impl` for such a type can answer. Where a `cfg` picks between defaults of a type parameter, the parts of all of them count.
- A call in the type arguments of a struct pattern, such as `size()` in `let K::<{ size() }> { a } = k;`, is unproved.
- Code that stands in more than 128 blocks or lists of type arguments is not read. Calls in it are unproved, and what it declares is not in the index.
- A call in a file without `.rs` that `include!` reads, such as `include!("table.in")`, is not seen, so its caller appears in no list. A `macro_rules!` in such a file is not seen either. If it has the name of a macro whose arguments are read as code, such as `bail`, and drops them, a call in `bail!(save())` is listed as certain although it never runs. Neither is an `impl` in such a file seen, nor a name or a type that the file gives to a macro of the repo, as in `def!(bail);` or `mk!(dyn D);`. A macro of the repo that the file only runs, as with `mk!();`, does count. It does not where only a macro of another crate brings the file, by taking apart what it is given: with a macro `inc` in the repo that writes the `include!`, nothing shows that `dep::run!(inc.x)`, `dep::run!(inc::x)` or `dep::run!(a.inc x)` may read the file. The price is that one such file, or a `mod` line whose file a build script writes, leaves more calls unproved where macros of the repo define others or write an `impl` for a trait object.
- A module whose file is not in the repo is not read, for example because a build script writes the file, or because it lies in a folder that is a symbolic link. A `macro_rules!` in it is not seen, and where the crate has another macro of that name, a call counts as one of that. So with a `say!` in both, where only the one in the missing file binds its argument anew, a call `x.go()` behind `say!(x)` can be listed for the `go` of the type that `x` had before.
- A file that one crate includes as more than 64 modules, through `#[path]`, is not followed out of the file through its parent module. Calls by such a path are unproved.
- A function can share its name with a const parameter under one `cfg` and a type parameter under the opposite one, as in `fn f<#[cfg(x)] const N: usize, #[cfg(not(x))] N>()` beside `fn N()`. A place in `f` that passes `N` by name, such as `let a: fn() = N;`, is then not recorded, and the answer about `N` can be `full` with no entries.
- Where a proc macro of the repo writes the module `log` as `mod r#log`, or with a comment between `mod` and the name, the module is not seen. A call behind a logging macro that it replaces, such as `x.go()`, can be listed as certain for the `go` of the type that `x` had before.
- A module name with letters outside ASCII, such as `café`, is not seen where a macro of another crate is given it, as in `dep::mods!(café)`. A call that depends on a macro in that module can be listed as certain.
- `std::include_str!` and `std::include_bytes!` written with their full path count like an `include!` of code. The macro rules of the named file are brought in, and calls that depend on them are unproved although the file is only text.
- A vertical tab between tokens shifts positions. The column of a name or a call behind it on the line is too small by one for each vertical tab.
- A repo above the [size limits](./language-support.md#rust) gets no Rust analysis. A query on a Rust target then answers with empty lists and `partial`.

## File Discovery

`suggest_files` is a relevance ranker, not a replacement for exact search.

Use `suggest_files` before broad exploration. Use `rg`, grep, or direct file reads when you need:

- an exact symbol
- an exact string
- verification after an edit
- exhaustive content search

`suggest_files_semantic` embeds file paths and light metadata, not full file bodies. It is useful for conceptual "which file is about this?" queries. It is not good for "which file mentions this function?" queries.

The first semantic call downloads the local embedding model, currently about 23 MB.

## Memory Extraction

The auto-extractor is heuristic.

It uses structural cues from captured sessions, such as user corrections, imperative language, gotcha-like phrasing, and repeated co-occurrence. It can miss well-phrased decisions that do not match the extractor's patterns.

Explicit memory recording is still the cleanest path for important rules:

```bash
ai-cortex memory record --type decision --title "..." --body-file rule.md
```

There is no hidden LLM extractor in the substrate. If future extraction quality improves with LLM assistance, that work should happen through user-controlled agents or subagents, not hidden hosted calls.

## Memory Recall

Memory recall can be weak on short or abbreviation-heavy queries.

Examples of weaker queries:

- `cxx`
- `cfg`
- `hooks`
- two-word subsystem shorthand

Add a keyword anchor when possible:

```text
cxx adapter
codex hooks pretooluse
release version bump
```

Use `search_memories` when exact text matters more than semantic matching.

## Feedback Loop

ai-cortex tracks memory usage signals such as `get_memory`, access counts, re-extraction counts, and cleanup state.

The full closed loop is not complete: ai-cortex does not yet automatically prove that a recalled memory prevented or failed to prevent a later mistake.

Today:

- `recall_memory` means the agent browsed memory candidates
- `get_memory` means the agent selected one memory to apply
- stats can show adoption patterns
- memory confidence is not a complete observed-utility score

## Edit-Time Surfacing

Edit-time memory surfacing is precision-first and harness-dependent.

Current behavior:

| Harness | Status |
|---|---|
| Claude Code | Supported for edit tools through `PreToolUse` |
| Codex CLI | Supported on Codex >= 0.133.0 for `apply_patch`, but the hook must be trusted (see below) |
| Other agents | Depends on compatible hook support |

The edit-time hook only uses file scope. Tag-only and unscoped memories do not surface through this path, though agents can still find them through `recall_memory`.

Claude Code timeout behavior was verified on 2026-05-19 with Claude Code 2.1.144: timed-out `PreToolUse` hooks failed open, so the edit proceeded. This behavior is not guaranteed by upstream documentation and should be rechecked on major harness changes.

Codex requirements and limits (verified 2026-05-25 on codex-cli 0.133.0):

- Codex skips non-managed hooks until you review and trust them with `/hooks`. The installed surface hook stays inert until trusted, so `ai-cortex hooks install` prints a reminder.
- Trust is pinned to the hook's hash, so any ai-cortex upgrade that changes the hook definition requires re-trusting it in `/hooks`.
- Coverage is narrower than Claude: `PreToolUse` intercepts `apply_patch` (matcher aliases `apply_patch`/`Edit`/`Write`) and simple `Bash`/MCP calls, but not the newer `unified_exec` shell path or non-shell, non-MCP tools (for example `WebSearch`). It is a guardrail, not a complete enforcement boundary.

The earlier "Codex 0.130.0 does not emit `PreToolUse`" finding was a misdiagnosis of the hook-trust gate, not an upstream defect.

Disable edit-time surfacing:

```bash
AI_CORTEX_SURFACE=0
```

## Agent Adoption

MCP tool discovery is best-effort.

Agents must notice, understand, and choose to call ai-cortex tools. The project mitigates this with:

- `rehydrate_project` briefings
- MCP tool descriptions
- `ai-cortex memory install-prompt-guide`
- Claude Code edit-time memory surfacing

But non-edit consultation still depends on the agent calling the tools.

If memory appears dormant, check:

- MCP server registration
- whether the agent can see `recall_memory` and `get_memory`
- whether the prompt guide is installed
- whether hooks are installed for session capture
- whether your memories are scoped too broadly or too weakly titled

## Telemetry Interpretation

Stats are diagnostic, not pass/fail.

`ai-cortex stats sessions` and the stats dashboard can show memory adoption, recall-to-get conversion, surfacing-to-get conversion, and unattributed session share.

These numbers need context. Low memory usage can mean:

- the session did not need memory
- the agent did not discover the tools
- the memory store is noisy
- the query did not match the right memory
- session IDs were not attributable

For interpreting these metrics, see [Adoption Metrics](../shared/adoption-metrics.md).

## Storage And Sync

ai-cortex is local-first.

Current limitations:

- no built-in multi-machine sync
- no team-shared memory store
- no hosted memory service
- cache is per-user and local to the machine

This is deliberate for the current product shape. ai-cortex is developer-controlled project knowledge, not a shared enterprise knowledge base.

## Environment Notes

On macOS with zsh, command substitution around some memory commands can emit a benign warning:

```bash
ID=$(ai-cortex memory promote <id>)
# (eval):1: failed to change group ID: operation not permitted
```

The command succeeds. Workarounds:

```bash
ai-cortex memory promote <id> > /tmp/id.txt
ID=$(ai-cortex memory promote <id> 2>/dev/null)
```

## Related Docs

- [Agent integration](../guides/integrate-with-agents.md): MCP, hooks, and harness behavior.
- [Troubleshooting](../guides/troubleshooting.md): recovery paths for common setup and harness issues.
- [Architecture overview](../architecture/overview.md): system map and architectural boundaries.
- [Language support](./language-support.md): parser-backed language coverage and call graph limits.
- [MCP tools](./mcp-tools.md): agent-facing tool usage.
- [Storage reference](./storage.md): local cache layout and privacy boundary.
- [Roadmap](../roadmap.md): future directions and permanent non-goals.
