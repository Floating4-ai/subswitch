# SUB/SWITCH

Pool your free-tier Gemini, Groq, OpenRouter, and Ollama keys behind one OpenAI-compatible endpoint. Survive `429`s without touching your client code.

Zero-dependency (**Node >= 20**, **no `node_modules/`**), MIT-licensed LLM failover proxy and routing switchboard with zero database and zero telemetry.

> **Note:** Not affiliated with the `subswitch` npm package by `dean0x` (subscription-routing proxy for Claude Code/Codex).

![SUB/SWITCH failover demo](docs/demo.gif)

### 30-Second Quickstart

```bash
git clone https://github.com/Floating4-ai/subswitch
cd subswitch && cp .env.example .env   # add at least one provider key
node src/server.mjs                    # no npm install required

# In another terminal (or via Docker: ghcr.io/floating4-ai/subswitch:latest)
curl http://localhost:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"default","messages":[{"role":"user","content":"Hello"}]}'
```

```text
  Your Apps (chat, coding agents, n8n, Paperless-AI, ...)
                         │
              OpenAI /v1/chat/completions
              (path, x-switch-lane, or model=<lane>)
                         ▼
               ┌───────────────────┐
               │    SUB/SWITCH     │◄── Web Dashboard & Call Inspector
               │  (Node >= 20)     │    Shared Cooldowns · Alerts
               └───────────────────┘
                │        │        │
                ▼        ▼        ▼
             Gemini    Groq   Cloudflare / OpenRouter / OpenAI / Custom
                         │
                         ▼ (optional)
                    Local Ollama
```

## How It Compares

| Proxy | Dependencies | Database required | Runtime / RAM | Telemetry | Streaming failover | Local Ollama fallback |
| --- | --- | --- | --- | --- | --- | --- |
| **SUB/SWITCH** | None (`node_modules/`-free) | No (JSON files) | Node.js >= 20 | None (update check off by default) | Pre-first-chunk only | Optional, capability-aware |
| **LiteLLM** | Python package tree | Postgres (for UI/virtual keys/spend logs) | Python + Postgres stack (higher footprint) | Opt-in callbacks/integrations | Yes | Supported via model list |
| **Portkey Gateway** | npm/Bun packages | No (stateless gateway) | Node.js / Workers / Docker | Optional (managed/logging) | Yes (fallback/retry config) | Supported |
| **OmniRoute** | npm packages | Built-in persistence / encrypted store | Node.js / Docker / Electron | Local dashboard & analytics | Yes (circuit breakers + fallback) | Supported |
| **FreeLLMAPI** | Desktop/app runtime | Local encrypted key store | Desktop/local app | Local usage analytics | Automatic fallback | Supported |

*Table compares default self-hosted architectures; verify each project's docs for the latest feature flags and RAM numbers.*

## Key Features
- **Zero external npm dependencies** — runs on built-in Node.js APIs only. No `npm install`.
- **Strictly OpenAI-compatible** — exposes `/v1/chat/completions` and `/v1/models`.
- **Named routing lanes** — route requests via:
  1. URL path: `/v1/lanes/<id>/chat/completions`
  2. Header: `x-switch-lane: <id>`
  3. Request body fallback: `"model": "<lane-id-or-alias>"`
  4. Optional fallback **`taskRules`** in your local `data/config.json` (empty by default — case-insensitive substring rules for apps that cannot send custom headers)
  5. Default lane on plain `/v1/chat/completions`
- **Global cooldowns** — tracks `429` / quota cooldowns across lanes by `baseUrl|model` and persists them across restarts.
- **Per-lane policies** — Priority, Round-Robin, or Auto stress rotation; `capabilityPolicy` (`strict` or `best-effort`); `503 + Retry-After` or optional local Ollama fallback; custom timeouts and output cleanup.
- **Live dashboard** — provider color coding, grouped lane headers, **Connect an App** copy-card, Call Inspector (**Save as Test Preset**, **Copy as `curl`**, **Export JSONL**), built-in protocol diagnostics, model discovery (including Ollama `/api/show`), and optional SMTP alerts.
- **Zero telemetry** — no phone-home tracking. An optional update checker is **off by default**.
- **Optional Ollama** — local Ollama is never required. Keep embeddings pointed directly at Ollama or your client app's local embedder (split-brain).

![SUB/SWITCH v3.1.0 Dashboard Screenshot](docs/dashboard.png)

## Quick Start

### Option 1: Docker Compose (Recommended)
Copy `docker-compose.example.yml` to `docker-compose.yml` and `.env.example` to `.env`, add your provider API keys, and start:

```bash
cp .env.example .env
cp docker-compose.example.yml docker-compose.yml
docker compose up -d
```

The container image is published to `ghcr.io/floating4-ai/subswitch:latest` (uncomment `build: .` in `docker-compose.yml` to build locally).

Or run directly with `docker run`:

```bash
docker run -d -p 8787:8787 --env-file .env -v ./data:/app/data ghcr.io/floating4-ai/subswitch:latest
```

