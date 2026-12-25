/**
 * Zero-dependency Anthropic Messages API <-> OpenAI Chat Completions translator.
 *
 * Enforces:
 * - Explicit `cache_control` preservation (Anthropic -> Anthropic) or stripping
 *   with `cache_control: "dropped"` reporting (Anthropic -> OpenAI/Google).
 * - Preservation of `thinking` / `redacted_thinking` blocks and `tool_use` / `tool_result`.
 * - Preservation of `usage` including `cache_read_input_tokens` and `cache_creation_input_tokens`.
 * - `stop_reason` bidirectional mapping.
 * - Minimal zero-dep `toolPolicy.argsSchema` check before committing `tool_use`.
 */

const STOP_REASON_TO_ANTHROPIC = Object.freeze({
  stop: 'end_turn',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  length: 'max_tokens',
  content_filter: 'end_turn',
  end_turn: 'end_turn',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  stop_sequence: 'stop_sequence',
});

export function mapStopReasonToAnthropic(reason) {
  if (!reason) return 'end_turn';
  const key = String(reason).trim().toLowerCase();
  return STOP_REASON_TO_ANTHROPIC[key] || 'end_turn';
}

export function isAnthropicProvider(target) {
  const pid = String(target?.provider || '').trim().toLowerCase();
  const baseUrl = String(target?.baseUrl || '').trim().toLowerCase();
  return pid === 'anthropic' || baseUrl.includes('api.anthropic.com');
}

/**
 * Recursively strip `cache_control` keys from a JSON-compatible object/array
 * without mutating the original input. Returns `{ value, dropped }`.
 */
export function stripCacheControl(input) {
  let dropped = false;
  function clone(node) {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((item) => clone(item));
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'cache_control') {
        dropped = true;
        continue;
      }
      out[k] = clone(v);
    }
    return out;
  }
  return { value: clone(input), dropped };
}

/**
 * Check whether an Anthropic Messages payload contains any `cache_control` markers.
 */
export function hasCacheControl(input) {
  if (input === null || input === undefined || typeof input !== 'object') return false;
  if (Array.isArray(input)) return input.some((item) => hasCacheControl(item));
  for (const [k, v] of Object.entries(input)) {
    if (k === 'cache_control') return true;
    if (hasCacheControl(v)) return true;
  }
  return false;
}

function normalizeSystemToText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n\n');
  }
  return '';
}

function toolResultContentToString(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
        return JSON.stringify(b ?? '');
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

/**
 * Translate an Anthropic Messages request body into an OpenAI Chat Completions body.
 * Explicitly strips `cache_control` and sets `cacheControlDropped: true` when present.
 */
export function anthropicRequestToOpenAI(rawReq = {}) {
  const { value: req, dropped } = stripCacheControl(rawReq);
  const messages = [];

  const systemText = normalizeSystemToText(req.system);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  const inMsgs = Array.isArray(req.messages) ? req.messages : [];
  for (const m of inMsgs) {
    if (!m || !m.role) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string') {
      messages.push({ role, content: m.content });
      continue;
    }
    const blocks = Array.isArray(m.content) ? m.content : [];
    const textParts = [];
    const orderedParts = [];
    let hasImagePart = false;
    const toolCalls = [];
    const toolResults = [];
    let reasoningContent = '';

    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        textParts.push(b.text);
        orderedParts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        hasImagePart = true;
        const srcObj = b.source || {};
        if (srcObj.type === 'base64' && srcObj.media_type && srcObj.data) {
          orderedParts.push({
            type: 'image_url',
            image_url: { url: `data:${srcObj.media_type};base64,${srcObj.data}` },
          });
        } else if (srcObj.type === 'url' && srcObj.url) {
          orderedParts.push({
            type: 'image_url',
            image_url: { url: String(srcObj.url) },
          });
        } else {
          throw new Error(`Unsupported Anthropic image source type: ${String(srcObj.type || 'unknown')}`);
        }
      } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
        reasoningContent += (reasoningContent ? '\n' : '') + b.thinking;
      } else if (b.type === 'redacted_thinking') {
        // Omitted when translating to OpenAI Chat Completions
      } else if (b.type === 'tool_use') {
        toolCalls.push({
          id: String(b.id || ''),
          type: 'function',
          function: {
            name: String(b.name || ''),
            arguments: typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? {}),
          },
        });
      } else if (b.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: String(b.tool_use_id || ''),
          content: toolResultContentToString(b.content),
        });
      } else if (b.type === 'document' || b.type === 'file' || b.file_id) {
        throw new Error(`Unsupported Anthropic content block type: ${String(b.type || 'file_id')}`);
      }
    }

    if (role === 'assistant') {
      const msgObj = { role: 'assistant' };
      msgObj.content = hasImagePart
        ? orderedParts
        : (textParts.length > 0 ? textParts.join('\n') : (toolCalls.length > 0 ? null : ''));
      if (reasoningContent) msgObj.reasoning_content = reasoningContent;
      if (toolCalls.length > 0) msgObj.tool_calls = toolCalls;
      messages.push(msgObj);
    } else {
      for (const tr of toolResults) {
        messages.push(tr);
      }
      if (hasImagePart) {
        messages.push({ role: 'user', content: orderedParts });
      } else if (textParts.length > 0 || toolResults.length === 0) {
        messages.push({ role: 'user', content: textParts.join('\n') });
      }
    }
  }

  const out = {
    model: req.model || '',
    messages,
    stream: Boolean(req.stream),
  };
  if (Number.isFinite(Number(req.max_tokens))) out.max_tokens = Number(req.max_tokens);
  if (Number.isFinite(Number(req.temperature))) out.temperature = Number(req.temperature);
  if (Number.isFinite(Number(req.top_p))) out.top_p = Number(req.top_p);
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length > 0) out.stop = req.stop_sequences;

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: String(t.name || ''),
        ...(t.description ? { description: String(t.description) } : {}),
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }

  if (req.tool_choice) {
    if (typeof req.tool_choice === 'string') {
      out.tool_choice = req.tool_choice;
    } else if (req.tool_choice.type === 'auto') {
      out.tool_choice = 'auto';
    } else if (req.tool_choice.type === 'any') {
      out.tool_choice = 'required';
    } else if (req.tool_choice.type === 'tool' && req.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: String(req.tool_choice.name) } };
    }
  }

  if (req.thinking && typeof req.thinking === 'object' && req.thinking.type === 'enabled') {
    out.thinking = req.thinking;
  }

  return { payload: out, cacheControlDropped: dropped };
}

