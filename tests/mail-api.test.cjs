const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

process.env.MAIL_DOMAIN = 'saifulinfo.com';
process.env.API_KEY = 'test-secret-key';
const { createServer } = require('../mail-api-server/server.js');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('self-hosted Mail API creates mailbox, receives inbound OTP, and feeds extension without opening any tab', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let tabsOpened = 0;
    const env = {
      importScripts() {},
      fetch,
      WORKFLOW_RULES: { mailApiUrl: baseUrl, mailApiKey: 'test-secret-key' },
      chrome: {
        runtime: { onMessage: { addListener() {} } },
        tabs: {
          query: async () => { tabsOpened++; return []; },
          create: async () => { tabsOpened++; return { id: 99 }; }
        }
      }
    };
    vm.runInNewContext(read('verification.js'), env);
    vm.runInNewContext(read('background.js'), env);

    // 1. Extension gets a fresh @saifulinfo.com address via API (zero tabs opened).
    const email = await env.freshEmail(1);
    assert.match(email, /@saifulinfo\.com$/);
    assert.equal(tabsOpened, 0);

    // 2. Simulate Cloudflare Email Worker forwarding an incoming OTP email.
    const inboundRes = await fetch(`${baseUrl}/api/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-secret-key' },
      body: JSON.stringify({
        to: email,
        from: 'noreply@lottehotel.com',
        subject: 'LOTTE HOTEL REWARDS Verification Code',
        raw: 'Your verification number is 849201.\r\nPlease enter it within 3 minutes.'
      })
    });
    assert.equal(inboundRes.status, 200);

    // 3. Extension polls inbox via API and extracts the exact OTP.
    const emails = await env.readInbox(email, 1);
    assert.equal(emails.length, 1);
    assert.equal(env.extractVerificationCode(emails), '849201');
    assert.equal(tabsOpened, 0);

    // 4. Unauthorized requests are rejected with 401.
    const unauth = await fetch(`${baseUrl}/api/messages?email=${encodeURIComponent(email)}`);
    assert.equal(unauth.status, 401);

    // 5. Top-level Base64 MIME emails (common from Korean mailers) are decoded and OTP extracted.
    const b64Email = await env.freshEmail(1);
    const b64Body = Buffer.from('<p>Your verification number is <b>654321</b>.</p>', 'utf8').toString('base64');
    const b64Raw = [
      `From: noreply@lottehotel.com`,
      `To: ${b64Email}`,
      `Subject: Verification`,
      `MIME-Version: 1.0`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      b64Body
    ].join('\r\n');
    const b64Res = await fetch(`${baseUrl}/api/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-secret-key' },
      body: JSON.stringify({ to: b64Email, from: 'noreply@lottehotel.com', subject: 'Verification', raw: b64Raw })
    });
    assert.equal(b64Res.status, 200);
    const b64Msgs = await env.readInbox(b64Email, 1);
    assert.equal(env.extractVerificationCode(b64Msgs), '654321');

    // 6. /inbox web UI and /api/all endpoint work cleanly.
    const inboxPage = await fetch(`${baseUrl}/inbox`);
    assert.equal(inboxPage.status, 200);
    assert.match(await inboxPage.text(), /Live Inbox/);
    const allRes = await fetch(`${baseUrl}/api/all`, { headers: { 'x-api-key': 'test-secret-key' } });
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.ok(allData.mailboxes.some((b) => b.email === b64Email));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Mail API OTP timeout automatically falls back to 1sec.email tab mode', async () => {
  let tabMailCalls = 0;
  let verifyAttempts = 0;
  const env = {
    importScripts() {},
    fillForm() {},
    generateTempMail() {},
    readMailboxPage() {},
    setTimeout,
    clearTimeout,
    WORKFLOW_RULES: { mailApiUrl: 'https://mail-api.saifulinfo.com', mailApiKey: 'k' },
    fetch: async (url) => {
      if (url.endsWith('/api/mailbox')) return { ok: true, status: 200, json: async () => ({ email: 'alex.1@saifulinfo.com' }) };
      return { ok: true, status: 200, json: async () => ({ emails: [] }) };
    },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 2, url: 'https://1sec.email/en/' }],
        get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' })
      },
      storage: { session: { set: async () => {} } },
      scripting: {
        executeScript: async ({ target, func, args }) => {
          if (target.tabId === 2 && func.name === 'generateTempMail') {
            tabMailCalls++;
            return [{ result: 'fallback@1sec.email' }];
          }
          if (target.tabId === 2 && func.name === 'readMailboxPage') {
            return [{ result: { emails: [] } }];
          }
          return [{ result: { message: 'Checked', email: args[0].email, username: 'user123456', emailStatus: 'available' } }];
        }
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.verifyEmail = async (_tabId, email) => {
    verifyAttempts++;
    if (verifyAttempts === 1) {
      assert.equal(email, 'alex.1@saifulinfo.com');
      const err = new Error('Timed out');
      err.code = 'OTP_TIMEOUT';
      throw err;
    }
    assert.equal(email, 'fallback@1sec.email');
    return 'Email verification successful.';
  };
  env.tryRobotCheckbox = async () => 'CAPTCHA done';
  const res = await env.runFill({ tabId: 1, values: {}, useTempMail: true, autoVerify: true, clickRobot: true, otpTimeoutMs: 50 });
  assert.equal(tabMailCalls, 1);
  assert.equal(res.email, 'fallback@1sec.email');
  assert.equal(res.emailVerified, true);
});

