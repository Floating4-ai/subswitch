# Complementary Tools & Integration Recipes

> **Scope note:** The configurations below are **integration recipes and patterns** for pairing external tools with SUB/SWITCH's OpenAI-compatible `/v1` endpoints. They are not proxy-enforced guarantees; always verify settings against your installed version of each tool.

Every client points at either:

- Default route: `http://<subswitch-host>:8787/v1`
- Explicit lane route: `http://<subswitch-host>:8787/v1/lanes/<lane-id>/chat/completions` (or pass header `x-switch-lane: <lane-id>` and optional `x-switch-client: <app-name>` for attribution)

## Local Model Runtimes

- **Ollama:** Configure as an OpenAI-compatible provider using your Ollama host URL ending in `/v1` with no API key required. Great first choice for the `assistant` lane or local fallback (`ollama pull qwen2.5:3b`).
- **llama.cpp server:** Start `llama-server` with its OpenAI-compatible `/v1` endpoint and register it as a custom provider in `config.json`. Set `modelCapabilities` context limits to match `-c`.
- **LM Studio:** Enable Local Server inside LM Studio and point a custom provider's `baseUrl` at the server's `/v1` path.

## Workflow & Automation

- **n8n:** In the **OpenAI Chat Model** node, pick Credential = **`OpenAI`**, set **Base URL** to `http://<subswitch-host>:8787/v1` (keep `/v1`), set Model to a lane ID or alias, and toggle **`Use Responses API` OFF**. Set any placeholder key if `PROXY_API_KEY` is unset, or your `PROXY_API_KEY` when enabled.
- **Node-RED:** Use an HTTP Request node targeting `POST http://<subswitch-host>:8787/v1/lanes/<lane-id>/chat/completions` with `Content-Type: application/json` and optional `x-switch-client: node-red`.
- **Dify:** Add a custom **OpenAI-API-compatible** model provider pointing at `http://<subswitch-host>:8787/v1` and enter your lane ID as the model name.
- **Activepieces:** Configure the OpenAI connection with base URL `http://<subswitch-host>:8787/v1` and your lane ID/alias in the model field.

## Coding Agents & IDE Extensions

- **Claude Code:** Route through SUB/SWITCH's Anthropic-compatible ingress when configured, or target a dedicated coding lane with `pinToolCallModel: true` so tool-call chains stay consistent.
- **Cursor:** Set OpenAI Base URL override to `http://<subswitch-host>:8787/v1` and register your lane ID as a custom model name.
- **Continue:** Add an `openai` provider entry in `config.yaml`/`config.json` with `apiBase: http://<subswitch-host>:8787/v1` and `model: <lane-id>`.
- **Cline:** Select Provider = **`OpenAI Compatible`** (not "OpenAI"), Base URL = `http://<subswitch-host>:8787/v1` (omit `/chat/completions`), and Model ID = `<lane-id>`.
- **Zed:** Register an OpenAI-compatible language model provider pointing at `http://<subswitch-host>:8787/v1` with your lane ID.

## Self-Hosted Chat & Frontends

- **Open WebUI:** Set `OPENAI_API_BASE_URL` to `http://<subswitch-host>:8787/v1` and `OPENAI_API_KEY` to your `PROXY_API_KEY` (or a placeholder if auth is disabled).
- **LibreChat:** Define a custom OpenAI endpoint in `librechat.yaml` with `baseURL: http://<subswitch-host>:8787/v1` and list your lane IDs under `models.default`.
- **TypingMind:** Add a custom OpenAI model pointing at `http://<subswitch-host>:8787/v1/chat/completions` with the lane ID in the model parameter.

## Home & Ops Automation

- **Home Assistant:** With **Extended OpenAI Conversation**, set **Base URL** to `http://<subswitch-host>:8787/v1`, assign a dedicated lane (for example `home-assistant`) with fast timeouts, and pass `PROXY_API_KEY` if enabled.

## API Gateways & Edge Proxies

- **LiteLLM Proxy:** Useful either as an upstream target behind a SUB/SWITCH provider entry or for side-by-side comparison. Keep SUB/SWITCH's zero-DB single-process design in mind when deciding which features belong at each layer.
- **Envoy / Caddy / Traefik:** Terminate TLS and restrict admin endpoints (`/api/*`, `/`) to private LAN or VPN subnets when exposing SUB/SWITCH beyond localhost.

## Declarative Config & GitOps Tools

- **chezmoi:** Manage client dotfiles (`.env` templates, Continue/Cline configs) referencing your SUB/SWITCH URL and lane names.
- **Ansible:** Template `data/config.json` from inventory variables, run `node src/server.mjs --check` as a pre-restart validation task, and restart the systemd unit only on success.
- **SOPS / age:** Encrypt `.env` and provider secret files in Git, decrypting only at deploy time outside the repository's indexed `docs/` tree.

## Secret Scanners (Pre-Commit / CI)

- **Gitleaks:** Run against commits and pull requests to prevent API keys or `.env` files from entering Git history.
- **TruffleHog:** Periodic repository scan complementary to `scripts/build-docs-index.mjs`'s built-in `scanForSecrets()` gate.
- **detect-secrets:** Maintain a narrow baseline file for intentional synthetic test fixtures without masking real credentials.

## Snapshot & Contract Testing

- **Schemathesis:** Fuzz OpenAI-compatible request/response shapes against a test instance backed by mock upstreams.
- **Pact:** Lock consumer/provider contracts for client apps calling `/v1/lanes/<id>/chat/completions` and inspecting `x-switch-*` headers.
- **Playwright:** Smoke-test the dashboard (`Live`, `Routes`, `Connect`, `System`, and **Assistant** popout) in a headless browser to catch runtime DOM regressions beyond Node's `new Function()` compile check.

## Local Observability & Log Shippers (Opt-In Sidecars)

- **Vector / Fluent Bit:** Tail JSONL logs or scrape `/metrics` as an external sidecar without adding runtime dependencies to SUB/SWITCH.
- **VictoriaLogs:** Lightweight self-hosted target for shipping sanitized JSONL logs (`LOG_BODIES=false`).

## Docs & Link Integrity Checkers

- **lychee:** Validate outbound links across `README.md` and `docs/**/*.md` in CI.
- **markdownlint-cli2:** Enforce consistent Markdown heading structure so `scripts/build-docs-index.mjs` chunks cleanly.
- **cspell:** Catch typos in canonical config keys, headers, and glossary terms before rebuilding `docs/index.json`.
