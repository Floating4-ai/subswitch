# Glossary

SUB/SWITCH uses a few overlapping routing terms across legacy and v3+/v4 docs. This table maps each term to where it actually appears.

| Term | Meaning | Config (`config.json`) | UI / Monitor | CLI / Headers / API |
| --- | --- | --- | --- | --- |
| **lane** | A named routing group with its own model chain, strategy, timeouts, and cost rails. | `lanes[]`, `taskRules[].lane`, `defaultLane` | Lane card, Monitor badge | `/v1/lanes/<id>/...`, `x-switch-lane`, `X-Proxy-Lane` |
| **channel** | Alias for **lane** used in older docs and `router.mjs` / `replay.mjs` internals. Refers to the exact same object. | `defaultChannel` (legacy validation check) | — | `channel` field in JSONL logs & `/api/debug/route` (`selectedChannel`) |
| **bus** | Optional human-readable grouping label shared by multiple lanes (e.g., an app name like `Sub/Wave`). | `lanes[].bus` | Shown as `<bus> / <label>` prefix in Monitor | Included in event message prefix only |
| **route** | A resolved request-to-lane decision (matching path/header/model/rule/default) and Prometheus metric label name. | — | Debug Route panel | `route` label in `/metrics`, `POST /api/debug/route` |
| **chain** | The ordered sequence of candidate upstream models inside a lane. | `lanes[].models[]` | Model queue in lane card | `x-switch-chain-index`, `maxChainSpend`, `candidateChain` |
| **target** | One resolved candidate entry in a chain (provider + model + baseUrl + credentials). | — | Target status rows (`ready` / `cooldown` / `bypassed`) | `--canary [target]`, `POST /api/debug/test-target` |
| **taskHint** | Optional sub-label identifying why a request matched (path/header/model alias or matched `taskRules[].label`). | `taskRules[].label` | Shown as `· <taskHint>` in Monitor | `decision.inputs.router.taskHint` |
| **credentialId** | Safe non-secret key identifier (`backup-key` or `k_<sha256[:8]>`) scrubbed by `safeCredentialId()`. | `providers[].apiKeys[].id` | Shown in cooldown/rate-limit badges | `x-switch-credential-id`, JSONL `credentialId` |
| **durability latch** | Safety stop (`503 ledger_persist_failed`) tripped when persistent tool or idempotency ledger writes fail. | — | Durability indicator in System | `/health/ready`, `/api/ledger/status`, `x-switch-degraded-reason` |
| **CPR / CLO** | **Continuity Preservation Rate** (structural salient-token Jaccard proxy) and **Continuity Latency Overhead** (measured ms of failed attempts before failover success). | `lanes[].cprThreshold` (default `0.5`) | Failover Inspect details | `subswitch_continuity_*` in `/metrics`, `--replay --report` |
