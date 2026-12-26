# Rust support: symbols, type-tracked calls, and honest blast radius

Status: approved 2026-12-22, then revised in review the same day (decisions 8 to
10 are new)

## Goal and why

ai-cortex indexes `.rs` files by path and text only. Agents working in Rust
repos get no symbols, no imports, no call graph and no `blast_radius`. The
owner now writes Rust and wants the same support the other languages have.

The owner set the rule that shapes this work: missing a real caller and listing
a caller that is not real are equally bad. So:

> Every caller listed as a caller is proved. Anything that cannot be proved is
> shown as unproved, never hidden and never mixed in.

This guarantee is for Rust. C and C++ calls can still be linked by a unique name
across the repo, as they are today, and changing that is out of scope
**(my call)**.

A decision marked **(my call)** was made by the agent that wrote this spec, not
by the owner. The details added after the builder check, listed at the end of
the decision log, are also the agent's.

### What was measured

A throwaway prototype was run on desmondos, the owner's Rust project (commit
`27efaef`, 198 files, about 78,600 lines), and scored against rust-analyzer's
index.

| Approach | Real calls linked | Wrong |
| --- | --- | --- |
| `self.method()` only | 9% of method calls | not measured |
| Guess by unique function name | 33% of method calls | more than half of all links were invented |
| Track types from the source | 95% of method calls, 96.5% of all calls | 0 invented, 0.04% wrong target |

- Parsing and tracking took about 1 s. rust-analyzer took 24 s and 1.6 GB.
- 61% of methods that implement one of the repo's own traits have no direct
  callers. All of those are called through the trait.
- On ripgrep there were no exact answers to score against. Forty random method
  links were read by hand and all looked right.

This is one scored repo, so it is evidence and not proof. The numbers predate the
file and position check under "Verification" and were not scored again.

## Non-goals

- rust-analyzer as an engine. See "Dogfooding" for what would bring it back.
- Running `cargo`, `rustc`, build scripts or any project code, ever.
- Code inside external crates, and code that macros generate.
- `callersViaTrait` for other languages, such as TypeScript interfaces.
- Type tracking for other languages, and changing how C and C++ calls link.
- Go support.

## Behavior

### 1. Symbols

A new adapter handles `.rs` using the WASM grammar shipped in
`tree-sitter-rust` 0.24. It is registered like the existing ones.

| Rust | Symbol kind |
| --- | --- |
| `fn` at module scope | `function` |
| `fn` in an `impl` or `trait`, with or without `self` | `method` |
| `struct`, `union` | `struct` |
| `enum` / variant | `enum` / `enum_member` |
| `trait` | `interface` |
| `type` alias, associated type | `type` |
| `const`, `static`, associated `const` | `variable` |
| named field of a struct or a struct variant | `property` |
| `mod name { ... }` | `namespace` |
| `macro_rules!` | `macro` |

- Qualified names use `.`: `Store.save`, and `tests.helper` for a function in an
  inline `mod tests`. The module path of the file is not included.
- A method is keyed by the file that holds its `impl` block, which can differ
  from the file that declares the type. Generic arguments are dropped, so
  `impl From<A> for X` and `impl From<B> for X` share the key `X.from`, the way
  overloads already do.
- Other definitions can share a key too: `fmt` for `Display` and `Debug`, an
  inherent `save` and a trait's `save` on one type, or `cfg` variants. They count
  as one candidate, a call links to the shared key, and `trait_impls` gets a row
  for each trait. The index also records which definition makes a call and which
  one receives it (section 4), so `blast_radius` never passes from one definition
  to another that only shares its key. A query on a shared key still returns the
  callers of all its definitions, because the key is all a query can name. The
  limitations page says so.
- `impl` blocks for types outside the repo use the bare type name: `str.shout`,
  `Vec.total`, `slice.total`, `tuple.total`. References are dropped, and a
  blanket `impl<T> Ext for T` gives `T.shout`. `container_key` is NULL when the
  type is not declared in the same file.
- The type of an `impl` that a macro writes is not known. Its methods use the bare
  name of the macro, so `impl ty!() { fn go(&self) {} }` gives `ty.go`, and
  `container_key` is NULL, also where the file declares a type `ty`. No receiver
  is known to have that type, so `s.go()` stays unproved. Where a call may run any
  `impl` of a trait from outside the repo, this one counts like the others:
  `Default::default()` is unproved beside `impl Default for ty!()`.
- `r#type` is stored as `type`. Tuple fields and `const _` are not emitted. In
  every comparison `r#Box` and `Box` are one name, also in the lists of what std
  has. `r#dyn` and other words with a meaning of their own are only names with
  their `r#`. The rules of a macro tell the word `go` from `r#go`, as rustc does.
- Items inside a function body are not emitted, matching the index contract. A
  call to such an item must not be linked to a same-named item outside it.
- A trait method without a body and a function in an `extern` block have
  `is_declaration_only = 1`.
- Every `pub` form counts as `exported`. A trait's methods take the trait's
  visibility, and variants take the enum's. `macro_rules!` is `exported` when it
  has `#[macro_export]`. Methods in `impl Trait for Type` are `exported`
  **(my call)**.
- Reference kinds emitted, best effort like Python and C-family: `call`, `new`,
  `type`, `implements`, `extends` (supertraits), `import`, `export` (`pub use`)
  and the new kind `value` from section 4.
- Struct literals and tuple-struct or variant constructors are recorded with
  kind `new`, in `refs` and in `calls` **(my call)**.
- The grammar knows no type arguments in a struct pattern, as in
  `let K::<{ size() }> { a } = k;`. They are hidden from it, so the code around is
  read as usual. A call inside them is unproved, a function named there keeps its
  `value` row, and a type named there has no `type` row.

### 2. Modules and imports

- Crates are found by reading the `Cargo.toml` files in the repo: workspace
  members, package and library names, explicit target paths, and Cargo's default
  target locations (`src/lib.rs`, `src/main.rs`, `src/bin/`, `tests/`,
  `examples/`, `benches/`, `build.rs`).
- A crate can name another repo crate only when it declares a path dependency on
  it, directly or through `workspace = true`, under the renamed name if there is
  one. Binaries, tests, examples and benches can also name their own package's
  library. Any other crate name is external.
- Files are found from each crate root by following `mod name;` to `name.rs` or
  `name/mod.rs`, and `#[path = "..."]` when present.
- Paths starting with `crate`, `self`, `super`, a usable crate name or an
  imported name are resolved through that module tree, including `pub use`
  re-exports and glob imports. Both chains of re-exports and nested globs are
  followed until they end or repeat.
