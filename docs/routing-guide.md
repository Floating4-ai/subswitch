# Routing Decision Guide

How SUB/SWITCH selects a lane and orders upstream targets, grounded in `src/router.mjs` and `src/proxy.mjs`.

## Five-Step Lane Precedence

Explicit signals always win over implicit ones. `resolveRoute()` evaluates in strict order:

1. **URL path** — `/v1/lanes/<id>/chat/completions` (also `/messages`, `/responses`). `matchedBy: "path"`.
2. **HTTP header** — `x-switch-lane: <id or alias>`. `matchedBy: "header"`.
3. **Body model** — `body.model` only when it matches a configured lane `id` or `alias`. `matchedBy: "body_model"`.
4. **Task rules** — `taskRules[]` evaluated first-match-wins in array order. `matchedBy: "task_rule"`.
5. **Default lane** — the single lane with `isDefault: true`. `matchedBy: "default"`.

For prompt-based classification rules in `taskRules`, prefer `"matchField": "system"` so quoted history in `user`, `assistant`, or `tool` messages cannot hijack routing or `taskHint` labels.

## Seven Ordering Strategies

| Strategy | Behavior | Best For |
| --- | --- | --- |
| `auto` | Priority when healthy; switches to `round_robin` when `>= 2` targets are cooling or any cooldown exceeds 5 minutes; pauses for a used-up daily quota do not count unless `countDailyQuotaAsStress` is `true`; restores Priority when all return Ready. | General-purpose default lanes |
| `priority` | Strict ordered list (`models[0]` → `models[1]` → …). Honors `pinnedModel` and `taskOverrides[taskHint]`. | Predictable primary/backup stacks and assistant lanes |
| `round_robin` | Rotates evenly across healthy ready candidates using a per-lane cursor. | Spreading load across equal-tier keys/models |
| `cheapest_healthy` | Sorts ready candidates by estimated cost from `modelPricing` (`1000` in / `256` out tokens), respecting `maxFallbackCostMultiple`. | High-volume workloads with explicit pricing |
| `fastest_healthy` | Sorts by `p50 × (1 + errorRate)` once all active targets reach `N = 10` samples; falls back to `auto` during cold start. | Latency-sensitive interactive traffic |
| `quota_headroom` | Sorts by remaining quota headroom computed by `capacityTracker` from `provider.quotaLimits`. | Free/tiered keys where daily/minute exhaustion matters |
| `cascade` | Starts on the first tier and escalates forward when deterministic quality/schema/tool checks reject a response (up to `maxEscalations`). Also enabled when `cascade.enabled: true`. | Cheap-first routing with deterministic escalation |

## Example: Cheap Primary with Anthropic Fallback

Route simple requests to a cheap model first and fall back to Anthropic only when the primary fails, cools down, or is rejected by cascade checks. `anthropic` is not a built-in provider: add it under Full Config first, with its `baseUrl` and key.

```json
{
  "lanes": [
    {
      "id": "simple-with-anthropic-fallback",
      "label": "Simple + Anthropic Fallback",
      "isDefault": true,
      "aliases": ["cheap-fast"],
      "models": ["groq:openai/gpt-oss-120b", "anthropic:claude-sonnet-4-20250514"],
      "strategy": "priority",
      "onExhausted": "return_503",
      "maxChainSpend": 0.05,
      "maxAttempts": 2,
      "timeoutMs": 30000
    }
  ]
}
```

Verify any candidate config offline with:

```bash
node src/server.mjs --check
```

## Hedged Deadlines & Policy Pre-Flight

- Setting `hedgeAfterMs` fires a speculative secondary request on non-streaming, stateless requests without `Idempotency-Key`.
- Both `cascade` escalations and `hedge` candidates run pre-flight `evaluatePolicy()` checks so policy-denied providers are skipped before incurring upstream spend.
