/**
 * Pure BM25 lexical retriever over docs/index.json for SUB/SWITCH v4.0.
 *
 * Field weights: heading (3.0) > code/example (2.0) > body (1.0).
 * Tie-breaking: deterministic (score desc, chunkId asc).
 * Zero external dependencies.
 */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'her', 'was',
  'one', 'our', 'out', 'has', 'had', 'how', 'its', 'may', 'who', 'did', 'get',
  'set', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which',
  'will', 'into', 'over', 'than', 'then', 'them', 'they', 'been', 'have',
  'does', 'more', 'some', 'only', 'also', 'each', 'just', 'like', 'make',
  'used', 'uses', 'using',
]);

export function expandQueryForSearch(query) {
  const raw = String(query || '').trim();
  const lower = raw.toLowerCase();
  const extras = [];

  if (/\b(meaning of (different )?errors?|error meanings?|what do (the |different )?errors? mean|error types?|error classes?|status codes?)\b/.test(lower)) {
    extras.push('error class matrix 429 503 404 TRANSIENT_UPSTREAM cooldown');
  }
  if (/\b(current routes?|where are my routes?|view routes?|my routes?|configured routes?|routes tab)\b/.test(lower)) {
    extras.push('routes tab config GET /api/config');
  }
  if (/\b(503|502|504)\b/.test(lower)) {
    extras.push('TRANSIENT_UPSTREAM cooldown troubleshooting');
  }
  if (/\b(429|quota|rate limit)\b/.test(lower)) {
    extras.push('RATE_LIMIT QUOTA_EXHAUSTED retry-after cooldown');
  }

  return extras.length > 0 ? `${raw} ${extras.join(' ')}` : raw;
}

export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function buildDocStats(chunks) {
  const docs = [];
  const df = new Map();
  let totalLen = 0;

  for (const chunk of chunks) {
    const headingTokens = tokenize(chunk.heading);
    const bodyTokens = tokenize(chunk.text);
    const kindWeight = (chunk.kind === 'code' || chunk.kind === 'example') ? 2.0 : 1.0;

    const tf = new Map();
    let docLen = 0;
    for (const tok of headingTokens) {
      tf.set(tok, (tf.get(tok) || 0) + 3.0);
      docLen += 3.0;
    }
    for (const tok of bodyTokens) {
      tf.set(tok, (tf.get(tok) || 0) + kindWeight);
      docLen += kindWeight;
    }

    for (const tok of tf.keys()) {
      df.set(tok, (df.get(tok) || 0) + 1);
    }
    totalLen += docLen;
    docs.push({ chunk, tf, docLen });
  }

  return {
    docs,
    df,
    avgDocLen: docs.length > 0 ? totalLen / docs.length : 1,
    nDocs: docs.length,
  };
}

/**
 * Retrieve top-K chunks matching `query` from a built docs index.
 *
 * @param {object} index - Parsed docs/index.json object ({ chunks }).
 * @param {string} query - Natural-language or identifier query.
 * @param {object} [opts]
 * @param {number} [opts.limit=6] - Maximum number of chunks to return.
 * @param {string[]} [opts.preferPaths=[]] - Optional path prefixes to gently boost.
 * @param {string[]} [opts.kinds=[]] - Optional chunk kind filter.
 * @returns {Array<{ chunkId: string, score: number, heading: string, path: string, kind: string, text: string, sha256: string }>}
 */
export function searchDocs(index, query, { limit = 6, preferPaths = [], kinds = [] } = {}) {
  const allChunks = Array.isArray(index?.chunks) ? index.chunks : [];
  const filtered = kinds.length > 0
    ? allChunks.filter((c) => kinds.includes(c.kind))
    : allChunks;
  const expanded = expandQueryForSearch(query);
  const qTokens = Array.from(new Set(tokenize(expanded)));
  if (filtered.length === 0 || qTokens.length === 0) return [];

  const { docs, df, avgDocLen, nDocs } = buildDocStats(filtered);
  const k1 = 1.5;
  const b = 0.75;
  const scored = [];

  for (const { chunk, tf, docLen } of docs) {
    let score = 0;
    for (const tok of qTokens) {
      const freq = tf.get(tok) || 0;
      if (freq <= 0) continue;
      const docFreq = df.get(tok) || 0;
      const idf = Math.log(1 + (nDocs - docFreq + 0.5) / (docFreq + 0.5));
      const denom = freq + k1 * (1 - b + b * (docLen / avgDocLen));
      score += idf * ((freq * (k1 + 1)) / denom);
    }
    if (score <= 0) continue;

    if (preferPaths.length > 0 && preferPaths.some((p) => chunk.path.startsWith(p))) {
      score *= 1.25;
    }

    scored.push({
      chunkId: chunk.chunkId,
      score: Number(score.toFixed(6)),
      heading: chunk.heading,
      path: chunk.path,
      kind: chunk.kind,
      text: chunk.text,
      sha256: chunk.sha256,
    });
  }

  scored.sort((a, b) => (b.score - a.score) || a.chunkId.localeCompare(b.chunkId));
  return scored.slice(0, Math.max(1, Number(limit) || 6));
}