- `imports` gets one edge per distinct repo file that a file reaches by `use` or
  `mod name;`. The edge points at the module named in the path, not at the file
  behind a re-export. Where `cfg` gives a name several modules, the path is
  followed in each on its own: it may end at a re-export in one file and go on in
  another, and both get an edge. A module that certainly has nothing of the next
  name gets none while another one goes on. A file that has a module of the name and
  under another `cfg` something else, such as a re-export, gets an edge beside that of
  the module, except where the `cfg` of the module holds wherever the `use` line does:
  the `cfg` of the line, of the code around it and of the modules on the path counts
  there. Between two crates it counts for what means the same in both: a name such as
  `unix` always, a feature or another name where both are of one package, and a
  feature that one of the other package turns on. It rules no module out:
  `#[cfg(not(x))] use crate::m::sub;` has an edge to a `sub` that is there only under
  `x`. A file never has an edge to itself.
- All `cfg` branches are read. No platform or feature is assumed. What stands
  under a `cfg` gives a name for certain in two cases: where the conditions of the
  code that uses it imply its own, and where the branches that give the name cover
  every configuration that this code can be in. The conditions of the modules
  around count for both sides. A `cfg` that `cfg_attr` adds and one at the start of
  a file or module are read too. Conditions are compared by what they mean, not by
  how they are written.
- Elsewhere the name competes with all that could give it there: other branches,
  globs of dependencies and of `std` included, crates, the prelude, primitive
  types and macros. Any doubt leaves the call unproved. A meaning is ignored only
  when it certainly names nothing for this code: the module that the path leads to
  has no item of the name, or the `cfg` of the meaning and that of the code exclude
  each other. A module that is not found, an import that cannot be followed and a
  macro that may define the name are doubts. There is one exception. Where
  `cfg_attr(.., path = "..")` gives a `mod` line several files and at least one of
  them is found, a build whose file is not in the repo counts as not there, since
  rustc rejects it.
- Globs can lead to one module in several ways, each under another `cfg`. Up to 16
  ways are told apart, and so are up to 16 ways by which a trait comes into scope.
  Past them, what comes that way is a doubt.
- Where globs bring several traits of one name to a module or block, rustc keeps one
  of them in scope and gives no error. Each of them is a doubt, also where one is a
  trait of `std`, as with `use std::fmt::*;` beside a repo trait `Write`, or one of a
  dependency whose traits are known, such as `anyhow::Context`. A glob that
  the asking module may not see is not compared: with
  `mod m { use a::*; pub use b::*; }`, a trait of `b` counts as certain behind
  `use m::*;`, also where `a` has one of its name.
- A condition belongs to whoever decides it. `unix`, `windows`, `target_*`,
  `panic` and `miri` come from the target and mean the same in every crate.
  `test`, `doc`, `doctest` and `proc_macro` belong to the crate. `feature`,
  `debug_assertions` and every other name belong to the package, so a `cfg(x)` of
  one package says nothing about the `cfg(x)` of another.
- Some facts about conditions are known. A target has one value for keys such as
  `target_os` and `target_arch`, `windows` is the same as `target_os = "windows"`,
  and `unix` excludes it. A feature brings those that its line in `Cargo.toml`
  turns on, also in another package of the repo (`util/fast`, `util?/fast`, a
  renamed dependency). That line counts from the package of the caller to that of
  the callee and never the other way round. Crates in `tests/` and `benches/` are
  built with `test`, the library that they use is not.
- A function under the `#[test]` or `#[bench]` of `std` is code under
  `cfg(test)`. Attribute macros such as `#[tokio::test]` are not read, so a
  function under one of them does not count as such code.
- An import may bring a type or module, a function and a macro of one name. Each
  is judged on its own: that a line certainly brings a module does not tell that
  it brings no function. The `cfg` of what the path leads to counts as well as that
  of the line. Where `b::f` is a function under one `cfg` and a type under another,
  `use b::f;` hides the `f` of a glob only under the first.
- What a path into `std` names is looked up in a table of the public names of `core`,
  `alloc` and `std`, never told by its letter case. So `use std::fmt;` hides no
  function `fmt`, and `use std::os::raw::c_int;` hides no function `c_int`. The table
  tells also which names are macros, alone or beside something else, as `vec` and
  `Debug` are. A name that it lacks may be a function, a type, a module or a macro. A
  glob of a module in the table brings what is listed and nothing else, so
  `pub use std::mem::*;` gives nothing called `sub`. One of any other module, such as
  `std::arch`, may bring any name. Of what comes from a crate that is not read the
  kind is open, except that a name in CamelCase counts as a type.
- The table tells a trait from a type as well. `std::io::Error` and `std::fmt::Error`
  are types, so `io::Error::from(e)` is a call of a function of that type, unproved
  where an `impl` of the repo may supply it. Only a path that leads to a trait, as in
  `std::error::Error::source(&e)`, is a call through one.
- A `use` line in a body that brings a name from outside the repo settles it there,
  unless the repo has something of that name in reach and the line may bring another
  kind of thing. Globs from outside and macros without the name in the module around
  leave no doubt, however many of them there are.
- A variable or an item of a body under a `cfg` hides what the name means outside
  the body only where the `cfg` holds. A call is unproved beside it, unless nothing
  outside the body has the name.
- One file can belong to several crates, which is common for shared test
  helpers. Crates where a path certainly names nothing are ignored. If one of the
  others gives another target, or leaves a doubt, the result is unproved.
- One file can also be many modules of one crate, through `#[path]`. The first 64
  are read. Past them the `imports` edge is still recorded, and what a path means
  that leaves the file through its parent module is not known, so such a call is
  unproved.
- A `.rs` file no crate reaches still gets symbols and same-file resolution.

### 3. Type tracking

The tracker needs the declarations of the whole repo, so it runs after all Rust
files are parsed. Types come from what the source writes down:

- parameter, `let`, field, `const` and `static` types, and return types;
- struct literals, constructors, and associated functions that return `Self`;
- generic bounds, `impl Trait` and `dyn Trait`.

They flow through `let` and every pattern form, `if let`, `let ... else`,
`match`, `for`, closures, blocks, `?`, `.await`, references, field access,
indexing and method chains. Smart pointers and guards such as `Box`, `Rc`,
`Arc`, `Cow`, `MutexGuard` and `Ref` are looked through, and so is a repo type's
own `Deref` target. A built-in table gives the result types of common standard
library methods on `Option`, `Result`, `Vec`, slices, iterators, maps, `Mutex`
and `RefCell`. A binding whose type is unknown hides any outer binding with the
same name.

