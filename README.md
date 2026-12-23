# SUB/SWITCH

Zero-dependency (**Node >= 20**, **no `node_modules/`**) OpenAI-compatible LLM failover proxy and routing switchboard. Pool multiple providers and models into named **lanes**, survive `429` rate limits and upstream outages in-flight, and inspect or test every call from a built-in web dashboard.

![SUB/SWITCH Dashboard Screenshot Placeholder](docs/dashboard-placeholder.png)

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

## Quick Start

### Option 1: Docker Compose (Recommended)
Copy `docker-compose.example.yml` to `docker-compose.yml` and `.env.example` to `.env`, add your provider API keys, and start:

```bash
cp .env.example .env
cp docker-compose.example.yml docker-compose.yml
docker compose up -d
```

The container image is published to `ghcr.io/floating4-ai/subswitch:latest` (uncomment `build: .` in `docker-compose.yml` to build locally).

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
- **No tool-call execution ledger** — SUB/SWITCH retries *LLM inference requests*, never *tool executions*. Tool execution and side-effect idempotency live strictly in the client or agent runtime.
- **No hot-path LLM calls** — routing, capability checks, and error classification are deterministic, pure Node.js logic.

## CLI, Diagnostics & Observability
- **Validate config:** Run `node src/server.mjs --check` to verify `data/config.json`, provider secrets, and guardrail warnings without starting the server.
- **Safe config reloads:** Dashboard edits write atomically (temp-file rename) and hot-reload without clearing active provider cooldowns.
- **Pre-first-chunk streaming failover:** On SSE streams (`stream: true`), failover occurs only before the first chunk is sent to the client.
- **Response headers:** Every `/v1/chat/completions` response includes `x-switch-request-id`, `x-switch-matched-by`, `x-switch-provider`, `x-switch-model-used`, `x-switch-fallback`, `x-switch-chain-index`, and `x-switch-degraded` (plus `x-switch-degraded-reason` when degraded).
- **Dry-run route debugger:** `POST /api/debug/route` accepts `{ path, headers, body }` and returns the matched lane, overridden/ignored signals, inferred capabilities, and live candidate chain with cooldown timers.
- **Structured JSONL logs:** Set `LOG_FORMAT=jsonl` in `.env` (or the environment) for redacted structured log lines including per-attempt failover history (`attempts[]`).
- **Tests:** Run `npm test` (uses Node's built-in `node --test` runner).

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
