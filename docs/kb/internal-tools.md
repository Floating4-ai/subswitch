# SUB/SWITCH v4.0–v4.1.1 Internal Tools & CI Modules

Reference for the deterministic, zero-dependency modules that power the v4.0–v4.1.1 documentation-grounded assistant, live-state copilot, and CI gates.

## Build-Time Documentation Indexer (`scripts/build-docs-index.mjs`)

`scripts/build-docs-index.mjs` scans `README.md`, `docs/**/*.md` (including `docs/kb/`), and `examples/**/*.json` to produce `docs/index.json`:

- **Deterministic output:** Omits `builtAt` timestamps, sorts sources and chunks lexicographically by `chunkId`, and normalizes line endings to LF before computing `sha256` digests so rebuilds are byte-identical.
- **Exclusion assertions:** Hard-blocks `data/`, `.env`, and `.git/` paths via `assertNotExcluded()`. Any match throws immediately and fails CI.
- **Secret scanning:** Runs `scanForSecrets()` across every indexed file and rejects un-allowlisted provider key prefixes (`sk-`, `gsk_`, `sk-ant-`, `sk-or-`, `AIza`, `cf-`, `hf_`, `glpat-`).
- **Chunking rules:** Splits Markdown by headings (`#`–`####`) and fenced code blocks, enforces `MIN_CHUNK_CHARS` (`80`) and `MAX_CHUNK_CHARS` (`2000`), and assigns stable `path#anchor` IDs.

Run the indexer from the repository root:

```bash
node scripts/build-docs-index.mjs
```

## Lexical Retriever (`src/docs_search.mjs`)

Pure, offline BM25 lexical search over `docs/index.json` with zero embeddings, zero vector stores, and zero external dependencies:

- `tokenize(text)` lowercases and splits identifiers while preserving config keys and hyphenated headers (such as `x-switch-lane`).
- `expandQueryForSearch(query)` applies zero-dep synonym/intent expansion before scoring (for example, error-meaning, routing, 503/502/504, and 429/quota queries).
- `searchDocs(index, query, { limit = 6, preferPaths = [], kinds = [] })` applies field weights and deterministic tie-breaking `(score desc, chunkId asc)`.
- Config-suggestion calls bias retrieval toward `docs/config-reference.md` and `examples/`.

## Citation Verification (`src/citation_check.mjs`)

Pure post-generation verification guard over assistant responses:

- Checks every bracketed `[chunkId]` against the **retrieved set** (not the whole corpus) and verifies `sha256` provenance.
- Canonicalizes IDs (`canonicalizeChunkId()`), tolerates optional backticks inside `[...]`, and resolves omitted `#part-N` suffixes deterministically within the retrieved set.
- Performs normalized quote matching and exact identifier / `x-switch-*` header verification.
- Returns `INSUFFICIENT_CONTEXT` handling cleanly and populates `unverifiedReason` (`no_citations_present`, `insufficient_context`, `<reason> (<chunkId>)`, or `header_mismatch (<header>)`).

## Read-Only Live-State Registry (`src/assistant_state.mjs`)

Bounded, redacted, zero-DB readers behind `checkAdminAuth` powering the 0-token fast path (`POST /api/assistant/state` and fast-path routing in `POST /api/assistant/ask`):

- `getRecentErrors({ limit = 10, statusCode?, lane?, provider?, since? })` — hard-capped `1..50`, scrubbed of headers/tokens/bodies.
- `getErrorSummary({ events, statusCode?, lane?, provider?, since?, windowHours? })` — returns `{ total, windowLabel, byStatus, byLane, byProvider, rows, receipt }`.
- `formatCompactErrorRow(row)` — formats single-line summaries (`503 · lane · model · cooldown`).
- `getCooldowns({ lane?, provider? })` — active cooldowns and remaining durations.
- `getConfigSummary({ config, section? })` — route/provider counts, buses, and model IDs (never raw secrets).
- `getAdmissionStats({ admissionStats })` — live in-flight, queue depth, and shed counts.
- `classifyOperatorQuery(query, slots, knownLaneIds)` — deterministic fast-path classifier with follow-up slot binding.

## Allowlisted Doc Viewer & Safe Markdown (`src/proxy.mjs`, `src/ui_v3.mjs`)

- **`GET /api/assistant/doc?path=<relpath>`:** Read-only admin-authenticated endpoint allowlisted strictly to `README.md`, `docs/*.md`, and `docs/kb/*.md` (rejects `..` and backslashes).
- **`renderSafeMarkdown(rawText)`:** Zero-dep XSS-safe renderer exported from `src/ui_v3.mjs` and injected into `V3_SCRIPT`. Escapes HTML first, then renders fenced code blocks, inline code, **bold**, bullet lists, and clickable `.v3-cite-chip` buttons opening `#v3-doc-viewer`.

## Dry-Run Validation & Atomic Config Gate

All UI and assistant config mutations share two admin-authenticated (`checkAdminAuth`) endpoints in `src/proxy.mjs`:

- **`POST /api/config/validate`:** Read-only dry-run endpoint. Accepts `{ config }` or a raw config object, runs `validateConfig(candidate, { env: secrets })`, and returns `{ ok, validation, diff }` computed via `renderJsonDiff()` with zero disk writes.
- **`POST /api/config`:** Atomic save gate running `validateConfig()` before persisting `data/config.json`. Rejects invalid candidates without mutating the active runtime config.

## CI & Contract Test Suites

- **`tests/docs_index.test.mjs`:** Verifies deterministic rebuilds (byte-identical `docs/index.json`), `data/` / `.env` / `.git/` exclusions, and secret-prefix rejection.
- **`tests/citation_check.test.mjs`:** Tests citation membership, quote normalization, and `INSUFFICIENT_CONTEXT` refusal paths.
- **`tests/assistant_eval.test.mjs`:** Offline evaluation fixture enforcing CI gates for retrieval recall (`>= 80%`), citation validity (`= 100%`), refusal accuracy (`>= 90%`), suggestion validity (`= 100%`), synonym expansion, `#part-N` canonicalization, and `unverifiedReason`.
- **`tests/v41_assistant_state.test.mjs`:** Covers `1..50` error cap, secret scrubbing, `getErrorSummary`, `formatCompactErrorRow`, live-state redaction, and fast-path slot binding.
- **`tests/v402_onboarding.test.mjs`:** Contract tests covering the `V3_SCRIPT` `new Function()` compile check, `renderSafeMarkdown` XSS safety, `#v3-doc-viewer`, compact popout layout, amber top-bar pill, first-use banner, dynamic snippet, Ollama Get Started card, Discord links, `POST /api/config/validate`, and `rawCur.config` unwrapping.
