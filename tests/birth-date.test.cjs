const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
test('month update can replace day select before it is reacquired and filled', async () => {
  const selects = {};
  function select(id, values) {
    return { id, name: id, type: 'select-one', options: values.map(value => ({ value, textContent: value })),
      getAttribute: () => null, closest: () => null,
      dispatchEvent: (event) => {
        if (id === 'birthMonth' && event.type === 'change') setTimeout(() => { selects.birthDay = select('birthDay', ['', '7']); }, 50);
      }
    };
  }
  selects.birthYear = select('birthYear', ['', '1996']);
  selects.birthMonth = select('birthMonth', ['', '12']);
  selects.birthDay = select('birthDay', ['']);
  const original = Object.values(selects);
  const env = { window: {}, CSS: { escape: value => value }, setTimeout, clearTimeout,
    Event: class { constructor(type) { this.type = type; } },
    document: { querySelector: () => null, getElementById: id => selects[id], querySelectorAll: selector => selector === 'select' ? original : [] }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../form-filler.js'), 'utf8'), env);
  const result = await env.fillForm({ birthDate: '1996-12-07' });
  assert.equal(result.__qffError, undefined);
  assert.equal(selects.birthYear.value, '1996');
  assert.equal(selects.birthMonth.value, '12');
  assert.equal(selects.birthDay.value, '7');
});