Each call then has exactly one of these outcomes. An outcome is one row, except
that an unproved call through an alias can have several, as described below:

| What is known | Outcome |
| --- | --- |
| Path or bare call that resolves to one repo function | Linked |
| Receiver is a repo type with one matching method | Linked to that method |
| Receiver is a repo type that relies on a trait's default body | Linked to the trait's method |
| Receiver is `dyn Trait`, `impl Trait` or a bounded generic, one bound or its supertrait has the method | Linked to the trait's method |
| Receiver is an external type, one repo trait in scope adds the method to it, and the type is known to have no such method itself | Linked to that `impl`'s method |
| Callee is a local `fn`, a closure, a function parameter or a function stored in a field | No row in `calls` |
| Target is certainly outside the repo | No row in `calls`; its `refs` row stays unresolved |
| Anything else, including two or more candidates | Unproved: `calls.to_key = '::name'` |

- When a repo type has no matching method, the call is outside the repo only if
  the method belongs to a standard library trait that the type visibly derives or
  implements, or to a standard blanket implementation such as `to_string` or
  `into`. Otherwise it is unproved. That includes methods from third-party
  derives.
- Matching by name alone never creates a link.
- An `impl` header rules a receiver out only when both types are read completely
  and differ. The number of type arguments and of function parameters counts. A
  type that a macro writes, a projection such as `<T as Tr>::Out` and a name from
  another crate, which may be an alias, may fit. Such a target cannot be a plain
  type such as `String` or `u8` when two type parameters of the `impl` stand
  nowhere else, since rustc wants both in the type. Two `impl` blocks of one trait
  never overlap in Rust, so beside one that fits for certain, another one that
  may fit does not count, unless the trait takes type arguments. A type with more
  than 256 parts is not read. An `impl` for such a type never proves a call, not
  even where no other method of the name is there.
- Two types count as one only when nothing in them differs. Each closure has a type
  of its own, and so has each parameter of the type `impl Trait`, each range of
  `std::ops` and a raw borrow (`&raw const x`), which is a pointer. Where a `cfg`
  picks between two types, what they have in common is known and the rest is not:
  `W<A, u8>` or `W<A, u16>` still has the methods of `impl<T> W<A, T>`.
- A type parameter under a `cfg` moves the arguments of those behind it. Each of them
  may then have any argument that can reach it, and its default where there may be
  too few. In `struct W<#[cfg(x)] T = A, U = B>` the `U` of `W` is `B`, and that of
  `W<C>` is `C` or `B`. All that a parameter may be counts for the limit of 256
  parts. The parameter itself may not be there, so a difference in its argument rules
  no `impl` out. Where `impl Tr for W<A>` and `impl Other for W<B>` both have the
  method, the builds with and without `x` run different ones, and the call is
  unproved.
- In a build without such a parameter its name means what it means in the module. A
  use of the name under a `cfg` that implies the one of the parameter is the
  parameter. Any other use has both meanings: with a type `T` in the module, the
  field of `struct D<#[cfg(x)] T = K> { v: T }` is a `K` or that `T`, and a call on it
  is linked only if both lead to one definition. Where the module has nothing of the
  name, that build does not compile, and the use is the parameter. The header of an
  `impl` counts once for each meaning. The same holds for a const parameter and for
  a name that is passed as a value, in code and in the arguments of a macro: beside
  `fn N` and `<#[cfg(x)] const N: usize>`, `let f = N` is a `value` row without a
  target, and under `#[cfg(not(x))]` it leads to `fn N`. A type parameter is no
  value, so it does not hide a function. In the arguments of a macro `T::go` of a type
  parameter `T` has no target.
- An `impl` counts for each trait that its path may name, under the `cfg` of that
  meaning. So the methods of `impl Default for X` are known also where a feature
  picks between `std::default::Default` and `core::default::Default`. The paths of
  one item through `std`, `core` and `alloc` are one trait. A trait that is not
  known, such as one of a dependency that is not read, may be the one of `std` with
  its name. What rests on such an `impl` is a doubt, as is what lies behind the type
  with `impl dep::Deref for K`. Where a trait is written by a macro, the macro tells
  which methods may have a default body.
- A macro may add methods to a type or trait that it is given, also under an alias,
  or that its own rules name, and to the type of an `impl` that it stands in, also
  of one in a function body. The header of that `impl` may name the type by an
  alias, also by one with parameters (`type Id<X> = X;`) or one that a macro writes.
  For a macro of the repo the rules and the arguments tell whether it may write an
  `impl` and which methods it may write, those of a trait that it may implement
  included. The rules are those of all macros of the repo with its name, also of one
  that the call cannot name; what such a rule calls is looked up from the crate that
  defines it. Only a call of such a method is unproved. A macro of another crate may add
  any method to what it is given and to an `impl` without a trait that it stands in.
- A trait object is a type of its own there, under each name of its trait and each
  alias. A call that matches a rule of a macro of the repo is written out, with the
  calls that it makes, and an `impl` in the result is read like one in the source. So
  `mk!(dyn D)`, `mk!(D)` and `mk!(dyn)` each add methods to the object where the rules
  write an `impl` for it, and none where they write one for a pointer to it. Brackets
  tell where a type ends, so `dyn for<'a, 'b> D<'a, 'b>` is one object. Where the call
  cannot be written out, any name in it may be the one of an object.
- A place that is read neither as items nor as a call may hold such a call too: the
  guard of a `matches!`, the type arguments of a struct pattern, the arguments of an
  attribute of another crate, code that does not parse. If it names a macro that may
  write an `impl`, that macro may run. Where the repo has code that is not read, each
  of them may, and each word in the rules of one may be given to another one.
- The rules of a macro of another crate are not read. What it is given counts as it
  stands: `mk!(dyn D)` may add methods to the object, and `mk!(Tr for Box<dyn D>)` only
  to the pointer. One that writes `dyn` itself or takes the type apart is not seen.
  Where the call gives it a `dyn` that stands alone or the name of a macro of the repo,
  any name in it may be the one of an object. `Box` and its like count as pointers
  only while no alias of the repo has the name.
- In the `impl` of a trait a macro can write only what the trait has, because rustc
  takes nothing else there. Where the methods of the trait are known, as for one of
  the repo, of `std` or of a dependency in the table, a method that the trait does not
  have is not in doubt, and for a trait of the repo neither is one that the `impl`
  writes out. Any other trait may have any method. For a type from outside the repo
  that matters only where the repo has a function of the name. An attribute macro on
  the `impl` may still add any method, and so may a macro of another crate in an
  `impl` that stands in a function body.
