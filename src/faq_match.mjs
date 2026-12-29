/**
 * Finds the checked FAQ entry that answers a question, so it can be shown word for word
 * without a model. Returns null unless one entry is a clear match. Zero dependencies.
 */
const FAQ_PATH = 'docs/faq.md';
const STOP = new Set('a an the and or but of to in on at by for from with as is are was be do does did i you it its my me we our they this that these those what which who how when where can could should would will if so then than there here have has had not no any some about into out up just get got put give use using used want need make makes mean means tell say subswitch sub switch please really like im whats actually exactly'.split(' '));
const SYN = {
  boot: 'start', launch: 'start', begin: 'start', password: 'admin_password', login: 'admin_password', keys: 'key', apikey: 'key', credentials: 'key', credential: 'key', emails: 'email', mail: 'email', mails: 'email', smtp: 'email', alerts: 'alert', digest: 'summary', price: 'pricing', prices: 'pricing', priced: 'pricing', bill: 'cost', spend: 'cost', spending: 'cost', costs: 'cost', expensive: 'cost', pictures: 'image', picture: 'image', images: 'image', photo: 'image', photos: 'image', claude: 'anthropic', prometheus: 'metrics', upgrade: 'update', updating: 'update', invalid: 'valid', broken: 'working', recipients: 'recipient', multiple: 'several', edit: 'change', modify: 'change', fails: 'fail', failed: 'fail', response: 'answer', responses: 'answer', poll: 'check', polls: 'check', polling: 'check', diff: 'difference', forbid: 'block', blocks: 'block', deny: 'block', denied: 'block', allowed: 'allow', schemas: 'schema', judged: 'judge', judges: 'judge', providers: 'provider', lanes: 'lane', models: 'model', channel: 'lane', channels: 'lane', suggestion: 'suggest', suggested: 'suggest', suggestions: 'suggest', stats: 'counters', counter: 'counters', statistics: 'counters', rows: 'row', undo: 'undo', undone: 'undo',
};
const stem = (t) => (t.length > 4 && !/[_.\-\d]/.test(t) ? t.replace(/(ing|ied|ed|es|s|y)$/, '') : t);

function terms(text) {
  const out = [];
  for (const raw of String(text || '').match(/[A-Za-z0-9_][A-Za-z0-9_.\-/]*[A-Za-z0-9_]|[A-Za-z0-9]/g) || []) {
    const low = raw.toLowerCase();
    if (STOP.has(low)) continue;
    const id = /[a-z][A-Z]|_|^x-switch|^\/|\d{3}/.test(raw);
    out.push({ t: id ? low : stem(SYN[low] || low), id });
    for (const part of raw.split(/[_.\-/]|(?<=[a-z])(?=[A-Z])/)) {
      const p = part.toLowerCase();
      if (p !== low && p.length > 2 && !STOP.has(p)) out.push({ t: stem(SYN[p] || p), id: false });
    }
  }
  return out;
}

