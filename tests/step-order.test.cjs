const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function setup(failure = false) {
  const steps = [];
  const env = { importScripts() {}, fillForm() {}, chrome: {
    runtime: { onMessage: { addListener() {} } },
    tabs: { get: async () => ({ url: 'https://example.com/form' }) },
    storage: { session: { set: async () => {} } },
    scripting: { executeScript: async () => { steps.push('fill-and-check'); return [{ result: { message: 'Checked', email: 'mine@1sec.email', emailStatus: 'available' } }]; } }
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8'), env);
  env.freshEmail = async () => { steps.push('mailbox'); return 'mine@1sec.email'; };
  env.readInbox = async () => [];
  env.verifyEmail = async () => { steps.push('email-verification'); if (failure) throw new Error('Step 4/5: Code missing'); return 'Email verification successful.'; };
  env.tryRobotCheckbox = async () => { steps.push('captcha'); return 'Checked'; };
  return { env, steps };
}
test('full flow follows mailbox, field checks, verification, then CAPTCHA', async () => {
  const { env, steps } = setup();
  await env.runFill({ tabId: 1, values: {}, useTempMail: true, autoVerify: true, clickRobot: true });
  assert.deepEqual(steps, ['mailbox', 'fill-and-check', 'email-verification', 'captcha']);
});
test('email verification failure cannot advance to CAPTCHA', async () => {
  const { env, steps } = setup(true);
  const result = await env.runFill({ tabId: 1, values: {}, useTempMail: true, autoVerify: true, clickRobot: true });
  assert.deepEqual(steps, ['mailbox', 'fill-and-check', 'email-verification']);
  assert.match(result.message, /Step 4\/5/);
  assert.doesNotMatch(result.message, /Code filled/);
});
test('code entry uses focused browser input and detaches afterward', async () => {
  const { env } = setup();
  const events = [];
  env.chrome.tabs.query = async () => [{ id: 1 }];
  env.applyVerificationCode = function () {};
  env.chrome.scripting.executeScript = async (request) => {
    assert.equal(request.args[2], 'focus');
    return [{ result: { focused: true } }];
  };
  env.chrome.debugger = {
    attach: async () => events.push('attach'),
    sendCommand: async (_, method, params) => { events.push(method); assert.equal(params.text, '012345'); },
    detach: async () => events.push('detach')
  };
  await env.typeVerificationCode(1, 'mine@1sec.email', '012345');
  assert.deepEqual(events, ['attach', 'Input.insertText', 'detach']);
});