- What a function in the arguments of a macro in an `impl` calls, as `get` in
  `cfg_x! { fn a(&self) { ctx.get(); } }`, is no method that the macro writes. Only
  where the rules can put a word that they are given in the place of a method's name,
  as in `fn $name` or `$kind $name(..)`, may each word of the call be one.
- In a function body most macros of other crates are given values or code. A type
  counts there only where its name stands alone between two separators of the call,
  as in `mk!(K)` and `mk!(a::K, u8)`, where it stands behind `for` as in the header
  of an `impl` (`mk!(Tr for K)`), also by reference (`mk!(Tr for &'a mut K)`), or
  where the call holds an `impl`. Type arguments behind the name, and `pub` or an
  attribute in front of it, change nothing. In `mk!(Vec<K>)`, `mk!(x: K)`,
  `mk!(K::A)` and `mk!(Tr for Box<K>)` the type does not count. A trait object counts
  as it does outside of functions.
- An alias that a macro of the repo writes is not followed. Where a macro may write a
  `type` or `use` line, each name in its call may stand for each type in it.
- A `cfg` on a method, on its `impl` or trait, and on the modules around them
  counts as in section 2. That includes the default method of a trait that an
  `impl` inherits.
- `Type::name()` on a type from outside the repo is outside only when no `impl` of
  the repo that has a function of that name may be for the type.
- A type argument that a call of a standard method writes, as in `.map::<B, _>(f)`,
  decides over the type of the closure. If the argument cannot be read, the result
  is unknown.
- When the linked key has several definitions, the tracker records which one the
  call reaches if the source shows it. It does when the path names the trait
  (`<X as Storage>::save(x)`), when only one definition can be called (a field
  and a method with one name), or when an inherent method and a trait's take
  `self` the same way, where Rust picks the inherent one. In every other case,
  such as `From<A>` next to `From<B>` or `cfg` variants, the definition is
  recorded as unknown **(my call)**.
- A call inside a closure, a nested `fn` or a local `impl` belongs to the
  outermost function that has a symbol. A call in a `const` or `static`
  initializer belongs to that symbol.
- A call at module scope with no symbol around it has no caller to name, so it
  never gets a `calls` row. It has the same outcome as any other call, but its row
  goes to `module_calls` (section 4). This rule comes before every other rule in
  this section, including the one for unknown macros.
- An unproved call made through an alias (`use a::parse as p; p()`) stores the
  original name, `::parse`. So does `Self(..)`, with the name of the type that the
  `impl` is for. Where `cfg` picks between renames of functions with
  different names (`use a::one as p` or `use a::two as p`), the site has one row
  in `calls` or `module_calls` for each distinct original name, so that it is
  listed under each function it may call. It keeps one `refs` row, with the
  written name.
- A name can also come from a macro: from a `use` line or a `mod` in the call or in
  the rules of one, as in `cfg_if! { ... use a::go as run; }`. The module tree has
  no path to what is behind it. An unproved call through such a name has one row
  for each function that the `use` lines of the repo give the last name of the
  path. More than 64 of them leave only the written name.

**Macros.** The arguments of these macros are read as normal code, nested uses
included, with source positions unchanged: the `assert` and `debug_assert`
families, `format`, the `print` and `write` families, `panic`, `todo`,
`unimplemented`, `unreachable`, `dbg`, `vec`, `anyhow`, `bail`, `ensure`, and
the first argument of `matches`, which ends at the first comma that is neither in
brackets nor between the parameters of a closure. The `!` may stand apart from the
name. A name counts as the one of such a macro only where it leads to no macro of the
repo, through imports, renames and other macros. In every other macro call, and
in `macro_rules!` bodies, each `name(` whose name is a repo function or method
becomes an unproved call, with kind `method` when it follows a `.` **(my call)**.
Its range runs from the name to the closing parenthesis. Inside a symbol it gets
rows in `calls` and `refs`. At module scope it gets rows in `module_calls` and
`refs`: `custom!(parse())` with a repo `parse` gives
`module_calls.to_key = '::parse'`, a `refs` row with `to_key` NULL, and no `calls`
row.

A macro may also give a name another meaning. A `macro_rules!` of the repo is read
as the tokens that rustc gives to it, so a doc comment in the arguments is the
attribute `#[doc = "..."]`. Its rules are tried against the arguments in their
order, and the first one that certainly fits tells which names the call may define
or bind. Where an earlier rule may fit and that cannot be told, each name in the
arguments counts, and so does each name that one of the rules may write.

When several macros of the repo have the name, each counts that takes the call and that
the call can name. A call can name the macros of its own crate, and of each crate that
its own depends on, itself or through another one, those with `#[macro_export]` and
those that such a macro or a proc macro may write. A file of two crates belongs to both.
What the rules of a macro call is looked up in each crate that they may be written into.
A macro counts everywhere where its crates do not show: when a call writes it, or when
no crate reaches its file. The order of the definitions, `mod` blocks without
`#[macro_use]` and paths to one of the macros are not weighed.

A macro may define another one or give it another name with a `use` line, and may take
the name or a part of the text from its call. A call that is matched to a rule, all
the way to the definition or the `use` line, is written out and read like the source:
`def!(show, { println!("x") })` defines `show` and leaves `println` alone. Of a call
of such a macro that is not matched each word may be such a name, also one of `std`
and one in front of `!`, and each item may be one that the new macro writes.

A macro of another crate is taken to write the calls, the `use` lines and the
`macro_rules!` that it is given as they stand. It may take the other words apart.
Where the name of a macro that defines or renames others is among them, or
`macro_rules` or `use` without a whole definition or line, each word may be such a
name, except a field, the start of a path, and the name of a call that is there
without it. A line is whole only if the grammar of a `use` line takes it as it stands,
which it does not with `use ; q drop_it bail` or `use q, drop_it, bail;`. The words in
the rules of each macro of the repo that such a call may run count too. This goes for
every macro that the repo does not define, those of `std` and `log` included, and for
an attribute of another crate. A macro in the rules of another one counts where a call
writes it, or where a call that is not matched may run the other one.

Code that is not read may run every macro of the repo. So where the repo has some, each
macro in the rules of another one counts, and each name that these rules may give to
one. It has some where a `mod` line or an `include!` leads to a file that is not one of
its `.rs` files, or an `include!` has an argument that names no file. The file of a
`mod` line is the one that the module tree of section 2 finds, with `#[path]`, inline
modules and `mod.rs`. Lines that a macro call or an attribute holds, or that a macro
writes, count too, and where such a call cannot be written out, it may lead to such a
file. So does `#[path = "t.in"] mod gen` without a `;` that a macro or an attribute of
another crate is given, since that may write the `;`. So may one of these that is given
the name `include` or that of a macro with such a line, except a field and the start of
a path. Elsewhere a field, function or attribute with the name `include` brings no code,
and `include_str!` and `include_bytes!` never do. What a file that is not read defines
itself, and what it gives to a macro, is not seen.

