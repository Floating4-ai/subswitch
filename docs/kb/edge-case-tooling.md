# Edge-Case Tooling Patterns & Trade-Offs

Engineering notes covering recurring edge cases in zero-dependency config proxies, offline evaluation, and inline dashboard UIs.

## Structural JSON Merge/Patch vs. Line Diffs

`src/assistant.mjs` applies scoped top-level JSON patches (`applyScopedConfigPatch()`) onto a deep clone of `config.json` before passing the result to `validateConfig()`:

- **Array ordering matters:** In `lanes[].models`, order defines failover priority. A structural key merge replaces an array atomically rather than interleaving elements, while `renderJsonDiff()` produces a readable line diff for operator confirmation.
- **Envelope unwrapping:** `GET /api/config` returns `{ config: { ... } }` (not the bare config object). Any client helper performing clone-modify-validate must unwrap `rawCur.config` before cloning so it never nests `{ config: { config: ... } }`.
- **Canonical grouping field:** Lanes group under `bus` (for example, `"bus": "AI Assistant"`), not `group`.

## `node:crypto` SHA-256 Manifests & Audit Chains

- Both `scripts/build-docs-index.mjs` and the audit ledger (`--verify-audit`) rely on Node's built-in `node:crypto` SHA-256 hashing over LF-normalized text.
- Credential identifiers are scrubbed through `safeCredentialId()` (`k_<8-hex>`) before appearing in events, evidence reports, or logs.

## Deterministic Replay & Fixture Runners

Test edge states offline without hitting live upstream providers:

- **`404 assistant_not_configured`:** Returned by `POST /api/assistant/ask` and `POST /api/assistant/suggest-config` whenever no lane with `id: "assistant"` exists.
- **`search_only` degradation:** When an `assistant` lane exists but the upstream returns an error or empty body, `shapeAskResponse()` returns `status: "search_only"` with matching doc chunks and disables **Apply**.
- **Budget caps (`maxChainSpend`):** Verified offline by fixture requests so runaway chains fail closed instead of silently spending past the configured rail.

## Secret Scanning Caveats & Fixture Allowlists

Prefix + regex secret scanning (`scanForSecrets()` in `scripts/build-docs-index.mjs`) catches common API key shapes while allowing clearly synthetic fixtures matching `ALLOWLIST_PATTERNS` (`example`, `placeholder`, `your_key`, `dummy`, `redacted`, `synthetic`). Treat allowlists narrowly: never place real or rotated credentials in `examples/`, `docs/`, or `tests/fixtures/`.

## Local Runtime Context-Window & JSON-Schema Caveats

Local inference servers such as **Ollama** and **llama.cpp** differ from hosted frontier APIs in two common ways:

- **Context limits:** Smaller quantized models often default to `2048`–`4096` token windows. Set accurate `modelCapabilities` context limits so SUB/SWITCH routes oversized prompts cleanly.
- **JSON-schema adherence:** Smaller local instruct models may wrap JSON patches in Markdown fences or emit extra prose. `applyScopedConfigPatch()` strips leading/trailing code fences before `JSON.parse()` and rejects malformed or disallowed keys via `validateConfig()`.

## Doc-Drift Checks & Inline UI Script Syntax Guards

Because `src/ui_v3.mjs` embeds browser JavaScript inside a JS template literal (`V3_SCRIPT`):

- A single unescaped `'\n'` inside `V3_SCRIPT` renders as a literal newline in HTML and triggers a fatal browser `SyntaxError`, disabling every button handler (`v3SwitchTab`, etc.).
- Always escape newlines inside `V3_SCRIPT` as `'\\n'` (or use `JSON.stringify(..., null, 2)`), and enforce a `new Function(js)` compile test in `tests/v402_onboarding.test.mjs` after stripping the outer `<script>` / `</script>` tags.
