# Contributing to SUB/SWITCH

Thanks for contributing to **SUB/SWITCH**. This project has a narrow focus: be the most semantically correct, lightweight, OpenAI-compatible LLM failover proxy—not a smaller LiteLLM.

## Hard Architectural Constraints

Before opening a PR, make sure your change respects these boundaries:

- **Zero external npm dependencies:** Do not add `node_modules/`, lockfiles, or third-party packages. Use only Node.js built-ins (`node:http`, `node:crypto`, `node:fs`, `node:test`, etc.) targeting **Node.js >= 20**.
- **Zero database and zero telemetry:** No SQLite, Redis, vector stores, external logging SDKs, or outbound analytics.
- **No tool-call execution ledger:** `subswitch` retries LLM inference requests, never tool executions. Side-effect idempotency belongs in the client or agent runtime.
- **No extra LLM calls on the hot path:** Capability checks, routing resolution, and error classification must stay pure and deterministic.
- **Generic, public codebase:** Do not commit personal domains, API keys, homelab IPs, or app-specific prompts.

## Local Setup & Checks

```bash
git clone https://github.com/Floating4-ai/subswitch.git
cd subswitch
```

Run syntax checks, config validation, and the built-in test suite:

```bash
for f in src/*.mjs; do node --check "$f" || exit 1; done
node --test tests/*.test.mjs
node src/server.mjs --check
```

## Making Changes

1. Open an issue first for larger behavioral or contract changes so we can agree on scope.
2. Looking for a starting point? Check the repository's `good first issue` label on GitHub. https://github.com/Floating4-ai/subswitch/issues?q=is%3Aissue+state%3Aopen+label%3A%22good+first+issue%22
3. Keep pull requests small, focused, and easy to review. We aim for a **<48-hour first response** on all new issues and PRs.
4. Add or update unit tests in `tests/` using `node:test` and `node:assert/strict` for any new routing, validation, error classification, streaming, or wire-header behavior.
5. Keep OpenAI JSON response bodies pristine—proxy metadata belongs in `x-switch-*` HTTP response headers, not injected custom JSON fields.
6. Update `README.md` if you change flags, env vars, endpoints, or defaults.
