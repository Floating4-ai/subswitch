/**
 * Deterministic build-time documentation indexer for SUB/SWITCH v4.0.
 *
 * Inputs:  README.md, docs/**\/*.md, examples/**\/*.json
 * Output:  docs/index.json (no builtAt timestamp — byte-identical across rebuilds)
 * Excludes: data/, .env, .git/ (asserted)
 *
 * Zero external dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MIN_CHUNK_CHARS = 80;
const MAX_CHUNK_CHARS = 2000;
const FORBIDDEN_PREFIXES = ['data/', '.env', '.git/'];
const EXCLUDED_FILES = new Set(['docs/launch-article-1.md']);
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-or-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|cf-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,})/g;
const ALLOWLIST_PATTERNS = [/example/i, /placeholder/i, /your[_-]?key/i, /dummy/i, /redacted/i, /synthetic/i];

function normLf(str) {
  return String(str || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function sha256(str) {
  return crypto.createHash('sha256').update(normLf(str), 'utf8').digest('hex');
}

function slugify(heading) {
  const s = String(heading || '')
    .trim()
    .toLowerCase()
    .replace(/`+/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'section';
}

function assertNotExcluded(relPath) {
  const posix = relPath.split(path.sep).join('/');
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (posix === prefix || posix.startsWith(prefix) || posix.includes(`/${prefix}`)) {
      throw new Error(`Forbidden path entered docs index: ${posix}`);
    }
  }
}

export function scanForSecrets(text, relPath) {
  const hits = [];
  const lines = normLf(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (ALLOWLIST_PATTERNS.some((re) => re.test(line))) continue;
    SECRET_RE.lastIndex = 0;
    const m = SECRET_RE.exec(line);
    if (m) hits.push(`${relPath}:${i + 1} (${m[1].slice(0, 8)}...)`);
  }
  return hits;
}

function collectFilesRecursive(baseDir, ext, rootDir, out = []) {
  if (!fs.existsSync(baseDir)) return out;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(baseDir, entry.name);
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (entry.name === 'data' || entry.name === '.git' || entry.name === 'node_modules') continue;
      collectFilesRecursive(full, ext, rootDir, out);
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      if (EXCLUDED_FILES.has(rel)) continue;
      assertNotExcluded(rel);
      out.push(rel);
    }
  }
  return out;
}

function splitLongText(text, maxChars = MAX_CHUNK_CHARS) {
  const clean = text.trim();
  if (clean.length <= maxChars) return [clean];
  const paragraphs = clean.split(/\n{2,}/);
  const parts = [];
  let cur = '';
  for (const para of paragraphs) {
    const candidate = cur ? `${cur}\n\n${para}` : para;
    if (candidate.length <= maxChars) {
      cur = candidate;
    } else {
      if (cur) parts.push(cur);
      if (para.length <= maxChars) {
        cur = para;
      } else {
        for (let i = 0; i < para.length; i += maxChars) {
          parts.push(para.slice(i, i + maxChars));
        }
        cur = '';
      }
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function isStructuredTableRow(text) {
  const lines = text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => l.startsWith('|') && l.endsWith('|'));
}

function chunkMarkdown(relPath, rawContent) {
  const lines = normLf(rawContent).split('\n');
  const chunks = [];
  const usedIds = new Map();

  const pushUnique = (baseId, heading, parentHeading, kind, text) => {
    const body = normLf(text).trim();
    if (!body) return;
    // A short FAQ entry is a complete answer, so it is never dropped.
    if (body.length < MIN_CHUNK_CHARS && kind === 'heading' && relPath !== 'docs/faq.md' && !isStructuredTableRow(body)) return;
    const count = (usedIds.get(baseId) || 0) + 1;
    usedIds.set(baseId, count);
    const chunkId = count === 1 ? baseId : `${baseId}-${count}`;
    chunks.push({
      chunkId,
      path: relPath,
      heading,
      parentHeading: parentHeading || null,
      kind,
      text: body,
      sha256: sha256(body),
    });
  };

  let curHeading = path.basename(relPath, '.md');
  let curAnchor = slugify(curHeading);
  let curParent = null;
  let headingStack = [];
  let bodyLines = [];
  let codeCounter = 0;
  let inFence = false;
  let fenceLang = '';
  let fenceLines = [];

  const flushBody = () => {
    const text = bodyLines.join('\n').trim();
    bodyLines = [];
    if (!text) return;
    const parts = splitLongText(text, MAX_CHUNK_CHARS);
    for (let i = 0; i < parts.length; i += 1) {
      const id = parts.length === 1
        ? `${relPath}#${curAnchor}`
        : `${relPath}#${curAnchor}#part-${i + 1}`;
      pushUnique(id, curHeading, curParent, 'heading', parts[i]);
    }
  };

  for (const line of lines) {
    if (!inFence && /^```/.test(line)) {
      flushBody();
      inFence = true;
      fenceLang = line.slice(3).trim();
      fenceLines = [line];
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      if (/^```\s*$/.test(line)) {
        inFence = false;
        codeCounter += 1;
        const codeText = fenceLines.join('\n');
        fenceLines = [];
        const codeHeading = fenceLang ? `${curHeading} (${fenceLang})` : `${curHeading} (code)`;
        pushUnique(`${relPath}#${curAnchor}#code-${codeCounter}`, codeHeading, curHeading, 'code', codeText);
      }
      continue;
    }
    const hMatch = line.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (hMatch) {
      flushBody();
      const level = hMatch[1].length;
      const title = hMatch[2].replace(/`+/g, '').trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      curParent = headingStack.length > 0 ? headingStack[headingStack.length - 1].title : null;
      headingStack.push({ level, title });
      curHeading = title;
      curAnchor = slugify(title);
      continue;
    }
    bodyLines.push(line);
  }
  if (inFence && fenceLines.length > 0) {
    codeCounter += 1;
    pushUnique(`${relPath}#${curAnchor}#code-${codeCounter}`, `${curHeading} (code)`, curHeading, 'code', fenceLines.join('\n'));
  }
  flushBody();
  return chunks;
}

export function buildDocsIndex(rootDir = process.cwd()) {
  const candidates = [];
  if (fs.existsSync(path.join(rootDir, 'README.md'))) candidates.push('README.md');
  collectFilesRecursive(path.join(rootDir, 'docs'), '.md', rootDir, candidates);
  collectFilesRecursive(path.join(rootDir, 'examples'), '.json', rootDir, candidates);

  const uniquePaths = Array.from(new Set(candidates)).sort((a, b) => a.localeCompare(b));
  const sources = [];
  const chunks = [];
  const secretHits = [];

  for (const relPath of uniquePaths) {
    assertNotExcluded(relPath);
    const full = path.join(rootDir, relPath);
    const raw = normLf(fs.readFileSync(full, 'utf8'));
    secretHits.push(...scanForSecrets(raw, relPath));
    sources.push({ path: relPath, sha256: sha256(raw) });
    if (relPath.startsWith('examples/') && relPath.endsWith('.json')) {
      const name = path.basename(relPath);
      const body = raw.trim();
      chunks.push({
        chunkId: `${relPath}#${slugify(name)}`,
        path: relPath,
        heading: name,
        parentHeading: 'examples',
        kind: 'example',
        text: body,
        sha256: sha256(body),
      });
    } else {
      chunks.push(...chunkMarkdown(relPath, raw));
    }
  }

  if (secretHits.length > 0) {
    throw new Error(`Secret-like material detected in docs index inputs: ${secretHits.join(', ')}`);
  }

  chunks.sort((a, b) => a.chunkId.localeCompare(b.chunkId));
  return {
    version: 1,
    sources,
    chunks,
  };
}

export function serializeDocsIndex(index) {
  return `${JSON.stringify(index, null, 2)}\n`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const index = buildDocsIndex(rootDir);
  const outPath = path.join(rootDir, 'docs', 'index.json');
  fs.writeFileSync(outPath, serializeDocsIndex(index), 'utf8');
  console.log(`[build-docs-index] Wrote ${index.chunks.length} chunk(s) from ${index.sources.length} source(s) to ${outPath}`);
}
