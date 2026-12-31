import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSwitchProxy } from '../src/proxy.mjs';
import { accountsFile, createAccounts, neededRole, roleAtLeast } from '../src/accounts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PW = 'a long password 1';

async function world(fn, { adminPassword = '', clock = { t: Date.now() } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-acc-'));
  const file = path.join(dir, 'accounts.json');
  const auditFilePath = path.join(dir, 'audit.jsonl');
  const log = [];
  const saved = { config: 0, upstream: 0 };
  const start = async () => {
    const s = createSwitchProxy({
      initialConfig: { providers: [{ id: 'gemini' }], lanes: [{ id: 'dj', isDefault: true, models: ['gemini:a'] }], alerts: { smtpUser: 'owner@example.org' } },
      initialSecrets: { GOOGLE_GENERATIVE_AI_API_KEY: 'AIzaSECRETKEY1234567890', ...(adminPassword ? { ADMIN_PASSWORD: adminPassword } : {}) }, adminPassword, auditFilePath,
      createAccountsFor: (envPassword) => createAccounts({ store: accountsFile(file), envPassword, now: () => clock.t }),
      onSaveConfig: () => { saved.config += 1; }, logger: { log: (m) => log.push(m), warn() {}, error() {} },
      fetchImpl: async () => { saved.upstream += 1; return new Response('{"choices":[{"message":{"content":"SECRET ANSWER"},"finish_reason":"stop"}]}', { headers: { 'content-type': 'application/json' } }); },
    });
    await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
    return s;
  };
  let s = await start();
  const api = {
    dir, file, log, saved, clock, auditFilePath,
    async restart() { s.server.close(); s.server.closeAllConnections(); s = await start(); },
    async call(method, p, { cookie, body, headers = {} } = {}) {
      const r = await fetch(`http://127.0.0.1:${s.server.address().port}${p}`, { method, redirect: 'manual', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
      if ((r.headers.get('content-type') || '').includes('event-stream')) { await r.body.cancel(); return { status: r.status, text: '', headers: r.headers }; }
      const text = await r.text();
      let json = null; try { json = JSON.parse(text); } catch { /* a page */ }
      return { status: r.status, text, json, headers: r.headers, cookie: String(r.headers.get('set-cookie') || '').split(';')[0] };
    },
    url: async () => `http://127.0.0.1:${s.server.address().port}`,
    code: () => /setup code: (\S+)/.exec(log.join('\n'))?.[1],
    async setup(name = 'Isaac') { const r = await api.call('POST', '/api/setup', { body: { code: api.code(), name, password: PW } }); assert.equal(r.status, 200, r.text); return r.cookie; },
    login: (name, password = PW) => api.call('POST', '/api/login', { body: { name, password } }),
    async user(admin, name, role) { const r = await api.call('POST', '/api/users', { cookie: admin, body: { action: 'create', name, role, password: PW } }); assert.equal(r.status, 200, r.text); return (await api.login(name)).cookie; },
  };
  try { await fn(api); } finally { s.server.close(); s.server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Every address behind the login, read from the source, so that a new one cannot be forgotten. */
function protectedRoutes() {
  const src = fs.readFileSync(path.join(root, 'src', 'proxy.mjs'), 'utf8');
  const after = src.slice(src.indexOf('if (!checkAccess(req, res, urlPath)) return;\n\n    if (req.method'));
  assert.ok(after.length > 1000);
  const routes = [...after.matchAll(/req\.method === '(\w+)' && \(?urlPath === '([^']+)'/g)].map((m) => [m[1], m[2]]);
  routes.push(['GET', `/api/debug/trace/${'a'.repeat(32)}`], ['GET', '/api/tool-calls/x'], ['GET', '/api/users'], ['POST', '/api/users'], ['POST', '/api/me/password'], ['PUT', '/api/config'], ['DELETE', '/api/config'], ['GET', '/api/does-not-exist'], ['GET', '//api/config'], ['GET', '/api/config/'], ['POST', '/API/config']);
  routes.push(['GET', '/health']);
  // Whatever the way an address is compared in the source, it has to be in this list.
  const compared = [...after.matchAll(/urlPath (?:===|==) '([^']+)'/g)].map((m) => m[1]);
  assert.ok(compared.length > 25, `${compared.length} addresses found`);
  assert.deepEqual(compared.filter((p) => !routes.some((r) => r[1] === p)), []);
  assert.equal([...after.matchAll(/urlPath\.(?:match|startsWith|endsWith|includes)\(/g)].length, 2, 'a new pattern address: add an example of it above');
  return routes;
}

test('without a login every address behind it refuses, before and after the first admin exists', async () => {
  await world(async (w) => {
    for (const phase of ['no admin yet', 'with an admin']) {
      if (phase === 'with an admin') await w.setup();
      for (const [method, p] of protectedRoutes()) {
        for (const headers of [{}, { authorization: 'Bearer x' }, { authorization: `Basic ${Buffer.from('admin:').toString('base64')}` }, { cookie: 'subswitch_login=' }, { cookie: 'subswitch_login=undefined' }, { 'x-forwarded-for': '127.0.0.1' }]) {
          const r = await w.call(method, p, { headers, body: method === 'GET' ? undefined : {} });
          assert.ok([401, 405].includes(r.status), `${phase}: ${method} ${p} ${JSON.stringify(headers)} → ${r.status}`);
          assert.doesNotMatch(r.text, /gemini|owner@|AIza/);
        }
      }
      const page = await w.call('GET', '/', { headers: { accept: 'text/html' } });
      assert.equal(page.status, 302);
      assert.equal(page.headers.get('location'), '/login');
    }
    assert.equal(w.saved.config, 0);
    const health = await w.call('GET', '/health?format=json');
    assert.deepEqual(Object.keys(health.json), ['ok', 'system']);
  });
});

test('apps never need a login, not even before the first admin exists', async () => {
  await world(async (w) => {
    const r = await w.call('POST', '/v1/chat/completions', { body: { model: 'dj', messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(r.status, 200);
    assert.equal((await w.call('GET', '/v1/models')).status, 200);
  });
});

test('nobody gets more than the role allows', async () => {
  await world(async (w) => {
    const admin = await w.setup();
    await w.call('POST', '/v1/chat/completions', { body: { model: 'dj', messages: [{ role: 'user', content: 'SECRET QUESTION' }] } });
    const who = { viewer: await w.user(admin, 'Vera', 'viewer'), operator: await w.user(admin, 'Otto', 'operator') };
    for (const [role, cookie] of Object.entries(who)) {
      for (const [method, p] of protectedRoutes()) {
        if (p === '/api/me/password') continue;
        const needs = neededRole(method, p);
        if (roleAtLeast(role, needs)) continue;
        const r = await w.call(method, p, { cookie, body: method === 'GET' ? undefined : { action: 'role', role: 'admin' } });
        assert.ok([403, 405].includes(r.status), `${role}: ${method} ${p} → ${r.status}`);
      }
      assert.equal((await w.call('GET', '/api/health', { cookie })).status, 200);
    }
    assert.equal(w.saved.config, 0);
    const seen = { viewer: await w.call('GET', '/api/health', { cookie: who.viewer }), operator: await w.call('GET', '/api/health', { cookie: who.operator }), admin: await w.call('GET', '/api/health', { cookie: admin }) };
    assert.match(seen.admin.text, /SECRET QUESTION/);
    assert.match(seen.admin.text, /owner@example\.org/);
    assert.match(seen.operator.text, /SECRET QUESTION/);
    assert.doesNotMatch(seen.viewer.text, /SECRET (QUESTION|ANSWER)/, 'a viewer does not see what apps ask');
    for (const r of ['viewer', 'operator']) assert.doesNotMatch(seen[r].text, /owner@example\.org|maskedApiKey|AIza/, r);
  });
});

test('another website cannot send changes, not even with a valid login', async () => {
  await world(async (w) => {
    const cookie = await w.setup();
    const bad = [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }, { origin: 'null' }, { origin: 'http://127.0.0.1:1' }];
    for (const h of bad) {
      for (const p of ['/api/config', '/api/reset-cooldowns', '/api/users', '/api/login', '/api/setup', '/api/logout', '/api/me/password']) {
        const r = await w.call('POST', p, { cookie, headers: { ...h, 'content-type': 'text/plain' }, body: '{"defaultCooldownMs":1}' });
        assert.equal(r.status, 403, `${p} ${JSON.stringify(h)}`);
      }
    }
    assert.equal(w.saved.config, 0);
    assert.equal((await w.call('POST', '/api/reset-cooldowns', { cookie, headers: { 'sec-fetch-site': 'same-origin' }, body: {} })).status, 200);
    assert.equal((await w.call('POST', '/api/reset-cooldowns', { cookie, headers: { origin: 'https://switch.example', 'x-forwarded-host': 'switch.example' }, body: {} })).status, 200, 'behind a reverse proxy');
  });
});

test('the first admin needs the code from the log, once', async () => {
  await world(async (w) => {
    assert.match((await w.call('GET', '/login')).text, /Setup code/);
    assert.equal((await w.call('POST', '/api/setup', { body: { code: 'AAAA-BBBB-CCCC', name: 'Eve', password: PW } })).status, 401);
    assert.equal((await w.call('POST', '/api/setup', { body: { name: 'Eve', password: PW } })).status, 401);
    const code = w.code();
    const cookie = await w.setup();
    assert.equal((await w.call('GET', '/api/config', { cookie })).status, 200);
    assert.equal((await w.call('POST', '/api/setup', { body: { code, name: 'Eve', password: PW } })).status, 409);
    assert.doesNotMatch((await w.call('GET', '/login')).text, /Setup code/);
    for (let i = 0; i < 3; i += 1) await w.call('POST', '/api/login', { body: { name: 'Isaac', password: 'x' } });
    const stored = fs.readFileSync(w.file, 'utf8');
    assert.doesNotMatch(stored, new RegExp(PW));
    assert.equal(stored.includes(cookie.split('=')[1]), false, 'the login itself is not in the file');
    if (process.platform !== 'win32') assert.equal((fs.statSync(w.file).mode & 0o777).toString(8), '600');
  });
});

test('wrong guesses are slowed down, and names cannot be tried out', async () => {
  await world(async (w) => {
    await w.setup();
    const wrongName = await w.login('Nobody', 'wrong password');
    const wrongPw = await w.login('Isaac', 'wrong password');
    assert.equal(wrongName.status, 401);
    assert.equal(wrongName.text, wrongPw.text);
    for (let i = 0; i < 4; i += 1) await w.login('Isaac', 'wrong password');
    const blocked = await w.login('Isaac');
    assert.equal(blocked.status, 429, 'also the right password has to wait');
    assert.equal((await w.login(' ISAAC ')).status, 429, 'another spelling is the same name');
    w.clock.t += 31_000;
    assert.equal((await w.login('Isaac')).status, 200);
  });
});

test('a script that guesses the shared password is slowed down too', async () => {
  await world(async (w) => {
    const basic = (p) => ({ headers: { authorization: `Basic ${Buffer.from(`x:${p}`).toString('base64')}` } });
    assert.equal((await w.call('GET', '/api/config', basic('shared password'))).status, 200);
    for (let i = 0; i < 20; i += 1) assert.equal((await w.call('GET', '/api/config', basic(`no${i}`))).status, 401);
    assert.equal((await w.call('GET', '/api/config', basic('shared password'))).status, 401);
    w.clock.t += 31_000;
    assert.equal((await w.call('GET', '/api/config', basic('shared password'))).status, 200);
  }, { adminPassword: 'shared password' });
});

test('an upgrade with an admin password locks nobody out', async () => {
  await world(async (w) => {
    assert.equal(w.code(), undefined, 'no setup page');
    const r = await w.login('admin', 'shared password');
    assert.equal(r.status, 200);
    assert.equal(r.json.user.role, 'admin');
    assert.equal((await w.login('Isaac', 'shared password')).status, 401, 'the shared password belongs to the name admin');
    assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    await w.user(r.cookie, 'Isaac', 'admin');
    await w.restart();
    assert.equal((await w.call('GET', '/api/config', { cookie: r.cookie })).status, 200, 'a restart does not log anybody out');
  }, { adminPassword: 'shared password' });
});

test('closing an account, a new password and logging out end the login at once', async () => {
  await world(async (w) => {
    const admin = await w.setup();
    const act = (body) => w.call('POST', '/api/users', { cookie: admin, body });
    const id = async (name) => (await w.call('GET', '/api/users', { cookie: admin })).json.users.find((u) => u.name === name).id;
    let otto = await w.user(admin, 'Otto', 'operator');
    const ok = async () => (await w.call('GET', '/api/health', { cookie: otto })).status;
    assert.equal(await ok(), 200);
    await act({ action: 'role', id: await id('Otto'), role: 'viewer' });
    assert.equal((await w.call('POST', '/api/reset-cooldowns', { cookie: otto, body: {} })).status, 403, 'a new role counts at once');
    await act({ action: 'close', id: await id('Otto') });
    assert.equal(await ok(), 401);
    assert.equal((await w.login('Otto')).status, 401);
    assert.equal((await act({ action: 'create', name: 'otto', role: 'viewer', password: PW })).status, 409, 'the name stays his');
    await act({ action: 'reopen', id: await id('Otto') });
    otto = (await w.login('Otto')).cookie;
    await act({ action: 'password', id: await id('Otto'), password: 'another password 2' });
    assert.equal(await ok(), 401);
    otto = (await w.login('Otto', 'another password 2')).cookie;
    const second = (await w.login('Otto', 'another password 2')).cookie;
    assert.equal((await w.call('POST', '/api/me/password', { cookie: otto, body: { current: 'wrong', next: 'my own password 3' } })).status, 401);
    assert.equal((await w.call('POST', '/api/me/password', { cookie: otto, body: { current: 'another password 2', next: 'my own password 3' } })).status, 200);
    assert.equal(await ok(), 200, 'this device stays');
    assert.equal((await w.call('GET', '/api/health', { cookie: second })).status, 401, 'the others do not');
    await w.call('POST', '/api/logout', { cookie: otto });
    assert.equal(await ok(), 401);
    const me = await id('Isaac');
    assert.equal((await act({ action: 'close', id: me })).status, 409, 'the last admin stays');
    assert.equal((await act({ action: 'role', id: me, role: 'viewer' })).status, 409);
    for (const bad of ['constructor', '__proto__', 'toString']) assert.equal((await act({ action: bad })).status, 400);
    const audit = fs.readFileSync(w.auditFilePath, 'utf8');
    assert.match(audit, /"actor":"Isaac","action":"account_close"/);
    assert.doesNotMatch(audit, /password [123]/);
  });
});

test('a login ends after 7 days without use, and after 30 days anyway', async () => {
  await world(async (w) => {
    const day = 86_400_000;
    let cookie = await w.setup();
    const ok = async () => (await w.call('GET', '/api/health', { cookie })).status;
    for (let d = 0; d < 29; d += 6) { w.clock.t += 6 * day; if (d + 6 < 30) assert.equal(await ok(), 200, `day ${d + 6}`); }
    assert.equal(await ok(), 401);
    cookie = (await w.login('Isaac')).cookie;
    w.clock.t += 7 * day;
    assert.equal(await ok(), 401);
  });
});

test('weak passwords and strange names are refused', async () => {
  await world(async (w) => {
    const admin = await w.setup();
    for (const body of [{ name: 'Ann', password: 'short' }, { name: 'Ann', password: 'aaaaaaaaaaaa' }, { name: 'Annabel Lee', password: 'annabel lee' }, { name: '<b>x</b>', password: PW }, { name: 'A', password: PW }, { name: 'Ann', password: PW, role: 'root' }]) {
      assert.equal((await w.call('POST', '/api/users', { cookie: admin, body: { action: 'create', role: 'viewer', ...body } })).status, 400, JSON.stringify(body));
    }
    assert.equal((await w.call('POST', '/api/login', { body: `{"name":"${'x'.repeat(9000)}"}` })).status, 413);
  });
});

test('the command on the server gives a lost admin a new password, also while subswitch runs', async () => {
  await world(async (w) => {
    const old = await w.setup();
    const run = (name, input) => execFileSync(process.execPath, [path.join(root, 'src', 'server.mjs'), '--reset-password', name], { cwd: w.dir, input: `${input}\n`, env: { ...process.env, ACCOUNTS_FILE_PATH: w.file }, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
    assert.match(run('Isaac', 'rescued password 9'), /has a new password/);
    assert.equal((await w.call('GET', '/api/health', { cookie: old })).status, 401);
    assert.equal((await w.login('Isaac', 'rescued password 9')).status, 200);
    assert.throws(() => run('Isaac', 'short'));
    assert.match(run('Second Admin', 'rescued password 9'), /Created the admin account/);
  });
});

test('a damaged accounts file stops the start and never opens the setup page', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subswitch-acc-'));
  try {
    const file = path.join(dir, 'accounts.json');
    for (const text of ['', '{', '{}', 'null']) {
      fs.writeFileSync(file, text);
      assert.throws(() => createAccounts({ store: accountsFile(file) }), undefined, JSON.stringify(text));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('old wrong guesses are forgotten, so typos do not add up for everyone behind one proxy', async () => {
  await world(async (w) => {
    await w.setup();
    for (let i = 0; i < 60; i += 1) { assert.equal((await w.login(`Person ${i}`, 'typo')).status, 401, `guess ${i}`); w.clock.t += 2 * 3_600_000; }
    assert.equal((await w.login('Isaac')).status, 200);
    for (let i = 0; i < 50; i += 1) await w.login(`Attacker ${i}`, 'guess');
    assert.equal((await w.login('Attacker 51', 'guess')).status, 429, 'many names from one address are stopped');
  });
});

test('the audit log never holds what was typed into the name field by mistake', async () => {
  await world(async (w) => {
    await w.setup();
    await w.login('MyRealPassword1', 'x');
    await w.login('isaac', 'x');
    const audit = fs.readFileSync(w.auditFilePath, 'utf8');
    assert.doesNotMatch(audit, /MyRealPassword1/);
    assert.match(audit, /"action":"login_failed","target":"Isaac"/);
  });
});

test('without any admin left, the setup code is in the log', async () => {
  await world(async (w) => {
    const { cookie } = await w.login('admin', 'shared password');
    const cfg = (await w.call('GET', '/api/config', { cookie })).json;
    assert.ok(cfg);
    assert.equal(w.code(), undefined);
    const page = await w.call('GET', '/', { cookie, headers: { accept: 'text/html' } });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(page.text, /data-role="admin" data-user="admin"/);
  }, { adminPassword: 'shared password' });
  await world(async (w) => {
    await w.setup();
    fs.writeFileSync(w.file, JSON.stringify({ version: 1, users: [], logins: [] }));
    const before = w.code();
    assert.match((await w.call('GET', '/login')).text, /Setup code/);
    const codes = w.log.filter((l) => /setup code/.test(l));
    assert.equal(codes.length, 2);
    assert.notEqual(/setup code: (\S+)/.exec(codes[1])[1], before, 'a used code does not work twice');
  });
});

test('the live stream carries no request text and ends with the login', async () => {
  await world(async (w) => {
    const admin = await w.setup();
    const vera = await w.user(admin, 'Vera', 'viewer');
    const base = await w.url();
    const listen = async (cookie) => {
      const r = await fetch(`${base}/api/events/stream`, { headers: { cookie } });
      const out = { text: '', done: false };
      (async () => { const d = new TextDecoder(); try { for await (const c of r.body) out.text += d.decode(c); } catch { /* closed */ } out.done = true; })();
      return out;
    };
    const v = await listen(vera), a = await listen(admin);
    await w.call('POST', '/v1/chat/completions', { body: { model: 'dj', messages: [{ role: 'user', content: 'SECRET QUESTION' }] } });
    await new Promise((r) => setTimeout(r, 150));
    for (const who of [a, v]) { assert.match(who.text, /gemini/); assert.doesNotMatch(who.text, /SECRET (QUESTION|ANSWER)/); }
    const id = (await w.call('GET', '/api/users', { cookie: admin })).json.users.find((u) => u.name === 'Vera').id;
    await w.call('POST', '/api/users', { cookie: admin, body: { action: 'close', id } });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(v.done, true);
    assert.equal(a.done, false);
  });
});

test('a password that the browser remembers from before 4.3 does not skip the login page or break logging out', async () => {
  await world(async (w) => {
    const old = { authorization: `Basic ${Buffer.from('x:shared password').toString('base64')}`, 'user-agent': 'Mozilla/5.0 (Macintosh)', accept: 'text/html' };
    assert.equal((await w.call('GET', '/', { headers: old })).headers.get('location'), '/login');
    assert.equal((await w.call('GET', '/login', { headers: old })).status, 200);
    const { cookie } = await w.login('admin', 'shared password');
    assert.equal((await w.call('GET', '/', { cookie, headers: old })).status, 200);
    await w.call('POST', '/api/logout', { cookie, headers: old });
    assert.equal((await w.call('GET', '/', { cookie, headers: old })).status, 302);
    assert.equal((await w.call('GET', '/metrics', { headers: { ...old, 'user-agent': 'Prometheus/3.0' } })).status, 200, 'monitoring still works');
  }, { adminPassword: 'shared password' });
});

test('a flood of names from one address slows others for 30 seconds at most, and logged in people not at all', async () => {
  await world(async (w) => {
    const admin = await w.setup();
    for (let round = 0; round < 6; round += 1) {
      for (let i = 0; i < 52; i += 1) await w.login(`Probe ${round} ${i}`, 'guess');
      assert.equal((await w.login('Isaac')).status, 429);
      assert.equal((await w.call('GET', '/api/health', { cookie: admin })).status, 200);
      w.clock.t += 30_001;
    }
    assert.equal((await w.login('Isaac')).status, 200);
  });
});

test('thousands of other addresses do not end the waiting time of a guesser', () => {
  let t = 1_000_000;
  const store = { read: () => ({ mark: 'none', data: null }), mark: () => 'none', write() {} };
  const accounts = createAccounts({ store, envPassword: () => 'shared password', now: () => t });
  for (let i = 0; i < 25; i += 1) accounts.script(() => false, 'guesser');
  assert.equal(accounts.script(() => true, 'guesser'), false, 'has to wait');
  for (let i = 0; i < 5000; i += 1) accounts.script(() => false, `other ${i}`);
  assert.equal(accounts.script(() => true, 'guesser'), false, 'still has to wait');
  assert.equal(accounts.script(() => true, 'other 1'), true);
});

test('a malformed address is a 400 and not a server error', async () => {
  await world(async (w) => {
    const cookie = await w.setup();
    assert.equal((await w.call('GET', '/api/tool-calls/%zz', { cookie })).status, 400);
    assert.equal((await w.call('GET', '/v1/lanes/%zz/models')).status, 400);
    const csv = await w.call('GET', '/api/explore?format=csv&groupBy=a%0Ab', { cookie });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /subswitch-explore-ab\.csv/);
  });
});