The new macro may have the name of one of `core`, such as `assert`. A call by the bare
name is still the one of `core`, because rustc rejects it as ambiguous where both are
in reach. A call by a path, an import or another name may be the new one, and in a
repo with `#[macro_use]` on an `extern crate` so may one by the bare name. The names
that only `std` has, such as `println`, have no such rule, because a crate with
`#![no_std]` can use them for its own. A path that starts with `core`, `std` or `alloc`
leads to the usual one only while nothing in the repo may have that name instead, as
after `mod core` or `extern crate dep as core`.

For the rule that a call takes:

- An item, such as a `fn`, `mod`, `struct`, `const` or `use`, holds in the whole
  block or module of the call, also before the call. Each name that the rule may
  define there is unknown, whether the rule writes it or the call gives it, and
  also as the first or a middle part of a path. If the rule may define any name, as
  through a glob, all names are. Names that the call gives only inside of a path
  count when the macro may take the path apart or import it.
- A `let` holds from the call on. A later use of a name that it may bind is
  unproved. So is one behind a pattern with a macro in it, as in
  `let bind!(run) = f;`, for each name in the arguments of that macro.
- A metavariable behind another one that may be a keyword, as in `$k $i`, may
  define or bind. So may a macro that the rules call and that is not known.
- What a rule only hands to an expression or a type defines no item. A `let` is read
  less closely: where the rule binds a name that the call gives, each name in the
  arguments counts as bound, as `go` does in `bind!(a, go)` with the body
  `let $n = $e;`.
- The macros of `std` define nothing, except `thread_local!`, which defines the names
  behind `static`. Those of `log` and `tracing` define nothing either. A macro is one
  of these two crates where its path leads there, and that path is resolved like any
  other. So the crate may have another name from a `use` or `extern crate` line, from
  `Cargo.toml` or from a re-export in the repo, and a module or a crate of the repo that
  is called `log` is not it. The path is not known to lead there where something else may
  bring its first name: a module or a crate with a glob from another crate, a macro that
  is given the name, or, where no `Cargo.toml` has the crate, a glob from another one.
  A macro whose own path starts with the name, as in `log::info!("{:?}", log)`, cannot
  give it to another module, type or crate where it is called, because rustc rejects
  that. It may define a function, a `static`, a `const` or a variable of the name, but no
  path leads through one of these. So a variable called `log` that it is given does not
  count there, unless a path in the arguments starts with it. All this needs the
  imports. Until these are resolved no macro counts as one of the two crates, and then
  what macros define in blocks is read again.
- What a macro holds, in its rules or its arguments, may be written anywhere in its
  crate. A file belongs to each crate that has it as a module, and to each of which a file
  names it: by a `mod` line or an `include!`, also in what a macro writes, by a path that
  `concat!` puts together and that ends like the one of the file, or by its name or path
  in a macro of another crate or in the rules of a macro. Where nothing shows of a path,
  as in `include!(env!("FILE"))`, each file belongs to every crate of the repo. The rules
  of a macro with `#[macro_export]`, or of one that may write such a macro, may also be
  written in each crate of the repo that depends on that crate, itself or through another
  one. So may all that the macros and strings of a crate of proc macros hold, and of a
  library that depends on `quote` or `proc-macro2`, because a proc macro may write it.
  There the path leads to one of the two crates only if it does so from every module and
  body of these crates from which it leads anywhere, those of the definition and of the
  call among them. One that starts with `crate` is looked up in each of these crates
  instead. The code of any other crate has no say. No line and no module in the text of a
  macro, of any crate, that may be written into one of these may give the first name to
  something else, and where no `Cargo.toml` of these crates has that name, none may do so
  unseen. A path that starts with `self`, `super` or a metavariable is not known to lead
  there. A file that no crate reaches has a say only if something in it may give that
  name; in the rules and arguments that stand in such a file no path is known to lead
  there.
- For a bare name the nearest `use` line around the call that surely brings it tells
  whether the macro is one of `log` or `tracing`. The `cfg` of a line, and of each
  re-export behind it, counts against that of the call: a line that is there wherever the
  call is wins over a glob, one that is never there does not count, and one of another
  crate that may be there leaves the macro unknown. A path is read by the same rule: with
  `use dep::*` and `#[cfg(x)] use log as journal`, `journal::info!` is known under
  `#[cfg(x)]` alone. Where the `cfg` of several lines and re-exports picks between crates
  on the way of a path, each crate counts under all the conditions on its own way.
  Without such a line the name alone tells, and only while nothing in the repo may bring
  another macro of that name: a line for it from elsewhere, a glob or `#[macro_use]` that
  may lead to another crate, one of these in a macro, or a file that is not read.

Macros that hand names to one another are followed through the repo until nothing
changes. There is one budget for that, 2^20 names for the whole repo. When it is
used up, every macro of the repo may define any name, so that the result does not
depend on the order of the files. Of 49 real repos, the one that needs most uses
2 percent of it.

A single call has a limit as well, which grows with its size, so that the time
stays near linear. It covers the calls that the call leads to. A macro that calls
itself once for each entry of a list, and hands on the whole list each time, can
pass it with a long list, as `libc_enum!` does in `nix`. Then all names of the call
count, as where the rule cannot be told.

The rules of macros from outside the repo are not read, only what the call gives
them. When that is the name of a macro of the repo, they may run it, so what its
rules write counts as well.

- In a function body the place of a name in the arguments decides: behind `let` or
  `fn`, in the parameters of a closure, or alone between two separators, also with
  `pub` or an attribute in front of it. A function or a variable counts from the call
  on. A type, a module or a trait counts only where it stands alone, but in the whole
  block, and so does the constructor of a struct when the name starts with a capital
  letter. It does not count where a `use` line of the block brings something of the
  same kind under the name: rustc takes no two types of one name, but it takes a
  function beside a module. A call without braces that is the value of its block
  defines nothing, since rustc takes no items there. A name that such a macro
  defines without being given it is not seen, and neither is a function that only
  the rules of a repo macro hand to it.
- At module scope, beside such a macro, a name is unknown that only a glob brings
  or that is there only under a `cfg`. An item without a `cfg` is certain, and so is
  an import of one, since rustc rejects a second one of the same name. An import from
  a crate that is not read may bring no function. It settles the name all the same,
  unless the macro is given what leads to a function of the name: a file, as in
  `include!`, the glob of a module, or a macro of the repo that writes one of them.
