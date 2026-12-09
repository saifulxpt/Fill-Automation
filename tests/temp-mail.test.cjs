const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('reads only the address display and waits for New Address to change it', async () => {
  const address = { textContent: 'old@1sec.email', getClientRects: () => [1] };
  let clicks = 0;
  const button = { textContent: 'New Address', getAttribute: () => null, getClientRects: () => [1], click: () => { clicks++; address.textContent = 'fresh@1sec.email'; } };
  const context = { Date, setTimeout, getComputedStyle: () => ({ visibility: 'visible' }), document: { querySelectorAll: (selector) => selector === 'button' ? [button] : [address] } };
  vm.runInNewContext(source('temp-mail.js'), context);
  assert.equal(await context.generateTempMail(), 'fresh@1sec.email');
  assert.equal(clicks, 1);
});
test('supports localized 1sec.email New Address button (e.g. Spanish Nueva dirección)', async () => {
  const address = { textContent: 'old@1sec.email', getClientRects: () => [1] };
  let clicks = 0;
  const button = { textContent: '+ Nueva dirección', getAttribute: () => null, getClientRects: () => [1], click: () => { clicks++; address.textContent = 'spanish-fresh@1sec.email'; } };
  const context = { Date, setTimeout, getComputedStyle: () => ({ visibility: 'visible' }), document: { querySelectorAll: (selector) => selector === 'button' ? [button] : [address] } };
  vm.runInNewContext(source('temp-mail.js'), context);
  assert.equal(await context.generateTempMail(), 'spanish-fresh@1sec.email');
  assert.equal(clicks, 1);
});
test('falls back to existing empty mailbox if New Address is rate-limited', async () => {
  let now = 1000;
  const address = { textContent: 'unused@1sec.email', getClientRects: () => [1] };
  const button = { textContent: 'New Address', getAttribute: () => null, getClientRects: () => [1], click: () => {} };
  const inbox = { querySelectorAll: () => [] };
  const context = {
    Date: { now: () => (now += 3000) },
    setTimeout: (fn) => fn(),
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      querySelector: () => inbox,
      querySelectorAll: (selector) => selector === 'button' ? [button] : [address]
    }
  };
  vm.runInNewContext(source('temp-mail.js'), context);
  assert.equal(await context.generateTempMail(), 'unused@1sec.email');
});
test('brand-new empty 1sec.email tab returns its fresh address immediately without waiting', async () => {
  let clicks = 0;
  const address = { textContent: 'instant@1sec.email', getClientRects: () => [1] };
  const button = { textContent: 'New Address', getAttribute: () => null, getClientRects: () => [1], click: () => { clicks++; } };
  const inbox = { querySelectorAll: () => [] };
  const context = {
    Date,
    setTimeout,
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      querySelector: () => inbox,
      querySelectorAll: (selector) => selector === 'button' ? [button] : [address]
    }
  };
  vm.runInNewContext(source('temp-mail.js'), context);
  assert.equal(await context.generateTempMail(true), 'instant@1sec.email');
  assert.equal(clicks, 0);
});

function background(replies, failMail = false) {
  const fills = [];
  const states = [];
  let mails = 0;
  const context = {
    importScripts() {}, fillForm() {}, generateTempMail() {}, setTimeout,
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      storage: { session: { set: async (state) => states.push(state) } },
      tabs: { query: async () => [{ id: 2, url: 'https://1sec.email/' }], get: async (id) => ({ id, status: 'complete', url: id === 1 ? 'https://example.com/form' : 'https://1sec.email/' }) },
      scripting: { executeScript: async ({ target, args }) => {
        if (target.tabId === 2) {
          if (failMail) throw new Error('Provider unavailable');
          return [{ result: `fresh${++mails}@1sec.email` }];
        }
        fills.push(args[0]);
        return [{ result: replies.shift() }];
      } }
    }
  };
  vm.runInNewContext(source('background.js'), context);
  return { context, fills, states, mails: () => mails };
}

test('email duplicate gets a fresh address without refilling ID', async () => {
  const env = background([{ message: 'Duplicate', username: 'checked-id', emailStatus: 'duplicate' }, { message: 'Email available', emailStatus: 'available' }]);
  const result = await env.context.runFill({ tabId: 1, useTempMail: true, values: { username: 'first-id', firstName: 'Alex' } });
  assert.equal(env.mails(), 2);
  assert.equal(env.fills[0].email, 'fresh1@1sec.email');
  assert.deepEqual(Object.keys(env.fills[1]), ['email']);
  assert.equal(result.username, 'checked-id');
  assert.equal(result.email, 'fresh2@1sec.email');
  assert.equal(env.states.at(-1)['fillState:1'].running, false);
});

test('temp email retry limit is five checks', async () => {
  const env = background(Array.from({ length: 5 }, () => ({ emailStatus: 'duplicate' })));
  const result = await env.context.runFill({ tabId: 1, useTempMail: true, values: {} });
  assert.equal(env.mails(), 5);
  assert.equal(env.fills.length, 5);
  assert.match(result.message, /after 5 checks/);
});

test('provider failure never fills a fabricated address', async () => {
  const env = background([], true);
  const result = await env.context.runFill({ tabId: 1, useTempMail: true, values: {} });
  assert.equal(env.fills.length, 0);
  assert.match(result.message, /Provider unavailable/);
});

test('manual email mode does not open temp mail', async () => {
  const env = background([{ message: 'Email available', emailStatus: 'available', email: 'mine@example.com' }]);
  await env.context.runFill({ tabId: 1, useTempMail: false, values: { email: 'mine@example.com' } });
  assert.equal(env.mails(), 0);
  assert.equal(env.fills[0].email, 'mine@example.com');
});

test('unknown response stops email rotation', async () => {
  const env = background([{ message: 'Check manually', emailStatus: 'timeout' }]);
  await env.context.runFill({ tabId: 1, useTempMail: true, values: {} });
  assert.equal(env.mails(), 1);
  assert.equal(env.fills.length, 1);
});
