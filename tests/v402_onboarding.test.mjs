import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { V3_TOP_BAR, V3_MARKUP, V3_SCRIPT, renderSafeMarkdown } from '../src/ui_v3.mjs';

test('v4.0.2: V3_SCRIPT compiles cleanly without syntax errors', () => {
  const js = V3_SCRIPT.replace(/^[\s\S]*?<script>\s*/, '').replace(/\s*<\/script>\s*$/, '');
  assert.doesNotThrow(() => new Function(js));
});

test('v4.0.2: unconfigured onboarding UI renders top-bar pill, first-use banner, dynamic snippet, Ollama Get Started card, and Discord links', () => {
  assert.match(V3_TOP_BAR, /id="v3-assistant-top-pill"/);
  assert.match(V3_TOP_BAR, /Assistant: not configured/);
  assert.match(V3_TOP_BAR, /v3DismissAssistantPill\(\)/);
  assert.match(V3_MARKUP, /id="v3-first-use-banner"/);
  assert.match(V3_MARKUP, /id="v3-assistant-get-started"/);
  assert.match(V3_MARKUP, /Ollama/);
  assert.match(V3_MARKUP, /Copy JSON snippet/);
  assert.match(V3_MARKUP, /discord\.gg\/WhPy2grm7/);
  assert.doesNotMatch(V3_MARKUP, /gemini:gemini-2\.5-flash-lite/);
  assert.match(V3_MARKUP, /id="v3-verify-index"/);
  assert.match(V3_MARKUP, /id="v3-verify-config"/);
  assert.match(V3_MARKUP, /id="v3-verify-model"/);
  assert.match(V3_MARKUP, /id="v3-assistant-popout"/);
  assert.match(V3_MARKUP, /id="v3-assistant-undo-btn"/);
  assert.match(V3_MARKUP, /v3PreviewRemoveAssistant\(\)/);
  assert.match(V3_SCRIPT, /fetch\('\/api\/config',\s*\{[\s\S]*?method:\s*'POST'/);
  assert.match(V3_SCRIPT, /bus:\s*'AI Assistant'/);
  assert.match(V3_SCRIPT, /v3OpenAssistantPopout/);
  assert.match(V3_SCRIPT, /v3PreviewUndoAssistant/);
  assert.match(V3_SCRIPT, /v3PreviewRemoveAssistant/);
});

test('v4.0.2: ? About modal in proxy.mjs exposes Discord help link, header Assistant popout, and /api/health assistant metadata', () => {
  const proxySrc = fs.readFileSync(new URL('../src/proxy.mjs', import.meta.url), 'utf8');
  assert.match(proxySrc, /Help &amp; Community:[\s\S]*?discord\.gg\/WhPy2grm7/);
  assert.match(proxySrc, /onclick="v3OpenAssistantPopout\(\)"/);
  assert.match(proxySrc, /docsIndexAvailable/);
  assert.match(proxySrc, /validationOk/);
  assert.match(proxySrc, /configuredProviders/);
  assert.match(proxySrc, /configuredModels/);
  assert.match(proxySrc, /urlPath === '\/api\/config\/validate'/);
  assert.match(V3_SCRIPT, /\/api\/config\/validate/);
  assert.match(V3_SCRIPT, /rawCur\.config/);
});

test('v4.0.2: pre-populated docs/kb Markdown files exist and cover required integration topics', () => {
  for (const name of ['internal-tools.md', 'edge-case-tooling.md', 'integrations.md']) {
    const p = new URL(`../docs/kb/${name}`, import.meta.url);
    assert.ok(fs.existsSync(p), `Missing docs/kb/${name}`);
    const body = fs.readFileSync(p, 'utf8');
    assert.ok(body.length > 200, `docs/kb/${name} looks unexpectedly short`);
  }
  const integrations = fs.readFileSync(new URL('../docs/kb/integrations.md', import.meta.url), 'utf8');
  for (const tool of ['Ollama', 'llama.cpp', 'LM Studio', 'n8n', 'Node-RED', 'Dify', 'Activepieces', 'Claude Code', 'Cursor', 'Continue', 'Cline', 'Zed', 'Open WebUI', 'LibreChat', 'TypingMind', 'Home Assistant', 'LiteLLM', 'Envoy', 'Caddy', 'Traefik', 'chezmoi', 'Ansible', 'SOPS', 'Gitleaks', 'TruffleHog', 'detect-secrets', 'Schemathesis', 'Pact', 'Playwright', 'Vector', 'Fluent Bit', 'VictoriaLogs', 'lychee', 'markdownlint-cli2', 'cspell']) {
    assert.ok(integrations.includes(tool), `Missing ${tool} in docs/kb/integrations.md`);
  }
});

test('v4.1.1: renderSafeMarkdown escapes XSS and renders bold, code, lists, and clickable citation chips', () => {
  const html = renderSafeMarkdown(
    '<script>alert(1)</script>\n\n**Bold** and `inline` [docs/troubleshooting.md#http-503]\n- item one\n* item two'
  );
  assert.ok(!html.includes('<script>'), 'Must escape raw script tags');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<strong>Bold</strong>'));
  assert.ok(html.includes('<code class="v3-md-code">inline</code>'));
  assert.ok(html.includes('<ul class="v3-md-ul">'));
  assert.ok(html.includes('v3-cite-chip'));
  assert.ok(html.includes('data-doc-path="docs/troubleshooting.md"'));
  assert.match(V3_MARKUP, /id="v3-doc-viewer"/);
  assert.match(V3_MARKUP, /id="v3-popout-output"[^>]*max-height:62vh/);
  assert.doesNotMatch(V3_MARKUP, /id="v3-popout-output"[^>]*flex:1;/);
});
