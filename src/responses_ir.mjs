/**
 * Zero-dependency OpenAI Responses API (`POST /v1/responses`) <-> Chat Completions IR translator.
 */

export function isOpenAIProvider(target) {
  const pid = String(target?.provider || '').trim().toLowerCase();
  const baseUrl = String(target?.baseUrl || '').trim().toLowerCase();
  return pid === 'openai' || baseUrl.includes('api.openai.com');
}

function normalizeContentItemToChat(part) {
  if (typeof part === 'string') return { type: 'text', text: part };
  if (!part || typeof part !== 'object') return null;
  if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
    return { type: 'text', text: String(part.text ?? '') };
  }
  if (part.type === 'input_image' || part.type === 'image_url') {
    const rawUrl = typeof part.image_url === 'string'
      ? part.image_url
      : String(part.image_url?.url || part.url || '');
    if (!rawUrl) return null;
    return { type: 'image_url', image_url: { url: rawUrl } };
  }
  if (typeof part.text === 'string') {
    return { type: 'text', text: part.text };
  }
  return null;
}

function normalizeMessageContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = content.map(normalizeContentItemToChat).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.every((p) => p.type === 'text')) {
    return parts.map((p) => p.text).join('\n');
  }
  return parts;
}

export function hasResponsesInput(rawReq = {}) {
  const inp = rawReq?.input;
  if (typeof inp === 'string') return inp.trim().length > 0;
  if (Array.isArray(inp)) return inp.length > 0;
  return false;
}

/**
 * Translate an inbound OpenAI Responses API payload into the internal Chat Completions IR.
 */
export function responsesRequestToChat(rawReq = {}, { stripStatefulIds = false } = {}) {
  const messages = [];
  if (typeof rawReq.instructions === 'string' && rawReq.instructions.trim()) {
    messages.push({ role: 'system', content: rawReq.instructions });
  }

  const input = rawReq.input;
  if (typeof input === 'string') {
    if (input.length > 0) messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        messages.push({ role: 'user', content: item });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: String(item.call_id || item.id || ''),
            type: 'function',
            function: {
              name: String(item.name || ''),
              arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
            },
          }],
        });
        continue;
      }
      if (item.type === 'function_call_output') {
        const outStr = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        messages.push({
          role: 'tool',
          tool_call_id: String(item.call_id || item.id || ''),
          content: outStr,
        });
        continue;
      }
      if (item.type === 'reasoning') {
        continue;
      }
      if (item.type === 'message' || item.role) {
        const role = String(item.role || 'user').toLowerCase();
        messages.push({
          role: ['system', 'assistant', 'tool', 'developer'].includes(role) ? role : 'user',
          content: normalizeMessageContent(item.content),
        });
        continue;
      }
      if (typeof item.text === 'string') {
        messages.push({ role: 'user', content: item.text });
      }
    }
  }

  const payload = {
    model: rawReq.model || '',
    messages,
    stream: Boolean(rawReq.stream),
  };

  if (Number.isFinite(Number(rawReq.max_output_tokens ?? rawReq.max_tokens))) {
    payload.max_tokens = Number(rawReq.max_output_tokens ?? rawReq.max_tokens);
  }
  if (Number.isFinite(Number(rawReq.temperature))) payload.temperature = Number(rawReq.temperature);
  if (Number.isFinite(Number(rawReq.top_p))) payload.top_p = Number(rawReq.top_p);
  if (Array.isArray(rawReq.tools) && rawReq.tools.length > 0) {
    payload.tools = rawReq.tools.map((t) => {
      if (t?.function) return t;
      return {
        type: 'function',
        function: {
          name: String(t?.name || ''),
          ...(t?.description ? { description: String(t.description) } : {}),
          parameters: t?.parameters || { type: 'object', properties: {} },
        },
      };
    });
  }
  if (rawReq.tool_choice !== undefined) payload.tool_choice = rawReq.tool_choice;
  if (rawReq.store !== undefined) payload.store = rawReq.store;
  if (!stripStatefulIds) {
    if (rawReq.previous_response_id !== undefined) payload.previous_response_id = rawReq.previous_response_id;
    if (rawReq.conversation !== undefined) payload.conversation = rawReq.conversation;
  }

  return { payload, hasInput: hasResponsesInput(rawReq) };
}

/**
 * Translate a non-streaming OpenAI Chat Completions JSON response into Responses API shape.
 */
