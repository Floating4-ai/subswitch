/**
 * People who may use the dashboard, their roles and their logins. No dependencies.
 * Passwords are stored as scrypt hashes and logins as SHA-256 hashes, so the file alone lets nobody in.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };
export const ROLES = ['viewer', 'operator', 'admin'];
export const COOKIE = 'subswitch_login';
export const MIN_PASSWORD = 10;
const IDLE_MS = 7 * 86_400_000;
const MAX_MS = 30 * 86_400_000;
const FORGET_WRONG_MS = 3_600_000;
const ENV_ADMIN = 'env:admin';
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._@-]{1,39}$/u;

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const nameKey = (name) => String(name || '').normalize('NFKC').trim().toLowerCase();

export const roleAtLeast = (role, wanted) => ROLES.indexOf(role) >= ROLES.indexOf(wanted) && ROLES.indexOf(role) >= 0;

/** Reads and writes the accounts file. It stays readable for its owner only, also when root writes it. */
export function accountsFile(filePath) {
  const read = () => {
    let stat;
    try { stat = fs.statSync(filePath); } catch (err) {
      if (err.code === 'ENOENT') return { mark: 'none', data: null };
      throw err;
    }
    // A damaged file must stop the start. Treating it as empty would offer the setup page to a stranger.
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!data || !Array.isArray(data.users)) throw new Error(`${filePath} is not a valid accounts file`);
    return { mark: `${stat.mtimeMs}:${stat.size}:${stat.ino}`, data };
  };
  return {
    read,
    mark: () => { try { const s = fs.statSync(filePath); return `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return 'none'; } },
    write(data) {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      if (process.getuid?.() === 0) { const d = fs.statSync(dir); fs.chownSync(tmp, d.uid, d.gid); }
      fs.renameSync(tmp, filePath);
    },
  };
}

export function createAccounts({ store, envPassword = () => '', now = () => Date.now(), maxParallelChecks = 4 } = {}) {
  let { mark, data } = store.read();
  data ||= { version: 1, users: [], logins: [] };
  data.logins ||= [];
  let setupCode = '';
  let checking = 0;
  const wrong = new Map(); // "name|address" → { n, until }

  // The command that resets a password writes the same file, so look whether it is newer.
  const sync = () => {
    const m = store.mark();
    if (m === mark || m === 'none') return;
    const next = store.read();
    if (next.data) { data = next.data; data.logins ||= []; mark = next.mark; }
  };
  const save = () => { store.write(data); mark = store.mark(); };
  const open = () => data.users.filter((u) => !u.closedAt);
  const byName = (name) => data.users.find((u) => nameKey(u.name) === nameKey(name));
  const admins = () => open().filter((u) => u.role === 'admin');
  const publicUser = (u) => ({ id: u.id, name: u.name, role: u.role });

  async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    return { salt, hash: (await scrypt(String(password).normalize('NFKC'), salt, 32, SCRYPT)).toString('hex') };
  }
  function checkPasswordRule(password, name = '') {
    const p = String(password || '');
    if (p.length < MIN_PASSWORD) throw fail(`The password needs at least ${MIN_PASSWORD} characters.`);
    if (p.length > 200) throw fail('The password is too long.');
    if (nameKey(p) === nameKey(name) || /^(.)\1+$/.test(p)) throw fail('That password is too easy to guess.');
  }
  function checkName(name) {
    const n = String(name || '').normalize('NFKC').trim();
    if (!NAME_RE.test(n)) throw fail('A name has 2 to 40 letters or numbers. Spaces, dots and dashes are fine.');
    const taken = byName(n);
    if (taken) throw fail(taken.closedAt ? 'This name belongs to a closed account. Open that account again, or choose another name.' : 'This name is taken.', 409);
    return n;
  }
  const checkRole = (role) => { if (!ROLES.includes(role)) throw fail('Unknown role.'); return role; };

  // --- Wrong guesses: five are free, then each one waits longer, up to 15 minutes.
  // After an hour without a wrong one they are forgotten, or old typos would add up for everyone behind one proxy. ---
  const guard = (key, free, longest = 900_000) => {
    let w = wrong.get(key);
    if (w && now() - Math.max(w.at, w.until) > FORGET_WRONG_MS) { wrong.delete(key); w = null; }
    if (w && w.until > now()) throw fail(`Too many wrong passwords. Try again in ${Math.ceil((w.until - now()) / 1000)} seconds.`, 429);
    return () => {
      const n = (wrong.get(key)?.n || 0) + 1;
      wrong.delete(key);
      wrong.set(key, { n, at: now(), until: n < free ? 0 : now() + Math.min(longest, 30_000 * 2 ** (n - free)) });
      // Full? Forget one that nobody is waiting for, so that a flood of names cannot end somebody's waiting time.
      if (wrong.size > 2000) wrong.delete([...wrong].find(([, x]) => x.until <= now())?.[0] ?? wrong.keys().next().value);
    };
  };

  async function checkLogin(name, password, address) {
    sync();
    const key = `${nameKey(name).slice(0, 60)}|${address}`;
    const miss = guard(key, 5);
    // Behind a reverse proxy everyone shares one address, so this wait stays short: it slows a guesser, and locks nobody out for long.
    const missAddress = guard(`*|${address}`, 50, 30_000);
    if (checking >= maxParallelChecks) throw fail('Many logins at once. Try again in a moment.', 429);
    checking += 1;
    let user = null;
    try {
      const u = byName(name);
      // An unknown name takes as long as a known one, so that nobody can find out who has an account.
      const { hash } = await hashPassword(String(password || '').slice(0, 200), u?.salt || 'none');
      if (u && !u.closedAt && same(hash, u.hash)) user = u;
      const env = envPassword();
      if (!user && env && nameKey(name) === 'admin' && same(password, env)) user = { id: ENV_ADMIN, name: 'admin', role: 'admin' };
    } finally { checking -= 1; }
    if (!user) { miss(); missAddress(); throw fail('Wrong name or password.', 401); }
    wrong.delete(key);
    return user;
  }

  function startLogin(user) {
    const token = crypto.randomBytes(32).toString('base64url');
    const t = now();
    const mine = data.logins.filter((l) => l.user === user.id).sort((a, b) => b.seen - a.seen).slice(0, 19);
    data.logins = [...data.logins.filter((l) => l.user !== user.id && t - l.seen < IDLE_MS && t - l.start < MAX_MS), ...mine,
      { key: sha(token), user: user.id, start: t, seen: t, ...(user.id === ENV_ADMIN ? { env: sha(`login:${envPassword()}`) } : {}) }];
    save();
    return token;
  }

  function userOf(token) {
    if (!token) return null;
    sync();
    const l = data.logins.find((x) => x.key === sha(token));
    const t = now();
    if (!l || t - l.seen >= IDLE_MS || t - l.start >= MAX_MS) return null;
    let user;
    if (l.user === ENV_ADMIN) {
      if (!envPassword() || l.env !== sha(`login:${envPassword()}`)) return null;
      user = { id: ENV_ADMIN, name: 'admin', role: 'admin' };
    } else {
      const u = data.users.find((x) => x.id === l.user);
      if (!u || u.closedAt) return null;
      user = publicUser(u);
    }
    if (t - l.seen > 3_600_000) { l.seen = t; try { save(); } catch { /* the login still works */ } }
    return user;
  }

  const target = (id) => { const u = data.users.find((x) => x.id === id); if (!u) throw fail('There is no such account.', 404); return u; };
  const keepAnAdmin = (u) => {
    if (u.role === 'admin' && !u.closedAt && admins().length === 1 && !envPassword()) throw fail('This is the last admin. Make someone else an admin first.', 409);
  };
  const endLogins = (id, except = '') => { data.logins = data.logins.filter((l) => l.user !== id || l.key === except); };

  async function create({ name, role, password }) {
    const n = checkName(name);
    checkRole(role);
    checkPasswordRule(password, n);
    const secret = await hashPassword(password);
    sync();
    if (byName(n)) throw fail('This name is taken.', 409);
    const u = { id: crypto.randomUUID(), name: n, role, ...secret, createdAt: new Date(now()).toISOString() };
    data.users.push(u);
    save();
    return u;
  }

  return {
    needsSetup: () => { sync(); return admins().length === 0 && !envPassword(); },
    setupCode() {
      if (!setupCode) {
        const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        setupCode = Array.from({ length: 12 }, (_, i) => (i && i % 4 === 0 ? '-' : '') + abc[crypto.randomInt(abc.length)]).join('');
      }
      return setupCode;
    },
    async setup({ code, name, password }, address) {
      const miss = guard(`setup|${address}`, 5);
      const clean = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!this.needsSetup()) throw fail('subswitch already has an admin. Log in.', 409);
      if (!setupCode || !same(clean(code), clean(setupCode))) { miss(); throw fail('That code is not right. It is in the log of subswitch.', 401); }
      const u = await create({ name, role: 'admin', password });
      setupCode = '';
      return { user: publicUser(u), token: startLogin(u) };
    },
    async login({ name, password }, address) {
      const u = await checkLogin(name, password, address);
      return { user: publicUser(u), token: startLogin(u) };
    },
    /** For the audit log. People type a password into the name field by mistake, so only known names are written down. */
    knownName: (name) => byName(name)?.name || (nameKey(name) === 'admin' ? 'admin' : 'unknown name'),
    logout(token) { data.logins = data.logins.filter((l) => l.key !== sha(token)); save(); },
    userOf,
    /** A script that sends the admin password with every request. Wrong ones are slowed down too. */
    script(isRight, address) {
      let miss;
      try { miss = guard(`script|${address}`, 20); } catch { return false; }
      if (isRight()) { wrong.delete(`script|${address}`); return true; }
      miss();
      return false;
    },
    list() {
      sync();
      return data.users.map((u) => ({ ...publicUser(u), createdAt: u.createdAt, closedAt: u.closedAt || null, lastSeen: Math.max(0, ...data.logins.filter((l) => l.user === u.id).map((l) => l.seen)) || null }));
    },
    create: async (input) => publicUser(await create(input)),
    setRole(id, role) { sync(); const u = target(id); checkRole(role); if (role !== 'admin') keepAnAdmin(u); u.role = role; save(); return publicUser(u); },
    close(id) { sync(); const u = target(id); keepAnAdmin(u); u.closedAt = new Date(now()).toISOString(); endLogins(id); save(); return publicUser(u); },
    reopen(id) { sync(); const u = target(id); delete u.closedAt; save(); return publicUser(u); },
    async setPassword(id, password) {
      sync();
      checkPasswordRule(password, target(id).name);
      const secret = await hashPassword(password);
      sync();
      const u = target(id);
      Object.assign(u, secret);
      endLogins(id);
      save();
      return publicUser(u);
    },
    async changeOwnPassword(user, { current, next }, token, address) {
      if (user.id === ENV_ADMIN) throw fail('This login uses ADMIN_PASSWORD. Change it in the .env file, or create an account of your own.');
      await checkLogin(user.name, current, address);
      checkPasswordRule(next, user.name);
      const secret = await hashPassword(next);
      const u = target(user.id);
      Object.assign(u, secret);
      endLogins(u.id, sha(token));
      save();
    },
    /** For the command on the server: sets the password of an account, and creates it if needed. */
    async rescue(name, password) {
      const u = byName(name);
      if (!u) { await create({ name, role: 'admin', password }); return 'created'; }
      checkPasswordRule(password, u.name);
      Object.assign(u, await hashPassword(password), { role: 'admin' });
      delete u.closedAt;
      endLogins(u.id);
      save();
      return 'reset';
    },
  };
}

export function readCookie(req, name = COOKIE) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

export function loginCookie(req, token) {
  const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || Boolean(req.socket?.encrypted);
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? MAX_MS / 1000 : 0}${https ? '; Secure' : ''}`;
}

/** True when a browser says that another website sent this request. Scripts send neither header. */
export function fromAnotherSite(req) {
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = String(req.headers.origin || '');
  if (!origin) return false;
  try {
    const host = new URL(origin).host.toLowerCase();
    return ![req.headers.host, req.headers['x-forwarded-host']].some((h) => String(h || '').split(',')[0].trim().toLowerCase() === host);
  } catch { return true; }
}

const VIEWER = [
  'GET /', 'GET /health', 'GET /api/health', 'GET /api/events/stream', 'GET /api/explore', 'GET /api/explain', 'GET /metrics',
  'GET /api/ledger/status', 'GET /api/assistant/search', 'GET /api/assistant/doc', 'POST /api/assistant/state', 'POST /api/assistant/ask',
];
const OPERATOR = [
  'POST /api/reset-cooldowns', 'POST /api/toggle-bypass', 'POST /api/test-model', 'POST /api/debug/test-target', 'POST /api/debug/route',
  'POST /api/assistant/suggest-config', 'POST /api/config/validate', 'GET /api/tool-calls', 'GET /api/audit/verify',
];
/** The role that a request needs. Everything that is not listed needs an admin, also routes that are added later. */
export function neededRole(method, urlPath) {
  const key = `${method === 'HEAD' ? 'GET' : method} ${urlPath}`;
  if (VIEWER.includes(key)) return 'viewer';
  if (OPERATOR.includes(key) || (method === 'GET' && /^\/api\/(?:tool-calls\/[^/]+|debug\/trace\/[0-9a-f]{32})$/i.test(urlPath))) return 'operator';
  return 'admin';
}
