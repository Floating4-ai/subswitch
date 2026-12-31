# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main`:

| Version | Supported |
| --- | --- |
| `4.0.x` | Yes |
| `< 4.0.0` | No |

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
- **Dashboard login:** The dashboard and every `/api/*` route need a login. Passwords are stored as scrypt hashes and sessions as SHA-256 hashes in `data/accounts.json` (mode `0600`). The cookie is `HttpOnly` and `SameSite=Strict`, and `Secure` behind HTTPS. Wrong passwords are slowed down. The first admin needs a one-time code from the server log.
- **Roles:** Viewer, Operator and Admin are checked on the server for each request. A route without a listed role needs an admin.
- **Other websites:** Requests that change something are refused when `Sec-Fetch-Site` or `Origin` shows another website.
- **Scripts:** `ADMIN_PASSWORD` works as Basic or Bearer auth with admin rights. Leave it empty if you do not need it.
- **Apps:** Set `PROXY_API_KEY` to require Bearer auth on `/v1/*`. Apps never use dashboard accounts.
- **Self-Hosted Scope:** If you expose `subswitch` beyond `localhost` or a private LAN, terminate TLS in front of it with a reverse proxy.
- **No Telemetry:** `subswitch` does not phone home or send data anywhere except the upstream LLM providers, optional SMTP server, and optional update check you configure.
