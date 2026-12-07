const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

async function run(idReplies, emailReplies = ['Email is available'], options = {}) {
  const popup = new Map();
  const listeners = {};
  const element = (id) => {
    if (!popup.has(id)) popup.set(id, { value: '', checked: false, addEventListener: (_, fn) => { listeners[id] = fn; } });
    return popup.get(id);
  };
  const inputs = [];
  const buttons = [];
  let checks = 0;
  let alerts = 0;
  const timeline = [];
  const body = {};
  const container = { parentElement: body, contains: (el) => inputs.includes(el) || buttons.includes(el) };
  class Input {
    constructor(name, top) { Object.assign(this, { name, id: name, type: 'text', tagName: 'INPUT', parentElement: container, maxLength: 20, top }); }
    set value(value) { this.currentValue = value; }
    get value() { return this.currentValue; }
    getAttribute() { return null; }
    closest() { return null; }
    dispatchEvent() {}
    getBoundingClientRect() { return { left: 0, right: 100, top: this.top, bottom: this.top + 40, height: 40 }; }
  }
  const brokenMonth = { id:'birthMonth',name:'birthMonth',type:'select-one',value:'',selectedIndex:0,options:[{value:'',textContent:'MM'}],getAttribute:()=>null,closest:()=>null,dispatchEvent(){} };
  const page = {
    getElementById: id => options.brokenBirthDate && id === 'birthMonth' ? brokenMonth : undefined,
    body,
    querySelector: (selector) => options.explicitIdLabel && selector.includes('username') ? {textContent:'ID *'} : null,
    querySelectorAll: (selector) => selector === 'input, textarea' ? inputs : selector === 'select' ? (options.brokenBirthDate ? [brokenMonth] : []) : buttons
  };
  const context = {
    document: { getElementById: element },
    console, setTimeout, clearTimeout,
    CSS: { escape: (s) => s }, Event: class {},
    HTMLInputElement: Input, HTMLTextAreaElement: Input,
    MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ visibility: 'visible' }),
    chrome: {
      storage: { local: { get: (_, cb) => cb({}), set: (_, cb) => cb() } },
      tabs: { query: async () => [{ id: 1 }] },
      scripting: { executeScript: async ({ func, args, world }) => {
        assert.equal(world, 'MAIN');
        context.document = page;
        try { return [{ result: await func(...args) }]; }
        finally { context.document = { getElementById: element }; }
      } }
    }
  };
  context.window = { alert: () => { alerts++; } };
  const originalAlert = context.window.alert;
  for (const [name, top, replies] of [['username', 0, idReplies], ['email', 100, emailReplies]]) {
    const input = new Input(name, top);
    if (name === 'username' && options.misleadingEmailHint) { input.name = 'memberId'; input.placeholder = 'Email or ID'; }
    if (name === 'username' && options.explicitIdLabel) { input.name='emailOrId'; input.type='email'; input.placeholder='Email'; }
    if (name === 'username' && options.lotteFields) { input.name='emailId'; input.id=':r2:accountId'; input.placeholder='Enter email or ID'; }
    if (name === 'email' && options.lotteFields) { input.name='email'; input.id=':r2:email'; input.type='email'; }
    inputs.push(input);
    buttons.push({
      textContent: 'Check for duplicates',
      getClientRects: () => [1], getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 110, top, bottom: top + 40, height: 40 }),
      disabled: !!options.buttonDelay,
      click: () => {
        checks++;
        timeline.push({field:name,event:'click',at:Date.now(),email:inputs[1]?.value||''});
        if(name==='username' && options.silentID) return;
        const reply=replies.shift() || 'Available';
        const respond=()=>{
          if(name==='username' && options.changeID) inputs[0].value='changed-by-page';
          timeline.push({field:name,event:'response',at:Date.now()});
          context.window.alert(reply);
        };
        if(options.responseDelay) setTimeout(respond,options.responseDelay);else respond();
      }
    });
  }
  if(options.buttonDelay) setTimeout(()=>buttons.forEach(button=>{button.disabled=false;}),options.buttonDelay);
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../form-filler.js'), 'utf8'), context);
  context.document = page;
  const result = await context.fillForm({ username: 'user123456', email: 'test@example.com', ...(options.brokenBirthDate ? {birthDate:'1996-12-07'} : {}) }, {settleMs:10,responseTimeoutMs:options.responseTimeoutMs||2000});
  assert.equal(context.window.alert, originalAlert);
  assert.equal(context.window.__quickFormFillerRunning, false);
  return { message: result.message, inputs, checks, alerts, timeline, result };

}