/**
 * Validate assembled tool_use input against an optional lane `toolPolicy.argsSchema`
 * (supports map of toolName -> JSON Schema subset: `type`, `required`, `properties`).
 */
export function validateToolArgsAgainstSchema(toolName, rawArgs, argsSchemaMap) {
  let parsed = rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    } catch {
      return { ok: false, errorCode: 'MALFORMED_TOOL_ARGS', reason: `Invalid JSON arguments for tool "${toolName}"` };
    }
  }
  if (!argsSchemaMap || typeof argsSchemaMap !== 'object') {
    return { ok: true, parsed };
  }
  const schema = argsSchemaMap[toolName] || (argsSchemaMap.type ? argsSchemaMap : null);
  if (!schema || typeof schema !== 'object') {
    return { ok: true, parsed };
  }
  if (schema.type === 'object' && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
    return { ok: false, errorCode: 'MALFORMED_TOOL_ARGS', reason: `Expected object arguments for tool "${toolName}"` };
  }
  if (Array.isArray(schema.required) && parsed && typeof parsed === 'object') {
    for (const reqKey of schema.required) {
      if (!(reqKey in parsed) || parsed[reqKey] === undefined) {
        return { ok: false, errorCode: 'MALFORMED_TOOL_ARGS', reason: `Missing required argument "${reqKey}" for tool "${toolName}"` };
      }
    }
  }
  if (schema.properties && typeof schema.properties === 'object' && parsed && typeof parsed === 'object') {
    for (const [k, propSchema] of Object.entries(schema.properties)) {
      if (!(k in parsed) || parsed[k] === undefined || !propSchema?.type) continue;
      const val = parsed[k];
      const expected = propSchema.type;
      const actual = Array.isArray(val) ? 'array' : (val === null ? 'null' : typeof val);
      const matches = expected === actual || (expected === 'integer' && typeof val === 'number' && Number.isInteger(val));
      if (!matches) {
        return { ok: false, errorCode: 'MALFORMED_TOOL_ARGS', reason: `Argument "${k}" for tool "${toolName}" expected ${expected}, got ${actual}` };
      }
    }
  }
  return { ok: true, parsed };
}

/**
 * Translate a non-streaming OpenAI Chat Completions response into an Anthropic Messages response.
 */
