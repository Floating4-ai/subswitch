# Changelog

All notable changes to **SUB/SWITCH** are documented here.

## [4.3.0] — 2026-12-31

### Before you update
- **The dashboard now always needs a login.** With `ADMIN_PASSWORD` in `.env`, log in with the name `admin` and that password. Without it, the dashboard asks for a setup code that is in the log of subswitch. Apps on `/v1` are not affected.
- Browsers always use the login page. The password in `ADMIN_PASSWORD` as Basic auth is for scripts and monitoring only.
- Scripts and Prometheus that read `/api/` or `/metrics` without a password need `ADMIN_PASSWORD` now.

### Added
- **Users and three roles.** Viewer sees lanes, errors and costs and asks the Assistant. Operator also clears cooldowns, pauses and tests models. Admin can do everything. An admin manages users from the menu with their name.
- Wrong passwords are slowed down. A login ends after 7 days without use.
- `node src/server.mjs --reset-password "Name"` helps when nobody can log in.
- The audit log shows who made a change.
- Closing Full Config with unsaved changes asks first.
- The Assistant tells errors per request: how many requests had errors, which still got an answer and which did not.
- `--replay` with `--report` names the line of the first malformed record. Thanks to @sogav21 (#18).

### Fixed
- An older window can no longer overwrite newer settings. The save is refused with `409 config_changed`.
- Another website can no longer send changes to subswitch through your browser.
- A malformed address gets a `400` and no longer a server error.

## [4.2.3] — 2026-12-29

### Fixed
- **Saving from the dashboard removed settings.** Every save dropped `policy`, `features`, `modelCapabilities`, `statusMonitor` and `catalogProvenance`, and reset `alignDailyQuotaToUtcReset` and the tool ledger limits. A policy that blocked a provider stopped working without a warning. If you use any of these settings, check `data/config.json` after the update and add them again if they are missing.
- `POST /api/config` also ignored these settings when they were sent. They are now saved, and `null` removes one.
- The dashboard is always dark. On devices set to light mode, some buttons and labels could not be read.
- Connect and System fit on a phone screen.
- Gemini no longer drops out of a conversation in which another model made a tool call. The proxy retries once with the placeholder that Google documents for a missing `thought_signature`.
- When a backup model refuses a request with `400`, the proxy tries the next model. Before, the request ended there. The first model of a lane still fails fast.
- With an admin password, `GET /health?format=json` without a login shows only the status, name and version. Before, it showed lanes, models and recent errors. Health checks keep working. Monitoring that reads more needs the login.
- In error lists of the Assistant, Gemini models no longer count as provider "unknown".

### Added
- **Weaker models.** In Full Config, mark the models of a lane that should answer only when the others cannot. They get no turn when an `auto` lane takes turns. The local Ollama fallback still comes after them.
- **Readable provider names.** A provider that you add is called by its label, for example `ollama-qwen:` and not `custom-6:`. You can also change the short name of one that you added before. Lanes, patch rules and policies follow.

### Changed
- Forgejo runs the tests on every push, and pre-releases stay in Forgejo.

## [4.2.2] — 2026-12-29

### Fixed
- The Assistant chat showed `[object Object]` above some answers. It now shows cooldowns and the latest error.
- **Clear chat** also empties the question box.
- A request to change a lane that does not exist gets the list of your lanes, not general advice.
- When the model of the Assistant does not answer, one fitting FAQ entry is shown when there is one, not a list of search results.
- The **Suggest config patch** button in the chat opens Suggest Config with your last question. Before, it sent the words on the button as a question.
- Live answers under System no longer say "Citations unverified".

## [4.2.1] — 2026-12-29

### Fixed
- The Docker image did not contain `docs/`, `examples/` or `README.md`, so the Assistant had no documentation to answer from there, and the document viewer and example presets did not work. Installations from the repository were not affected.

## [4.2.0] — 2026-12-29

### Changed
- **Suggest Config is a beta:** suggestions are shown but not saved. The Apply button appears only with `ASSISTANT_APPLY=on` in `.env`.
- **Assistant answers:** clear FAQ matches are shown word for word without a model. Answers written by a model get a second check, with a 20 second limit, that they fit the question and the source. Rejected answers are not shown.
- Questions about your own lanes, models, errors and cooldowns are answered from live data, with follow-ups.

### Fixed
- Dashboard costs now use the token counts that the provider returns, for all three APIs. Without counts they stay estimates.
- Monitor records an event for policy blocks, missing capabilities and answers cut at the token limit.
- A model with an unknown provider prefix was sent to Gemini. It is now refused.
- In enforce mode a blocked provider could still receive the prompt. It is now checked before the call.
- Suggest Config could delete lanes and existing rules, and change settings that nobody asked for.
- `admission` in `config.json`, file paths in `.env`, `regex` in task rules and "errors today" were ignored.
- The docs index silently dropped short FAQ entries.

### Added
- **Explain** button for error lines in Monitor, with fixed rules and no AI (`GET /api/explain`, admin only).
- `countDailyQuotaAsStress` (Full Config, Defaults). **Behavior change for `auto` lanes:** a used-up daily quota no longer switches the lane to round robin unless this is on.
- `/api/assistant/ask` returns `provider`, `model`, `usage` and `requestId`.
- Color-coded lane names in Recent Activity, and a report-a-bug link.
- Tests run on every push and before the Docker image is published.
- `docs/faq.md` with about 230 entries, and tests for all of the above.

## [4.1.1] — 2026-12-28

### Added
- **Zero-dep XSS-safe Markdown & doc citation viewer (`src/ui_v3.mjs`, `src/proxy.mjs`):** Added `renderSafeMarkdown()` (escapes HTML first, then renders fenced code blocks, inline code, **bold**, bullet lists, and clickable citation chips) plus an allowlisted read-only `GET /api/assistant/doc?path=...` drawer (`#v3-doc-viewer`) restricted to `README.md`, `docs/*.md`, and `docs/kb/*.md`.
- **Aggregate error summary & compact rows (`src/assistant_state.mjs`, `src/proxy.mjs`, `src/ui_v3.mjs`):** Added `getErrorSummary()` and `formatCompactErrorRow()` so count/aggregate queries (e.g., `"total number of errors in last 24 hours"`, `"how many 503s"`, `"errors by lane"`) return structured totals and breakdowns on the 0-token fast path with raw rows collapsed behind expandable `<details>`.
- **Turn-based thread view, hybrid provenance & follow-ups (`src/ui_v3.mjs`, `src/proxy.mjs`):** Rendered distinct prompt/reply turns in `#v3-assistant-popout` with per-turn provenance tags (`Live state · 0 tokens`, `Grounded docs`, `Hybrid (live + docs)`), live-state strips on troubleshooting doc queries, expandable `unverifiedReason` notes, `Search docs` cards with one-click `Ask about this`, and contextual follow-up chips.
- **Query expansion & canonical citation matching (`src/docs_search.mjs`, `src/citation_check.mjs`, `src/assistant.mjs`):** Added `expandQueryForSearch()`, `canonicalizeChunkId()`, unambiguous `#part-N` fallback resolution within the retrieved set, and explicit `unverifiedReason` reporting.

### Fixed
- **Assistant popout empty gap (`src/ui_v3.mjs`):** Replaced `flex:1;` on `#v3-popout-output` with `flex:0 1 auto;max-height:62vh;` so provenance badges, follow-up chips, and the Discord link sit snugly below content.

## [4.1.0] — 2026-12-28

### Added
- **Read-only live-state tool registry (`src/assistant_state.mjs`):** Added 5 bounded, redacted, zero-DB readers behind `checkAdminAuth`: `get_recent_errors` (hard-capped `1..50`), `get_cooldowns`, `get_config_summary` (never emits raw secrets), `get_admission_stats`, and `search_docs`.
- **Deterministic zero-token fast path (`POST /api/assistant/ask`, `POST /api/assistant/state`):** Queries like `"last 10 errors"`, `"last 503 on live-dj"`, `"which targets are cooling there?"`, `"how many routes do I have configured?"`, and `"admission stats"` return structured redacted rows + `live_state` receipts with **0 LLM tokens**—even if the `assistant` lane is cooling, over `maxChainSpend`, or unconfigured.
- **Bounded thread context, entity slots & hybrid provenance (`src/ui_v3.mjs`):** Added a 16-turn per-tab ring buffer (`sessionStorage`) with **Clear chat**, entity slot tracking (`lastLane`, `lastStatusCode`, `lastProvider`, `lastChunkIds`), distinct doc-citation vs. `live_state` receipt chips, step progress states, and contextual follow-up chips inside the Assistant popout.
- **Tests (`tests/v41_assistant_state.test.mjs`):** Covers `1..50` cap, secret scrubbing, live-state redaction, fast-path routing, and follow-up slot binding.

## [4.0.2] — 2026-12-28

### Added
- **Top utility bar Assistant pill & dismissal (`src/ui_v3.mjs`):** Amber/muted `Assistant: not configured` pill between the health summary and `Press ? for shortcuts`, clicking jumps straight to **System → Assistant** and `×` dismisses locally via `localStorage` (`subswitch_dismiss_assistant_pill`).
- **First-use / new-install banner (`src/ui_v3.mjs`):** Non-blocking welcome notice when zero providers and zero models are configured (dismissible via `localStorage` `subswitch_dismiss_first_use`).
- **Novice terminology, dynamic snippet & Ollama-first Get Started card (`src/ui_v3.mjs`):** Plain-language captions for Provider / Lane / Bus / Channel / Chain; dynamic first-active-model snippet (fallback `"<provider>:<model>"`); 2-step local Ollama setup guide; and local-only **Verify Setup** checklist (`docs/index.json`, `validateConfig()`, `>=1` model).
- **Safe Auto-Configure & Starter Presets (`src/ui_v3.mjs`):** Preview-then-confirm **Auto-configure Assistant** and presets (`Local-only (Ollama)`, `Single cheap cloud lane`, `Docs search only`) saving strictly through `POST /api/config` (`validateConfig()`-gated), never silently overwriting an existing `assistant` lane.
- **Central Discord Help Links:** Added `https://discord.gg/WhPy2grm7` in `? About` (`src/proxy.mjs`), the zero-provider Get Started card, and the Assistant panel help/error row.
- **Health metadata & contract tests (`src/proxy.mjs`, `tests/v402_onboarding.test.mjs`):** Added `validationOk`, `configuredProviders`, `configuredModels`, and `firstActiveModel` to `/api/health` `assistant`; added `tests/v402_onboarding.test.mjs` including a `new Function()` compile check on `V3_SCRIPT`.

## [4.0.1] — 2026-12-28

### Added
- **Passive opt-in Assistant notice (`src/ui_v3.mjs`, `src/proxy.mjs`):** Added a collapsible `#v3-sys-assistant-setup` card at the bottom of the **System** tab showing `Assistant: disabled (opt-in)`, a one-line explanation, a copyable `assistant` lane JSON snippet (with `maxChainSpend` and `admission`), and an offline search note shown only when `docs/index.json` exists (`GET /api/assistant/search`). Auto-hides/collapses once an `assistant` lane is configured.
- **Health payload assistant status (`src/proxy.mjs`):** Added `assistant: { configured, docsIndexAvailable }` to `/api/health` (local cached `statSync`, zero outbound calls, zero polling).

## [4.0.0] — 2026-12-28

### Added
- **Documentation-grounded configuration assistant (`src/docs_search.mjs`, `src/citation_check.mjs`, `src/assistant.mjs`):** Zero-dependency, offline-replayable lexical documentation search, citation verification, and scoped config patch suggestion reusing `executeLaneRequest()` and `validateConfig()` with no database, vector store, or new credentials.
- **Build-time deterministic docs index (`scripts/build-docs-index.mjs`):** Generates `docs/index.json` with LF-normalized `sha256` digests, omits `builtAt`, excludes `data/`, `.env`, and `.git/`, and rejects real secret prefixes.
- **Canonical documentation suite:** Added `docs/config-reference.md`, `docs/routing-guide.md`, `docs/troubleshooting.md`, `docs/policy-dsl.md`, and `docs/glossary.md`.
- **Admin-authenticated API routes & opt-in UI (`src/proxy.mjs`, `src/ui_v3.mjs`):** Added `GET /api/assistant/search?q=…`, `POST /api/assistant/ask`, and `POST /api/assistant/suggest-config` behind `checkAdminAuth`. Ask and Suggest Config require an opt-in `assistant` lane (returning `404 assistant_not_configured` when absent) and degrade to `search_only` when upstream fails. Added the hidden-by-default **System → Assistant** panel (`#v3-sys-assistant-panel`) with Ask, Suggest Config, citation badges, diff preview, and guarded **Apply**.
- **Tests & evaluation gates:** Added `tests/docs_index.test.mjs`, `tests/citation_check.test.mjs`, and `tests/assistant_eval.test.mjs`; updated `tests/v38_pr3_proxy_integration.test.mjs` version check to `/^(3\.(8|9)|4\.0)\.\d+$/`. Verified **`238/238`** passing on CT 410 (`31259.3823ms`).

### Fixed
- **Task-rule `matchField: "system"` (`src/config.mjs`, `src/router.mjs`, `src/proxy.mjs`):** Added generic `matchField: "system"` support so task rules match only system prompts rather than prior conversation history in `user` messages (preventing false positives such as `generateHourlyTime` matching historical transcript notes).

## [3.9.0] — 2026-12-27

### Added
- **Offline evidence report (`src/replay.mjs`, `src/server.mjs`):** Added `generateEvidenceReport()` and `--replay <events.jsonl> --report [--out <path>] [--policy <policy.json>] [--json]` producing a byte-for-byte deterministic Markdown or JSON scorecard (Run Metadata, Determinism & Replay Gate, Cost Evidence, Outcome Evidence for structural CPR / CLO median & p95 / cascade / hedge, Integrity & Capacity, plus **How to Reproduce** and **Scope & Non-Claims**). Exit codes: `0` pass, `1` mismatch or `enforce` policy violation, `2` malformed/unreadable JSONL, invalid policy, or missing `--out` path. Credential IDs are scrubbed via `safeCredentialId()`.
- **Sample fixture & docs:** Added `tests/fixtures/evidence_report_sample.jsonl` and `docs/evidence-report.md`; expanded `docs/comparison.md` to v3.9.0 with links to `determinism.md`, `continuity-heuristic.md`, and `evidence-report.md`.
- **Tests:** Added `tests/v39_evidence_report.test.mjs` and relaxed `tests/v38_pr3_proxy_integration.test.mjs` version check to `/^3\.(8|9)\.\d+$/`. Verified **`228/228`** passing on CT 410.

## [3.8.2] — 2026-12-27

### Fixed
- **Cascade activation & policy scanning (`src/proxy.mjs`, `src/cascade.mjs`):** Preserved `enabled: true` inside `normalizeCascadeConfig()` and treated lanes with `strategy === 'cascade' || lane.cascade?.enabled === true` as cascade lanes. Cascade escalation now scans forward for the first policy-allowed candidate.

### Added
- **Interaction-matrix test suite (`tests/v382_interaction_matrix.test.mjs`):** Covers (1) `cascade` × strategies (`cheapest_healthy`, `quota_headroom`, `fastest_healthy`, `auto`), (2) 3-way `cascade` × `policy` × `hedge`, and (3) cross-lane shared `capacityTracker` counters (`health.capacity.items[].day.requests`). Verified `226/226` passing on CT 410.

## [3.8.1] — 2026-12-27

### Fixed
- **Reset header priority (`parseResetHeaderMs`):** Takes `Math.max` of `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` instead of short-circuiting on requests with `||`.
- **Edge A (UTC midnight fallback):** At `00:00:01 UTC` with no `Retry-After` and no `x-ratelimit-reset-*` header, caps daily-quota cooldown to `<= 30m` (`Math.min(rawUtcResetMs, dailyFloorMs * 2)` when `rawUtcResetMs > 20h`).
- **Edge B (cascade policy pre-flight):** Runs `evaluatePolicy()` before cascade escalation (`nextAllowedByPolicy`).
- **Edge C (`x-switch-handoff-note`):** Emits single-line `<= 200` char response header (CORS-exposed).
- **Edge D (`decision.inputs` size cap):** Caps `candidates` and `cooldowns` at 50 entries each, with a 16 KB byte cap trimming both to 10 with `truncated: true`.
- **CORS & hedge safety:** Added `x-switch-policy-warning`, `x-switch-policy-violation`, and `x-switch-handoff-note` to `EXPOSE_SWITCH_HEADERS` (including on early `403` `policy_violation` responses). Guarded `recordHedgeLoss()` on hedge both-fail paths and pre-flighted `evaluatePolicy()` on `hedgeCandidate`.
- **Empty pre-commit SSE on cascade lanes:** Records `empty_output` metric/evidence and skips cooldown on `empty_stream`.

### Added
- `tests/v381_regressions.test.mjs` and `docs/v381-regression-audit.md` (`222/222` passing on CT 410).

## [3.8.0] — 2026-12-26

### Added
- **Routing policy engine (`src/policy.mjs`):** 8 declarative predicates with `warn`/`enforce` modes, `computePolicyHash`, and `validatePolicyConfig`.
- **Canary probes (`src/canary.mjs`):** `--canary [target]`, `canaryStatus` in `/api/health`, and `subswitch_canary_pass` in `/metrics`.
- **Offline replay policy gate (`src/replay.mjs`, `src/server.mjs`):** `--replay --policy --json` with deterministic exit codes (`0` pass, `1` mismatch/policy failure, `2` invalid input).
- **Opt-in `/v1/images/*` passthrough:** Disabled by default (`501`).
