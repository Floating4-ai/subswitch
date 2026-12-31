/** The login page, and the page that makes the first admin account. No outside files, so it works offline. */
const page = (title, body, script) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="dark" />
  <meta name="theme-color" content="#0f1115" />
  <meta name="robots" content="noindex" />
  <title>${title} · SUB/SWITCH</title>
  <style>
    :root { color-scheme:dark; }
    * { box-sizing:border-box; }
    body { margin:0; min-height:100vh; display:grid; place-items:center; padding:20px; background:#0f1115; color:#e6e9ef; font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
    main { width:100%; max-width:380px; background:#181b22; border:1px solid #262b36; border-radius:12px; padding:26px 24px; }
    .brand { display:flex; align-items:center; gap:11px; margin-bottom:18px; font-weight:700; letter-spacing:.03em; font-size:1.15rem; }
    h1 { font-size:1.05rem; margin:0 0 6px; }
    p { margin:0 0 16px; color:#9aa4b2; font-size:.9rem; }
    label { display:block; margin:0 0 14px; font-size:.86rem; color:#c3cad5; }
    input { display:block; width:100%; margin-top:5px; padding:11px 12px; font:inherit; color:#e6e9ef; background:#0f1115; border:1px solid #323947; border-radius:8px; }
    input:focus-visible, button:focus-visible { outline:2px solid #60a5fa; outline-offset:2px; }
    button { width:100%; padding:12px; margin-top:4px; font:inherit; font-weight:650; color:#fff; background:#c83e33; border:0; border-radius:8px; cursor:pointer; }
    button:disabled { opacity:.6; cursor:default; }
    code { display:block; margin-top:6px; padding:8px 10px; background:#0f1115; border-radius:6px; font-size:.78rem; color:#c3cad5; overflow-wrap:anywhere; }
    #msg { min-height:1.4em; margin:12px 0 0; color:#fca5a5; font-size:.88rem; }
  </style>
</head>
<body>
<main>
  <div class="brand"><svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="#12151b" stroke="#262b36" stroke-width="1.5"/><path d="M5 11h8l3-5 4 11 3-6h4" stroke="#e04f44" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="23" r="2.1" fill="#e6e9ef"/><circle cx="16" cy="23" r="2.1" fill="#34d399"/><circle cx="24" cy="23" r="2.1" fill="#e04f44"/></svg>SUB/SWITCH</div>
  ${body}
  <div id="msg" role="alert"></div>
</main>
<script>
  const form = document.querySelector('form'), msg = document.getElementById('msg'), button = document.querySelector('button');
  const value = (id) => document.getElementById(id).value;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    msg.textContent = '';
    ${script}
    button.disabled = true;
    try {
      const r = await fetch(address, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(send) });
      const d = await r.json().catch(() => ({}));
      if (r.ok) { location.replace('/'); return; }
      msg.textContent = d.error || 'That did not work. Try again.';
    } catch { msg.textContent = 'subswitch does not answer. Is it running?'; }
    button.disabled = false;
  });
</script>
</body>
</html>`;

export const LOGIN_PAGE = page('Log in', `<h1>Log in</h1>
  <form>
    <label>Name<input id="name" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus /></label>
    <label>Password<input id="password" type="password" autocomplete="current-password" required /></label>
    <button>Log in</button>
  </form>`, `const address = '/api/login', send = { name: value('name'), password: value('password') };`);

export const SETUP_PAGE = page('First start', `<h1>Create the first admin account</h1>
  <p>The code is in the log of subswitch. It proves that this installation is yours. For example:
    <code>journalctl -u subswitch | grep "setup code"</code><code>docker logs subswitch | grep "setup code"</code></p>
  <form>
    <label>Setup code<input id="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required autofocus /></label>
    <label>Your name<input id="name" autocomplete="username" autocapitalize="none" spellcheck="false" required /></label>
    <label>New password (at least 10 characters)<input id="password" type="password" autocomplete="new-password" minlength="10" required /></label>
    <label>The same password again<input id="again" type="password" autocomplete="new-password" required /></label>
    <button>Create account</button>
  </form>`, `if (value('password') !== value('again')) { msg.textContent = 'The two passwords are different.'; return; }
    const address = '/api/setup', send = { code: value('code'), name: value('name'), password: value('password') };`);
