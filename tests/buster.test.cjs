const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname, '../buster.js'), 'utf8');

function setup(options = {}) {
  const events = [];
  let attachments = 0;
  let detachments = 0;
  const url = 'https://www.google.com/recaptcha/api2/bframe?k=test';
  const env = { chrome: {
    permissions: { contains: async () => options.permission !== false },
    tabs: { query: async () => [{ id: options.inactive ? 9 : 1 }] },
    webNavigation: { getAllFrames: async () => [{ frameId: 7, url }] },
    scripting: { executeScript: async ({ func }) => {
      if (func.name === 'locateBusterFrame') return [{ result: options.missing ? null : { url, x: 100, y: 200, sx: 1, sy: 1 } }];
      if (func.name === 'locateBusterButton' || func.name === 'locateRobotButton') return [{ result: { x: 20, y: 30 } }];
      return [{ result: options.obscured ? false : true }];
    } },
    debugger: {
      attach: async () => { if (options.attachFailure) throw new Error('Already attached'); attachments++; },
      detach: async () => { detachments++; },
      sendCommand: async (_, method, params) => {
        events.push({ method, ...params });
        if (options.pressFailure && params.type === 'mousePressed') throw new Error('Input failed');
      }
    }
  } };
  env.locateRobotButton = function locateRobotButton() {};
  vm.runInNewContext(code, env);
  return { env, events, attachments: () => attachments, detachments: () => detachments };
}
test('sends one browser mouse press/release at measured Buster coordinates', async () => {
  const fixture = setup();
  assert.match(await fixture.env.tryBusterClick(1), /one browser mouse click/);
  assert.deepEqual(fixture.events.map((event) => event.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.ok(fixture.events.every((event) => event.x === 120 && event.y === 230));
  assert.equal(fixture.attachments(), 1);
  assert.equal(fixture.detachments(), 1);
});
test('does not attach or click without optional permission', async () => {
  const fixture = setup({ permission: false });
  assert.match(await fixture.env.tryBusterClick(1), /Start/);
  assert.equal(fixture.attachments(), 0);
  assert.equal(fixture.events.length, 0);
});
test('missing Buster button stops without attaching', async () => {
  const fixture = setup({ missing: true });
  assert.match(await fixture.env.tryBusterClick(1), /No visible/);
  assert.equal(fixture.attachments(), 0);
});
test('obscured frame stops input and detaches', async () => {
  const fixture = setup({ obscured: true });
  assert.match(await fixture.env.tryBusterClick(1), /obscured/);
  assert.equal(fixture.events.length, 0);
  assert.equal(fixture.detachments(), 1);
});
test('input failure attempts mouse release and detaches', async () => {
  const fixture = setup({ pressFailure: true });
  assert.match(await fixture.env.tryBusterClick(1), /Input failed/);
  assert.equal(fixture.events.at(-1).type, 'mouseReleased');
  assert.equal(fixture.detachments(), 1);
});
test('inactive form tab never receives a click', async () => {
  const fixture = setup({ inactive: true });
  assert.match(await fixture.env.tryBusterClick(1), /Open the form tab/);
  assert.equal(fixture.events.length, 0);
});
test('existing debugger is not detached when attach fails', async () => {
  const fixture = setup({ attachFailure: true });
  assert.match(await fixture.env.tryBusterClick(1), /Already attached/);
  assert.equal(fixture.detachments(), 0);
});

test('robot checkbox uses the same browser mouse press/release path', async () => {
 const fixture=setup();
 assert.match(await fixture.env.tryWidgetMouseClick(1,'robot'), /robot checkbox/);
 assert.deepEqual(fixture.events.map(e=>e.type),['mouseMoved','mousePressed','mouseReleased']);
 assert.equal(fixture.detachments(),1);
});
