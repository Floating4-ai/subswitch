# Policy DSL Reference

Declarative, zero-dependency routing policy evaluated by `src/policy.mjs` (`evaluatePolicy`). Runs live in `src/proxy.mjs` across all three dialects (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`) and offline via `node src/server.mjs --replay <events.jsonl> --policy <policy.json>`.

## Schema

```json
{
  "version": "1",
  "mode": "warn",
  "rules": {
    "maxCostPerRequestUsd": 0.05,
    "maxFallbackCostMultiple": 3,
    "requireDiversity": true,
    "allowedProviders": ["groq", "gemini", "openrouter"],
    "deniedProviders": ["example-denied"],
    "allowedRegions": ["us", "eu"],
    "requireDeterministicCascadeOnly": true,
    "maxAbandonedCostRatio": 0.25
  }
}
```

- `version` (string, default `"1"`)
- `mode` (`"warn"` | `"enforce"`, default `"warn"`). In `warn` mode, failed rules emit warnings without blocking. In `enforce` mode, failed rules return HTTP `403` (`policy_violation`) live and exit code `1` in `--replay --policy`.
- `computePolicyHash(policy)` returns a deterministic 16-character SHA-256 prefix over the canonical sorted JSON representation, recorded in `decision.inputs.policy.policyHash` and `docs/evidence-report.md`.

## Eight Predicates

| Predicate | Type / Bounds | Fails When |
| --- | --- | --- |
| `maxCostPerRequestUsd` | number `>= 0` | Request/chain cost exceeds ceiling |
| `maxFallbackCostMultiple` | number `>= 0` | `requestCostUsd / baselineCostUsd` exceeds multiplier |
| `requireDiversity` | boolean | Chain diversity audit reports shared host, credential, or vendor failure domain |
| `allowedProviders` | string array | Selected provider is not in the allowlist |
| `deniedProviders` | string array | Selected provider is in the denylist |
| `allowedRegions` | string array | Selected region metadata is present and not in allowlist |
| `requireDeterministicCascadeOnly` | boolean | Cascade config enables `selfConsistency`, `judgeEnabled`, `judgeModel`, or `oracleUrl` |
| `maxAbandonedCostRatio` | number `0..1` | `abandonedAttemptCostUsd / attemptCostUsdTotal` exceeds ratio |

When a predicate's required input metadata is unavailable (e.g., no baseline cost or no region metadata), the rule is skipped as `pass` with an explicit reason string.

## Response Headers & Pre-Flight Behavior

- `x-switch-policy-warning`: comma-separated rule IDs that triggered in `warn` mode (CORS-exposed via `EXPOSE_SWITCH_HEADERS`).
- `x-switch-policy-violation`: comma-separated rule IDs that blocked the request with HTTP `403` in `enforce` mode (also includes `Access-Control-Expose-Headers`).
- **Pre-flight filtering:** Both `hedge` candidates and `cascade` escalation targets run `evaluatePolicy()` before making an upstream request, so policy-denied providers are skipped without incurring upstream spend.

## CLI Validation & Replay Gate

```bash
node src/server.mjs --replay events.jsonl --policy policy.json --json
```

Exit codes: `0` pass, `1` mismatch or `enforce` policy violation, `2` malformed/unreadable JSONL or invalid policy JSON.
