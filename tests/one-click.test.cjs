const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('popup contains Start, hidden Force Restart, and Debug buttons with no configuration inputs', () => {
  const html = read('popup.html');
  assert.equal((html.match(/<button\b/g) || []).length, 3);
  assert.equal((html.match(/<input\b/g) || []).length, 0);
  assert.match(html, />Start<\/button>/);
  assert.match(html, /id="restart"[^>]*hidden>Force Restart<\/button>/);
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
    tabs: { get: async () => ({ id: 1, url: 'https://example.com/form' }) },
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
test('interrupted session auto-resumes the remaining steps instead of stopping', async () => {
  const { env, calls } = worker({}, { running: true });
  const result = await env.workflowStatus(1);
  // Does not give up: reports recovery and keeps running.
  assert.equal(result.running, true);
  assert.match(result.message, /recover/i);
  // The fire-and-forget resume continues the workflow on its own.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls.length, 1);
});
test('concurrent autoResume calls for the same tab do not start duplicate runs', async () => {
  const { env, calls } = worker({}, { running: true });
  await Promise.all([env.autoResume(1), env.autoResume(1), env.autoResume(1)]);
  assert.equal(calls.length, 1);
});
test('watchdog alarm and tab activation instantly recover interrupted runs', async () => {
  let alarmListener;
  let activatedListener;
  const createdAlarms = [];
  const calls = [];
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      alarms: {
        get: (name, cb) => cb(createdAlarms.find((a) => a.name === name)),
        create: (name, opts) => createdAlarms.push({ name, ...opts }),
        onAlarm: { addListener: (fn) => { alarmListener = fn; } }
      },
      tabs: {
        get: async (id) => ({ id, url: 'https://example.com/form' }),
        onActivated: { addListener: (fn) => { activatedListener = fn; } }
      },
      scripting: { executeScript: async ({ func }) => [{ result: func.name === 'inspectWorkflowPage' ? { email: 'a@1sec.email', pending: true } : null }] },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async () => ({ 'fillState:7': { running: true } }),
          set: async () => {}
        }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.resumeVerification = async (tabId) => { calls.push(`resume:${tabId}`); return { message: 'Resumed' }; };
  assert.equal(createdAlarms.length, 1);
  assert.equal(createdAlarms[0].name, 'qff-watchdog');
  // Calling ensureWatchdogAlarm again must not recreate/reset an existing alarm.
  env.ensureWatchdogAlarm();
  assert.equal(createdAlarms.length, 1);
  // Watchdog alarm resumes interrupted tab.
  await alarmListener({ name: 'qff-watchdog' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, ['resume:7']);
  // Tab activation also triggers instant auto-resume.
  activatedListener({ tabId: 7 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, ['resume:7', 'resume:7']);
});
test('autoResume stops cleanly if the interrupted form tab was closed', async () => {
  const saved = [];
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { get: async () => { throw new Error('No tab with id'); } },
      scripting: { executeScript: async () => [{ result: {} }] },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async () => ({ 'fillState:9': { running: true } }),
          set: async (obj) => { saved.push(obj); }
        }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  await env.autoResume(9);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]['fillState:9'].running, false);
  assert.match(saved[0]['fillState:9'].message, /closed/i);
});
test('popup recovers via workflow-status if worker port closes mid-run', async () => {
  let click;
  const button = { addEventListener: (_, fn) => { click = fn; } };
  const status = { addEventListener() {} };
  const env = {
    document: { getElementById: (id) => id === 'start' ? button : status },
    chrome: {
      permissions: { contains: async () => true },
      tabs: { query: async () => [{ id: 1 }] },
      storage: { onChanged: { addListener() {} } },
      runtime: {
        sendMessage: async (request) => {
          if (request.type === 'start-workflow') throw new Error('The message port closed before a response was received.');
          if (request.type === 'workflow-status') return { running: true, message: 'Recovering interrupted run; continuing the remaining steps…' };
        }
      }
    }
  };
  vm.runInNewContext(read('popup.js'), env);
  await click();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Working…');
  assert.match(status.textContent, /Recovering/i);
});
test('second tab queues while another form is busy and starts automatically when it finishes', async () => {
  const store = {};
  const started = [];
  let releaseFirst;
  const firstDone = new Promise((resolve) => { releaseFirst = resolve; });
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    fillForm() {},
    setTimeout,
    setInterval,
    clearInterval,
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: { get: async (id) => ({ id, url: 'https://example.com/form' }) },
      scripting: { executeScript: async ({ target, func }) => {
        if (func.name === 'advancePreFormStep') return [{ result: null }];
        if (func.name === 'inspectWorkflowPage') return [{ result: {} }];
        if (func.name === 'locateBusterFrame') return [{ result: null }];
        if (target.tabId === 1) await firstDone;
        started.push(target.tabId);
        return [{ result: { message: 'Filled', email: `u${target.tabId}@1sec.email`, emailStatus: 'available' } }];
      } },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async (key) => (key === null ? { ...store } : { [key]: store[key] }),
          set: async (obj) => { Object.assign(store, obj); }
        }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.freshEmail = async () => 'fresh@1sec.email';
  env.readInbox = async () => [];
  env.verifyEmail = async () => 'Email verification successful.';
  env.tryRobotCheckbox = async () => 'Checked';
  const run1 = env.startWorkflow(1);
  await new Promise((resolve) => setTimeout(resolve, 15));
  const queued = await env.startWorkflow(2);
  assert.equal(queued.running, true);
  assert.equal(queued.queued, true);
  assert.match(queued.message, /Queued/i);
  releaseFirst();
  await run1;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(started, [1, 2]);
});
test('autoResume retries transient errors automatically and stops on terminal errors', async () => {
  const store = { 'fillState:5': { running: true } };
  let attempts = 0;
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    setTimeout: (fn) => { fn(); },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { get: async (id) => ({ id, url: 'https://example.com/form' }) },
      scripting: { executeScript: async () => [{ result: {} }] },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async (key) => ({ [key]: store[key] }),
          set: async (obj) => { Object.assign(store, obj); }
        }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.startWorkflow = async () => {
    attempts++;
    if (attempts === 1) throw new Error('Frame was removed');
    store['fillState:5'] = { running: false, message: 'Completed' };
    return store['fillState:5'];
  };
  await env.autoResume(5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(attempts, 2);
  assert.equal(store['fillState:5'].message, 'Completed');
});
test('verifyEmail retries transient inbox read glitches without stopping', async () => {
  let reads = 0;
  const env = {
    importScripts() {},
    setTimeout: (fn) => { fn(); },
    applyVerificationCode() {},
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      scripting: { executeScript: async ({ args }) => [{ result: args[0] ? { status: 'verified' } : { email: 'a@1sec.email' } }] }
    }
  };
  vm.runInNewContext(read('verification.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.readInbox = async () => {
    reads++;
    if (reads === 1) throw new Error('Frame navigated temporarily');
    return [{ id: 'm1', text: 'Your verification code is 654321.' }];
  };
  env.typeVerificationCode = async () => {};
  const msg = await env.verifyEmail(1, 'a@1sec.email', async () => {});
  assert.equal(reads, 2);
  assert.match(msg, /successful/);
});
test('watchdog detects a stalled step and self-heals by clearing stale lock and resuming', async () => {
  let now = 1000000;
  const store = { 'fillState:4': { running: true, updatedAt: now } };
  const resumed = [];
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    Date: { now: () => now },
    setTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: { get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' }) },
      scripting: { executeScript: async () => [{ result: {} }] },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async (key) => (key === null ? { ...store } : { [key]: store[key] }),
          set: async (obj) => { Object.assign(store, obj); }
        }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  // Simulate a tab stuck in runningTabs with stale activity > 120s ago.
  env.beginRun(4);
  now += 125000;
  env.startWorkflow = async (tabId) => { resumed.push(tabId); store[`fillState:${tabId}`] = { running: false, message: 'Healed' }; };
  await env.resumeAllInterrupted();
  assert.deepEqual(resumed, [4]);
  assert.equal(store['fillState:4'].message, 'Healed');
});
test('waitForTabReady waits for a slow-loading tab to complete before inspecting', async () => {
  let checks = 0;
  const env = {
    importScripts() {},
    setTimeout: (fn) => { fn(); },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { get: async (id) => ({ id, status: ++checks < 3 ? 'loading' : 'complete' }) }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  const tab = await env.waitForTabReady(1, 5000);
  assert.equal(checks, 3);
  assert.equal(tab.status, 'complete');
});
test('freshEmail self-heals by reloading a stalled 1sec.email tab once', async () => {
  let reloads = 0;
  let scriptRuns = 0;
  const env = {
    importScripts() {},
    generateTempMail() {},
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 2, url: 'https://1sec.email/' }],
        get: async (id) => ({ id, status: 'complete', url: 'https://1sec.email/' }),
        reload: async () => { reloads++; }
      },
      scripting: {
        executeScript: async () => {
          scriptRuns++;
          if (scriptRuns === 1) throw new Error('1sec.email timed out while waiting for initial address');
          return [{ result: 'healed@1sec.email' }];
        }
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  const email = await env.freshEmail(1);
  assert.equal(reloads, 1);
  assert.equal(scriptRuns, 2);
  assert.equal(email, 'healed@1sec.email');
});
test('freshEmail replaces a persistently stuck 1sec.email tab if reload also fails', async () => {
  let reloads = 0;
  let created = 0;
  let removed = 0;
  const env = {
    importScripts() {},
    generateTempMail() {},
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: {
        query: async () => [{ id: 2, url: 'https://1sec.email/' }],
        get: async (id) => ({ id, status: 'complete', url: 'https://1sec.email/' }),
        reload: async () => { reloads++; },
        create: async () => ({ id: 3, status: 'complete', url: 'https://1sec.email/' }),
        remove: async () => { removed++; }
      },
      scripting: {
        executeScript: async ({ target }) => {
          if (target.tabId === 2) throw new Error('1sec.email timed out while waiting for New Address to change');
          created++;
          return [{ result: 'recreated@1sec.email' }];
        }
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  const email = await env.freshEmail(1);
  assert.equal(reloads, 1);
  assert.equal(removed, 1);
  assert.equal(created, 1);
  assert.equal(email, 'recreated@1sec.email');
});
test('keepAlive requests OS system keep-awake during runs and releases afterward', () => {
  const powerEvents = [];
  const env = {
    importScripts() {},
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      power: {
        requestKeepAwake: (level) => powerEvents.push(`request:${level}`),
        releaseKeepAwake: () => powerEvents.push('release')
      }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.beginRun(1);
  env.endRun(1);
  assert.deepEqual(powerEvents, ['request:system', 'release']);
});
test('delayed OTP automatically rotates to a fresh email and completes verification + CAPTCHA', async () => {
  const emailsUsed = [];
  let freshCount = 0;
  let verifyAttempts = 0;
  let captchaRan = false;
  const env = {
    importScripts() {},
    fillForm() {},
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' }) },
      storage: { session: { set: async () => {} } },
      scripting: { executeScript: async ({ args }) => {
        emailsUsed.push(args[0].email);
        return [{ result: { message: 'Checked', email: args[0].email, username: 'user123456', emailStatus: 'available' } }];
      } }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.freshEmail = async () => `mail${++freshCount}@1sec.email`;
  env.readInbox = async () => [];
  env.verifyEmail = async (_tabId, email) => {
    verifyAttempts++;
    if (verifyAttempts === 1) {
      const err = new Error('No unambiguous code appeared within 45s.');
      err.code = 'OTP_TIMEOUT';
      throw err;
    }
    assert.equal(email, 'mail2@1sec.email');
    return 'Email verification successful.';
  };
  env.tryRobotCheckbox = async () => { captchaRan = true; return 'CAPTCHA done'; };
  const res = await env.runFill({ tabId: 1, values: { username: 'user123456' }, useTempMail: true, autoVerify: true, clickRobot: true });
  assert.deepEqual(emailsUsed, ['mail1@1sec.email', 'mail2@1sec.email']);
  assert.equal(verifyAttempts, 2);
  assert.equal(res.email, 'mail2@1sec.email');
  assert.equal(res.emailVerified, true);
  assert.equal(captchaRan, true);
});
test('forceRestartWorkflow clears a stuck tab lock and starts a clean run', async () => {
  let started = 0;
  const store = {};
  const env = {
    importScripts() {},
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      storage: { session: { set: async (obj) => Object.assign(store, obj), get: async (k) => ({ [k]: store[k] }) } }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.beginRun(3);
  env.startWorkflow = async () => { started++; return { message: 'Restarted cleanly', running: false }; };
  const result = await env.forceRestartWorkflow(3);
  assert.equal(started, 1);
  assert.equal(result.message, 'Restarted cleanly');
});
test('manual page refresh unlocks a stuck running tab', async () => {
  let onUpdated;
  const saved = [];
  const env = {
    importScripts() {},
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: { onUpdated: { addListener: (fn) => { onUpdated = fn; } } },
      storage: { session: { set: async (obj) => saved.push(obj) } }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.beginRun(8);
  await onUpdated(8, { status: 'loading' }, { id: 8 });
  assert.equal(saved.length, 1);
  assert.equal(saved[0]['fillState:8'].running, false);
  assert.match(saved[0]['fillState:8'].message, /refreshed/i);
});
test('startWorkflow automatically advances through entry page, terms modal, and essential checkboxes before filling', async () => {
  const actions = [
    { acted: true, action: 'click-signup-entry' },
    { acted: true, action: 'dismiss-terms-modal' },
    { acted: true, action: 'check-essential-terms' },
    { acted: true, action: 'submit-terms' },
    { acted: false, stage: 'form' }
  ];
  const trace = [];
  const env = {
    importScripts() {},
    locateBusterFrame() {},
    setTimeout: (fn) => { fn(); },
    chrome: {
      runtime: { onMessage: { addListener() {} } },
      tabs: { get: async (id) => ({ id, status: 'complete', url: 'https://www.lottehotel.com/global/en/sign-up' }) },
      scripting: { executeScript: async ({ func }) => {
        if (func.name === 'advancePreFormStep') {
          const next = actions.shift();
          if (next?.action) trace.push(next.action);
          return [{ result: next }];
        }
        if (func.name === 'inspectWorkflowPage') return [{ result: {} }];
        return [{ result: null }];
      } },
      storage: {
        local: { get: async () => ({}) },
        session: { get: async () => ({}), set: async () => {} }
      }
    }
  };
  vm.runInNewContext(read('rules.js'), env);
  vm.runInNewContext(read('background.js'), env);
  env.runFill = async () => { trace.push('run-fill'); return { message: 'Filled' }; };
  const result = await env.startWorkflow(1);
  assert.deepEqual(trace, ['click-signup-entry', 'dismiss-terms-modal', 'check-essential-terms', 'submit-terms', 'run-fill']);
  assert.equal(result.message, 'Filled');
});
test('popup UI updates progress bar, status pill, step chips, email badge, and Force Restart visibility', () => {
  const mk = () => ({ dataset: {}, style: {}, hidden: false, textContent: '', addEventListener() {} });
  const chips = [0, 1, 2, 3, 4, 5].map((i) => ({ dataset: { step: String(i) } }));
  const els = {
    start: mk(),
    restart: mk(),
    status: mk(),
    badge: mk(),
    progressFill: mk(),
    steps: { querySelectorAll: () => chips },
    emailBadge: mk(),
    copyDebug: mk(),
    debugOutput: mk()
  };
  const env = {
    document: { getElementById: (id) => els[id] },
    chrome: {
      tabs: { query: async () => [] },
      storage: { onChanged: { addListener() {} } },
      runtime: { sendMessage: async () => null }
    }
  };
  vm.runInNewContext(read('popup.js'), env);
  env.render({ running: true, message: 'Step 3/5: Waiting for email verification code…', email: 'demo@1sec.email' });
  assert.equal(els.badge.textContent, 'Working');
  assert.equal(els.badge.dataset.tone, 'working');
  assert.equal(els.restart.hidden, false);
  assert.equal(els.emailBadge.hidden, false);
  assert.match(els.emailBadge.textContent, /demo@1sec\.email/);
  assert.equal(chips[2].dataset.state, 'done');
  assert.equal(chips[3].dataset.state, 'active');
  env.render({ running: false, message: 'Done! Signed in successfully.', email: 'demo@1sec.email' });
  assert.equal(els.badge.textContent, 'Done');
  assert.equal(els.badge.dataset.tone, 'done');
  assert.equal(els.progressFill.style.width, '100%');
  assert.equal(els.restart.hidden, true);
});
test('inspectWorkflowPage recognizes LOTTE "Authentication has been completed." as verified', () => {
  const env = {
    importScripts() {},
    CSS: { escape: (v) => v },
    document: {
      body: { innerText: 'Email\numswq5xp@1sec.email\nAuthentication has been completed.' },
      querySelector: () => null,
      querySelectorAll: () => [
        { type: 'email', name: 'email', id: ':r1:email', value: 'umswq5xp@1sec.email', placeholder: '', autocomplete: '' }
      ]
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(read('background.js'), env);
  const inspected = env.inspectWorkflowPage();
  assert.equal(inspected.email, 'umswq5xp@1sec.email');
  assert.equal(inspected.verified, true);
});
test('spurious loading event without real navigation preserves running tab lock', async () => {
  let onUpdated;
  const saved = [];
  const env = {
    importScripts() {},
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: {
        get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' }),
        onUpdated: { addListener: (fn) => { onUpdated = fn; } }
      },
      storage: { session: { set: async (obj) => saved.push(obj) } }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.beginRun(8);
  await onUpdated(8, { status: 'loading' }, { id: 8 });
  assert.equal(saved.length, 0);
  const res = await env.startWorkflow(8);
  assert.match(res.message, /already running/i);
});
test('cancelled epoch stops an active run without clearing a newer run state', async () => {
  const saved = [];
  const env = {
    importScripts() {},
    fillForm() {},
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: { get: async (id) => ({ id, status: 'complete', url: 'https://example.com/form' }) },
      storage: { session: { set: async (obj) => saved.push(obj) } },
      scripting: { executeScript: async () => [{ result: { message: 'Checked', email: 'a@euploading.com', username: 'user1', emailStatus: 'available' } }] }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.freshEmail = async () => 'a@euploading.com';
  env.readInbox = async () => [];
  env.verifyEmail = async (tabId) => {
    env.resetTabState(tabId);
    throw Object.assign(new Error('Run was cancelled or restarted.'), { cancelled: true });
  };
  const res = await env.runFill({ tabId: 1, values: {}, useTempMail: true, autoVerify: true, clickRobot: true });
  assert.match(res.message, /cancelled/i);
  assert.equal(saved.some((entry) => entry['fillState:1'] && entry['fillState:1'].running === false), false);
});
test('advancePreFormStep clicks cookie Full agreement and Membership Benefits Continue to sign up even over form inputs', () => {
  const clicked = [];
  const makeEl = (tag, text, extra = {}) => ({
    tagName: tag,
    textContent: text,
    disabled: false,
    type: extra.type || '',
    getAttribute: () => null,
    getClientRects: () => [{ width: 100, height: 30 }],
    matches: (sel) => !!extra.dialog && /dialog|aria-modal/.test(sel),
    querySelectorAll: (sel) => extra.children ? extra.children(sel) : [],
    scrollIntoView() {},
    click() { clicked.push(text); }
  });
  const fullAgreeBtn = makeEl('BUTTON', 'Full agreement');
  const cookieModal = makeEl('DIV', 'Provide the best experience (Consent to use cookies) Cookie Settings Full agreement', {
    dialog: true,
    children: () => [makeEl('BUTTON', 'Cookie Settings'), fullAgreeBtn]
  });
  const envCookie = {
    importScripts() {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    document: {
      body: { innerText: 'Provide the best experience (Consent to use cookies)' },
      querySelectorAll: (sel) => {
        if (sel.includes('role="dialog"')) return [cookieModal];
        if (sel === 'input') return [];
        if (sel.includes('button')) return [fullAgreeBtn];
        return [];
      }
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(read('background.js'), envCookie);
  const res1 = envCookie.advancePreFormStep();
  assert.equal(res1.acted, true);
  assert.equal(res1.action, 'accept-cookies-full-agreement');
  assert.deepEqual(clicked, ['Full agreement']);

  const clicked2 = [];
  const continueBtn = { ...makeEl('BUTTON', 'Continue to sign up'), click() { clicked2.push('Continue to sign up'); } };
  const benefitsModal = makeEl('DIV', 'MEMBERSHIP BENEFITS Continue to sign up', {
    dialog: true,
    children: () => [continueBtn]
  });
  const envBenefits = {
    importScripts() {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    document: {
      body: { innerText: 'MEMBERSHIP BENEFITS Family Name ID Password' },
      querySelectorAll: (sel) => {
        if (sel.includes('role="dialog"')) return [benefitsModal];
        if (sel === 'input') return [makeEl('INPUT', '', { type: 'text' }), makeEl('INPUT', '', { type: 'password' })];
        if (sel.includes('button')) return [continueBtn];
        return [];
      }
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(read('background.js'), envBenefits);
  const res2 = envBenefits.advancePreFormStep();
  assert.equal(res2.acted, true);
  assert.equal(res2.action, 'dismiss-benefits-modal');
  assert.deepEqual(clicked2, ['Continue to sign up']);

  const clicked3 = [];
  const crossBtn = { ...makeEl('BUTTON', '×'), getAttribute: (name) => (name === 'aria-label' ? 'close' : null), click() { clicked3.push('×'); } };
  const benefitsWithoutContinue = makeEl('DIV', 'MEMBERSHIP BENEFITS Do not show again today', {
    dialog: true,
    children: () => [crossBtn]
  });
  const envNoCross = {
    importScripts() {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    document: {
      body: { innerText: 'MEMBERSHIP BENEFITS Do not show again today' },
      querySelectorAll: (sel) => {
        if (sel.includes('role="dialog"')) return [benefitsWithoutContinue];
        if (sel === 'input') return [];
        if (sel.includes('button')) return [crossBtn];
        return [];
      }
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(read('background.js'), envNoCross);
  const res3 = envNoCross.advancePreFormStep();
  assert.equal(res3.acted, false);
  assert.deepEqual(clicked3, []);

  // Even if a smaller unrelated dialog exists (e.g. Notifications) or Continue to sign up is a <span> inside <button>,
  // advancePreFormStep still clicks Continue to sign up instead of looping submit-terms.
  const clicked4 = [];
  const smallNotifDialog = makeEl('DIV', 'Notifications', { dialog: true });
  const consentBtn = { ...makeEl('BUTTON', 'I consent'), click() { clicked4.push('I consent'); } };
  const continueBtnOuter = { ...makeEl('BUTTON', 'Continue to sign up'), click() { clicked4.push('Continue to sign up'); } };
  const continueSpan = { ...makeEl('SPAN', 'Continue to sign up'), closest: () => continueBtnOuter, click() { clicked4.push('span'); } };
  const envNested = {
    importScripts() {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    document: {
      body: { innerText: 'MEMBERSHIP BENEFITS Full agreement I consent' },
      querySelectorAll: (sel) => {
        if (sel.includes('span, div, p')) return [continueBtnOuter, continueSpan];
        if (sel.includes('role="dialog"')) return [smallNotifDialog];
        if (sel === 'input') return [];
        if (sel.includes('button')) return [consentBtn, continueBtnOuter];
        return [];
      }
    },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  };
  vm.runInNewContext(read('background.js'), envNested);
  const res4 = envNested.advancePreFormStep();
  assert.equal(res4.acted, true);
  assert.equal(res4.action, 'dismiss-benefits-modal');
  assert.deepEqual(clicked4, ['Continue to sign up']);
});
test('SPA loading event with live __qffLiveTab marker preserves active run instead of cancelling', async () => {
  let onUpdated;
  const saved = [];
  const win = { __qffLiveTab: true };
  const env = {
    importScripts() {},
    window: win,
    document: { readyState: 'complete' },
    setInterval: () => 1,
    clearInterval: () => {},
    chrome: {
      runtime: { onMessage: { addListener() {} }, getPlatformInfo() {} },
      tabs: {
        get: async (id) => ({ id, status: 'loading', url: 'https://www.lottehotel.com/global/en/sign-up/rewards/member-information' }),
        onUpdated: { addListener: (fn) => { onUpdated = fn; } }
      },
      scripting: {
        executeScript: async ({ func }) => [{ result: func() }]
      },
      storage: { session: { set: async (obj) => saved.push(obj) } }
    }
  };
  vm.runInNewContext(read('background.js'), env);
  env.beginRun(9);
  await onUpdated(9, { status: 'loading', url: 'https://www.lottehotel.com/global/en/sign-up/rewards/member-information?step=2' }, { id: 9 });
  assert.equal(saved.length, 0);
  const status = await env.startWorkflow(9);
  assert.match(status.message, /already running/i);
});
