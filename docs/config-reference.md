# Configuration Reference

Canonical reference for `data/config.json` (`schemaVersion: 2`), derived from `src/config.mjs` (`normalizeConfig`) and `src/validate.mjs` (`validateConfig`).

- **Source Modules:** `src/config.mjs`, `src/validate.mjs`
- **Verify Offline:** `node src/server.mjs --check`

## Top-Level Fields

### `schemaVersion`
- **Type:** number
- **Default:** `2`
- **Notes:** Normalized to `2` by `normalizeConfig()`.

### `defaultCooldownMs`
- **Type:** number (milliseconds)
- **Default:** `60000` (1 minute)
- **Bounds:** `>= 1000` (hard validation error in `validateConfig` if `< 1000`)
- **Behavior:** Base cooldown duration applied to generic rate-limit (`429`) responses when no `Retry-After` header is present. Subject to symmetric jitter (`±25%`).

### `quotaCooldownMs`
- **Type:** number (milliseconds)
- **Default:** `3600000` (1 hour)
- **Bounds:** `>= 1000`
- **Behavior:** Fallback cooldown for `QUOTA_EXHAUSTED` responses (`402`, daily quota, or explicit balance/plan limits).

### `maxQuotaCooldownMs`
- **Type:** number (milliseconds)
- **Default:** `86400000` (24 hours)
- **Bounds:** `1000` to `86400000` (`MAX_QUOTA_COOLDOWN_TTL_MS`)
- **Behavior:** Upper clamp on any quota cooldown duration, including header-derived reset hints.

### `alignDailyQuotaToUtcReset`
- **Type:** boolean
- **Default:** `false` (opt-in)
- **Behavior:** When `true` and a `QUOTA_EXHAUSTED` response has `quotaWindow === "daily"`, honors `parseResetHeaderMs()` (`Math.max` of `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens`, `120s` floor) or aligns to the next UTC midnight. At `00:00:01 UTC` with no reset header and no `Retry-After`, caps cooldown at `dailyFloorMs * 2` (`<= 30m`) instead of cooling ~24h.

### `countDailyQuotaAsStress`
- **Type:** `boolean` (default: `false`)
- Decides whether a pause caused by a used-up daily quota puts an `auto` lane under stress, so that it takes turns through all ready models. By default such a pause does not count and the lane keeps its order. After a restart a pause that is still running counts until it ends.

### `cooldownOn503`
- **Type:** boolean
- **Default:** `true`
- **Behavior:** Controls whether HTTP `503` (`TRANSIENT_UPSTREAM`) triggers a short cooldown on the failing target.

### `cooldown503Ms`
- **Type:** number (milliseconds)
- **Default:** `30000` (30 seconds)
- **Bounds:** `>= 1000`, capped at `3600000`
- **Behavior:** Base cooldown duration for HTTP `503` when `cooldownOn503` is `true`.

### `maxEvents`
- **Type:** number
- **Default:** `80`
- **Bounds:** `20` to `500` (hard validation error outside range)
- **Behavior:** Maximum number of recent Monitor events retained in memory and persisted to `data/events.json`.

### `ingressIdleTimeoutMs`
- **Type:** number (milliseconds)
- **Default:** unset
- **Bounds:** `>= 1000`
- **Behavior:** Soft budget check in `validateConfig()`: warns if `firstByteTimeoutMs * maxAttempts >= ingressIdleTimeoutMs`.

### `toolLedgerMaxEntries`
- **Type:** number
- **Default:** `2000`
- **Bounds:** `10` to `50000`
- **Behavior:** Maximum retained entries in the durable tool-call ledger.

### `toolLedgerTtlMs`
- **Type:** number (milliseconds)
- **Default:** `3600000` (1 hour)
- **Bounds:** `>= 1000`
- **Behavior:** Retention TTL for tool-call ledger records.

### `toolLedgerOrphanThresholdMs`
- **Type:** number (milliseconds)
- **Default:** `120000` (2 minutes)
- **Bounds:** `>= 1000`
- **Behavior:** Age after which an emitted tool call without an observed result is counted as orphaned (`orphaned_tool_calls`).

### `providers`
- **Type:** array of provider objects
- **Built-in defaults:** `gemini`, `groq`, `openai`, `openrouter`, `cloudflare`
- **Fields per provider:**
  - `id` (string, required, unique slug)
  - `label` (string, display name)
  - `type` (`"gemini"` | `"openai"` | `"cloudflare"`)
  - `baseUrl` (string, trailing slash stripped)
  - `apiKeyEnv` (string, environment variable name for primary secret; never commit raw keys)
  - `apiKeys` (array of `{ id, env?, key? }` for credential pools; `key` is excluded from docs/index and hashed by `deriveCredentialId()`)
  - `maxCredentialAttempts` (integer `>= 1`, caps credential retries per target)
  - `quotaLimits` (object, optional limits consumed by `capacityTracker` and `quota_headroom`)
  - `accountIdEnv` (string, Cloudflare account ID env var)
  - `color` (hex string)
  - `quirks` (`{ dropResponseFormatWithTools: boolean }`)

### `localFallback`
- **Type:** object
- **Fields:** `enabled` (boolean), `baseUrl` (string, auto-appends `/v1` via `normalizeOllamaBaseUrl`), `model` (string)
- **Validation:** Soft warning if `enabled: true` without `baseUrl` or `model`.

### `admission`
- **Type:** object (non-negative integers)
- **Fields & defaults:** `maxGlobal` (`0`), `maxStream` (`0`), `maxNonStream` (`0`), `maxPerChannel` (`0`), `maxQueueDepth` (`0`), `maxQueueWaitMs` (`1000`). A value of `0` disables the limit.