- One case is an exception, to keep noise low: beside an import under a `cfg` that
  brings a type from outside the repo, such a macro counts only when the call gives
  it the name of the type.
- Another exception is a crate of the repo that has the name of one of its own
  items. Where the library `app` has a function `app` and such a macro adds a
  `pub mod app` beside it, `app::go()` behind `use app::app;` counts as a call into
  the library.
- What an attribute macro or a derive defines is not seen.

### 4. Index contract 3.3

`schemaVersion` becomes `3.3`. ai-cortex's own readers require an exact match,
so existing caches are rebuilt once and Rust repos pick up their symbols without
a new commit. All changes are additions, so consumers on major version 3 keep
working. `user_version` stays `2`, because raising it would break them.

```sql
CREATE TABLE trait_impls (
  method_key       TEXT NOT NULL,  -- symbols.key of a method in `impl Trait for Type`
  method_def       INTEGER,        -- which definition under method_key, see below
  trait_name       TEXT NOT NULL,  -- last segment of the trait path, e.g. 'Display'
  trait_method_key TEXT            -- symbols.key of the trait's method, NULL when it is not found in the repo
);
-- indexes: method_key, trait_method_key

CREATE TABLE module_calls (        -- calls at module scope with no symbol around them
  file             TEXT NOT NULL,  -- file that holds the call
  to_key           TEXT NOT NULL,  -- this and the columns below: as in `calls`
  to_def           INTEGER,
  kind             TEXT NOT NULL,
  trait_dispatch   INTEGER,
  site_line        INTEGER,
  site_col         INTEGER,
  site_end_line    INTEGER,
  site_end_col     INTEGER
);
-- index: to_key
```

- Both new tables hold rows for Rust only.
- New nullable columns `calls.from_def` and `calls.to_def`. Like the other `_def`
  columns, they say which definition under a shared key is meant: its position,
  counted from 1, among all `symbols` rows with that key ordered by `name_line`
  and `name_col`. The value is NULL when the key has one row, and always for other
  languages. In `to_def`, `0` means the key has several rows and the source does
  not say which one is called. A position is valid within one snapshot.
- New nullable column `calls.trait_dispatch`. It is `1` when the call links to a
  trait's method and the source does not say which type runs. It is NULL
  otherwise, including when a known type uses the trait's default body, so that
  call is never shown under another type's implementation.
- New `refs` kind `value`: a repo function or method named without being called,
  such as `.map(parse)`, or named by a string in an attribute, such as
  `#[serde(default = "default_limit")]`. Import lines are not `value`. When more
  than one function fits, `to_key` is NULL. Rust only.
- New nullable column `refs.original`, with an index over the rows that have it.
  An unresolved `value` row whose name is an alias has the original name there,
  one row for each distinct one, while `name` stays the written token. It is NULL
  in every other row, and always for other languages.
- `navCapabilities` lists the new kind.
- For one Rust call site, `refs.to_key` equals the `to_key` in `calls` or
  `module_calls` whenever the call is linked.
- The contract document gains the Rust exceptions to its resolution rules:
  re-exports are followed past one hop, glob re-exports are followed, and calls
  known to leave the repo have no `calls` row.
- `scripts/acceptance-v3.2.sh` checks for version `3.2`. It changes to `3.3` and
  stays a release gate for the ai-14all side.

**Refresh.** When a `.rs` file or a `Cargo.toml` is added, changed or removed,
every Rust file is parsed and resolved again. A changed return type can affect
files that never import the changed file, so the importer-based refresh used for
other languages is not enough **(my call)**. Other languages refresh as before.

### 5. `blast_radius`

Existing fields keep their names and meaning. For Rust, `tiers` holds proved
calls only. The new fields appear in the MCP tool and in `queryBlastRadiusDb`.
The in-memory `queryBlastRadius` takes the extra data as an optional argument.
Without it, the new fields are left out and the rest is as today, except that Rust
edges still follow the walk rules below. Those need only the new `calls` columns,
which `CallEdge` carries as optional fields. A Rust call that those rules keep out
of `tiers` is then counted in `unresolvedEdges`.

```jsonc
{
  // existing: target, totalAffected, unresolvedEdges, confidence, tiers, overloadCount
  "unprovedCallers": {
    "total": 27,
    "entries": [
      {
        "qualifiedName": "sync_all",
        "file": "src/sync.rs",
        "callSite": { "line": 40, "column": 9, "endLine": 40, "endColumn": 22 },
        "text": "store.save(&item)?;",
        "reason": "unknown target"
      }
    ]
  },
  // Rust only, omitted when empty
  "callersViaTrait": {
    "totalAffected": 3,
    "tiers": [
      {
        "hop": 1,
        "label": "direct callers via trait",
        "hits": [{ "qualifiedName": "run", "file": "src/run.rs", "hop": 1, "exported": true, "via": "Storage.save" }]
      }
    ]
  },
  "implementations": [{ "qualifiedName": "DiskStorage.save", "file": "src/disk.rs" }],
  "externalTraits": ["Display"]
}
```

**The walk, Rust only.** It steps between definitions, not keys, so that every hop
in `tiers` is proved. Other languages step between keys, as today.

- The target is a key, so the walk starts from all of its definitions, and every
  call linked to the key is a direct caller.
- Above the target, the walk reaches only the definition that makes the call, and
  continues only to calls whose `to_def` is that definition, or NULL when the key
  has one. Say `entry` calls the inherent `X.save`, and only the trait's `X.save`
  calls `helper`. Then `X.save` is a caller of `helper`, and `entry` is not.
- Above the target, a call with `to_def = 0` is not followed. It goes to
  `unprovedCallers`. That includes a call on a trait's method that the walk meets
  above the target. From the target itself both kinds are followed.
- A call with `trait_dispatch = 1` is a proved caller only when the trait's method
  is the target. Above the target the walk has reached the trait's default body,
  which such a call may not run, so it goes to `callersViaTrait` **(my call)**.
- A result is still one hit per `qualifiedName` and `file`, at its smallest hop.
  Its `range` and `callSite` come from the definition and the call that gave that
  hop.

**`unprovedCallers`, all languages.** One entry per call site that could reach
the target.

