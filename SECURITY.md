# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main`:

| Version | Supported |
| --- | --- |
| `2.8.x` | Yes |
| `< 2.8.0` | No |

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately using **GitHub Security Advisories** (**Security** tab → **Report a vulnerability** on the repository).

When reporting, include:

- Affected version and Node.js version
- Steps to reproduce or a minimal proof of concept
- Impact summary (e.g., auth bypass, secret exposure, SSRF, DoS)
- Any suggested fix or mitigation

Maintainers aim to acknowledge reports within a few days and coordinate a fix before public disclosure.

## Security Design Notes

- **Secrets & Redaction:** Provider API keys, `PROXY_API_KEY`, `ADMIN_PASSWORD`, and `SMTP_PASS` live in environment variables / `.env` and are masked in the Patch Panel UI and redacted from JSONL logs (`LOG_BODIES` defaults to `false`).
- **Authentication:** Set `PROXY_API_KEY` to require Bearer auth on `/v1/*` routes and `ADMIN_PASSWORD` to require Basic/Bearer auth on the web dashboard, `/api/*` endpoints, and `/api/debug/route`.
- **Self-Hosted Scope:** If you expose `subswitch` beyond `localhost` or a private LAN, terminate TLS in front of it with a reverse proxy.
- **No Telemetry:** `subswitch` does not phone home or send data anywhere except the upstream LLM providers, optional SMTP server, and optional update check you configure.
