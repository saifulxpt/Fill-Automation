const http = require('node:http');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3825);
const MAIL_DOMAIN = (process.env.MAIL_DOMAIN || 'saifulinfo.com').trim().toLowerCase();
const API_KEY = process.env.API_KEY || '';
const TTL_MS = Number(process.env.TTL_MINUTES || 30) * 60 * 1000;

const FIRST = ['alex', 'sam', 'jordan', 'taylor', 'chris', 'morgan', 'casey', 'jamie', 'riley', 'devon', 'quinn', 'avery'];
// Map<email, { createdAt: number, messages: Array<object> }>
const mailboxes = new Map();

function normalizeEmail(raw) {
  const m = String(raw || '').match(/[^\s<>,"']+@[^\s<>,"']+/);
  return m ? m[0].trim().toLowerCase() : '';
}

function cleanupExpired() {
  const cutoff = Date.now() - TTL_MS;
  for (const [email, box] of mailboxes.entries()) {
    if (box.createdAt < cutoff) mailboxes.delete(email);
  }
}

function generateAddress() {
  const prefix = FIRST[crypto.randomInt(FIRST.length)];
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${prefix}.${suffix}@${MAIL_DOMAIN}`;
}

function decodeQuotedPrintable(str) {
  return String(str || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractReadableBody(raw) {
  const str = String(raw || '');
  const sep = str.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : (str.indexOf('\n\n') >= 0 ? '\n\n' : '');
  const headers = sep ? str.slice(0, str.indexOf(sep)) : '';
  const body = sep ? str.slice(str.indexOf(sep) + sep.length) : str;
  const decoded = [decodeQuotedPrintable(body)];
  // Handle single-part messages whose Content-Transfer-Encoding: base64 is in top-level headers.
  if (/Content-Transfer-Encoding:\s*base64/i.test(headers)) {
    try {
      const topText = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
      if (topText) decoded.push(topText);
    } catch (_) {}
  }
  // Also decode any base64 MIME blocks inside multipart bodies.
  for (const m of body.matchAll(/Content-Transfer-Encoding:\s*base64[\s\S]*?(?:\r?\n\r?\n)([A-Za-z0-9+/=\r\n]{16,})/gi)) {
    try {
      const text = Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8');
      if (text) decoded.push(text);
    } catch (_) {}
  }
  return decoded.join('\n');
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(payload);
}

function readJson(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function authorized(req) {
  if (!API_KEY) return true;
  const key = req.headers['x-api-key'] || '';
  return key === API_KEY;
}

const INBOX_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>saifulinfo.com Live Inbox</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:20px;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;background:#0f172a;color:#e2e8f0}
  .wrap{max-width:960px;margin:0 auto}
  .top{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:16px}
  h1{margin:0;font-size:20px;color:#fff}
  .bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  input{padding:8px 12px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#fff;font:inherit;min-width:260px}
  button{padding:8px 14px;border-radius:8px;border:0;background:#2563eb;color:#fff;font:inherit;font-weight:600;cursor:pointer}
  button.sec{background:#334155}
  .meta{font-size:12px;color:#94a3b8;margin-bottom:14px}
  .box{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:14px;margin-bottom:12px}
  .box-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
  .addr{font-family:ui-monospace,Consolas,monospace;font-weight:700;color:#60a5fa;word-break:break-all}
  .msg{background:#0f172a;border:1px solid #334155;border-radius:8px;padding:12px;margin-top:8px}
  .msg-head{display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;font-size:12px;color:#94a3b8;margin-bottom:6px}
  .subj{font-weight:700;color:#f8fafc;margin-bottom:6px}
  .otp{display:inline-block;padding:2px 8px;border-radius:6px;background:#16a34a;color:#fff;font-family:monospace;font-weight:700;margin-left:8px}
  pre{margin:0;white-space:pre-wrap;word-break:break-word;font:12px/1.45 ui-monospace,Consolas,monospace;color:#cbd5e1;max-height:260px;overflow:auto}
  .empty{padding:32px;text-align:center;color:#94a3b8;background:#1e293b;border-radius:12px;border:1px dashed #334155}
</style></head><body>
<div class="wrap">
  <div class="top">
    <h1>saifulinfo.com Live Inbox</h1>
    <div class="bar">
      <input id="key" type="password" placeholder="Enter API Key (qff_...)">
      <button id="save">Connect</button>
      <button id="newBox" class="sec">+ New Mailbox</button>
      <button id="refresh" class="sec">Refresh</button>
    </div>
  </div>
  <div id="meta" class="meta">Enter your API key and click Connect. Auto-refreshes every 2 seconds.</div>
  <div id="list"></div>
</div>
<script>
  const keyInput = document.getElementById('key');
  const list = document.getElementById('list');
  const meta = document.getElementById('meta');
  keyInput.value = localStorage.getItem('qff_api_key') || '';

  function esc(s){ return String(s||'').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
  function findOtp(m){
    const txt = [m.subject, m.text, m.html].join(' ').replace(/<[^>]*>/g,' ');
    const match = txt.match(/(?:verification\\s*(?:number|code)|security\\s*code|confirmation\\s*code|one[- ]time\\s*(?:password|code)|OTP|인증\\s*(?:번호|코드))\\D{0,70}\\b(\\d{4,8})\\b/i);
    return match ? match[1] : '';
  }

  async function load(){
    const k = keyInput.value.trim();
    if(!k){ list.innerHTML = '<div class="empty">Enter API Key above and click Connect.</div>'; return; }
    try{
      const r = await fetch('/api/all', { headers: { 'x-api-key': k } });
      if(!r.ok){ meta.textContent = 'Auth error (' + r.status + ') — check API key.'; return; }
      const data = await r.json();
      meta.textContent = 'Connected • Domain: ' + data.domain + ' • Active mailboxes: ' + data.mailboxes.length + ' • Updated ' + new Date().toLocaleTimeString();
      if(!data.mailboxes.length){ list.innerHTML = '<div class="empty">No mailboxes yet. Send an email to anything@saifulinfo.com or click + New Mailbox.</div>'; return; }
      list.innerHTML = data.mailboxes.map(b => {
        const msgs = b.emails.slice().reverse().map(m => {
          const otp = findOtp(m);
          return '<div class="msg"><div class="msg-head"><span>From: ' + esc(m.from) + '</span><span>' + esc(m.receivedAt) + '</span></div>'
            + '<div class="subj">' + esc(m.subject || '(No subject)') + (otp ? '<span class="otp">OTP: ' + esc(otp) + '</span>' : '') + '</div>'
            + '<pre>' + esc((m.text || m.html || '').slice(0, 3000)) + '</pre></div>';
        }).join('');
        return '<div class="box"><div class="box-head"><span class="addr">' + esc(b.email) + '</span><span>' + b.emails.length + ' message(s)</span></div>'
          + (msgs || '<div class="meta" style="margin:0">Waiting for incoming mail…</div>') + '</div>';
      }).join('');
    }catch(e){ meta.textContent = 'Error: ' + e.message; }
  }

  document.getElementById('save').onclick = () => { localStorage.setItem('qff_api_key', keyInput.value.trim()); load(); };
  document.getElementById('refresh').onclick = load;
  document.getElementById('newBox').onclick = async () => {
    const k = keyInput.value.trim(); if(!k) return;
    await fetch('/api/mailbox', { method: 'POST', headers: { 'x-api-key': k } });
    load();
  };
  load();
  setInterval(load, 2000);
</script></body></html>`;

function createServer() {
  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, x-api-key',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      });
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      cleanupExpired();
      return sendJson(res, 200, { ok: true, domain: MAIL_DOMAIN, activeMailboxes: mailboxes.size });
    }

    if (req.method === 'GET' && url.pathname === '/inbox') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(INBOX_HTML);
      return;
    }

    if (!authorized(req)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    try {
      if (req.method === 'POST' && url.pathname === '/api/mailbox') {
        cleanupExpired();
        const email = generateAddress();
        mailboxes.set(email, { createdAt: Date.now(), messages: [] });
        return sendJson(res, 200, { email });
      }

      if (req.method === 'POST' && url.pathname === '/api/inbound') {
        const body = await readJson(req);
        const to = normalizeEmail(body.to);
        if (!to) return sendJson(res, 400, { error: 'Missing recipient email' });
        let box = mailboxes.get(to);
        if (!box) {
          box = { createdAt: Date.now(), messages: [] };
          mailboxes.set(to, box);
        }
        const id = `msg:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
        const subject = String(body.subject || '');
        const text = body.text ? decodeQuotedPrintable(body.text) : extractReadableBody(body.raw || '');
        const html = decodeQuotedPrintable(body.html || '');
        box.createdAt = Date.now();
        box.messages.push({ id, from: String(body.from || ''), subject, text, html, receivedAt: new Date().toISOString() });
        if (box.messages.length > 25) box.messages.shift();
        return sendJson(res, 200, { ok: true, id, to });
      }

      if (req.method === 'GET' && url.pathname === '/api/messages') {
        cleanupExpired();
        const email = normalizeEmail(url.searchParams.get('email'));
        if (!email) return sendJson(res, 400, { error: 'Missing email query param' });
        const box = mailboxes.get(email);
        return sendJson(res, 200, { email, emails: box ? box.messages : [] });
      }

      if (req.method === 'GET' && url.pathname === '/api/all') {
        cleanupExpired();
        const list = Array.from(mailboxes.entries())
          .map(([email, box]) => ({ email, createdAt: box.createdAt, emails: box.messages }))
          .sort((a, b) => b.createdAt - a.createdAt);
        return sendJson(res, 200, { domain: MAIL_DOMAIN, mailboxes: list });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  });
}

if (require.main === module) {
  const timer = setInterval(cleanupExpired, 5 * 60 * 1000);
  timer.unref();
  createServer().listen(PORT, '0.0.0.0', () => {
    console.log(`[qff-mail-api] listening on 0.0.0.0:${PORT} for *@${MAIL_DOMAIN}`);
  });
}

module.exports = { createServer, mailboxes, normalizeEmail, decodeQuotedPrintable };
