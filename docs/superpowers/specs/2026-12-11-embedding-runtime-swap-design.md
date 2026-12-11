# Design: Replace @xenova/transformers with @huggingface/transformers

- **Date:** 2026-12-11
- **Repo:** ai-cortex
- **Status:** Approved by the operator on 2026-12-11, without Intel Mac support.
  Revised the same day: the Linux x64 install cost in section 5 was added after
  that approval. After a CI install failed on it, the operator chose to make
  `ONNXRUNTIME_NODE_INSTALL=skip` part of the standard Linux x64 command.
- **Author:** Vu Phan (with Claude)

Lines marked **(my call)** were chosen by the author of this document, not by
the operator.

## 1. Problem

People who install ai-cortex get sharp 0.32.6 and protobufjs 6.11.6, both with
open high-severity advisories. They come from `@xenova/transformers` 2.17.2,
which requires those old versions. Our pnpm overrides patch them only inside
this repository, because npm ignores overrides in an installed package.

ai-cortex embeds text only, so the sharp advisories (image decoding) are not
known to be reachable. The goal is a clean dependency tree for users.

## 2. Goals and non-goals

**Goals**

- A fresh `npm install ai-cortex` has no sharp or protobufjs advisories.
- Stored vectors stay in place and stay usable.
- Models, pooling and vector sizes stay the same.

**Non-goals**

- Changing the embedding model.
- Rebuilding or migrating stored vectors.
- The zod 4 and vitest 4 upgrades.
- Making memory tools work without a model. See section 5.

## 3. Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Swap the package, keep stored vectors | Small change. Old and new vectors mix, so rankings shift slightly. |
| B | Swap the package, rebuild all vectors | Repeatable rankings, but needs a migration over live stores. |
| C | Use the ONNX runtime directly | No sharp and possibly smaller, but we would own tokenizing and model download. Not tested. |

The operator chose A and dropped Intel Mac support.

Measured on macOS arm64 with 51 sample texts. The table compares a store that
is half old and half new vectors with a fully rebuilt store.

| | all-MiniLM-L6-v2 | gte-small |
|---|---|---|
| Same top result | 94.0% | 97.6% |
| Top 5 overlap | 94.6% | 94.4% |
| Median score gap when the top result differs | 0.0011 | 0.0054 |
| Mean old-to-new score bias | 0.00006 | 0.00013 |

Most changes are near-ties, and neither old nor new vectors are favoured. The
sample is small, so this is evidence and not proof.

`@huggingface/transformers` 3.8.1 was ruled out because it requires sharp
^0.34.1, which is still flagged.

## 4. Design

**Dependency.** Replace `@xenova/transformers` with
`@huggingface/transformers` ^4.3.2. Remove overrides that no longer change
the lockfile **(my call)**.

**Provider.** In `src/lib/embed-provider.ts`, both loaders import the new
package and pass `{ dtype: "q8" }` instead of `{ quantized: true }`. Nothing
else in the embedding path changes: `getProvider()` keeps taking the first 384
values and normalizing them, and `getPooledProvider()` keeps mean pooling.

