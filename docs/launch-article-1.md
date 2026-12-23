# How to pool free-tier Gemini, Groq, and OpenRouter keys without hitting 429s

If you run a few self-hosted AI tools—n8n workflows, Paperless-AI, Open WebUI, or coding agents—on free-tier LLM API keys, you already know how the failure mode works: everything runs fine until one provider returns `429 Too Many Requests`, and your workflow stops cold.

Usually you have two choices: either hardcode retry/fallback logic into every single client app, or stand up a heavy gateway with Python dependencies, Docker sidecars, and Postgres just to rotate between three free API keys.

I wanted something much smaller, so I built **SUB/SWITCH** (https://github.com/Floating4-ai/subswitch)—an MIT-licensed, OpenAI-compatible failover proxy written in pure **Node.js >= 20** with **zero external npm dependencies** (no `node_modules/`), no database, and zero telemetry.

*(Quick naming note: this is not affiliated with the `subswitch` npm package by `dean0x`, which is a subscription-routing proxy for Claude Code/Codex.)*

## The Core Idea: Lanes and Global Cooldowns

Instead of modifying each app, you point all of them at one `/v1/chat/completions` endpoint and route them into named **lanes** (by URL path, `x-switch-lane` header, model alias, or default fallback).

When a primary model hits a `429` or transient upstream error, two things happen:

1. **Global cooldown tracking:** SUB/SWITCH records the cooldown across *all* lanes keyed by `baseUrl|model` and persists it to disk so a restart doesn't immediately hammer a rate-limited quota again.
2. **In-flight failover:** The proxy moves to the next healthy provider in the lane (for example, failing over from Groq to Gemini, OpenRouter, or an optional local Ollama instance) and returns a normal OpenAI-compatible `200 OK`.

To keep client apps happy, the OpenAI JSON response body stays untouched. Failover metadata goes strictly in HTTP response headers (`x-switch-request-id`, `x-switch-matched-by`, `x-switch-provider`, `x-switch-model-used`, `x-switch-fallback`, `x-switch-chain-index`, and `x-switch-degraded`).

## Getting Started in 30 Seconds

No `npm install` needed:

```bash
git clone https://github.com/Floating4-ai/subswitch
cd subswitch && cp .env.example .env   # add your provider keys
node src/server.mjs
```

Or with Docker:

```bash
docker run -d -p 8787:8787 --env-file .env -v ./data:/app/data ghcr.io/floating4-ai/subswitch:latest
```

Then send a standard OpenAI request:

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"Hello"}]}'
```

You also get a built-in web dashboard to watch failovers, cooldown timers, and success rates live, plus `node src/server.mjs --check` for config validation and `POST /api/debug/route` for dry-run routing checks.

## Explicit Trade-offs (What It Doesn't Do)

To keep the codebase small and predictable, several things are intentionally out of scope:

- **Pre-first-chunk streaming failover only:** On SSE streams (`stream: true`), failover only happens *before* the first chunk reaches the client. Once a stream starts, switching providers mid-sentence isn't safe.
- **No database, Redis, or embeddings:** Config and cooldowns live in JSON files. Keep embeddings pointed directly at Ollama or your client app's local embedder.
- **No tool-call execution ledger:** SUB/SWITCH retries *LLM inference requests*, never *tool executions*. Idempotency for side effects stays in the client or agent runtime.
- **No hot-path LLM calls:** Error classification, routing, and capability checks (e.g., whether a local Ollama fallback supports tool calling or JSON schema) are deterministic Node.js logic.

In my own homelab, I run it natively on a small Debian LXC with `systemd` (`install-subswitch-lxc.sh` is in the repo), pooling Gemini, Groq, Cloudflare, and OpenRouter behind one URL for background tagging and live chat tools.

If you're hitting `429`s across free-tier providers and want a lightweight single-process proxy you can actually read end-to-end, give it a look: https://github.com/Floating4-ai/subswitch