- `reason` is one of:
  - `"unknown target"`: a `::name` row in `calls` that matches the target the way
    `unresolvedEdges` matches today;
  - `"passed by name"`, Rust only: a `value` ref that resolves to the target or to
    the trait method it implements, or an unresolved one whose original name, or
    whose written name if it has no other, is the target's name. A site counts
    once per target, also when it has several rows;
  - `"module scope"`, Rust only: a `module_calls` row that links to the target,
    links to the trait method it implements with `trait_dispatch = 1`, or is a
    `::name` row that matches the target as above;
  - `"shared name"`, Rust only: a call with `to_def = 0` to the key of a definition
    that the walk reached above the target, within `maxHops`, or, with
    `trait_dispatch = 1`, to the trait's method which that definition implements.
- An entry with no symbol around it has no `qualifiedName`.
- At most 20 entries are returned. `total` is the full count and always equals
  `unresolvedEdges`, which for Rust therefore also counts the last three reasons.
- For other languages `unresolvedEdges` and `confidence` stay exactly as today. A
  call at module scope in those languages is still not reported by `blast_radius`,
  and the limitations page says so **(my call)**.
- Entries in files that import the target's file come first, then by path and
  line **(my call)**.
- `callSite` keeps the contract's range, which starts at the receiver. `text` is
  the line inside that range that holds the called name, trimmed and cut at 160
  characters. It is left out when the file is gone or the name is no longer
  there, and when the name stands in the range more than once and the text does
  not tell for certain which one is called.
- Rust call sites count only for Rust targets, and other languages' call sites
  only for non-Rust targets. `x.name()` never counts for a Rust function that is
  not a method. An associated function without `self` counts as a method here.
- Unproved callers are never followed to further callers **(my call)**.

**`callersViaTrait`, Rust only.** When the walk reaches a definition that
implements a repo trait's method, or a trait's default body above the target, it
also continues to the calls on the trait's method that have `trait_dispatch = 1`.
This applies at every hop, not only at the target, so a helper called from
`DiskStorage.save` still reaches the code that calls `Storage.save`
**(my call)**. An inherent method that only shares its key with the implementing
one does not lead to the trait.

- Callers found this way go here. `via` names the trait method nearest the target
  on the shortest path, with ties broken by file and then name. Stepping from a
  method to its trait costs no hop, and `maxHops` applies as usual.
- Labels are `direct callers via trait` and `transitive callers via trait (N hops)`.
- A caller that is also reachable without a trait appears only in `tiers`.

**`implementations`** is present when the target is a trait's method. It lists
every repo method that implements it.

**`externalTraits`** is present when the target implements a method of a trait
that is not found in the repo, such as `Display`, `Add` or `Iterator`. Outside
code, operators and `for` loops can call it where the index cannot see
**(my call)**.

**`confidence`** is `full` only when `unprovedCallers.total` is 0 and both
`callersViaTrait` and `externalTraits` are absent. Otherwise it is `partial`. A
method reached only through its trait therefore never reports "0 affected, full".
A target is also `partial` when the index does not hold it, when it is no function
or method, and when it is a trait's method that an `impl` with an unrecognised
trait of that name may implement. A constructor, that is, a struct or an enum
variant, is therefore always `partial`: its calls are listed, but its uses by name
(`.map_err(Error::Io)`) and inside macros that are not read as code are not. A
field that shares its key with a function or method does not count here.

The tool description must say that `tiers` is proved for Rust, that `callersViaTrait`
means "may run this implementation", and that each unproved entry must be
checked before relying on it.

### 6. `suggest_files`

No ranking change. Rust files gain function names and import edges, which the
ranker already uses.

### Order of work

One release, in three steps that are each reviewed and tested:

1. Symbols, modules and imports.
2. Type tracking, macros, contract 3.3 and refresh.
3. The `blast_radius` sections.

Docs change with the step they describe: `docs/reference/language-support.md`,
`docs/reference/limitations.md`, `docs/reference/mcp-tools.md`,
`docs/reference/library-api.md`,
`docs/architecture/cortex-index-contract.md` and `CHANGELOG.md`.

### Dogfooding

After release the owner uses it on desmondos. rust-analyzer is reconsidered when
fixing the tracker cannot solve either of these:

- 3 confirmed real callers that appeared in no section; or
- 1 confirmed invented caller.

Each case is recorded as an ai-cortex memory tagged `rust-dogfood`
**(my call)**.

## Decision log