### Option 2: No-Docker (Node >= 20, no `npm install` needed)
```bash
git clone https://github.com/Floating4-ai/subswitch
cp .env.example .env
node src/server.mjs
```

### Option 3: Proxmox LXC + `systemd` (zero Docker)
On a Debian/Ubuntu LXC with Node.js >= 20 installed, review and run `install-subswitch-lxc.sh` as root:

```bash
bash install-subswitch-lxc.sh
```

It creates an unprivileged `subswitch` system user, installs the repo under `/opt/subswitch`, and configures a hardened `/etc/systemd/system/subswitch.service` (`ProtectSystem=strict`, `ReadWritePaths=/opt/subswitch/data`, `NoNewPrivileges=true`).

## Non-Goals & Trust Boundary
- **No external dependencies or persistence stacks** — no `node_modules/`, databases, Redis, SQLite, vector stores, embeddings, or billing/multi-tenancy.
- **No tool-call execution ledger or exactly-once side-effect guarantee** — `SUB/SWITCH` maintains an observation and deduplication ledger (scoped by conversation lineage and `tool_call_id`, with optional JSONL persistence and manual reconciliation) to reduce duplicate re-emission and history noise; execution, cancellation, and side-effect idempotency remain in the client or agent runtime.
- **No hot-path LLM calls** — routing, capability checks, and error classification are deterministic, pure Node.js logic.