const cache = new WeakMap();
function faqStats(index) {
  if (cache.has(index)) return cache.get(index);
  const list = (index?.chunks || []).filter((c) => c.path === FAQ_PATH && c.kind !== 'code').map((c) => {
    const tf = new Map();
    const titleTerms = new Set();
    for (const { t } of terms(c.heading)) { tf.set(t, (tf.get(t) || 0) + 2.5); titleTerms.add(t); }
    for (const { t } of terms(c.text)) tf.set(t, (tf.get(t) || 0) + 1);
    return { c, tf, titleTerms, len: [...tf.values()].reduce((a, b) => a + b, 0) };
  });
  const df = new Map();
  for (const p of list) for (const t of p.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const stats = { list, df, avg: list.reduce((a, p) => a + p.len, 0) / Math.max(1, list.length) };
  cache.set(index, stats);
  return stats;
}

// "turn off X" must not get the entry about turning X on, and the other way round.
const OFF = /\b(turn(ed|ing)? (\S+ ){0,3}off|switch(ed|ing)? (\S+ ){0,3}off|disabl\w*|deactivat\w*)\b/i;
const ON = /\b(turn(ed|ing)? (\S+ ){0,3}on|switch(ed|ing)? (\S+ ){0,3}on|enabl\w*|activat\w*)\b/i;
const opposite = (q, title) => (OFF.test(q) && ON.test(title) && !OFF.test(title)) || (ON.test(q) && OFF.test(title) && !ON.test(title));

/** Ranks FAQ entries. `cover` is the share of the words in the question that the entry contains. */
export function rankFaq(index, question, limit = 3) {
  const { list, df, avg } = faqStats(index);
  const q = new Map();
  for (const { t, id } of terms(question)) q.set(t, Math.max(q.get(t) || 0, id ? 2.2 : 1));
  if (list.length === 0 || q.size === 0) return [];
  const n = list.length;
  const idf = (t) => Math.log(1 + (n - (df.get(t) || 0) + 0.5) / ((df.get(t) || 0) + 0.5));
  const all = [...q].reduce((a, [t, w]) => a + w * idf(t), 0);
  return list.map((p) => {
    let score = 0; let covered = 0; let title = 0;
    for (const [t, w] of q) {
      const f = p.tf.get(t);
      if (!f) continue;
      score += w * idf(t) * ((f * 2.3) / (f + 1.3 * (0.4 + 0.6 * (p.len / avg))));
      covered += w * idf(t);
      if (p.titleTerms.has(t)) title += w * idf(t);
    }
    const titleSize = [...p.titleTerms].reduce((a, t) => a + idf(t), 0) || 1;
    return { chunk: p.c, score, cover: covered / all, title: title / all, titleHit: Math.min(1, title / titleSize) };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score || a.chunk.chunkId.localeCompare(b.chunk.chunkId)).slice(0, limit);
}

const plain = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9_/-]+/g, ' ').trim();

export function matchFaq(index, question) {
  const same = faqStats(index).list.find((p) => plain(p.c.heading) === plain(question));
  if (same) return { chunk: same.c, score: 100, cover: 1, title: 1, titleHit: 1 };
  const [a, b] = rankFaq(index, question, 2);
  if (!a || opposite(String(question), a.chunk.heading)) return null;
  const lead = b ? b.score / a.score : 0;
  const versus = /\b(difference|vs|versus|compared?)\b/i.test(String(question));
  const strongTitle = a.title >= 0.6 && a.titleHit >= 0.4;
  const clear = a.cover >= (versus ? 0.95 : 0.8) && a.title >= 0.4 && lead <= 0.7;
  // The question holds the whole title and little else, for example "What does costPreview include?".
  const wholeTitle = !versus && a.score >= 10 && a.title >= 0.55 && a.titleHit >= 0.95 && lead <= 0.73;
  if (wholeTitle) return a;
  if (a.score < 4 || !((strongTitle && a.cover >= (versus ? 0.95 : 0.8) && lead <= 0.9) || clear)) return null;
  return a;
}

/** The best entry if it is clearly about the question, although not certain enough to skip the model. */
export function closestFaq(index, question) {
  const [a] = rankFaq(index, question, 1);
  const versus = /\b(difference|vs|versus|compared?)\b/i.test(String(question));
  return a && !opposite(String(question), a.chunk.heading) && a.score >= 4 && a.cover >= (versus ? 0.95 : 0.6) && a.title >= 0.4 && a.titleHit >= 0.5 ? a.chunk : null;
}

/** Titles that may help when there is no answer. Empty for questions about something else. */
export function relatedFaq(index, question, limit = 2) {
  return rankFaq(index, question, limit).filter((h) => h.score >= 5 && h.cover >= 0.35 && h.title >= 0.25).map((h) => String(h.chunk.heading).replace(/[*\[\]]/g, ''));
}

/** The entry without its heading line. */
export function faqText(chunk) {
  return String(chunk?.text || '').replace(/^#{1,6}[^\n]*\n+/, '').trim();
}
