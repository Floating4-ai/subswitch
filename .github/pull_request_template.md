No external npm dependencies (`node_modules/`), no database, runs on Node.js >= 20.
No telemetry, no tool-execution ledger, and no extra LLM calls on the hot path.

## Summary
<!-- Briefly describe what changed and why. -->

## Checklist
- [ ] `for f in src/*.mjs; do node --check "$f" || exit 1; done`
- [ ] `node --test tests/*.test.mjs`
- [ ] `node src/server.mjs --check` (if config/routing/validation changed)
- [ ] No personal domains, API keys, homelab IPs, or app-specific prompts committed