## CLI, Diagnostics & Observability
- **Bootstrap a starter config:** Run `node src/server.mjs --init <preset>` (`coding-agent-dual-cloud`, `chat-cloud-plus-ollama`, or `homelab-local-only` under `examples/`; add `--force` to overwrite).
- **Validate config & trust boundary:** Run `node src/server.mjs --check` to verify `data/config.json`, provider secrets, tool-ledger limits, guardrail warnings, and the trust-boundary report without starting the server.
- **Verify hash-chained audit log:** Run `node src/server.mjs --verify-audit [path] [--json]` (exits `0` valid, `1` tampered/broken, `2` unreadable/corrupt).
- **Replay captured routing logs:** Run `node src/server.mjs --replay <captured.jsonl>` to dry-run historical requests against your current config (see `tests/golden/`).
- **Continuity heuristic (CPR & CLO):** Failover requests compute a structural lexical-overlap CPR heuristic and measured failover latency overhead (CLO); see [docs/continuity-heuristic.md](docs/continuity-heuristic.md).
- **Safe config reloads:** Dashboard edits write atomically (temp-file rename) and hot-reload without clearing active provider cooldowns.
- **v3.1 Dashboard (`Live`, `Routes`, `Connect`, `⚙ System`):** Pinned health/cooldown bar, drag-and-drop & keyboard route target reordering with semantic Save diff (persisting directly via flat `POST /api/config`, plus auth-gated `GET /api/config`), inline Advanced route policy controls (`continuityPolicy`, `sessionAffinity`, `maxAttempts`, cost rails), 15-minute inline SVG latency sparklines, 10-second Undo toast for clearing cooldowns in `System → Health`, one-click client snippet tabs (`OpenAI SDK Python/Node`, `curl`, coding agents, Home Assistant), slide-over **Request Inspector** (`explainRequest` summary + Timeline/Headers/Bodies/Trace wired from Monitor `Inspect` buttons), admission queue stats, tool-call **Ledger** (`Orphans only` filter + manual resolve), and **Verify chain** audit check. Legacy `<div class="container">` dashboard markup coexists with the v3 overlay (differentiated via the **Full Config** modal button for providers, API keys, SMTP alerts, and patch rules).
- **Quota-aware cooldowns & caller attribution:** Daily/per-day quota 429s (`RPD`/`TPD`, `per day`, `daily limit`) classify as `QUOTA_EXHAUSTED` (`quotaWindow: 'daily'`) with configurable `quotaCooldownMs` fallback (default `1h`) and `maxQuotaCooldownMs` cap (default `24h`) when honoring `Retry-After` / `retryDelay`, while transient/per-minute `RATE_LIMIT` errors preserve the 1s–1h cap with 0–15% positive jitter. Shared-lane `rate_limit` and `failover` events include a lightweight, sanitized caller label (`x-switch-client` header first, falling back to safe `User-Agent` prefix — zero IP/body inspection).
- **Pre-first-chunk streaming failover & tool safety:** On SSE streams (`stream: true`), failover occurs only before the first chunk commits. Parallel `tool_calls[].index` collisions are canonicalized with bounded windows, and optional `toolPolicy` schemas fail closed with `MALFORMED_TOOL_ARGS`. Streaming tool-call requests without a client `Idempotency-Key` emit an SSE tail `event: idempotency_token` (`data: {"token":"<sha256>"}`); non-streaming requests return `x-switch-idempotency-token`.
- **Admission control & lifecycle:** Global, stream/non-stream, and per-channel concurrency caps with bounded FIFO wait queue, `529` shedding (`Retry-After` + `x-switch-shed: true`), `/health/liveness` vs. `/health/ready` split, and `SIGTERM`/`SIGINT` graceful drain. Config precedence: explicit env vars (`MAX_IN_FLIGHT_*`, `MAX_QUEUE_*`) override `data/config.json`'s `admission` block, which overrides defaults.
- **Response headers:** `/v1/chat/completions` exposes `x-switch-request-id`, `x-switch-matched-by`, `x-switch-provider`, `x-switch-model-used`, `x-switch-fallback`, `x-switch-chain-index`, `x-switch-degraded` (`x-switch-degraded-reason`), `x-switch-continuity` (`x-switch-continuity-reason`), `x-switch-lineage` (`x-switch-lineage-source`), `x-switch-idempotency-token`, `x-switch-deduped-tool-results`, `x-switch-affinity`, `x-switch-trace-id`, `x-switch-ttft-ms`, and `x-switch-shed` (included in `Access-Control-Expose-Headers`).
- **Debug & observability endpoints:** `GET /api/config` (auth-gated), `POST /api/config` (accepts flat or wrapped `{ config: { ... } }` payloads), `POST /api/debug/route` (includes estimated `costPreview` and `explanationText`), `POST /api/debug/test-target` (primary target probe, 7-class error taxonomy; legacy `POST /api/test-model` is deprecated but remains functional), `GET /api/debug/trace/:traceId`, `GET /api/tool-calls` (+ `POST /api/ledger/resolve`), `GET /api/audit/verify`, and zero-SDK OTLP/HTTP JSON export (`GENAI_SEMCONV_REV = 2026-12`).
- **Structured JSONL logs:** Set `LOG_FORMAT=jsonl` in `.env` (or the environment) for redacted structured log lines including per-attempt failover history (`attempts[]`).
- **Tests:** Run `npm test` (uses Node's built-in `node --test` runner; **105/105 passing**).

## Works Great With

- **Chat & Research:** Open WebUI, LibreChat, Open Notebook, `aichat`, AnythingLLM, LobeChat, Cherry Studio, Jan, Chatbox, Big-AGI, Msty, ChatALL.
- **Coding Agents:** Cline, Roo Code, Continue.dev, Aider, Tabby, Twinny, Zed, JetBrains AI Assistant, Sourcegraph Cody (self-hosted). *(Cursor and Windsurf also work with custom OpenAI-compatible endpoints, though cloud-routed setups require a public HTTPS URL.)*
- **Automation, Smart Home & Search:** n8n, Dify, Langflow, Activepieces, Windmill, Node-RED, Home Assistant (Extended OpenAI Conversation), Perplexica.
- **Personal Assistants & Knowledge:** OpenClaw, nanobot, Obsidian (Copilot / Smart Connections), Logseq, Joplin, Trilium Notes.
- **Background Triage & Tagging:** Paperless-AI, Paperless-GPT, Karakeep (Hoarder), Linkwarden, Wallabag, FreshRSS / Miniflux AI summarizers, Immich / PhotoPrism captioners, Docling / Unstructured / Marker pipelines.

## Client Setup Guides (Version-Scoped)

- **Cline (v3.x):** Provider = **`OpenAI Compatible`** (not "OpenAI"); Base URL = `http://<host>:8787/v1` (no `/chat/completions`).
- **n8n (v2.x / OpenAI Chat Model node v1.3):** Credential = **`OpenAI`**; keep **`/v1`** in Base URL; toggle **`Use Responses API` OFF**.
- **Paperless-AI (v4.x):** Provider = **`custom`** (`AI_PROVIDER=custom`); Base URL = `http://<host>:8787/v1`; keep embeddings local/Ollama.
- **Generic OpenAI-compatible:** Base URL = `http://<host>:8787/v1`, API key = your `PROXY_API_KEY` (or any non-empty placeholder if auth is off), Model = your lane ID or alias.

## Configuration & Auth
- Secrets live in `.env` (see `.env.example`).
- Lanes, providers, cooldowns, and alert settings live in `data/config.json` and can be edited live in the dashboard (**Configure**).
- `PROXY_API_KEY` (optional Bearer token for `/v1/*`) and `ADMIN_PASSWORD` (optional Basic auth for the dashboard and `/api/*`) are off by default for trusted LANs or reverse proxies.

## Optional Update Checker
Update checking is **off by default** and sends zero telemetry or instance IDs. When enabled, it polls once every 24 hours with a 5s timeout and fails silently when offline:

```env
SUBSWITCH_UPDATE_CHECK=true
SUBSWITCH_UPDATE_URL=<your-github-releases-latest-or-version-json-url>
```

When a newer version is available, a subtle **`Update available: vX.Y.Z`** pill appears in the dashboard header.

## Community & Policies
- **Discord:** [Help and discussion](https://discord.gg/ESSvUSUjd)
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Code of Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security Policy:** [SECURITY.md](SECURITY.md)
- **Accessibility:** [ACCESSIBILITY.md](ACCESSIBILITY.md)

## Support
- **Ko-fi:** `floating4`
- **GitHub Sponsors:** *(coming soon)*

## License
[MIT License](LICENSE) — Copyright (c) 2026 floating4.
