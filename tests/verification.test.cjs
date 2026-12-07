const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../verification.js'), 'utf8');
const context = {};
vm.runInNewContext(source, context);

test('extracts labelled numeric OTP including leading zero', () => {
  assert.equal(context.extractVerificationCode([{ id: 1, subject: 'Email verification', text: 'Your verification code is 012345.' }]), '012345');
});
test('extracts HTML and Korean verification messages', () => {
  assert.equal(context.extractVerificationCode([{ id: 1, html: '<p>Verification number</p><b>987654</b>' }]), '987654');
  assert.equal(context.extractVerificationCode([{ id: 1, text: '인증번호: 123456' }]), '123456');
});
test('supports code before verification description', () => {
  assert.equal(context.extractVerificationCode([{ id: 1, subject: '246810 is your verification code' }]), '246810');
});
test('does not mistake dates or phone numbers for OTP', () => {
  assert.equal(context.extractVerificationCode([{ id: 1, text: 'Call 12345678. Date 2026-12-07.' }]), null);
});
test('excludes messages that existed before sending verification', () => {
  assert.equal(context.extractVerificationCode([{ id: 1, text: 'OTP: 123456' }, { id: 2, text: 'OTP: 654321' }], [1]), '654321');
});
test('refuses multiple distinct codes, but accepts repeated same code', () => {
  assert.throws(() => context.extractVerificationCode([{ text: 'OTP: 123456. Verification code: 654321' }]), /Multiple/);
  assert.equal(context.extractVerificationCode([{ subject: 'OTP: 123456', text: 'Verification code: 123456' }]), '123456');
});

async function verifyForm(reply, expectedEmail = 'mine@1sec.email', clearCode = false, disabledMs = 0) {
  let clicks = 0;
  const events = [];
  const body = {};
  const button = { textContent: 'Verify', getClientRects: () => [1], getAttribute: () => null, click: () => { clicks++; env.window.alert(reply); } };
  const parent = { parentElement: body, contains: (el) => el === button };
  class Input {
    constructor(name, type, placeholder, value = '') { Object.assign(this, { name, type, placeholder, value, parentElement: parent }); }
    getAttribute() { return null; }
    getClientRects() { return [1]; }
    dispatchEvent(event) { events.push(event.type); if(clearCode && event.type === 'blur') this.value=''; }
    set value(value) { this.current = value; }
    get value() { return this.current; }
  }
  const input = new Input('certiNum', 'text', 'Enter Code');
  input.id=':r2:certiNum';
  input.disabled = !!disabledMs;
  if (disabledMs > 0) setTimeout(() => { input.disabled=false; },disabledMs);
  const account=new Input('emailId','text','Enter email or ID','user123456');
  account.id=':r2:accountId';
  const email = new Input('email', 'email', '', 'mine@1sec.email');
  email.id=':r2:email';
  const originalAlert = () => {};
  const env = {
    CSS: {escape: value=>value},
    document: { body, querySelector: ()=>null, querySelectorAll: (selector) => selector === 'input' ? [account, email, input] : [button] },
    HTMLInputElement: Input, Event: class { constructor(type) { this.type = type; } },
    getComputedStyle: () => ({ visibility: 'visible' }),
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout, clearTimeout, window: { alert: originalAlert }
  };
  vm.runInNewContext(source, env);
  try {
    const result = await env.applyVerificationCode(reply === null ? null : '012345', expectedEmail);
    if(result.__qffError) throw new Error(result.__qffError.message);
    assert.equal(env.window.alert, originalAlert);
    return { result, input, clicks, events };
  } catch (error) { assert.equal(clicks, 0); throw error; }
}
test('fills code with native events, clicks Verify, and confirms success', async () => {
  const { result, input, clicks, events } = await verifyForm('Email has been verified');
  assert.equal(input.value, '012345');
  assert.equal(clicks, 1);
  assert.deepEqual(events, ['input', 'change', 'blur']);
  assert.equal(result.status, 'verified');
});
test('reports invalid codes as failure', async () => {
  assert.equal((await verifyForm('Invalid verification code')).result.status, 'failed');
});
test('does not claim success for an unknown response', async () => {
  assert.equal((await verifyForm('Please contact support')).result.status, 'unknown');
});
test('refuses to insert code when form email changes', async () => {
  await assert.rejects(verifyForm('Verified', 'other@1sec.email'), /email changed/);
});

test('background polling waits for mail and then submits only the extracted code', async () => {
  const calls = [];
  let polls = 0;
  const env = {
    importScripts() {}, setTimeout: (callback) => { callback(); }, AbortSignal,
    applyVerificationCode() {}, extractVerificationCode: context.extractVerificationCode,
    fetch: async () => ({ ok: true, json: async () => ({ emails: ++polls === 1 ? [] : [{ id: 'new', text: 'Verification code: 123456' }] }) }),
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      scripting: { executeScript: async (request) => { calls.push(request); return [{ result: request.args[0] ? { status: 'verified' } : { email: 'mine@1sec.email' } }]; } }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8'), env);
  env.readInbox = async () => (++polls === 1 ? [] : [{ id: 'new', text: 'Verification code: 123456' }]);
  env.typeVerificationCode = async (_tab, _email, code) => assert.equal(code, '123456');
  const result = await env.verifyEmail(1, 'mine@1sec.email', async () => {});
  assert.equal(polls, 2);
  assert.equal(calls.at(-1).args[0], '123456');
  assert.equal(calls.at(-1).args[1], 'mine@1sec.email');
  assert.equal(calls.at(-1).world, 'MAIN');
  assert.match(result, /successful/);
});

test('code cleared by page validation stops before Verify click', async () => {
 await assert.rejects(verifyForm('Verified','mine@1sec.email',true),/did not stay/);
});

test('disabled LOTTE code field is inspectable while email sending is pending',async()=>{
 const result=await verifyForm(null,'mine@1sec.email',false,-1);
 assert.equal(result.result.codeFieldReady,false);assert.equal(result.clicks,0);
});
test('code entry waits for LOTTE field to become enabled',async()=>{
 const result=await verifyForm('Email has been verified','mine@1sec.email',false,250);
 assert.equal(result.result.status,'verified');assert.equal(result.clicks,1);
});

test('Step 4 falls back to DOM code fill when another extension blocks debugger.attach', async () => {
  const calls = [];
  const env = {
    importScripts() {}, setTimeout: (callback) => { callback(); }, AbortSignal,
    applyVerificationCode() {}, extractVerificationCode: context.extractVerificationCode,
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { query: async () => [{ id: 1 }] },
      debugger: { attach: async () => { throw new Error('Cannot access a chrome-extension:// URL of different extension'); } },
      scripting: { executeScript: async (request) => { calls.push(request); return [{ result: request.args[0] ? { status: 'verified' } : { email: 'mine@1sec.email' } }]; } }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8'), env);
  env.readInbox = async () => [{ id: 'new', text: 'Verification code: 654321' }];
  const result = await env.verifyEmail(1, 'mine@1sec.email', async () => {});
  assert.match(result, /successful/);
  const lastCall = calls.at(-1);
  assert.equal(lastCall.world, 'MAIN');
  assert.deepEqual(Array.from(lastCall.args), ['654321', 'mine@1sec.email']);
});