| # | Decision | Options considered | Choice | Reason |
| --- | --- | --- | --- | --- |
| 1 | How to find a receiver's type | Track types in ai-cortex; use rust-analyzer; `self` only (rejected: misses 91% of method calls); guess by name (rejected: over half invented) | Track types | Nothing to install, runs no project code, fast enough to refresh in a session. rust-analyzer needs an install, runs build scripts, and stalled on 2 of 3 repos for a reason not found. |
| 2 | How to show unproved calls | Always return a separate list; return it on request; mix into `tiers` with a flag (rejected: one missed flag is a false caller); count only (rejected: hides them) | Always return a separate list | An agent that does not know to ask would miss real callers. |
| 3 | How calls through a trait appear | Link to the trait's method with its own section; link to every implementation; trait's method only (rejected: "0 affected, full confidence" on implementations) | Trait's method with its own section | Every listed link stays true. |
| 4 | Languages for trait sections | Rust only; TypeScript too | Rust only at first | Owner's choice. |
| 5 | When to add rust-analyzer | The release gate and dogfooding limits; score every project against it (rejected: it stalled on 2 of 3); a review date (rejected: no criterion) | Gate and limits | Proposed by the agent, approved by the owner with the closing proposal. |
| 6 | Languages for `unprovedCallers` | All; Rust only | All (my call) | The tool is shared and the gap exists in every language. |
| 7 | Where the rust-analyzer answers live | Commit the file; generate it when needed | Generate it (my call) | It is 16 MB, tied to one commit, and takes about 25 s to make. |
| 8 | How the walk passes a key that several definitions share | Record the definition on each call and walk definitions; keep keys only and call every path through a shared key unproved; give each definition its own key (rejected: the contract fixes the key as file and qualified name, and `X.save` is what an agent asks for) | Record the definition (my call) | Walking keys invents callers. The keys-only option needs no new columns, but reports callers as unproved when the source proves them. A rough text scan of desmondos finds 7 shared method keys, so the case is real. |
| 9 | Where a call at module scope is recorded | A table of its own; a `refs` row only (rejected: it loses the call's range, the original name behind an alias, whether it is a method call, and whether the target is known to be outside the repo); a `calls` row without a caller (rejected: `calls.from_key` is NOT NULL and consumers rely on it) | Its own table (my call) | `blast_radius` needs all four, and `calls` keeps its meaning. |
| 10 | Languages for `"module scope"` entries | Rust only; all | Rust only (my call) | Adding them elsewhere would turn `full` into `partial` for existing TypeScript, Python and C-family queries. That gap is documented and can be closed separately. |

Details settled after the builder check, all the agent's calls: shared keys, names
for `impl` blocks on outside types, which crate names resolve, files in several
crates, calls to local functions, module-scope calls, aliases, the
`trait_dispatch` column, `value` refs from attributes, `text` for chained calls,
the optional argument of `queryBlastRadius`, and staying on a minor contract
version.

## Acceptance criteria

Release gate, on desmondos at commit `27efaef`, scored as described under
Verification. The builder also tests the script on the CI fixture. The gate runs
before the release:

1. At least 95% of real calls are linked to the right function.
2. No invented callers.
3. At most 0.1% of real calls are linked to a wrong target.
4. At most 0.1% of real calls are silent, meaning neither linked nor recorded as
   unproved in `calls` or `module_calls` **(my call)**.
5. `ai-cortex index --refresh` takes at most 5 s, median of three runs, on the
   owner's Mac.

In CI, on a small Rust workspace fixture written for this work:

6. Every row of the symbol table in section 1 and the outcome table in section 3
   has a test, and so does each macro group and each `reason`. The unknown-macro
   rule is tested inside a function and at module scope, where `custom!(parse())`
   gives the rows listed in section 3 and a `"module scope"` entry for `parse`.
7. Module lookup is tested for `mod.rs`, `#[path]`, a workspace dependency, a
   renamed path dependency, an undeclared crate name, a `pub use` chain, a glob import, and a helper file
   shared by two test crates.
8. A method in an `impl` block in another file than its type is linked.
9. Changing a return type in one file updates the calls in a file that does not
   import it, and gives the same rows as a full index.
10. In a fixture where `run` calls `Storage.save` with `trait_dispatch = 1` and
    `DiskStorage.save` calls `helper`:
    - `blast_radius` on `DiskStorage.save` returns `run` in `callersViaTrait` at
      hop 1, nothing in `tiers`, and `partial`;
    - `blast_radius` on `helper` returns `DiskStorage.save` in `tiers` at hop 1,
      `run` only in `callersViaTrait` at hop 2, and `partial`;
    - a call where a known type uses the trait's default body appears in
      `callersViaTrait` for neither.
11. `blast_radius` on a trait's method lists its implementations.
12. `blast_radius` on a `Display` implementation reports `externalTraits` and
    `partial`.
13. With more than 20 unproved call sites, 20 entries are returned and `total`
    is the full count.
14. A TypeScript target returns `unprovedCallers`, and its existing fields are
    unchanged. For `function f() {}` followed by a top-level `f()`, `total` and
    `unresolvedEdges` are 0 and `confidence` is `full`, as today.
15. A 3.2 cache is rebuilt on first use.
16. `suggest_files` for a task naming a Rust function returns the file that
    defines it with a function-name reason.
17. Rows for TypeScript, Python and C-family fixtures are unchanged from 3.2. The
    new columns are NULL and the new tables are empty.
18. The walk keeps definitions with a shared key apart:
    - `entry` calls the inherent `X.save`, and only the trait's `X.save` in the
      same file calls `helper`: `blast_radius` on `helper` lists `X.save` at hop 1
      and `entry` nowhere;
    - only the inherent `X.save` calls `helper`, and `run` calls the trait's method
      with `trait_dispatch = 1`: `run` appears nowhere;
    - `entry` calls `X.from`, which has two `From` impls, and one of them calls
      `helper`: `entry` is a `"shared name"` entry in `unprovedCallers`, not in
      `tiers`, and `confidence` is `partial`.
19. When a trait's default body calls `helper`, `blast_radius` on `helper` puts a
    caller with `trait_dispatch = 1` in `callersViaTrait` and a caller whose known
    type uses the default body in `tiers`, both at hop 2.
20. The scoring in `scripts/acceptance-rust.sh` counts a link as wrong when its
    target is swapped for a function with the same name and line in another file,
    or for another function on the same line of the same file.

## Verification

- `CI=true pnpm test`, `pnpm typecheck`, `pnpm lint` and `pnpm build` all pass,
  along with every other check in `.github/workflows/ci.yml`.
- `scripts/acceptance-rust.sh <repo> <answers.scip>` checks criteria 1 to 5 and
  exits non-zero on any failure. It uses a throwaway cache folder and writes
  nothing into the repo it reads.

The answers file comes from `rust-analyzer scip .`, run by hand on a clean clone
of the same commit, with the standard library source available. That command
always runs the project's build scripts and proc macros, so use it only on a
trusted repo.

On the owner's Mac the file for `27efaef` already exists, made with rust-analyzer
0.3.3162: `~/.cache/ai-cortex-rust-acceptance/desmondos-27efaef.scip`. The
desmondos checkout is `~/Dev/desmondos`. Its HEAD may have moved, so run the
gate on a temporary clone at that commit.

Scoring rules:

- A call token is a name directly followed by `(` or by `::<...>(` in code, but
  not in a definition, comment or string. The script finds these itself and never
  takes them from the index under test.
- A real call is a call token whose rust-analyzer target is a function or method
  written in the repo. Derived methods have no source, so they do not count.
- A link is a row in `calls` or `module_calls` whose `to_key` does not start with
  `::`.
- A link is right when a `symbols` row with its key has the same file, name line
  and name column as rust-analyzer's definition of the target. If `to_def` is 1 or
  more, only that row counts. Otherwise any row with the key does. A line alone is
  not enough: at `27efaef`, `src/checkout.rs` and `src/schedule/watch.rs` both
  define a `new` on line 40.
- Paths are compared relative to the repo root. rust-analyzer's positions start at
  0 and its columns count UTF-8 bytes, so they are converted to the index's
  convention first.
- Links at a token where rust-analyzer has no answer, for example in inactive
  `cfg` code, are printed and not scored.
- A helper file shared by several test crates is defined under only one of their
  crate names. Match it without the crate name when the exact name has no
  definition, or correct links are scored as wrong. The definition found this way
  must pass the same file and position check. At `27efaef` it is never ambiguous.
  If it finds more than one definition, the script reports the token and fails.
- An invented caller is a call linked to a repo function when rust-analyzer says
  the target is outside the repo. Rows of kind `new` are not scored.

## Left to the builder

- How `Cargo.toml` is read: a small reader or a dependency.
- Where the tracker lives and how the adapter hands it whole-repo declarations,
  as long as other adapters keep their current interface.
- How macro arguments are read as code. The prototype replaced `!` with a
  same-length character before parsing, which kept positions intact.
- The exact contents of the standard library table. A missing entry must lead to
  "unproved", never to a wrong link.
