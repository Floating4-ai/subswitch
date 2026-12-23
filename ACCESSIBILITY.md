# Accessibility Statement

**SUB/SWITCH** is a self-hosted HTTP proxy with a lightweight embedded web dashboard for monitoring and configuration. We aim to keep the dashboard, documentation, and CLI usable across browsers, keyboards, and assistive technologies.

## Current Accessibility Features

- **Keyboard Support:** Interactive controls use native `<button>`, `<input>`, `<select>`, and `<a>` elements, and open modals (Call Inspector, Patch Panel, Model Tester) can be closed with `Esc`.
- **Readable Contrast & Responsive Layout:** The dark dashboard uses high-contrast text and status accents and adapts from desktop to narrower viewports.
- **Non-UI Alternatives:** Every core operation is accessible without the browser dashboard via standard HTTP APIs (`/v1/*`, `/health?format=json`, `/api/debug/route`), environment variables, `data/config.json`, and `node src/server.mjs --check`.

## Known Limitations

- Some dashboard tables and status badges are updated dynamically by client-side polling and do not yet expose ARIA live regions (`aria-live`) for screen readers.
- Color is used to reinforce status cues (ready, cooldown, bypassed, failover), though status text labels are displayed alongside indicators.
- Not all custom accordion/event rows have full keyboard roving focus or explicit `aria-expanded` attributes yet.

## Feedback & Reporting Barriers

If you run into an accessibility barrier in the dashboard or documentation, please open an issue on GitHub with the browser/assistive technology you are using and the specific view or control affected.