export function chatResponseToResponses(chatObj = {}, { model = '', responseId = '' } = {}) {
  const id = String(responseId || chatObj?.id || 'resp_subswitch').replace(/^chatcmpl-/, 'resp_');
  const choice = chatObj?.choices?.[0] || {};
  const msg = choice.message || {};
  const output = [];
  const textParts = [];

  const reasoning = typeof msg.reasoning_content === 'string'
    ? msg.reasoning_content
    : (typeof msg.reasoning === 'string' ? msg.reasoning : '');
  if (reasoning) {
    output.push({
      id: `rs_${id}`,
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: reasoning }],
    });
  }

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    textParts.push(msg.content);
    output.push({
      id: `msg_${id}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }

  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (let i = 0; i < toolCalls.length; i += 1) {
    const tc = toolCalls[i] || {};
    const fn = tc.function || {};
    const argsStr = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    output.push({
      id: `fc_${id}_${i}`,
      type: 'function_call',
      call_id: String(tc.id || `call_${i}`),
      name: String(fn.name || ''),
      arguments: argsStr,
      status: 'completed',
    });
  }

  const u = chatObj?.usage || {};
  const inTok = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const outTok = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  const cachedTok = Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0);

  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: String(model || chatObj?.model || ''),
    output,
    output_text: textParts.join(''),
    usage: {
      input_tokens: Number.isFinite(inTok) ? inTok : 0,
      output_tokens: Number.isFinite(outTok) ? outTok : 0,
      total_tokens: (Number.isFinite(inTok) ? inTok : 0) + (Number.isFinite(outTok) ? outTok : 0),
      input_tokens_details: {
        cached_tokens: Number.isFinite(cachedTok) && cachedTok > 0 ? cachedTok : 0,
      },
    },
  };
}

export function formatResponsesSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful SSE translator: OpenAI Chat Completions chunks -> OpenAI Responses SSE events.
 */
export function createChatToResponsesStreamTranslator({ responseId = 'resp_subswitch', model = '' } = {}) {
  let started = false;
  let msgOpened = false;
  let reasoningOpened = false;
  let fullText = '';
  let fullReasoning = '';
  const toolSlots = new Map();
  let nextOutputIndex = 0;
  let msgOutputIndex = 0;
  let reasoningOutputIndex = 0;
  const usage = { input_tokens: 0, output_tokens: 0, cached_tokens: 0 };

  function ensureStarted(frames) {
    if (started) return;
    started = true;
    frames.push(formatResponsesSse('response.created', {
      type: 'response.created',
      response: {
        id: responseId,
        object: 'response',
        status: 'in_progress',
        model,
        output: [],
      },
    }));
  }

  function pushChunk(chunkObj) {
    const frames = [];
    if (!chunkObj || typeof chunkObj !== 'object') return frames;
    if (chunkObj.usage) {
      const u = chunkObj.usage;
      if (Number.isFinite(Number(u.prompt_tokens ?? u.input_tokens))) usage.input_tokens = Number(u.prompt_tokens ?? u.input_tokens);
      if (Number.isFinite(Number(u.completion_tokens ?? u.output_tokens))) usage.output_tokens = Number(u.completion_tokens ?? u.output_tokens);
      const ct = Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens);
      if (Number.isFinite(ct) && ct > 0) usage.cached_tokens = ct;
    }

    ensureStarted(frames);
    const delta = chunkObj.choices?.[0]?.delta || {};
    const rChunk = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
    if (rChunk) {
      if (!reasoningOpened) {
        reasoningOpened = true;
        reasoningOutputIndex = nextOutputIndex++;
        frames.push(formatResponsesSse('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: reasoningOutputIndex,
          item: { id: `rs_${responseId}`, type: 'reasoning', summary: [] },
        }));
      }
      fullReasoning += rChunk;
      frames.push(formatResponsesSse('response.reasoning_summary_text.delta', {
        type: 'response.reasoning_summary_text.delta',
        item_id: `rs_${responseId}`,
        output_index: reasoningOutputIndex,
        delta: rChunk,
      }));
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (!msgOpened) {
        msgOpened = true;
        msgOutputIndex = nextOutputIndex++;
        frames.push(formatResponsesSse('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: msgOutputIndex,
          item: { id: `msg_${responseId}`, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
        }));
      }
      fullText += delta.content;
      frames.push(formatResponsesSse('response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: `msg_${responseId}`,
        output_index: msgOutputIndex,
        content_index: 0,
        delta: delta.content,
      }));
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const key = Number.isInteger(tc?.index) ? tc.index : toolSlots.size;
        let slot = toolSlots.get(key);
        if (!slot) {
          slot = {
            outputIndex: nextOutputIndex++,
            id: `fc_${responseId}_${key}`,
            callId: String(tc?.id || `call_${key}`),
            name: String(tc?.function?.name || ''),
            args: '',
          };
          toolSlots.set(key, slot);
          frames.push(formatResponsesSse('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: slot.outputIndex,
            item: { id: slot.id, type: 'function_call', call_id: slot.callId, name: slot.name, arguments: '', status: 'in_progress' },
          }));
        } else {
          if (tc?.id && !slot.callId) slot.callId = String(tc.id);
          if (tc?.function?.name && !slot.name) slot.name = String(tc.function.name);
        }
        const argChunk = tc?.function?.arguments;
        if (typeof argChunk === 'string' && argChunk.length > 0) {
          slot.args += argChunk;
          frames.push(formatResponsesSse('response.function_call_arguments.delta', {
            type: 'response.function_call_arguments.delta',
            item_id: slot.id,
            output_index: slot.outputIndex,
            delta: argChunk,
          }));
        }
      }
    }

    return frames;
  }

  function finish() {
    const frames = [];
    ensureStarted(frames);
    const output = [];
    if (reasoningOpened) {
      output.push({ id: `rs_${responseId}`, type: 'reasoning', summary: [{ type: 'summary_text', text: fullReasoning }] });
    }
    if (msgOpened) {
      output.push({
        id: `msg_${responseId}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: fullText, annotations: [] }],
      });
    }
    for (const slot of toolSlots.values()) {
      output.push({
        id: slot.id,
        type: 'function_call',
        call_id: slot.callId,
        name: slot.name,
        arguments: slot.args,
        status: 'completed',
      });
    }
    frames.push(formatResponsesSse('response.completed', {
      type: 'response.completed',
      response: {
        id: responseId,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        status: 'completed',
        model,
        output,
        output_text: fullText,
        usage: {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          total_tokens: usage.input_tokens + usage.output_tokens,
          input_tokens_details: { cached_tokens: usage.cached_tokens },
        },
      },
    }));
    return frames;
  }

  return {
    pushChunk,
    finish,
    getAssembledToolUses: () => Array.from(toolSlots.values()).map((s) => ({ id: s.callId, name: s.name, rawArgs: s.args })),
  };
}