**Model cache fallback (builder's call, added after the final review).** The
new package fails to load a model when its cache folder inside the install
cannot be written, where the old package only warned. A global install owned
by root would lose the memory layer. So both loaders check the default cache
folder first, and when it is not writable they set the cache folder to
`~/.cache/ai-cortex/models/`, or to `models/` inside `AI_CORTEX_CACHE_HOME`
when that is set. The fallback never leaves the cache folder, because the
variable can name any path. A writable install behaves exactly as described
above. This is the one exception to "nothing else in the embedding path
changes". It was reported to the operator after the build.

**Model names stay the same.** `MODEL_NAME` and `LIBRARY_EMBED_MODEL` must not
change. `readVectorIndex` returns null when the name differs, and
`upsertMemoryVector` then writes an index holding only the new memory, which
drops every other memory's vector.

**Intel Mac error (my call).** When loading fails on `darwin` with
`process.arch` of `x64`, the `ModelLoadError` message says that Intel Macs are
not supported from this version, names 0.19.x as the last supported line, and
tells Apple Silicon users to install an arm64 Node.

**Node version (my call).** sharp 0.35 requires Node 20.9.0, so `engines`
moves from `>=20` to `>=20.9.0`.

**Linux x64 install (my call).** The new package depends on
`onnxruntime-node` 1.30.0, whose `postinstall` script downloads CUDA and
TensorRT libraries from nuget.org on Linux x64 when they are missing. That is
the default, and nothing in ai-cortex's `package.json` can turn it off for
someone who installs ai-cortex with npm. Only the installing user can, by
setting `ONNXRUNTIME_NODE_INSTALL=skip` for the install. ai-cortex runs on the
CPU and never loads those libraries, so skipping loses nothing.

The design accepts that the default exists and makes the opt-out the standard
install command for Linux x64 in the README and getting-started guide. ai-cortex adds no
install script of its own and does not patch or fork the runtime. The cost is
in section 5.

In this repository, `onnxruntime-node` stays out of pnpm's
`onlyBuiltDependencies`, so development and the existing CI job never run that
script or download the libraries. Those installs therefore say nothing about
what an npm user gets. Section 6 item 7 covers that separately.

**Docs.** Update the README and getting-started requirements, add the platform
to `docs/reference/limitations.md`, and correct `docs/reference/storage.md`,
which names `~/.cache/ai-cortex/models/` as the model location. Models are
cached inside the installed transformers package, so they download again after
this upgrade. The install instructions and `limitations.md` also describe the
Linux x64 download and give the `ONNXRUNTIME_NODE_INSTALL=skip` command.

## 5. Costs

**Accepted by the operator**

- **Intel Macs lose most of the memory layer, not only semantic search.**
  `recall_memory` loads the model for every query with candidates. Recording a
  memory loads it after the memory is written, so the call reports an error.
  History capture with embedding loads it before the session record is saved.
  This follows from the code and was not run on an Intel Mac.
- **Larger install.** The ONNX runtime packages grow from about 158 MB to 427
  MB on disk.
- **One model download** after upgrading, which needs network access.

**Added in review**

- **Linux x64 installs download GPU libraries they do not use.** A default
  `npm install ai-cortex` on Linux x64 fetches a 236 MB package from nuget.org
  and keeps 273 MB of CUDA and TensorRT libraries from it. This is on top of
  the install size above, which was measured on macOS.
- **Linux x64 installs fail when the connection to nuget.org fails.** The
  script does not catch or retry a failed download, and the runtime is a
  required dependency, so the whole install fails. A brief network problem is
  enough. Offline and firewalled machines must set
  `ONNXRUNTIME_NODE_INSTALL=skip`. The old runtime, `onnxruntime-node` 1.14.0,
  had no install script and was an optional dependency, so this failure is
  new.

The sizes come from the published 1.30.0 install script and the NuGet package
listing. The failure was seen in CI on Linux x64: the first default install
timed out connecting to nuget.org, and an unchanged rerun passed. Other
platforms have nothing to download.

## 6. Testing

Write the failing tests first.

1. Both loaders request `dtype: "q8"` from the new package.
2. A load failure on darwin x64 gives the Intel Mac message. The same failure
   on another platform keeps the current message.
3. Existing provider, sidecar, capture and recall tests pass with the mock
   moved to the new package.
4. `tests/integration/semantic.test.ts` passes with
   `AI_CORTEX_SEMANTIC_INTEGRATION=1`.
5. Manual: on a copy of a real cache, record and recall a memory, and confirm
   the number of stored vectors grows by one and the old ones are unchanged.
6. Manual: install the `npm pack` tarball in an empty directory, run one
   semantic query, and confirm `npm audit` lists neither sharp nor protobufjs.
7. A new CI job on `ubuntu-latest` (x64) checks the install an npm user gets.
   The existing job cannot, because pnpm skips the runtime's install script.
   The job builds, runs `npm pack`, and installs the tarball with npm into
   two empty directories:
   - **Default settings.** The install succeeds, the three downloaded files
     (`libonnxruntime_providers_cuda.so`, `libonnxruntime_providers_shared.so`
     and `libonnxruntime_providers_tensorrt.so`) exist under
     `node_modules/onnxruntime-node/bin/napi-v6/linux/x64/`, one semantic
     query succeeds, and `npm audit` lists neither sharp nor protobufjs. The
     file check proves the script ran, so the job cannot pass by skipping it.
   - **With `ONNXRUNTIME_NODE_INSTALL=skip`.** The install succeeds, those
     three files are absent, and one semantic query succeeds. This proves the
     documented opt-out works and that ai-cortex does not need the files.

   The default install is tried up to three times, but only when the runtime's
   script fails on a connection error, so a network problem does not block
   unrelated pull requests. Each failed try is logged as a warning.

   The default run downloads 236 MB. Windows is not tested.

## 7. Release

Ships as v0.20.0, because it drops a platform **(my call)**. The changelog
leads with the Intel Mac change and the larger install, including the Linux
x64 download and how to skip it.

## 8. Left to the builder

- Wording of the error message and docs.
- Which overrides can be removed, checked against the lockfile and audit.