### `alerts`
- **Type:** object
- **Fields & defaults:** `enabled` (`false`), `smtpHost`, `smtpPort` (`587`), `smtpUser`, `from`, `to`, `dailyHour` (`8`, clamped `0..23`), `criticalDebounceMin` (`30`, min `1`). SMTP password lives in `SMTP_PASS`.

### `taskRules`
- **Type:** array of rule objects (first-match-wins)
- **Fields per rule:**
  - `id` (string slug)
  - `pattern` (string, required for matching; empty pattern warns)
  - `lane` (string, target lane ID or alias; unknown lane is a hard error)
  - `label` (string, becomes `taskHint` in Monitor logs and `decision.inputs.router.taskHint`)
  - `matchField` (`"system"` | `"messages"` | `"tools"` | `"any"`, default `"messages"`; use `"system"` to scan only `system`/`developer` roles and avoid false matches on quoted history in `user`/`assistant`/`tool` messages)
  - `regex` (boolean, optional; invalid regex is a hard error)
  - `enabled` (boolean, default `true`)

### `modelCapabilities`
- **Type:** map of model ID → `{ supportsTools?: boolean, supportsJson?: boolean, contextWindow?: number }`
- **Behavior:** Global capability metadata merged with lane-level `modelCapabilities` overrides. Used for context-floor computation, capability filtering, and config-time guardrail warnings.

### `policy`
- **Type:** object (optional)
- **Behavior:** Declarative routing policy evaluated live and offline in `--replay --policy`. Validated by `validatePolicyConfig()`. See `docs/policy-dsl.md`.

### `features`
- **Type:** object (optional)
- **Notable flags:** `imagesPassthrough` (boolean, opt-in; when not `true`, `/v1/images/*` returns `501`).

### `statusMonitor` & `catalogProvenance`
- **Type:** objects (optional)
- **Behavior:** `statusMonitor` enables periodic upstream status endpoint polling (`enabled`, `endpoints`, `intervalMs`). `catalogProvenance` stores catalog SHA-256 metadata checked by `--check`.

## Lane Fields (`lanes[]`)

At least one lane is required. Exactly one lane may set `isDefault: true`.

| Field | Default | Bounds / Notes |
| --- | --- | --- |
| `id` | required | Unique lowercase slug; must not collide with any alias |
| `label` | `id` | Display name in UI and Monitor logs |
| `bus` | `""` | Optional grouping prefix shown as `<bus> / <label>` |
| `color` | auto | Assigned from non-status distinct palette if omitted |
| `isDefault` | `false` | Exactly one lane allowed (hard error if `> 1`) |
| `aliases` | `[]` | Unique across all lanes; matched on `body.model` and `x-switch-lane` |
| `models` | `[]` | Ordered candidate chain (`provider:model` or bare Gemini model) |
| `strategy` | `"auto"` | `auto`, `priority`, `round_robin`, `cheapest_healthy`, `fastest_healthy`, `quota_headroom`, `cascade` |
| `weakModels` | none | Models of this lane that are used only when none of its other models can answer. They get no turn in `round_robin`, or in `auto` under stress. After them comes the local fallback, if `onExhausted` is `fallback_local`. Does not apply to `cascade`. |
| `onExhausted` | `"fallback_local"` | `fallback_local` or `return_503` |
| `capabilityPolicy` | `"best-effort"` | `best-effort` or `strict` |
| `modelCapabilities` | `{}` | Per-lane capability overrides merged over global `modelCapabilities` |
| `contextFloor` | computed | Optional explicit positive integer overriding `Math.min` window |
| `modelPricing` | `{}` | Per-model `{ inputPer1M, outputPer1M, cacheReadPer1M?, cacheWritePer1M? }` |
| `maxAttempts` | unset | Integer `>= 1` capping upstream attempts per request |
| `maxChainSpend` | unset | Non-negative USD cap across attempts in one request chain |
| `maxFallbackCostMultiple` | unset | Positive multiplier vs. primary candidate estimated cost |
| `cascade` | unset | Cascade config object (`enabled: true`, `maxEscalations`, etc.) |
| `hedgeAfterMs` | unset | Positive integer ms to fire hedged secondary on non-streaming stateless requests |
| `sessionAffinity` | `false` | Enables sticky routing on `x-switch-session-id` / `prompt_cache_key` |
| `continuityPolicy` | `"best-effort"` | `preserve`, `best-effort`, or `stateless-only` |
| `toolPolicy` | `[]` | Array of `{ name, argsSchema?, replay?: "cached"|"off" }` |
| `responseSchema` | unset | JSON Schema object validated locally before returning non-streaming JSON |
| `timeoutMs` | `120000` | Must be `>= 1000` |
| `judgeModel` | `""` | Optional model used by async quality judge when enabled |
| `features` | object | `stripThoughtTags` (`true`), `spokenCleanup` (`false`), `stripCloudflareResponseFormat` (`false`), `normalizeResponseModel` (`false`), `pinToolCallModel` (`false`), `enableAsyncJudge` (`false`) |
| `taskOverrides` | `{}` | Map of `taskHint` → preferred model under `priority` routing |
| `testPresets` | `[]` | Saved Patch Panel diagnostic payloads |

## Config Safety Rule

Never commit `data/config.json`, `.env`, or raw API keys into documentation or the docs index. Keep secrets in environment variables referenced by `apiKeyEnv` / `apiKeys[].env`.
