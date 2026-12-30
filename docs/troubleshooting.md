# Troubleshooting Matrix

Derived mechanically from the 7-class error taxonomy in `src/errors.mjs` (`ERROR_CLASSES` / `classifyUpstreamError`) and runtime headers emitted by `src/proxy.mjs`.

## Upstream Error Class Matrix

| Error Class | Typical Trigger | `cooldownKind` | Failover? | Alert? | `x-switch-degraded-reason` | Likely Cause & Fix |
| --- | --- | --- | --- | --- | --- | --- |
| `QUOTA_EXHAUSTED` | HTTP `402`, `insufficient_quota`, `free_quota`, `plan_limit_reached`, or daily quota signals on `429`/`403`/`503` | `credential` | Yes | No | `402`, `daily_quota_exhausted`, `quota_exhausted` | Account or daily key quota spent. Add a backup credential in `apiKeys`, enable `alignDailyQuotaToUtcReset: true`, or move the provider lower in the chain. |
| `RATE_LIMIT` | HTTP `429` or `rate_limit` / `resource_exhausted` on `403`/`503`/body | `rate_limit` | Yes | No | `429`, `rate_limit` | Per-minute/second burst limit. Use `quota_headroom` or `round_robin`, add backup keys, or lower concurrency with `admission`. |
| `TRANSIENT_UPSTREAM` | HTTP `5xx`, network error (`status: 0`), timeout / `AbortError` | `short` (on `503` if `cooldownOn503`) else `none` | Yes | No | `500`, `502`, `503`, `timeout`, `network_error` | Provider outage or slow TTFB. Raise `timeoutMs`, add a second provider host, or configure `localFallback`. |
| `CONTEXT_LENGTH` | HTTP `400`/`413`/`422` with `context_length_exceeded` / too many tokens | `none` | Conditional (only if a larger-window target exists) | No | `context_window` | Prompt exceeds target window. Set accurate `modelCapabilities.*.contextWindow` so oversized targets are skipped pre-flight. |
| `CONTENT_FILTER` | `finish_reason: "content_filter"` or safety/moderation block | `none` | No | No | `content_filter` | Upstream safety refusal passed through intentionally. Review prompt/input; failover will not retry refusals. |
| `AUTH_CONFIG` | HTTP `401`, `403`, or `404` | `long` (1h) | Yes | Yes | `401`, `403`, `404` | Missing/invalid API key or removed model ID. Check `.env` secret, verify model ID with `GET /api/discover-models`, and remove dead targets from the lane chain. |
| `INVALID_REQUEST` | Remaining `4xx` errors | `none` | Only after a backup model, not after the first model of the lane | No | HTTP status or `invalid_request` | Malformed request payload or unsupported parameter. Inspect request JSON and dialect translation headers (`x-switch-inbound-dialect`, `x-switch-translated`). |

## Other Common `x-switch-degraded-reason` Values

| `x-switch-degraded-reason` | Meaning & Fix |
| --- | --- |
| `all_cooling_down` | Every target in the lane is cooling or bypassed (`503`). Wait for `Retry-After` or reset cooldowns via `POST /api/reset-cooldowns`. |
| `fallback_cost_limit_exceeded` | Candidate blocked by `maxChainSpend` or `maxFallbackCostMultiple`. Raise the cap or reorder cheaper targets first. |
| `continuity_unportable` | Cross-provider failover blocked under `continuityPolicy: "preserve"` for a stateful request (`409`). Switch to `best-effort` or keep one provider for stateful calls. |
| `ledger_persist_failed` | Durability latch tripped after a disk write error on the tool or idempotency ledger (`503`). Free disk / fix permissions and restart. |
| `idempotency_state_unknown` | Connection dropped after sending an `Idempotency-Key` request (`502`); proxy refuses to blind-retry. Check upstream state before replaying. |
| `zero_content_stream` | Upstream SSE ended with empty content and no `tool_calls` before commit. Proxy fails over automatically pre-commit. |
| `stream_error_pre_chunk` | Upstream SSE emitted an error event before first content chunk. Proxy fails over automatically pre-commit. |
| `missing_thought_signature` | Gemini `400` because an earlier tool call came from another model. The proxy retries once with the placeholder that Google documents. If Gemini refuses again, it skips the remaining Gemini targets for that request. |
| `length` | Non-streaming response terminated with `finish_reason: "length"`. Increase `max_tokens` or enable cascade escalation. |
| `response_invalid_json` / `response_schema_mismatch` | Output failed local `responseSchema` validation (`502`). Inspect prompt or use `cascade` to escalate. |

## Quick Checks

- **Misleading `taskHint` labels in Monitor:** If unrelated requests share one label (e.g., `generateHourlyTime`), switch `taskRules[].matchField` from `"messages"` to `"system"` so quoted history in `user` messages is ignored.
- **Validate config offline:** `node src/server.mjs --check`
- **Verify audit log chain:** `node src/server.mjs --verify-audit`
- **Replay captured events offline:** `node src/server.mjs --replay events.jsonl --report`