export function openAIResponseToAnthropic(openAiObj = {}, { model = '' } = {}) {
  const choice = openAiObj?.choices?.[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (Array.isArray(msg.thinking_blocks)) {
    for (const tb of msg.thinking_blocks) {
      if (tb?.type === 'thinking' || tb?.type === 'redacted_thinking') content.push(tb);
    }
  }
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  }
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (const tc of toolCalls) {
    const fn = tc?.function || {};
    let parsedInput = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
      try { parsedInput = JSON.parse(fn.arguments); } catch { parsedInput = {}; }
    } else if (fn.arguments && typeof fn.arguments === 'object') {
      parsedInput = fn.arguments;
    }
    content.push({
      type: 'tool_use',
      id: String(tc.id || ''),
      name: String(fn.name || ''),
      input: parsedInput,
    });
  }

  const u = openAiObj?.usage || {};
  const promptTok = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const compTok = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cacheRead = Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0);
  const cacheCreate = Number(u.cache_creation_input_tokens ?? 0);

  return {
    id: String(openAiObj?.id || 'msg_subswitch').replace(/^chatcmpl-/, 'msg_'),
    type: 'message',
    role: 'assistant',
    model: String(model || openAiObj?.model || ''),
    content,
    stop_reason: toolCalls.length > 0 ? 'tool_use' : mapStopReasonToAnthropic(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Number.isFinite(promptTok) ? promptTok : 0,
      output_tokens: Number.isFinite(compTok) ? compTok : 0,
      ...(Number.isFinite(cacheRead) && cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
      ...(Number.isFinite(cacheCreate) && cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
    },
  };
}

/**
 * Helper to format a single Anthropic Messages SSE event frame.
 */
export function formatAnthropicSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful translator converting OpenAI Chat Completions SSE chunk objects
 * into Anthropic Messages SSE frames after `probeSseBeforeCommit` succeeds.
 */
export function createOpenAIToAnthropicStreamTranslator({
  messageId = 'msg_subswitch',
  model = '',
} = {}) {
  let started = false;
  let nextBlockIndex = 0;
  let activeTextIdx = null;
  let activeThinkingIdx = null;
  const toolBlocks = new Map(); // toolIndex -> { blockIndex, id, name, args }
  let finishReason = null;
  const usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };

  function ensureStarted(frames) {
    if (started) return;
    started = true;
    frames.push(formatAnthropicSse('message_start', {
      type: 'message_start',
      message: {
        id: String(messageId).replace(/^chatcmpl-/, 'msg_'),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input_tokens,
          output_tokens: 0,
          ...(usage.cache_read_input_tokens > 0 ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}),
          ...(usage.cache_creation_input_tokens > 0 ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}),
        },
      },
    }));
  }

  function closeTextIfOpen(frames) {
    if (activeTextIdx !== null) {
      frames.push(formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index: activeTextIdx }));
      activeTextIdx = null;
    }
  }

  function closeThinkingIfOpen(frames) {
    if (activeThinkingIdx !== null) {
      frames.push(formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index: activeThinkingIdx }));
      activeThinkingIdx = null;
    }
  }

  function pushChunk(chunkObj) {
    const frames = [];
    if (!chunkObj || typeof chunkObj !== 'object') return frames;
    if (chunkObj.usage) {
      const u = chunkObj.usage;
      if (Number.isFinite(Number(u.prompt_tokens ?? u.input_tokens))) usage.input_tokens = Number(u.prompt_tokens ?? u.input_tokens);
      if (Number.isFinite(Number(u.completion_tokens ?? u.output_tokens))) usage.output_tokens = Number(u.completion_tokens ?? u.output_tokens);
      const cr = Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens);
      if (Number.isFinite(cr) && cr > 0) usage.cache_read_input_tokens = cr;
      const cc = Number(u.cache_creation_input_tokens);
      if (Number.isFinite(cc) && cc > 0) usage.cache_creation_input_tokens = cc;
    }

    ensureStarted(frames);
    const choice = chunkObj.choices?.[0];
    if (!choice) return frames;
    const delta = choice.delta || {};

    const reasoning = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    if (reasoning) {
      closeTextIfOpen(frames);
      if (activeThinkingIdx === null) {
        activeThinkingIdx = nextBlockIndex++;
        frames.push(formatAnthropicSse('content_block_start', {
          type: 'content_block_start',
          index: activeThinkingIdx,
          content_block: { type: 'thinking', thinking: '' },
        }));
      }
      frames.push(formatAnthropicSse('content_block_delta', {
        type: 'content_block_delta',
        index: activeThinkingIdx,
        delta: { type: 'thinking_delta', thinking: reasoning },
      }));
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      closeThinkingIfOpen(frames);
      if (activeTextIdx === null) {
        activeTextIdx = nextBlockIndex++;
        frames.push(formatAnthropicSse('content_block_start', {
          type: 'content_block_start',
          index: activeTextIdx,
          content_block: { type: 'text', text: '' },
        }));
      }
      frames.push(formatAnthropicSse('content_block_delta', {
        type: 'content_block_delta',
        index: activeTextIdx,
        delta: { type: 'text_delta', text: delta.content },
      }));
    }

    if (Array.isArray(delta.tool_calls)) {
      closeThinkingIfOpen(frames);
      closeTextIfOpen(frames);
      for (const tc of delta.tool_calls) {
        const idxKey = Number.isInteger(tc?.index) ? tc.index : toolBlocks.size;
        let slot = toolBlocks.get(idxKey);
        if (!slot) {
          slot = {
            blockIndex: nextBlockIndex++,
            id: String(tc?.id || ''),
            name: String(tc?.function?.name || ''),
            args: '',
          };
          toolBlocks.set(idxKey, slot);
          frames.push(formatAnthropicSse('content_block_start', {
            type: 'content_block_start',
            index: slot.blockIndex,
            content_block: { type: 'tool_use', id: slot.id, name: slot.name, input: {} },
          }));
        } else {
          if (tc?.id && !slot.id) slot.id = String(tc.id);
          if (tc?.function?.name && !slot.name) slot.name = String(tc.function.name);
        }
        const argChunk = tc?.function?.arguments;
        if (typeof argChunk === 'string' && argChunk.length > 0) {
          slot.args += argChunk;
          frames.push(formatAnthropicSse('content_block_delta', {
            type: 'content_block_delta',
            index: slot.blockIndex,
            delta: { type: 'input_json_delta', partial_json: argChunk },
          }));
        }
      }
    }

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    return frames;
  }

  function finish() {
    const frames = [];
    ensureStarted(frames);
    closeThinkingIfOpen(frames);
    closeTextIfOpen(frames);
    for (const slot of toolBlocks.values()) {
      frames.push(formatAnthropicSse('content_block_stop', { type: 'content_block_stop', index: slot.blockIndex }));
    }
    frames.push(formatAnthropicSse('message_delta', {
      type: 'message_delta',
      delta: {
        stop_reason: toolBlocks.size > 0 ? 'tool_use' : mapStopReasonToAnthropic(finishReason),
        stop_sequence: null,
      },
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        ...(usage.cache_read_input_tokens > 0 ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}),
        ...(usage.cache_creation_input_tokens > 0 ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}),
      },
    }));
    frames.push(formatAnthropicSse('message_stop', { type: 'message_stop' }));
    return frames;
  }

  function getAssembledToolUses() {
    return Array.from(toolBlocks.values()).map((s) => ({
      id: s.id,
      name: s.name,
      rawArgs: s.args,
    }));
  }

  return {
    pushChunk,
    finish,
    getAssembledToolUses,
    getUsage: () => ({ ...usage }),
  };
}