test('retries a duplicate ID, then checks email', async () => {
  const result = await run(['ID already exists', 'ID is available']);
  assert.equal(result.checks, 3);
  assert.notEqual(result.inputs[0].value, 'user123456');
  assert.match(result.message, /ID available.*Email available/);
});
test('stops after five duplicate ID checks', async () => {
  const result = await run(Array(5).fill('ID already exists'));
  assert.equal(result.checks, 5);
  assert.match(result.message, /after 5 checks/);
});
test('leaves duplicate email unchanged and asks for another', async () => {
  const result = await run(['Available'], ['Email already registered']);
  assert.equal(result.checks, 2);
  assert.equal(result.inputs[1].value, 'test@example.com');
  assert.match(result.message, /enter another email/);
});
test('network errors stop without generating a new ID', async () => {
  const result = await run(['Network error']);
  assert.equal(result.checks, 1);
  assert.equal(result.inputs[0].value, 'user123456');
  assert.match(result.message, /error; check manually/);
});
test('unknown alerts stop and remain visible to the user', async () => {
  const result = await run(['Please contact support']);
  assert.equal(result.checks, 1);
  assert.equal(result.alerts, 1);
  assert.match(result.message, /unknown; check manually/);
});

test('ID remains an ID when its placeholder also mentions email', async () => {
 const result=await run(['Available'],['Available'],{misleadingEmailHint:true});
 assert.equal(result.inputs[0].value,'user123456');
 assert.equal(result.inputs[1].value,'test@example.com');
 assert.match(result.message,/ID available.*Email available/);
});

test('visible ID label overrides misleading email type and placeholder', async () => {
 const result=await run(['Available'],['Available'],{explicitIdLabel:true});
 assert.equal(result.inputs[0].value,'user123456');
 assert.equal(result.inputs[1].value,'test@example.com');
});

test('slow ID response completes before email is filled or checked',async()=>{
 const result=await run(['Available'],['Available'],{responseDelay:250});
 const idClick=result.timeline.find(item=>item.field==='username'&&item.event==='click');
 const idResponse=result.timeline.find(item=>item.field==='username'&&item.event==='response');
 const emailClick=result.timeline.find(item=>item.field==='email'&&item.event==='click');
 assert.equal(idClick.email,'');assert.ok(emailClick.at>=idResponse.at);
 assert.ok(result.result.checkHistory[0].durationMs>=200);
});
test('temporarily disabled check button is awaited, not skipped',async()=>{
 const result=await run(['Available'],['Available'],{buttonDelay:450});
 assert.equal(result.checks,2);assert.match(result.message,/Email available/);
});
test('missing response times out without filling email or retrying ID',async()=>{
 const result=await run([],[],{silentID:true,responseTimeoutMs:200});
 assert.equal(result.checks,1);assert.equal(result.inputs[1].value,undefined);
 assert.match(result.message,/timeout/);
});
test('changed ID invalidates an otherwise available response',async()=>{
 const result=await run(['Available'],[],{changeID:true});
 assert.equal(result.checks,1);assert.match(result.message,/field changed/);
 assert.equal(result.inputs[1].value,undefined);
});

test('LOTTE report: emailId name with React accountId is username, not email',async()=>{
 const result=await run(['Available'],['Available'],{lotteFields:true});
 assert.equal(result.result.__qffError,undefined);
 assert.equal(result.inputs[0].value,'user123456');
 assert.equal(result.inputs[1].value,'test@example.com');
 assert.equal(result.result.fieldMatches.username.name,'emailId');
 assert.equal(result.result.fieldMatches.email.name,'email');
 assert.deepEqual(result.result.checkHistory.map(item=>item.field).join(','),'username,email');
});

test('unavailable birth month never prevents ID/email duplicate checks',async()=>{
 const result=await run(['Available'],['Available'],{brokenBirthDate:true});
 assert.equal(result.result.__qffError,undefined);assert.equal(result.checks,2);
 assert.equal(result.inputs[0].value,'user123456');assert.equal(result.inputs[1].value,'test@example.com');
 assert.match(result.result.profileWarnings.join(','),/birthMonth/);
 assert.equal(result.result.emailStatus,'available');
});
