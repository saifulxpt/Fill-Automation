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

test('custom date dropdowns never click hidden month options when selecting day <= 12', async () => {
  const selects = {};
  const widgets = {};
  function makeWidget(id, placeholder, values, onChange) {
    let open = false;
    let current = '';
    const sel = {
      id, name: id, type: 'select-one',
      options: [{ value: '', textContent: placeholder }, ...values.map(v => ({ value: v, textContent: v }))],
      get selectedIndex() { return Math.max(0, this.options.findIndex(o => o.value === current)); },
      get value() { return current; },
      set value(_) { /* Controlled React select ignores direct DOM writes; only option clicks update state. */ },
      getAttribute: () => null, closest: () => null, dispatchEvent: () => {}
    };
    const trigger = {
      tagName: 'BUTTON',
      get textContent() { return current || placeholder; },
      get offsetParent() { return {}; },
      children: [],
      getAttribute: () => null,
      contains: () => false,
      click() { open = !open; }
    };
    const optionEls = values.map(v => ({
      tagName: 'LI',
      textContent: v,
      get offsetParent() { return open ? {} : null; },
      children: [],
      getAttribute: (name) => name === 'role' ? 'option' : null,
      contains: () => false,
      click() {
        current = v;
        open = false;
        if (onChange) onChange(v);
      }
    }));
    const container = {
      parentElement: null,
      querySelector(q) { return q.includes('button') ? trigger : null; },
      querySelectorAll(q) {
        if (q.includes('select[id^="birth"]')) return [sel];
        if (q.includes('[role="option"]')) return optionEls;
        if (q.includes('button')) return [trigger];
        return [];
      }
    };
    sel.parentElement = container;
    selects[id] = sel;
    widgets[id] = { sel, trigger, optionEls, container };
    return widgets[id];
  }
  makeWidget('birthYear', 'YYYY', ['1999', '2000']);
  makeWidget('birthMonth', 'MM', ['01', '04', '11'], () => { /* changing month resets day if day was already set */ });
  makeWidget('birthDay', 'DD', ['01', '04', '11', '15']);
  const allButtons = () => Object.values(widgets).map(w => w.trigger);
  const allOptions = () => Object.values(widgets).flatMap(w => w.optionEls);
  const env = {
    window: {}, CSS: { escape: value => value }, setTimeout, clearTimeout,
    Event: class { constructor(type) { this.type = type; } },
    document: {
      body: {},
      querySelector: () => null,
      getElementById: id => selects[id],
      querySelectorAll: selector => {
        if (selector === 'select') return Object.values(selects);
        if (selector.includes('[role="option"]') && selector.includes('span')) return [...allOptions(), ...allButtons()];
        if (selector.includes('[role="option"]')) return allOptions();
        if (selector.includes('button')) return allButtons();
        return [];
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../form-filler.js'), 'utf8'), env);
  const result = await env.fillForm({ birthDate: '2000-04-11' });
  assert.equal(result.__qffError, undefined);
  assert.deepEqual(Array.from(result.profileWarnings), []);
  assert.equal(selects.birthYear.value, '2000');
  assert.equal(selects.birthMonth.value, '04');
  assert.equal(selects.birthDay.value, '11');
});