/**
 * Translate OpenAI Chat Completions message content (string or content parts array)
 * into Anthropic Messages content blocks, handling multimodal `image_url` data URIs
 * and remote HTTPS URLs. Throws explicitly on unsupported block types.
 */
export function openAIContentToAnthropic(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content ?? '';
  return content.map((part) => {
    if (typeof part === 'string') return { type: 'text', text: part };
    if (!part || typeof part !== 'object') {
      throw new Error('Invalid OpenAI content part');
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (part.type === 'image_url') {
      const rawUrl = String(part.image_url?.url || part.image_url || '').trim();
      const dataMatch = rawUrl.match(/^data:([^;]+);base64,(.+)$/s);
      if (dataMatch) {
        return {
          type: 'image',
          source: {
            type: 'base64',
            media_type: dataMatch[1],
            data: dataMatch[2],
          },
        };
      }
      if (/^https?:\/\//i.test(rawUrl)) {
        return {
          type: 'image',
          source: {
            type: 'url',
            url: rawUrl,
          },
        };
      }
      throw new Error(`Unsupported OpenAI image_url format: ${rawUrl.slice(0, 48)}`);
    }
    throw new Error(`Unsupported OpenAI content block type: ${String(part.type || (part.file_id ? 'file_id' : 'unknown'))}`);
  });
}

/**
 * Translate an OpenAI Chat Completions request body into an Anthropic Messages payload
 * (used for OpenAI -> Anthropic multimodal content translation).
 */
export function openAIRequestToAnthropic(rawReq = {}) {
  const messages = (Array.isArray(rawReq.messages) ? rawReq.messages : []).map((m) => ({
    ...m,
    content: openAIContentToAnthropic(m?.content),
  }));
  return { ...rawReq, messages };
}
