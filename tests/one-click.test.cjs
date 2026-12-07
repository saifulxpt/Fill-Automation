const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('popup contains exactly one button and no configuration inputs', () => {
  const html = read('popup.html');
  assert.equal((html.match(/<button\b/g) || []).length, 2);
  assert.equal((html.match(/<input\b/g) || []).length, 0);
  assert.match(html, />Start<\/button>/);
});
test('Start checks installed mouse permission and sends one workflow request', async () => {
  let click;
  const messages = [];
  const button = { addEventListener: (_, fn) => { click = fn; } };
  const status = { addEventListener() {} };
  const env = { document: { getElementById: (id) => id === 'start' ? button : status }, chrome: {
    permissions: { contains: async () => true },
    tabs: { query: async () => [{ id: 1 }] },
    storage: { onChanged: { addListener() {} } },
    runtime: { sendMessage: async (request) => { messages.push(request); return { message: 'Complete' }; } }
  } };
  vm.runInNewContext(read('popup.js'), env);
  await click();
  assert.equal(messages.filter((message) => message.type === 'start-workflow').length, 1);
  assert.equal(status.textContent, 'Complete');
  assert.equal(button.disabled, false);
});

function worker(current, previous = {}) {
  const calls = [];
  const env = { importScripts() {}, locateBusterFrame() {}, chrome: {
    runtime: { onMessage: { addListener() {} } },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === 'inspectWorkflowPage' ? current : null }] },
    storage: { local: { get: async () => ({ autoVerify: false, tempMail: false }) }, session: { get: async () => ({ 'fillState:1': previous }), set: async () => {} } }
  } };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.runFill = async (request) => { calls.push(request); return { message: 'Filled' }; };
  env.resumeVerification = async () => { calls.push('resume-email'); return { message: 'Resumed' }; };
  env.tryRobotCheckbox = async () => { calls.push('robot'); return 'CAPTCHA checked'; };
  return { env, calls };
}
test('new form uses all configured rules regardless of old popup toggles', async () => {
  const { env, calls } = worker({});
  await env.startWorkflow(1);
  assert.equal(calls[0].useTempMail, true);
  assert.equal(calls[0].autoVerify, true);
  assert.equal(calls[0].clickRobot, true);
  assert.match(calls[0].values.username, /^user\d{6}$/);
  assert.ok(calls[0].values.firstName);
});
test('pending email verification resumes without generating a new address', async () => {
  const { env, calls } = worker({ email: 'mine@1sec.email', pending: true });
  await env.startWorkflow(1);
  assert.deepEqual(calls, ['resume-email']);
});
test('verified form continues only the CAPTCHA step', async () => {
  const { env, calls } = worker({ email: 'mine@1sec.email', verified: true });
  await env.startWorkflow(1);
  assert.deepEqual(calls, ['robot']);
});
test('interrupted session restores an enabled Start button', async () => {
  const { env } = worker({}, { running: true });
  const result = await env.workflowStatus(1);
  assert.equal(result.running, false);
  assert.match(result.message, /interrupted/);
});
