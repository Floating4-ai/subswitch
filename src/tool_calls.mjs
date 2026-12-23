/**
 * Zero-dependency canonical streaming tool-call accumulator and conformance guard.
 *
 * Resolves messy real-world OpenAI-compatible SSE tool_calls deltas
 * (missing index, parallel index:0 collisions, split JSON arguments) into
 * deterministic canonical slots bounded by strict memory limits.
 */
export const DEFAULT_MAX_CHOICES = 4;
export const DEFAULT_MAX_TOOL_CALLS_PER_CHOICE = 32;
export const DEFAULT_MAX_TOOL_CALL_INDEX = 64;
export const DEFAULT_MAX_ARGS_BYTES_PER_CALL = 128 * 1024;

export function createToolCallAccumulator({
  maxChoices = DEFAULT_MAX_CHOICES,
  maxToolCallsPerChoice = DEFAULT_MAX_TOOL_CALLS_PER_CHOICE,
  maxToolCallIndex = DEFAULT_MAX_TOOL_CALL_INDEX,
  maxArgsBytesPerCall = DEFAULT_MAX_ARGS_BYTES_PER_CALL,
} = {}) {
  const choices = new Map(); // choiceIndex -> { byId, byRawIndex, slots, nextIndex, lastSlot }
  let conformance = 'conformant';
  let exceededReason = '';

  function setConformance(flag) {
    // Preserve highest-severity non-conformant signal
    const priority = {
      conformant: 0,
      split_without_id: 1,
      missing_index: 2,
      index_collision: 3,
      index_out_of_bounds: 4,
    };
    if ((priority[flag] || 0) > (priority[conformance] || 0)) {
      conformance = flag;
    }
  }

  function getOrCreateChoice(choiceIndex) {
    if (!Number.isInteger(choiceIndex) || choiceIndex < 0 || choiceIndex >= maxChoices) {
      exceededReason = 'tool_call_window_exceeded';
      setConformance('index_out_of_bounds');
      return null;
    }
    let st = choices.get(choiceIndex);
    if (!st) {
      st = {
        byId: new Map(),       // id -> slot
        byRawIndex: new Map(), // rawIndex -> slot
        slots: [],             // ordered canonical slots
        nextIndex: 0,
        lastSlot: null,
      };
      choices.set(choiceIndex, st);
    }
    return st;
  }

  function allocateSlot(st, { id = '', rawIndex = null, name = '' } = {}) {
    if (st.slots.length >= maxToolCallsPerChoice || st.nextIndex > maxToolCallIndex) {
      exceededReason = 'tool_call_window_exceeded';
      setConformance('index_out_of_bounds');
      return null;
    }
    const canonicalIndex = st.nextIndex++;
    const slot = {
      canonicalIndex,
      id: id || '',
      rawIndex,
      name: name || '',
      argsChunks: [],
      argsBytes: 0,
    };
    st.slots.push(slot);
    if (id) st.byId.set(id, slot);
    if (rawIndex !== null && !st.byRawIndex.has(rawIndex)) {
      st.byRawIndex.set(rawIndex, slot);
    }
    st.lastSlot = slot;
    return slot;
  }

  /**
   * Process a single tool_call delta object for a given choiceIndex.
   * Returns { ok, canonicalIndex?, rewritten?, error?, conformance }.
   */
  function pushDelta(choiceIndex, tcDelta) {
    if (exceededReason) {
      return { ok: false, error: exceededReason, conformance };
    }
    if (!tcDelta || typeof tcDelta !== 'object') {
      return { ok: true, skipped: true, conformance };
    }

    const st = getOrCreateChoice(choiceIndex);
    if (!st) {
      return { ok: false, error: exceededReason, conformance };
    }

    const hasId = typeof tcDelta.id === 'string' && tcDelta.id.length > 0;
    const rawId = hasId ? tcDelta.id : '';
    const hasIndex = tcDelta.index !== undefined && tcDelta.index !== null;
    const validIndex = hasIndex && Number.isInteger(tcDelta.index) && tcDelta.index >= 0;

    if (hasIndex && (!Number.isInteger(tcDelta.index) || tcDelta.index < 0 || tcDelta.index > maxToolCallIndex)) {
      exceededReason = 'tool_call_window_exceeded';
      setConformance('index_out_of_bounds');
      return { ok: false, error: exceededReason, conformance };
    }

    let slot = null;
    // 1. Exact id match
    if (hasId && st.byId.has(rawId)) {
      slot = st.byId.get(rawId);
      if (!hasIndex) setConformance('missing_index');
    } else if (hasId) {
      // 2. New id — allocate new canonical slot even if raw index collides (e.g. parallel index: 0)
      if (validIndex && st.byRawIndex.has(tcDelta.index)) {
        setConformance('index_collision');
      } else if (!hasIndex) {
        setConformance('missing_index');
      }
      slot = allocateSlot(st, {
        id: rawId,
        rawIndex: validIndex ? tcDelta.index : null,
        name: tcDelta.function?.name || '',
      });
      if (!slot) return { ok: false, error: exceededReason, conformance };
    } else if (validIndex) {
      // 3. Valid non-negative integer index with no conflicting new id
      slot = st.byRawIndex.get(tcDelta.index) || null;
      if (!slot) {
        slot = allocateSlot(st, {
          id: '',
          rawIndex: tcDelta.index,
          name: tcDelta.function?.name || '',
        });
        if (!slot) return { ok: false, error: exceededReason, conformance };
      } else if (!slot.id) {
        setConformance('split_without_id');
      }
    } else {
      // 4. Both index and id omitted — append to most recently opened slot for this choice
      setConformance('missing_index');
      if (st.lastSlot) {
        slot = st.lastSlot;
        setConformance('split_without_id');
      } else {
        slot = allocateSlot(st, {
          id: '',
          rawIndex: null,
          name: tcDelta.function?.name || '',
        });
        if (!slot) return { ok: false, error: exceededReason, conformance };
      }
    }

    if (tcDelta.function?.name && !slot.name) {
      slot.name = tcDelta.function.name;
    }
    if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments.length > 0) {
      const byteLen = Buffer.byteLength(tcDelta.function.arguments, 'utf8');
      if (slot.argsBytes + byteLen > maxArgsBytesPerCall) {
        exceededReason = 'tool_call_window_exceeded';
        return { ok: false, error: exceededReason, conformance };
      }
      slot.argsChunks.push(tcDelta.function.arguments);
      slot.argsBytes += byteLen;
    }

    st.lastSlot = slot;
    const rewritten = !hasIndex || tcDelta.index !== slot.canonicalIndex;
    return { ok: true, canonicalIndex: slot.canonicalIndex, rewritten, conformance };
  }

  /**
   * Finalize and validate accumulated JSON arguments for all slots.
   */
  function finalize() {
    const calls = [];
    const malformed = [];
    for (const [choiceIndex, st] of choices.entries()) {
      for (const slot of st.slots) {
        const rawArgs = slot.argsChunks.join('');
        let validJson = true;
        if (rawArgs.trim()) {
          try { JSON.parse(rawArgs); } catch { validJson = false; }
        }
        const entry = {
          choiceIndex,
          canonicalIndex: slot.canonicalIndex,
          id: slot.id || null,
          name: slot.name || '',
          arguments: rawArgs,
          validJson,
        };
        calls.push(entry);
        if (!validJson) malformed.push(entry);
      }
    }
    return {
      ok: !exceededReason && malformed.length === 0,
      exceeded: Boolean(exceededReason),
      error: exceededReason || (malformed.length > 0 ? 'malformed_tool_call' : ''),
      conformance,
      calls,
      malformed,
    };
  }

  return {
    pushDelta,
    finalize,
    getConformance: () => conformance,
    hasCalls: () => choices.size > 0,
  };
}
