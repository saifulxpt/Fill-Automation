const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
function setup(result) {
  const saved = {};
  const env = { chrome: {
    runtime: { getManifest: () => ({ version: 'test' }) },
    storage: { local: { get: async key => ({ [key]: saved[key] }), set: async data => Object.assign(saved, data) } },
    scripting: { executeScript: async options => options.func.name === 'diagnosticPageSnapshot'
      ? [{ result: { fields: [{ name: 'verificationCode', hasValue: false }] } }]
      : [{ frameId: 0, result }] }
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../diagnostics.js'), 'utf8'), env);
  return { env, saved };
}
test('serialized page exception preserves cause and captures metadata', async () => {
  const { env, saved } = setup({ __qffError: { message: 'Input disappeared', stack: 'Error at fillForm:50' } });
  await env.startDebugRun(1);
  await assert.rejects(env.executeLoggedScript({ target: { tabId: 1 }, func: function fillForm() {} }), /Input disappeared/);
  const events = saved['debugReport:1'].events;
  assert.ok(events.some(event => event.event === 'script.error' && event.details.message === 'Input disappeared'));
  assert.ok(events.some(event => event.event === 'script.error.snapshot'));
});
test('missing result records a DOM snapshot rather than just a vague status', async () => {
  const { env, saved } = setup(undefined);
  await env.executeLoggedScript({ target: { tabId: 1 }, func: function fillForm() {} });
  assert.ok(saved['debugReport:1'].events.some(event => event.event === 'script.empty-result.snapshot'));
});
test('arguments, password, mailbox addresses, and numeric OTPs are excluded', async () => {
  const { env, saved } = setup({ message: 'success' });
  await env.executeLoggedScript({ target: { tabId: 1 }, func: function fillForm() {}, args: [{ password: 'secret-password', email: 'private@example.com' }] });
  await env.debugEvent(1, 'error', { message: 'secret-password private@example.com 012345', password: 'secret-password', args: ['unsafe'] });
  const report = JSON.stringify(saved);
  for (const secret of ['secret-password', 'private@example.com', '012345', 'unsafe']) assert.ok(!report.includes(secret));
});
test('mailbox operations join the form report', async () => {
  const { env, saved } = setup({ emails: [] });
  env.bindDebugTab(2, 1);
  await env.executeLoggedScript({ target: { tabId: 2 }, func: function readMailboxPage() {} });
  assert.ok(saved['debugReport:1']);
  assert.equal(saved['debugReport:2'], undefined);
});
test('queued diagnostics preserve concurrent events', async () => {
  const { env, saved } = setup({});
  await Promise.all([env.debugEvent(1, 'first'), env.debugEvent(1, 'second')]);
  assert.equal(saved['debugReport:1'].events.length, 2);
});
