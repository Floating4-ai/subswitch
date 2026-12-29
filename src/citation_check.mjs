/**
 * Pure citation verification for SUB/SWITCH v4.0+ documentation assistant.
 *
 * Enforces:
 *   - Every [chunkId] must exist in the retrieved chunk set (not just the index).
 *   - Chunk sha256 must match the committed index entry.
 *   - Any quoted text immediately paired with a citation must appear verbatim
 *     in the cited chunk after CRLF -> LF and whitespace collapse.
 *   - Exact identifier matching for x-switch-* headers mentioned in the answer.
 *
 * Zero external dependencies.
 */

const CITATION_RE = /\[`?([A-Za-z0-9_./-]+#[A-Za-z0-9_./#-]+)`?\]/g;
const HEADER_ID_RE = /\bx-switch-[a-z0-9-]+\b/gi;

function normalizeWhitespace(str) {
  return String(str || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

function canonicalizeChunkId(rawId) {
  return String(rawId || '')
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/\s+/g, '');
}

/**
 * Small models copy the word "chunkId" or put two ids in one pair of brackets.
 * That is a spelling matter, not a wrong source, so it is put right before the check.
 */
export function normalizeCitations(answer) {
  return String(answer || '').replace(/\[([^[\]\n]{3,600})\]/g, (whole, inner) => {
    const ids = inner.split(/\s*[,;]\s*/).map((s) => s.replace(/^\s*chunk[ _-]?ids?\s*[:=]\s*/i, '').replace(/^[`\s]+|[`\s]+$/g, ''));
    return ids.every((s) => /^[A-Za-z0-9_./-]+#[A-Za-z0-9_./#-]+$/.test(s)) ? ids.map((s) => `[${s}]`).join(' ') : whole;
  });
}

/** The model says that it does not know, also when it wraps that in other words. */
export function saysInsufficient(answer) {
  return /INSUFFICIENT[_ ]CONTEXT/.test(answer)
    || /\b(provided|given|supplied|available)\s+(context|chunks?|excerpts?)\s+(does not|doesn['’]t|do not|don['’]t)\b/i.test(answer)
    || /\bcontext (does not|doesn['’]t) (mention|contain|cover|specify|include|say|state|provide)\b/i.test(answer);
}

function resolveRetrievedChunk(chunkId, retrievedMap) {
  const exact = retrievedMap.get(chunkId);
  if (exact) return { resolvedId: chunkId, chunk: exact };
  if (retrievedMap.has(`docs/${chunkId}`)) return { resolvedId: `docs/${chunkId}`, chunk: retrievedMap.get(`docs/${chunkId}`) };
  const prefix = `${chunkId}#part-`;
  const candidates = [];
  for (const [key, val] of retrievedMap.entries()) {
    if (key.startsWith(prefix)) candidates.push([key, val]);
  }
  if (candidates.length >= 1) {
    candidates.sort((a, b) => a[0].localeCompare(b[0]));
    return { resolvedId: candidates[0][0], chunk: candidates[0][1] };
  }
  return { resolvedId: chunkId, chunk: null };
}

/**
 * Verify citations inside a generated answer against the retrieved set and committed index.
 *
 * @param {string} answer - Raw LLM answer text.
 * @param {Array<object>} retrievedChunks - Chunks supplied to the prompt for this request.
 * @param {object} index - Committed docs/index.json object ({ chunks }).
 * @returns {{
 *   verified: boolean,
 *   insufficient: boolean,
 *   unverifiedReason: string | null,
 *   citations: Array<{ chunkId: string, valid: boolean, reason: string }>,
 *   strippedAnswer: string,
 * }}
 */
export function verifyCitations(answer, retrievedChunks = [], index = null) {
  const raw = normalizeCitations(answer).trim();
  const unknown = saysInsufficient(raw);
  if (!raw || unknown) {
    return {
      verified: false,
      insufficient: unknown,
      unverifiedReason: unknown ? 'insufficient_context' : 'empty_answer',
      citations: [],
      strippedAnswer: '',
    };
  }

  const retrievedMap = new Map();
  for (const c of (Array.isArray(retrievedChunks) ? retrievedChunks : [])) {
    if (c && c.chunkId) retrievedMap.set(canonicalizeChunkId(c.chunkId), c);
  }
  const indexMap = new Map();
  for (const c of (Array.isArray(index?.chunks) ? index.chunks : [])) {
    if (c && c.chunkId) indexMap.set(canonicalizeChunkId(c.chunkId), c);
  }

  const seen = new Set();
  const citations = [];
  const invalidIds = new Set();
  const combinedValidText = [];

  CITATION_RE.lastIndex = 0;
  let match;
  while ((match = CITATION_RE.exec(raw)) !== null) {
    const rawId = canonicalizeChunkId(match[1]);
    const { resolvedId, chunk: retChunk } = resolveRetrievedChunk(rawId, retrievedMap);
    if (seen.has(resolvedId)) continue;
    seen.add(resolvedId);

    if (!retChunk) {
      citations.push({ chunkId: rawId, valid: false, reason: 'not_in_retrieved_set' });
      invalidIds.add(rawId);
      continue;
    }

    if (indexMap.size > 0) {
      const idxChunk = indexMap.get(resolvedId);
      if (!idxChunk) {
        citations.push({ chunkId: resolvedId, valid: false, reason: 'not_in_index' });
        invalidIds.add(resolvedId);
        continue;
      }
      if (retChunk.sha256 && idxChunk.sha256 && retChunk.sha256 !== idxChunk.sha256) {
        citations.push({ chunkId: resolvedId, valid: false, reason: 'sha256_mismatch' });
        invalidIds.add(resolvedId);
        continue;
      }
    }

    const before = raw.slice(Math.max(0, match.index - 240), match.index);
    const quoteMatch = before.match(/"([^"]{8,220})"\s*$/);
    if (quoteMatch) {
      const normQuote = normalizeWhitespace(quoteMatch[1]);
      const normChunk = normalizeWhitespace(retChunk.text);
      if (!normChunk.includes(normQuote)) {
        citations.push({ chunkId: resolvedId, valid: false, reason: 'quote_not_found' });
        invalidIds.add(resolvedId);
        continue;
      }
    }

    citations.push({ chunkId: resolvedId, valid: true, reason: 'ok' });
    combinedValidText.push(normalizeWhitespace(`${retChunk.heading || ''} ${retChunk.text}`).toLowerCase());
  }

  let strippedAnswer = raw;
  for (const badId of invalidIds) {
    const escaped = badId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    strippedAnswer = strippedAnswer.replace(new RegExp(`\\s*\\[\`?${escaped}\`?\\]`, 'g'), '');
  }
  strippedAnswer = strippedAnswer.replace(/[ \t]{2,}/g, ' ').trim();

  const validCitations = citations.filter((c) => c.valid);
  const validCorpus = combinedValidText.join(' ');
  // A header name inside a citation ID is part of the ID, not a claim.
  const answerHeaders = raw.replace(/\[[^\]\n]*#[^\]\n]*\]/g, ' ').match(HEADER_ID_RE) || [];
  let headerMismatch = false;
  let mismatchedHeader = '';
  if (validCitations.length > 0 && answerHeaders.length > 0) {
    for (const h of answerHeaders) {
      if (!validCorpus.includes(h.toLowerCase())) {
        headerMismatch = true;
        mismatchedHeader = h;
        break;
      }
    }
  }

  const verified = validCitations.length > 0 && invalidIds.size === 0 && !headerMismatch;
  let unverifiedReason = null;
  if (!verified) {
    if (citations.length === 0) unverifiedReason = 'no_citations_present';
    else if (invalidIds.size > 0) {
      const firstBad = citations.find((c) => !c.valid);
      unverifiedReason = firstBad ? `${firstBad.reason} (${firstBad.chunkId})` : 'invalid_citation';
    } else if (headerMismatch) {
      unverifiedReason = `header_mismatch (${mismatchedHeader})`;
    }
  }
  return {
    verified,
    insufficient: false,
    unverifiedReason,
    citations,
    strippedAnswer,
  };
}
