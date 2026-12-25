# Structural Continuity Heuristic (CPR)

`subswitch` exposes a zero-dependency **Continuity Preservation Rate (CPR)** heuristic on failover requests to quantify whether a post-failover response stayed anchored to prior conversation context—without running an LLM-as-a-judge or external oracle.

## Metrics

| Metric | Type | Description |
|---|---|---|
| `subswitch_continuity_preservation_rate_structural{route}` | `gauge` | Fraction of failover requests whose post-failover answer shares salient tokens with prior turns at or above the per-lane `cprThreshold`. |
| `subswitch_continuity_threshold_info{route}` | `gauge` | Configured `cprThreshold` for the route (default `0.5`). Use this to normalize or compare CPR values across routes with different thresholds. |
| `subswitch_continuity_latency_overhead_seconds_total{route}` | `counter` | Cumulative latency of failed attempts preceding a winning failover attempt (**CLO** — real measured latency, not a heuristic). |

## Algorithm

For each failover request (non-failover direct hits record `cpr_score: null`):

1. **Extract salient token set `A`** from prior turns (first **500 characters**).
2. **Extract salient token set `B`** from the post-failover answer (first **500 characters**).
3. A token is considered salient if it matches any of:
   - Capitalized multi-character words
   - Quoted strings
   - Code identifiers matching `[A-Za-z_][A-Za-z0-9_]{3,}`
   - Numbers with **≥ 4 digits**
4. Compute Jaccard similarity:
   - `cpr_score = |A ∩ B| / |A ∪ B|` (`0` if either set is empty).
5. Classify against the per-lane `cprThreshold` (default **`0.5`**):
   - `cpr_score >= cprThreshold` → `cpr_outcome: "preserved"`
   - `cpr_score < cprThreshold` → `cpr_outcome: "degraded"`

## What It Catches vs. What It Misses

- **Catches:** Gross continuity loss—e.g., a fallback target ignoring prior turns entirely, resetting context, or answering an unrelated generic prompt.
- **Misses (explicit non-claim):** Subtle semantic drift—e.g., an answer that echoes one or two prior identifiers or numbers while misinterpreting the user's actual instruction or constraint.

> **CPR is a structural proxy for continuity, NOT a semantic equivalence judgement.**
