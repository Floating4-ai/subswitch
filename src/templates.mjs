/**
 * Provider-agnostic built-in lane templates and client setup guides.
 * Used by the dashboard "Connect an App" copy-card and as reference presets.
 */

export const LANE_TEMPLATES = [
  {
    id: 'live-chat',
    label: 'Live Chat',
    description: 'Low-latency interactive chat and research apps.',
    strategy: 'auto',
    timeoutMs: 45_000,
    onExhausted: 'fallback_local',
    features: {
      stripThoughtTags: true,
      spokenCleanup: false,
      stripCloudflareResponseFormat: false,
      normalizeResponseModel: false,
      pinToolCallModel: true,
      enableAsyncJudge: false,
    },
    clientGuides: [
      {
        app: 'Generic OpenAI-Compatible',
        testedVersion: 'OpenAI v1',
        baseUrlPath: '/v1',
        gotcha: 'Pass your lane ID or alias as the model name (or use /v1/lanes/live-chat/chat/completions).',
      },
      {
        app: 'Open WebUI / LibreChat',
        testedVersion: 'OpenAI API v1',
        baseUrlPath: '/v1',
        gotcha: 'Add SUB/SWITCH as a custom OpenAI connection; keep embeddings pointed at local Ollama.',
      },
    ],
  },
  {
    id: 'coding-agent',
    label: 'Coding Agent',
    description: 'Multi-turn tool-calling agents that need stable model pinning.',
    strategy: 'priority',
    timeoutMs: 150_000,
    onExhausted: 'return_503',
    features: {
      stripThoughtTags: true,
      spokenCleanup: false,
      stripCloudflareResponseFormat: false,
      normalizeResponseModel: false,
      pinToolCallModel: true,
      enableAsyncJudge: false,
    },
    clientGuides: [
      {
        app: 'Cline',
        testedVersion: 'v3.x',
        baseUrlPath: '/v1',
        gotcha: 'Provider = "OpenAI Compatible" (not "OpenAI"); Base URL ends in /v1 (no /chat/completions).',
      },
      {
        app: 'Roo Code / Continue / Aider',
        testedVersion: 'OpenAI v1',
        baseUrlPath: '/v1',
        gotcha: 'Set Model ID to your lane ID or alias so tool calls stay pinned inside the lane.',
      },
    ],
  },
  {
    id: 'automation',
    label: 'Automation',
    description: 'Workflows, smart home integrations, and structured JSON hooks.',
    strategy: 'auto',
    timeoutMs: 45_000,
    onExhausted: 'return_503',
    features: {
      stripThoughtTags: true,
      spokenCleanup: false,
      stripCloudflareResponseFormat: true,
      normalizeResponseModel: false,
      pinToolCallModel: false,
      enableAsyncJudge: false,
    },
    clientGuides: [
      {
        app: 'n8n',
        testedVersion: 'v2.x (OpenAI Chat Model node v1.3)',
        baseUrlPath: '/v1',
        gotcha: 'Credential = "OpenAI"; keep /v1 in Base URL; toggle "Use Responses API" OFF.',
      },
      {
        app: 'Home Assistant / Dify / Langflow',
        testedVersion: 'OpenAI v1',
        baseUrlPath: '/v1',
        gotcha: 'Use your lane endpoint /v1/lanes/automation/chat/completions or set model to "automation".',
      },
    ],
  },
  {
    id: 'bg-tagging',
    label: 'Background Tagging',
    description: 'Async document triage, summarization, and metadata extraction.',
    strategy: 'priority',
    timeoutMs: 120_000,
    onExhausted: 'fallback_local',
    features: {
      stripThoughtTags: true,
      spokenCleanup: false,
      stripCloudflareResponseFormat: true,
      normalizeResponseModel: false,
      pinToolCallModel: false,
      enableAsyncJudge: false,
    },
    clientGuides: [
      {
        app: 'Paperless-AI',
        testedVersion: 'v4.x',
        baseUrlPath: '/v1',
        gotcha: 'Set AI_PROVIDER=custom; Base URL ends in /v1; keep embeddings local/Ollama.',
      },
      {
        app: 'Karakeep / Linkwarden / FreshRSS',
        testedVersion: 'OpenAI v1',
        baseUrlPath: '/v1',
        gotcha: 'Uses /v1/chat/completions with longer 120s timeout and optional Ollama fallback.',
      },
    ],
  },
];