test('mail.tm zero-tab flow creates account and extracts LOTTE Authentication number OTP with zero tabs opened', async () => {
  let tabsOpened = 0;
  const sessionStore = new Map();
  const env = {
    importScripts() {},
    setTimeout,
    clearTimeout,
    crypto,
    WORKFLOW_RULES: { mailProvider: 'mail.tm', mailApiUrl: '', mailApiKey: '' },
    fetch: async (url, init = {}) => {
      if (url === 'https://api.mail.tm/domains') {
        return { ok: true, status: 200, json: async () => ({ 'hydra:member': [{ domain: 'euploading.com', isActive: true }] }) };
      }
      if (url === 'https://api.mail.tm/accounts' && init.method === 'POST') {
        const body = JSON.parse(init.body);
        return { ok: true, status: 201, json: async () => ({ id: 'acc-1', address: body.address }) };
      }
      if (url === 'https://api.mail.tm/token' && init.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ token: 'jwt-mailtm-token' }) };
      }
      if (url === 'https://api.mail.tm/messages') {
        assert.equal(init.headers?.Authorization, 'Bearer jwt-mailtm-token');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            'hydra:member': [{ id: 'msg-1', subject: '(NO REPLY) [LOTTE HOTELS & RESORTS] Verification Code' }]
          })
        };
      }
      if (url === 'https://api.mail.tm/messages/msg-1') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'msg-1',
            subject: '(NO REPLY) [LOTTE HOTELS & RESORTS] Verification Code',
            text: 'Dear Customer,\nPlease enter the authentication number.\n\nAuthentication number\n\n727605',
            html: ['<p>Authentication number</p><b>727605</b>']
          })
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => { tabsOpened++; return []; },
        create: async () => { tabsOpened++; return { id: 99 }; }
      },
      storage: {
        session: {
          set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
          get: async (key) => ({ [key]: sessionStore.get(key) })
        }
      }
    }
  };
  vm.runInNewContext(read('verification.js'), env);
  vm.runInNewContext(read('background.js'), env);

  const email = await env.freshEmail(1);
  assert.match(email, /^qff[a-z0-9]+@euploading\.com$/);
  assert.equal(tabsOpened, 0);

  const inbox = await env.readInbox(email, 1);
  assert.equal(inbox.length, 1);
  assert.equal(env.extractVerificationCode(inbox), '727605');
  assert.equal(tabsOpened, 0);
});

test('mail.tm failure automatically falls back to 1sec.email tab mode', async () => {
  let tabMailCalls = 0;
  const env = {
    importScripts() {},
    generateTempMail() {},
    setTimeout,
    clearTimeout,
    WORKFLOW_RULES: { mailProvider: 'mail.tm', mailApiUrl: '', mailApiKey: '' },
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 2, url: 'https://1sec.email/en/' }]
      },
      storage: { session: { set: async () => {}, get: async () => ({}) } },
      scripting: {
        executeScript: async ({ target, func }) => {
          if (target.tabId === 2 && func.name === 'generateTempMail') {
            tabMailCalls++;
            return [{ result: 'fallback-mailtm@1sec.email' }];
          }
          return [{ result: null }];
        }
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  const email = await env.freshEmail(1);
  assert.equal(tabMailCalls, 1);
  assert.equal(email, 'fallback-mailtm@1sec.email');
});

test('mail.tm OTP timeout rotates to a fresh zero-tab mail.tm address with allowResend before 1sec.email fallback', async () => {
  let tabsOpened = 0;
  let accountCounter = 0;
  const fillCalls = [];
  const sessionStore = new Map();
  const env = {
    importScripts() {},
    fillForm() {},
    setTimeout,
    clearTimeout,
    crypto,
    WORKFLOW_RULES: { mailProvider: 'mail.tm', mailApiUrl: '', mailApiKey: '' },
    fetch: async (url, init = {}) => {
      if (url === 'https://api.mail.tm/domains') {
        return { ok: true, status: 200, json: async () => ({ 'hydra:member': [{ domain: 'euploading.com', isActive: true }] }) };
      }
      if (url === 'https://api.mail.tm/accounts' && init.method === 'POST') {
        accountCounter++;
        const body = JSON.parse(init.body);
        return { ok: true, status: 201, json: async () => ({ id: `acc-${accountCounter}`, address: body.address }) };
      }
      if (url === 'https://api.mail.tm/token' && init.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ token: `jwt-${accountCounter}` }) };
      }
      if (url === 'https://api.mail.tm/messages') {
        return { ok: true, status: 200, json: async () => ({ 'hydra:member': [] }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => { tabsOpened++; return []; },
        create: async () => { tabsOpened++; return { id: 99 }; },
        get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' })
      },
      storage: {
        session: {
          set: async (obj) => { for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v); },
          get: async (key) => ({ [key]: sessionStore.get(key) })
        }
      },
      scripting: {
        executeScript: async ({ args }) => {
          fillCalls.push(args);
          return [{ result: { message: 'Checked', email: args[0].email, username: 'user123456', emailStatus: 'available' } }];
        }
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  let verifyAttempts = 0;
  let firstEmail;
  env.verifyEmail = async (_tabId, email) => {
    verifyAttempts++;
    if (verifyAttempts === 1) {
      firstEmail = email;
      const err = new Error('Timed out');
      err.code = 'OTP_TIMEOUT';
      throw err;
    }
    assert.notEqual(email, firstEmail);
    assert.match(email, /@euploading\.com$/);
    return 'Email verification successful.';
  };
  env.tryRobotCheckbox = async () => 'CAPTCHA done';
  const res = await env.runFill({ tabId: 1, values: {}, useTempMail: true, autoVerify: true, clickRobot: true, otpTimeoutMs: 50 });
  assert.equal(tabsOpened, 0);
  assert.equal(accountCounter, 2);
  assert.equal(fillCalls.length, 2);
  assert.equal(fillCalls[1][1]?.allowResend, true);
  assert.equal(res.emailVerified, true);
});
