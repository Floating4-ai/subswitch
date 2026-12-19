import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHeader(str) {
  return String(str ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeBase64Header(str) {
  const clean = sanitizeHeader(str);
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function dotStuff(str) {
  return String(str ?? '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

function createLineReader(socket) {
  let buffer = '';
  let closed = false;
  let closeErr = null;
  const waiters = [];

  const onData = (chunk) => {
    buffer += chunk.toString('utf8');
    while (waiters.length > 0) {
      const idx = buffer.indexOf('\n');
      if (idx === -1) break;
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      const { resolve } = waiters.shift();
      resolve(line);
    }
  };

  const onError = (err) => {
    closed = true;
    closeErr = err;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(err);
    }
  };

  const onClose = () => {
    closed = true;
    while (waiters.length > 0) {
      const { reject } = waiters.shift();
      reject(closeErr || new Error('SMTP connection closed unexpectedly'));
    }
  };

  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  return {
    detach() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    },
    readLine() {
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        return Promise.resolve(line);
      }
      if (closed) {
        return Promise.reject(closeErr || new Error('SMTP connection closed'));
      }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    async readResponse() {
      const lines = [];
      let code = 0;
      while (true) {
        const line = await this.readLine();
        lines.push(line);
        const match = line.match(/^(\d{3})([ -])/);
        if (match) {
          code = Number(match[1]);
          if (match[2] === ' ') break;
        } else {
          break;
        }
      }
      return { code, lines, text: lines.join('\n') };
    },
  };
}

function writeCmd(socket, cmd) {
  return new Promise((resolve, reject) => {
    socket.write(`${cmd}\r\n`, 'utf8', (err) => (err ? reject(err) : resolve()));
  });
}

function connectPlain(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`SMTP connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function connectTls(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true });
    const timer = setTimeout(() => {
      socket.destroy(new Error(`SMTPS connection timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function upgradeStartTls(plainSocket, host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket: plainSocket,
      servername: host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      tlsSocket.destroy(new Error(`SMTP STARTTLS timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    tlsSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(tlsSocket);
    });
    tlsSocket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function extractEmailAddress(addr) {
  const clean = sanitizeHeader(addr);
  const m = clean.match(/<([^>]+)>/);
  return m ? m[1].trim() : clean;
}

export async function sendSmtpEmail({
  host = '',
  port = 587,
  user = '',
  pass = '',
  from = '',
  to = '',
  subject = '',
  text = '',
  html = '',
  timeoutMs = 20_000,
}) {
  const cleanHost = String(host || '').trim();
  const cleanPort = Number(port) || 587;
  const cleanUser = String(user || '').trim();
  const cleanPass = String(pass || '');
  const cleanFrom = sanitizeHeader(from || cleanUser);
  const cleanTo = sanitizeHeader(to);
  const fromAddr = extractEmailAddress(cleanFrom);
  const toList = cleanTo
    .split(',')
    .map((s) => extractEmailAddress(s))
    .filter(Boolean);

  if (!cleanHost || !cleanUser || !cleanPass || !fromAddr || toList.length === 0) {
    throw new Error('Missing SMTP configuration (host, user, password/token, from, or to)');
  }

  let socket = cleanPort === 465
    ? await connectTls(cleanHost, cleanPort, timeoutMs)
    : await connectPlain(cleanHost, cleanPort, timeoutMs);

  let timer;
  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      socket.destroy(new Error(`SMTP operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  };

  resetTimer();
  let reader = createLineReader(socket);

  try {
    const greet = await reader.readResponse();
    if (greet.code !== 220) throw new Error(`SMTP greeting failed (${greet.code}): ${greet.text}`);

    const ehloHost = 'subswitch.local';
    await writeCmd(socket, `EHLO ${ehloHost}`);
    let ehlo = await reader.readResponse();
    if (ehlo.code !== 250) throw new Error(`SMTP EHLO failed (${ehlo.code}): ${ehlo.text}`);

    if (cleanPort !== 465 && /STARTTLS/i.test(ehlo.text)) {
      await writeCmd(socket, 'STARTTLS');
      const startTlsRes = await reader.readResponse();
      if (startTlsRes.code !== 220) {
        throw new Error(`SMTP STARTTLS refused (${startTlsRes.code}): ${startTlsRes.text}`);
      }
      reader.detach();
      socket = await upgradeStartTls(socket, cleanHost, timeoutMs);
      resetTimer();
      reader = createLineReader(socket);
      await writeCmd(socket, `EHLO ${ehloHost}`);
      ehlo = await reader.readResponse();
      if (ehlo.code !== 250) throw new Error(`SMTP EHLO after STARTTLS failed (${ehlo.code}): ${ehlo.text}`);
    }

    const supportsPlain = /AUTH[^\n]*\bPLAIN\b/i.test(ehlo.text);
    const supportsLogin = /AUTH[^\n]*\bLOGIN\b/i.test(ehlo.text);

    if (supportsPlain || !supportsLogin) {
      const authToken = Buffer.from(`\0${cleanUser}\0${cleanPass}`, 'utf8').toString('base64');
      await writeCmd(socket, `AUTH PLAIN ${authToken}`);
      const authRes = await reader.readResponse();
      if (authRes.code !== 235) {
        if (!supportsLogin) throw new Error(`SMTP AUTH PLAIN failed (${authRes.code}): ${authRes.text}`);
        await writeCmd(socket, 'AUTH LOGIN');
        const uPrompt = await reader.readResponse();
        if (uPrompt.code !== 334) throw new Error(`SMTP AUTH LOGIN failed (${uPrompt.code}): ${uPrompt.text}`);
        await writeCmd(socket, Buffer.from(cleanUser, 'utf8').toString('base64'));
        const pPrompt = await reader.readResponse();
        if (pPrompt.code !== 334) throw new Error(`SMTP AUTH LOGIN user rejected (${pPrompt.code}): ${pPrompt.text}`);
        await writeCmd(socket, Buffer.from(cleanPass, 'utf8').toString('base64'));
        const loginRes = await reader.readResponse();
        if (loginRes.code !== 235) throw new Error(`SMTP AUTH LOGIN failed (${loginRes.code}): ${loginRes.text}`);
      }
    } else {
      await writeCmd(socket, 'AUTH LOGIN');
      const uPrompt = await reader.readResponse();
      if (uPrompt.code !== 334) throw new Error(`SMTP AUTH LOGIN failed (${uPrompt.code}): ${uPrompt.text}`);
      await writeCmd(socket, Buffer.from(cleanUser, 'utf8').toString('base64'));
      const pPrompt = await reader.readResponse();
      if (pPrompt.code !== 334) throw new Error(`SMTP AUTH LOGIN user rejected (${pPrompt.code}): ${pPrompt.text}`);
      await writeCmd(socket, Buffer.from(cleanPass, 'utf8').toString('base64'));
      const loginRes = await reader.readResponse();
      if (loginRes.code !== 235) throw new Error(`SMTP AUTH LOGIN failed (${loginRes.code}): ${loginRes.text}`);
    }

    await writeCmd(socket, `MAIL FROM:<${fromAddr}>`);
    const mailRes = await reader.readResponse();
    if (mailRes.code !== 250) throw new Error(`SMTP MAIL FROM failed (${mailRes.code}): ${mailRes.text}`);

    for (const rcpt of toList) {
      await writeCmd(socket, `RCPT TO:<${rcpt}>`);
      const rcptRes = await reader.readResponse();
      if (rcptRes.code !== 250 && rcptRes.code !== 251) {
        throw new Error(`SMTP RCPT TO <${rcpt}> failed (${rcptRes.code}): ${rcptRes.text}`);
      }
    }

    await writeCmd(socket, 'DATA');
    const dataRes = await reader.readResponse();
    if (dataRes.code !== 354) throw new Error(`SMTP DATA failed (${dataRes.code}): ${dataRes.text}`);

    const boundary = `subswitch_${crypto.randomBytes(12).toString('hex')}`;
    const msgIdDomain = fromAddr.split('@')[1] || 'subswitch.local';
    const msgId = `<${crypto.randomUUID()}@${msgIdDomain}>`;
    const dateStr = new Date().toUTCString();
    const mimeLines = [
      `From: ${cleanFrom.includes('<') ? cleanFrom : `SUB/SWITCH <${fromAddr}>`}`,
      `To: ${cleanTo}`,
      `Subject: ${encodeBase64Header(subject)}`,
      `Date: ${dateStr}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuff(text || 'SUB/SWITCH Notification'),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuff(html || `<pre>${escapeHtml(text)}</pre>`),
      '',
      `--${boundary}--`,
      '.',
    ];

    await writeCmd(socket, mimeLines.join('\r\n'));
    const sentRes = await reader.readResponse();
    if (sentRes.code !== 250) throw new Error(`SMTP message rejected (${sentRes.code}): ${sentRes.text}`);

    try {
      await writeCmd(socket, 'QUIT');
    } catch {}

    return { ok: true, response: sentRes.text, messageId: msgId };
  } finally {
    if (timer) clearTimeout(timer);
    try {
      socket.end();
    } catch {}
  }
}

function wrapEmailShell({ badgeText, badgeColor, title, subtitle, version = '2.0.0', bodyHtml, footerNote = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:24px 12px;background:#0f1115;color:#e6e9ef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;line-height:1.45;">
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:680px;margin:0 auto;border-collapse:collapse;">
    <tr>
      <td style="padding-bottom:14px;border-bottom:1px solid #262b36;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td style="vertical-align:middle;">
              <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#e04f44;margin-right:8px;vertical-align:middle;"></span>
              <span style="font-size:18px;font-weight:700;letter-spacing:0.04em;color:#e6e9ef;vertical-align:middle;">SUB/SWITCH</span>
              <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;border:1px solid #262b36;background:#12151b;color:#9aa4b2;font-size:11px;font-weight:600;vertical-align:middle;">v${escapeHtml(version)}</span>
            </td>
            <td style="text-align:right;vertical-align:middle;">
              <span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;background:${badgeColor.bg};color:${badgeColor.fg};border:1px solid ${badgeColor.border};">${escapeHtml(badgeText)}</span>
            </td>
          </tr>
          <tr>
            <td colspan="2" style="padding-top:10px;">
              <div style="font-size:20px;font-weight:700;color:#e6e9ef;">${escapeHtml(title)}</div>
              ${subtitle ? `<div style="font-size:13px;color:#9aa4b2;margin-top:2px;">${escapeHtml(subtitle)}</div>` : ''}
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding-top:16px;">
        ${bodyHtml}
      </td>
    </tr>
    <tr>
      <td style="padding-top:18px;border-top:1px solid #262b36;font-size:11px;color:#9aa4b2;">
        SUB/SWITCH &middot; Multi-app LLM failover proxy &amp; routing switchboard${footerNote ? ` &middot; ${escapeHtml(footerNote)}` : ''}
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderKpiRow(items) {
  const widthPct = Math.floor(100 / items.length);
  const cells = items
    .map(
      (it) => `<td width="${widthPct}%" style="padding:4px;vertical-align:top;">
        <div style="background:#171a21;border:1px solid #262b36;border-radius:8px;padding:10px 12px;">
          <div style="font-size:10px;color:#9aa4b2;text-transform:uppercase;letter-spacing:0.05em;">${escapeHtml(it.label)}</div>
          <div style="font-size:16px;font-weight:700;color:${it.color || '#e6e9ef'};margin-top:4px;font-family:${it.mono ? "ui-monospace,SFMono-Regular,Menlo,monospace" : 'inherit'};">${escapeHtml(it.value)}</div>
        </div>
      </td>`
    )
    .join('');
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 -4px 12px -4px;"><tr>${cells}</tr></table>`;
}

export function renderCriticalEmail({ title, summary, details = [], snapshot = {}, version = '2.0.0' }) {
  const timestamp = new Date().toLocaleString('en-US', { timeZoneName: 'short' });
  const kpis = renderKpiRow([
    { label: 'Ready (Default)', value: `${snapshot.readyDefault ?? '-'}`, color: (snapshot.readyDefault || 0) === 0 ? '#f87171' : '#fbbf24' },
    { label: 'Routing', value: snapshot.routingLabel || '-', color: snapshot.isRoundRobin ? '#f87171' : '#34d399' },
    { label: 'Success Rate', value: `${snapshot.successRate ?? '-'}%`, color: (snapshot.successRate || 100) >= 90 ? '#34d399' : '#fbbf24' },
    { label: 'Active Model', value: snapshot.activeModel || '-', mono: true },
  ]);

  const detailsHtml = details.length
    ? `<div style="background:#171a21;border:1px solid #262b36;border-radius:8px;padding:12px 14px;margin-bottom:14px;">
        <div style="font-size:11px;color:#9aa4b2;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Event Details</div>
        ${details
          .map(
            (d) => `<div style="font-size:13px;color:#e6e9ef;padding:5px 8px;background:#101318;border:1px solid #1f2430;border-radius:5px;margin-bottom:5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-word;">${escapeHtml(d)}</div>`
          )
          .join('')}
      </div>`
    : '';

  const bodyHtml = `
    <div style="background:rgba(248,113,113,0.1);border:1px solid rgba(248,113,113,0.45);border-radius:8px;padding:12px 14px;margin-bottom:14px;color:#fca5a5;font-size:14px;">
      ${escapeHtml(summary)}
    </div>
    ${kpis}
    ${detailsHtml}
  `;

  const html = wrapEmailShell({
    badgeText: 'CRITICAL',
    badgeColor: { bg: 'rgba(248,113,113,0.16)', fg: '#f87171', border: 'rgba(248,113,113,0.5)' },
    title,
    subtitle: timestamp,
    version,
    bodyHtml,
    footerNote: 'Immediate alert (debounced)',
  });

  const text = [
    `[SUB/SWITCH v${version} · CRITICAL] ${title}`,
    `Time: ${timestamp}`,
    '',
    summary,
    '',
    `Ready (Default): ${snapshot.readyDefault ?? '-'} | Routing: ${snapshot.routingLabel || '-'} | Success Rate: ${snapshot.successRate ?? '-'}% | Active: ${snapshot.activeModel || '-'}`,
    ...(details.length ? ['', 'Details:', ...details.map((d) => `- ${d}`)] : []),
  ].join('\n');

  return { subject: `[SUB/SWITCH CRITICAL] ${title}`, text, html };
}

export function renderDailyDigestEmail({ dateLabel, digest = {}, snapshot = {}, version = '2.0.0' }) {
  const warnings = Array.isArray(digest.warnings) ? digest.warnings : [];
  const topErrors = Array.isArray(digest.topErrors) ? digest.topErrors : [];
  const totalReqs = digest.requests || 0;
  const okRate = totalReqs > 0 ? Math.round(((digest.successes || 0) / totalReqs) * 1000) / 10 : snapshot.successRate ?? 100;

  const kpis = renderKpiRow([
    { label: 'Requests (24h)', value: String(totalReqs) },
    { label: 'Success Rate', value: `${okRate}%`, color: okRate >= 95 ? '#34d399' : okRate >= 85 ? '#fbbf24' : '#f87171' },
    { label: '429s / Failovers', value: `${digest.rateLimits || 0} / ${digest.failovers || 0}`, color: (digest.rateLimits || 0) > 0 ? '#fbbf24' : '#34d399' },
    { label: 'Tokens', value: digest.tokensLabel || '0' },
  ]);

  const errorsHtml = topErrors.length
    ? `<div style="background:#171a21;border:1px solid #262b36;border-radius:8px;padding:12px 14px;margin-bottom:14px;">
        <div style="font-size:11px;color:#9aa4b2;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Top Errors by Model</div>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;font-size:13px;">
          ${topErrors
            .map(
              (e) => `<tr>
                <td style="padding:6px 0;border-bottom:1px solid #262b36;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#e6e9ef;">${escapeHtml(e.model)}</td>
                <td style="padding:6px 0;border-bottom:1px solid #262b36;text-align:right;color:#fbbf24;font-weight:700;">${escapeHtml(e.count)} error${e.count === 1 ? '' : 's'}</td>
              </tr>`
            )
            .join('')}
        </table>
      </div>`
    : `<div style="background:#171a21;border:1px solid #262b36;border-radius:8px;padding:12px 14px;margin-bottom:14px;color:#34d399;font-size:13px;">No model errors recorded in this window.</div>`;

  const warningsHtml = warnings.length
    ? `<div style="background:#171a21;border:1px solid #262b36;border-radius:8px;padding:12px 14px;margin-bottom:14px;">
        <div style="font-size:11px;color:#9aa4b2;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Warnings &amp; Notable Events (${warnings.length})</div>
        ${warnings
          .slice(0, 25)
          .map(
            (w) => `<div style="font-size:12px;color:#e6e9ef;padding:5px 8px;background:#101318;border:1px solid #1f2430;border-radius:5px;margin-bottom:5px;">
              <span style="color:#9aa4b2;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(w.time)}</span>
              <span style="display:inline-block;margin:0 6px;padding:1px 5px;border-radius:4px;font-size:10px;font-weight:700;background:rgba(251,191,36,0.15);color:#fbbf24;">${escapeHtml(w.kind || 'WARN')}</span>
              <span>${escapeHtml(w.message)}</span>
            </div>`
          )
          .join('')}
      </div>`
    : '';

  const stateLine = `<div style="font-size:13px;color:#9aa4b2;margin-bottom:14px;">
    Current state: <strong style="color:${snapshot.isRoundRobin ? '#f87171' : '#34d399'};">${escapeHtml(snapshot.routingLabel || '-')}</strong>
    &middot; Ready (Default): <strong style="color:#e6e9ef;">${escapeHtml(snapshot.readyDefault ?? '-')}</strong>
    &middot; Uptime: <strong style="color:#e6e9ef;">${escapeHtml(snapshot.uptimeLabel || '-')}</strong>
  </div>`;

  const html = wrapEmailShell({
    badgeText: 'DAILY DIGEST',
    badgeColor: { bg: 'rgba(96,165,250,0.15)', fg: '#60a5fa', border: 'rgba(96,165,250,0.4)' },
    title: `Daily Health Summary — ${dateLabel}`,
    subtitle: `${warnings.length} warning${warnings.length === 1 ? '' : 's'} rolled up since last digest`,
    version,
    bodyHtml: `${kpis}${stateLine}${errorsHtml}${warningsHtml}`,
    footerNote: 'Scheduled daily digest',
  });

  const text = [
    `[SUB/SWITCH v${version}] Daily Health Summary — ${dateLabel}`,
    `Requests: ${totalReqs} | Success: ${okRate}% | 429s: ${digest.rateLimits || 0} | Failovers: ${digest.failovers || 0} | Tokens: ${digest.tokensLabel || '0'}`,
    `Current: ${snapshot.routingLabel || '-'} | Ready (Default): ${snapshot.readyDefault ?? '-'} | Uptime: ${snapshot.uptimeLabel || '-'}`,
    ...(topErrors.length ? ['', 'Top Errors:', ...topErrors.map((e) => `- ${e.model}: ${e.count}`)] : []),
    ...(warnings.length ? ['', `Warnings (${warnings.length}):`, ...warnings.slice(0, 25).map((w) => `- [${w.time}] ${w.kind}: ${w.message}`)] : []),
  ].join('\n');

  return { subject: `[SUB/SWITCH] Daily Summary — ${dateLabel} (${okRate}% OK)`, text, html };
}

export function renderTestEmail({ to, from, host, port, version = '2.0.0' }) {
  const timestamp = new Date().toLocaleString('en-US', { timeZoneName: 'short' });
  const bodyHtml = `
    <div style="background:rgba(52,211,153,0.1);border:1px solid rgba(52,211,153,0.4);border-radius:8px;padding:12px 14px;margin-bottom:14px;color:#34d399;font-size:14px;">
      SMTP test succeeded. Critical alerts will arrive immediately; warnings and summary metrics will be rolled into your daily digest.
    </div>
    ${renderKpiRow([
      { label: 'SMTP Host', value: host, mono: true },
      { label: 'Port', value: String(port), mono: true },
      { label: 'From', value: from, mono: true },
      { label: 'To', value: to, mono: true },
    ])}
  `;
  const html = wrapEmailShell({
    badgeText: 'TEST OK',
    badgeColor: { bg: 'rgba(52,211,153,0.15)', fg: '#34d399', border: 'rgba(52,211,153,0.4)' },
    title: 'SMTP Alert Test Succeeded',
    subtitle: timestamp,
    version,
    bodyHtml,
    footerNote: 'Manual diagnostic test email',
  });
  const text = `SUB/SWITCH v${version} SMTP test succeeded at ${timestamp}.\nHost: ${host}:${port}\nFrom: ${from}\nTo: ${to}`;
  return { subject: '[SUB/SWITCH] SMTP Alert Test OK', text, html };
}
