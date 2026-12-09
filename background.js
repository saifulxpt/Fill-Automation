importScripts('diagnostics.js', 'rules.js', 'form-filler.js', 'temp-mail.js', 'verification.js', 'captcha.js', 'buster.js');

const runningTabs = new Set();
const startingTabs = new Set();
const resumingTabs = new Set();
const queuedTabs = new Set();
const pendingSignInTabs = new Set();
const freshMailTabs = new Set();
const lastActivityAt = new Map();
const runEpoch = new Map();
function nextRunEpoch(tabId) {
  const next = (runEpoch.get(tabId) || 0) + 1;
  runEpoch.set(tabId, next);
  return next;
}
let mailBusy = false;
let mailBusyOwner = null;
const STALL_TIMEOUT_MS = 120000;

// --- Resilience & Self-Healing: keep the MV3 service worker + OS awake during runs,
// detect stalled steps, wait for slow page loads, and auto-resume remaining steps. ---
let keepAliveTimer = null;
function touchActivity(tabId) {
  if (Number.isInteger(tabId)) lastActivityAt.set(tabId, Date.now());
}
function startKeepAlive() {
  if (typeof chrome !== 'undefined' && chrome.power?.requestKeepAwake) {
    try { chrome.power.requestKeepAwake('system'); } catch (_) {}
  }
  if (keepAliveTimer || typeof chrome === 'undefined' || !chrome.runtime?.getPlatformInfo || typeof setInterval !== 'function') return;
  // A periodic chrome API call every 15s resets the worker's 30s idle-eviction timer.
  keepAliveTimer = setInterval(() => { try { chrome.runtime.getPlatformInfo(() => {}); } catch (_) {} }, 15000);
}
function stopKeepAlive() {
  if (runningTabs.size === 0 && startingTabs.size === 0 && pendingSignInTabs.size === 0 && queuedTabs.size === 0) {
    if (keepAliveTimer && typeof clearInterval === 'function') { clearInterval(keepAliveTimer); keepAliveTimer = null; }
    if (typeof chrome !== 'undefined' && chrome.power?.releaseKeepAwake) {
      try { chrome.power.releaseKeepAwake(); } catch (_) {}
    }
  }
}
const WATCHDOG_ALARM = 'qff-watchdog';
function ensureWatchdogAlarm() {
  if (typeof chrome === 'undefined' || !chrome.alarms?.create) return;
  if (typeof chrome.alarms.get === 'function') {
    chrome.alarms.get(WATCHDOG_ALARM, (existing) => {
      if (!existing) chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
    });
  } else {
    chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
  }
}
function beginRun(tabId) { queuedTabs.delete(tabId); runningTabs.add(tabId); touchActivity(tabId); startKeepAlive(); ensureWatchdogAlarm(); }
function assertRunActive(tabId, epoch) {
  if ((runEpoch.get(tabId) || 0) !== epoch) {
    const err = new Error('Run was cancelled or restarted.');
    err.cancelled = true;
    throw err;
  }
}
function isRunActive(tabId, epoch) { return (runEpoch.get(tabId) || 0) === epoch; }
function resetTabState(tabId) {
  nextRunEpoch(tabId);
  runningTabs.delete(tabId);
  startingTabs.delete(tabId);
  resumingTabs.delete(tabId);
  queuedTabs.delete(tabId);
  pendingSignInTabs.delete(tabId);
  lastActivityAt.delete(tabId);
  if (mailBusyOwner === tabId) { mailBusy = false; mailBusyOwner = null; }
  stopKeepAlive();
}

async function forceRestartWorkflow(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('Open the form tab and press Start.');
  resetTabState(tabId);
  // Also release a stale mailBusy lock if no other tab is actively running.
  if (runningTabs.size === 0) { mailBusy = false; mailBusyOwner = null; }
  const key = `fillState:${tabId}`;
  await chrome.storage.session.set({ [key]: { running: true, updatedAt: Date.now(), message: 'Force restarting from current page…' } });
  return runWithDiagnostics(tabId);
}
function endRun(tabId) { runningTabs.delete(tabId); lastActivityAt.delete(tabId); stopKeepAlive(); }

function isTransientTransitionError(error) {
  return /Frame was removed|Cannot access contents|message port closed|loading timed out|The form page did not return a result|receiving end does not exist|No frame with id|1sec\.email timed out|1sec\.email script timed out/i.test(error?.message || '');
}
function withTimeout(promise, ms, message) {
  if (typeof clearTimeout !== 'function') return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer));
}
function isTerminalResumeError(error) {
  return /closed|Multiple verification codes|invalid|expired|rejected|duplicate after 5|Could not identify|navigated away|No valid/i.test(error?.message || '');
}

async function waitForTabReady(tabId, timeoutMs = 45000) {
  if (typeof chrome === 'undefined' || !chrome.tabs?.get) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.status || tab.status === 'complete') return tab;
    touchActivity(tabId);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Tab loading timed out on slow network.');
}

async function autoResume(tabId) {
  if (!Number.isInteger(tabId) || runningTabs.has(tabId) || startingTabs.has(tabId) || pendingSignInTabs.has(tabId) || resumingTabs.has(tabId)) return;
  resumingTabs.add(tabId);
  const key = `fillState:${tabId}`;
  let scheduleRetry = false;
  try {
    const state = (await chrome.storage.session.get(key))[key];
    if (!state?.running) return;
    try { await waitForTabReady(tabId, 45000); }
    catch (err) {
      if (/No tab|closed/i.test(err?.message || '')) {
        queuedTabs.delete(tabId);
        await chrome.storage.session.set({ [key]: { ...state, running: false, message: 'Form tab was closed; run cannot resume.' } });
        return;
      }
      throw err;
    }
    if (mailBusy) {
      queuedTabs.add(tabId);
      startKeepAlive();
      await chrome.storage.session.set({ [key]: { ...state, running: true, queued: true, updatedAt: Date.now(), message: 'Queued; will continue automatically when the active form finishes…' } });
      return;
    }
    try {
      await startWorkflow(tabId);
    } catch (error) {
      const attempts = (state.resumeAttempts || 0) + 1;
      if (!isTerminalResumeError(error) && attempts <= 3) {
        await chrome.storage.session.set({ [key]: { ...state, running: true, resumeAttempts: attempts, updatedAt: Date.now(), message: `Temporary hiccup (${attempts}/3); self-healing automatically…` } });
        scheduleRetry = true;
      } else {
        queuedTabs.delete(tabId);
        await chrome.storage.session.set({ [key]: { ...state, running: false, message: `Could not auto-resume: ${error.message} Press Start to resume.` } });
      }
    }
  } catch (error) {
    const state = (await chrome.storage.session.get(key))[key] || {};
    const attempts = (state.resumeAttempts || 0) + 1;
    if (!isTerminalResumeError(error) && attempts <= 3) {
      await chrome.storage.session.set({ [key]: { ...state, running: true, resumeAttempts: attempts, updatedAt: Date.now(), message: `Waiting for slow page (${attempts}/3); self-healing automatically…` } });
      scheduleRetry = true;
    } else {
      queuedTabs.delete(tabId);
      await chrome.storage.session.set({ [key]: { ...state, running: false, message: `Could not auto-resume: ${error.message} Press Start to resume.` } });
    }
  } finally {
    resumingTabs.delete(tabId);
    stopKeepAlive();
  }
  if (scheduleRetry) setTimeout(() => { autoResume(tabId); }, 2000);
}

async function drainQueuedTabs() {
  if (mailBusy || queuedTabs.size === 0) return;
  const [nextTabId] = queuedTabs;
  queuedTabs.delete(nextTabId);
  await autoResume(nextTabId);
}

async function resumeAllInterrupted() {
  if (typeof chrome === 'undefined' || !chrome.storage?.session) return;
  const all = await chrome.storage.session.get(null);
  for (const stateKey of Object.keys(all)) {
    if (!stateKey.startsWith('fillState:')) continue;
    const tabId = Number(stateKey.slice('fillState:'.length));
    const state = all[stateKey];
    if (!Number.isInteger(tabId) || !state?.running) continue;
    if (runningTabs.has(tabId)) {
      const last = lastActivityAt.get(tabId) || state.updatedAt || 0;
      if (last > 0 && Date.now() - last > STALL_TIMEOUT_MS) {
        if (typeof debugEvent === 'function') await debugEvent(tabId, 'watchdog.stall_recovered', { stalledMs: Date.now() - last });
        runningTabs.delete(tabId);
        lastActivityAt.delete(tabId);
        if (mailBusyOwner === tabId) { mailBusy = false; mailBusyOwner = null; }
        await chrome.storage.session.set({ [stateKey]: { ...state, running: true, updatedAt: Date.now(), message: 'Detected stalled step; self-healing and resuming automatically…' } });
        await autoResume(tabId);
      }
      continue;
    }
    await autoResume(tabId);
  }
}

if (typeof chrome !== 'undefined' && chrome.alarms) {
  // A persistent alarm survives worker restarts and wakes it to resume interrupted runs.
  ensureWatchdogAlarm();
  chrome.alarms.onAlarm?.addListener((alarm) => { if (alarm.name === WATCHDOG_ALARM) resumeAllInterrupted(); });
}
if (typeof chrome !== 'undefined' && chrome.runtime?.onStartup?.addListener) chrome.runtime.onStartup.addListener(resumeAllInterrupted);
if (typeof chrome !== 'undefined' && chrome.runtime?.onInstalled?.addListener) chrome.runtime.onInstalled.addListener(resumeAllInterrupted);
if (typeof chrome !== 'undefined' && chrome.tabs?.onActivated?.addListener) {
  chrome.tabs.onActivated.addListener((activeInfo) => { autoResume(activeInfo.tabId); });
}
if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.addListener) {
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    pendingSignInTabs.delete(tabId);
    resumingTabs.delete(tabId);
    queuedTabs.delete(tabId);
    stopKeepAlive();
    if (!chrome.storage?.session) return;
    const key = `fillState:${tabId}`;
    const state = (await chrome.storage.session.get(key))[key];
    if (state?.running) {
      await chrome.storage.session.set({ [key]: { ...state, running: false, message: 'Form tab was closed; run cannot resume.' } });
    }
  });
}

async function clickSignInOnTab(tabId) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => {
      const visible = (el) => !!el && el.offsetParent !== null && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      const links = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const stillOnForm = /\/member-information(?:[/?#]|$)/i.test(location.pathname) ||
        links.some((el) => /^\s*sign\s*up\s*complete\s*$/i.test((el.textContent || '').trim()) && visible(el));
      if (stillOnForm) return 'waiting';
      const signInBtn = links.find((el) => /^sign\s*in$/i.test((el.textContent || '').trim()) && visible(el) && !el.closest('header, nav'));
      if (signInBtn) {
        signInBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
        signInBtn.click();
        return 'clicked-signin';
      }
      const signOutEl = links.find((el) => /^sign\s*out$/i.test((el.textContent || '').trim()) && visible(el));
      return signOutEl ? 'signed-in' : 'other';
    }
  });
  return res?.result;
}

function watchAndClickSignIn(tabId) {
  if (pendingSignInTabs.has(tabId)) return;
  pendingSignInTabs.add(tabId);
  startKeepAlive();
  (async () => {
    const deadline = Date.now() + 45000;
    let finished = false;
    try {
      while (Date.now() < deadline && pendingSignInTabs.has(tabId)) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (!pendingSignInTabs.has(tabId)) break;
        try {
          const outcome = await clickSignInOnTab(tabId);
          if (outcome === 'clicked-signin' || outcome === 'signed-in') {
            pendingSignInTabs.delete(tabId);
            finished = true;
            const key = `fillState:${tabId}`;
            const prev = (await chrome.storage.session.get(key))[key] || {};
            const note = outcome === 'signed-in' ? 'Done! Signed in successfully.' : 'Done! Clicked "Sign in".';
            await chrome.storage.session.set({ [key]: { ...prev, message: note, running: false } });
            break;
          }
        } catch (_) {}
      }
      if (!finished && pendingSignInTabs.has(tabId)) {
        const key = `fillState:${tabId}`;
        const prev = (await chrome.storage.session.get(key))[key] || {};
        await chrome.storage.session.set({ [key]: { ...prev, message: prev.message || 'Done! Sign up complete.', running: false } });
      }
    } finally {
      pendingSignInTabs.delete(tabId);
      stopKeepAlive();
    }
  })();
}

if (typeof chrome !== 'undefined' && chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status === 'loading') {
      // If user manually refreshes a stuck form tab, unlock it so it never stays frozen on "Working...".
      // Ignore spurious SPA / subframe "loading" events when the form document itself is still live.
      if (runningTabs.has(tabId) && !startingTabs.has(tabId) && !pendingSignInTabs.has(tabId)) {
        if (typeof chrome.tabs?.get === 'function' && !changeInfo.url) {
          const currentTab = await chrome.tabs.get(tabId).catch(() => null);
          if (currentTab?.status === 'complete') return;
        }
        if (typeof chrome.scripting?.executeScript === 'function') {
          const [probe] = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => ({ live: typeof window !== 'undefined' && !!window.__qffLiveTab, ready: typeof document !== 'undefined' ? document.readyState : 'complete' })
          }).catch(() => []);
          if (probe?.result?.live && probe.result.ready !== 'loading') return;
        }
        resetTabState(tabId);
        const key = `fillState:${tabId}`;
        await chrome.storage.session?.set?.({ [key]: { running: false, message: 'Page refreshed. Press Start to run again.' } }).catch?.(() => {});
      }
      return;
    }
    if (changeInfo.status !== 'complete') return;
    if (!pendingSignInTabs.has(tabId)) {
      autoResume(tabId);
      return;
    }
    try {
      const outcome = await clickSignInOnTab(tabId);
      if (outcome === 'clicked-signin' || outcome === 'signed-in' || (outcome === 'other' && !/sign-up/i.test(tab?.url || ''))) {
        pendingSignInTabs.delete(tabId);
        stopKeepAlive();
        const key = `fillState:${tabId}`;
        const prev = (await chrome.storage.session.get(key))[key] || {};
        const note = outcome === 'clicked-signin' ? 'Done! Clicked "Sign in".' : 'Done! Signed in successfully.';
        await chrome.storage.session.set({ [key]: { ...prev, message: note, running: false } });
      }
    } catch (_) {}
  });
}

const mailTmSessions = new Map();

function getMailApiConfig() {
  const url = (typeof WORKFLOW_RULES !== 'undefined' && WORKFLOW_RULES.mailApiUrl || '').trim().replace(/\/+$/, '');
  const key = (typeof WORKFLOW_RULES !== 'undefined' && WORKFLOW_RULES.mailApiKey || '').trim();
  return url ? { url, key } : null;
}

function isMailTmEnabled() {
  return !getMailApiConfig() && typeof WORKFLOW_RULES !== 'undefined' && WORKFLOW_RULES.mailProvider === 'mail.tm';
}

async function getMailTmSession(email) {
  if (!email) return null;
  if (mailTmSessions.has(email)) return mailTmSessions.get(email);
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.session?.get === 'function') {
    const key = `mailTm:${email}`;
    const saved = (await chrome.storage.session.get(key))?.[key];
    if (saved?.token) {
      mailTmSessions.set(email, saved);
      return saved;
    }
  }
  return null;
}

async function createMailTmAccount() {
  const domRes = await withTimeout(fetch('https://api.mail.tm/domains'), 10000, 'mail.tm domains timed out.');
  if (!domRes.ok) throw new Error(`mail.tm domains failed (${domRes.status}).`);
  const domData = await domRes.json();
  const active = (domData['hydra:member'] || []).filter((d) => d.isActive && !d.isPrivate);
  if (!active.length) throw new Error('mail.tm has no active public domains.');
  const domain = active[Math.floor(Math.random() * active.length)].domain;

  for (let attempt = 0; attempt < 3; attempt++) {
    const local = 'qff' + Math.random().toString(36).slice(2, 10) + Math.floor(10 + Math.random() * 90);
    const address = `${local}@${domain}`;
    const password = 'Qff!' + Math.random().toString(36).slice(2, 12) + '9A';
    const accRes = await withTimeout(
      fetch('https://api.mail.tm/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, password })
      }),
      10000,
      'mail.tm account creation timed out.'
    );
    if (accRes.status === 422 || accRes.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      continue;
    }
    if (!accRes.ok) throw new Error(`mail.tm account failed (${accRes.status}).`);
    const tokRes = await withTimeout(
      fetch('https://api.mail.tm/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, password })
      }),
      10000,
      'mail.tm token timed out.'
    );
    if (!tokRes.ok) throw new Error(`mail.tm token failed (${tokRes.status}).`);
    const tokData = await tokRes.json();
    if (!tokData?.token) throw new Error('mail.tm did not return an auth token.');
    const session = { address, password, token: tokData.token };
    mailTmSessions.set(address, session);
    if (typeof chrome !== 'undefined' && typeof chrome.storage?.session?.set === 'function') {
      await chrome.storage.session.set({ [`mailTm:${address}`]: session });
    }
    return address;
  }
  throw new Error('mail.tm could not allocate a fresh address.');
}

async function readMailTmInbox(email) {
  const session = await getMailTmSession(email);
  if (!session?.token) throw new Error('Missing mail.tm session token.');
  const listRes = await withTimeout(
    fetch('https://api.mail.tm/messages', { headers: { Authorization: `Bearer ${session.token}` } }),
    10000,
    'mail.tm inbox timed out.'
  );
  if (!listRes.ok) throw new Error(`mail.tm inbox failed (${listRes.status}).`);
  const listData = await listRes.json();
  const items = Array.isArray(listData?.['hydra:member']) ? listData['hydra:member'] : [];
  const fullMessages = [];
  for (const item of items) {
    let text = item.intro || '';
    let html = '';
    try {
      const msgRes = await withTimeout(
        fetch(`https://api.mail.tm/messages/${encodeURIComponent(item.id)}`, {
          headers: { Authorization: `Bearer ${session.token}` }
        }),
        8000,
        'mail.tm message timed out.'
      );
      if (msgRes.ok) {
        const msgData = await msgRes.json();
        text = msgData.text || text;
        html = Array.isArray(msgData.html) ? msgData.html.join('\n') : (msgData.html || '');
      }
    } catch (_) {}
    fullMessages.push({ id: String(item.id), subject: item.subject || '', text, html });
  }
  return fullMessages;
}

async function readInbox(email, ownerTabId) {
  if (await getMailTmSession(email)) {
    return readMailTmInbox(email);
  }
  const api = getMailApiConfig();
  if (api && !/@1sec\.email$/i.test(email || '')) {
    const res = await fetch(`${api.url}/api/messages?email=${encodeURIComponent(email)}`, {
      headers: api.key ? { 'x-api-key': api.key } : {}
    });
    if (!res.ok) throw new Error(`Mail API inbox failed (${res.status}).`);
    const data = await res.json();
    return Array.isArray(data?.emails) ? data.emails : [];
  }
  const tabs = await chrome.tabs.query({ url: 'https://1sec.email/*' });
  let loading = false;
  for (const tab of tabs) {
    if (typeof bindDebugTab === 'function') bindDebugTab(tab.id, ownerTabId);
    const [injection] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({
      target: { tabId: tab.id }, func: readMailboxPage, args: [email]
    });
    const result = injection?.result;
    if (result?.mismatch) continue;
    if (result?.pending && !result.emails?.length) { loading = true; continue; }
    if (result?.error) throw new Error(result.error);
    if (Array.isArray(result?.emails)) return result.emails;
  }
  // Loading/empty DOM is not an access-denied response; let verification polling wait.
  if (loading) return [];
  throw new Error('Keep the 1sec.email tab showing this form email open, then press Start.');
}

async function verifyEmail(tabId, email, progress, ignoredIds = [], options = {}) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) throw new Error('No valid email to verify.');
  const myEpoch = runEpoch.get(tabId) || 0;
  const timeoutMs = options.timeoutMs || 180000;
  const deadline = Date.now() + timeoutMs;
  let code;
  while (Date.now() < deadline) {
    if ((runEpoch.get(tabId) || 0) !== myEpoch) throw new Error('Run was cancelled or restarted.');
    await progress('Step 3/5: Waiting for email verification code…', { email });
    try {
      // This also catches navigation or a user changing the form email while waiting.
      await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: applyVerificationCode, args: [null, email] });
      code = extractVerificationCode(await readInbox(email, tabId), ignoredIds);
      if (code) break;
    } catch (error) {
      if (/Multiple verification codes|Form email changed|navigated away|Keep the 1sec\.email tab/i.test(error?.message || '')) throw error;
      if (typeof debugEvent === 'function') await debugEvent(tabId, 'verify.poll.retry', { message: error?.message });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  if (!code) {
    const secs = Math.round(timeoutMs / 1000);
    const err = new Error(`No unambiguous code appeared in the matching inbox within ${secs}s. Check its address and incoming mail, then press Start.`);
    err.code = 'OTP_TIMEOUT';
    throw err;
  }
  await progress('Step 4/5: Entering code and confirming verification…', { email });
  let typedViaDebugger = false;
  try {
    await typeVerificationCode(tabId, email, code);
    typedViaDebugger = true;
  } catch (error) {
    if (!/Cannot access a chrome-extension:\/\/ URL of different extension/i.test(error?.message || '')) throw error;
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'step4.fallback', { reason: error.message });
  }
  const [injection] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, world: 'MAIN', func: applyVerificationCode, args: typedViaDebugger ? [code, email, 'verify-existing'] : [code, email] });
  const status = injection?.result?.status;
  if (status === 'verified') return 'Email verification successful.';
  if (status === 'failed') throw new Error('Step 4/5: Website rejected the code or it expired. CAPTCHA step was not started.');
  const retained = injection?.result?.codeRetained;
  const observed = injection?.result?.observedText ? ` (Saw: "${injection.result.observedText}")` : '';
  throw new Error(`Step 4/5: Verification success was not confirmed${retained === false ? '; the code field was cleared or changed' : ''}${observed}. Press Start to resume. CAPTCHA step was not started.`);
}

async function typeVerificationCode(tabId, email, code) {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id !== tabId) throw new Error('Step 4/5: Keep the form tab active, then press Start.');
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    const [focus] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target, func: applyVerificationCode, args: [null, email, 'focus'] });
    if (!focus?.result?.focused) throw new Error('Step 4/5: Could not focus the verification-code field.');
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (current?.id !== tabId) throw new Error('Step 4/5: Active tab changed; code entry stopped.');
    await chrome.debugger.sendCommand(target, 'Input.insertText', { text: code });
  } finally {
    if (attached) await chrome.debugger.detach(target).catch(() => {});
  }
}

function prewarmTempMailTab() {
  if (getMailApiConfig() || isMailTmEnabled()) return;
  if (typeof chrome === 'undefined' || typeof chrome.tabs?.query !== 'function' || typeof chrome.tabs?.create !== 'function') return;
  chrome.tabs.query({ url: 'https://1sec.email/*' }).then((tabs) => {
    if (!tabs || tabs.length === 0) {
      return chrome.tabs.create({ url: 'https://1sec.email/en/', active: false }).then((tab) => {
        if (tab?.id) freshMailTabs.add(tab.id);
      });
    }
  }).catch(() => {});
}

async function freshEmail(ownerTabId, options = {}) {
  const api = !options.forceTabMail ? getMailApiConfig() : null;
  if (api) {
    try {
      touchActivity(ownerTabId);
      const res = await withTimeout(
        fetch(`${api.url}/api/mailbox`, {
          method: 'POST',
          headers: api.key ? { 'x-api-key': api.key } : {}
        }),
        8000,
        'Mail API timed out.'
      );
      if (!res.ok) throw new Error(`Mail API failed (${res.status}).`);
      const data = await res.json();
      if (!data?.email) throw new Error('Mail API did not return an email address.');
      if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'mailapi.mailbox', { status: res.status });
      return data.email;
    } catch (apiErr) {
      if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'mailapi.fallback_1sec', { reason: apiErr?.message });
      // Seamless fallback to 1sec.email if Mail API DNS/Worker is not live yet.
    }
  }
  if (!options.forceTabMail && isMailTmEnabled()) {
    try {
      touchActivity(ownerTabId);
      const address = await createMailTmAccount();
      if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'mailtm.mailbox', { domain: address.split('@')[1] });
      return address;
    } catch (tmErr) {
      if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'mailtm.fallback_1sec', { reason: tmErr?.message });
      // Seamless fallback to 1sec.email tab mode if mail.tm is rate-limited or unreachable.
    }
  }
  const tabs = await chrome.tabs.query({ url: 'https://1sec.email/*' });
  let tab = tabs.find((item) => /^https:\/\/1sec\.email\/(?:en\/?)?(?:[?#].*)?$/.test(item.url || ''));
  if (!tab && tabs.length && typeof chrome.tabs?.update === 'function') {
    tab = await chrome.tabs.update(tabs[0].id, { url: 'https://1sec.email/en/' });
  }
  if (!tab) {
    tab = await chrome.tabs.create({ url: 'https://1sec.email/en/', active: false });
    if (tab?.id) freshMailTabs.add(tab.id);
  }
  if (typeof bindDebugTab === 'function') bindDebugTab(tab.id, ownerTabId);
  const readFresh = async (targetTabId, isFreshTab) => {
    touchActivity(ownerTabId);
    await waitForTabReady(targetTabId, 30000);
    touchActivity(ownerTabId);
    const [result] = await withTimeout(
      (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId: targetTabId }, func: generateTempMail, args: [!!isFreshTab] }),
      45000,
      '1sec.email script timed out while reading fresh address.'
    );
    touchActivity(ownerTabId);
    if (!result?.result) throw new Error('Could not read a fresh address from 1sec.email.');
    return result.result;
  };
  const isFresh = freshMailTabs.has(tab.id);
  freshMailTabs.delete(tab.id);
  try {
    return await readFresh(tab.id, isFresh);
  } catch (firstError) {
    if (typeof chrome === 'undefined' || typeof chrome.tabs?.reload !== 'function') throw firstError;
    // Self-heal 1: force English /en/ URL or reload the stalled 1sec.email tab and retry once.
    if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'tempmail.self_heal_reload', { tabId: tab.id, reason: firstError?.message });
    if (typeof chrome.tabs?.update === 'function') await chrome.tabs.update(tab.id, { url: 'https://1sec.email/en/' });
    else await chrome.tabs.reload(tab.id);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      return await readFresh(tab.id, true);
    } catch (secondError) {
      if (typeof chrome.tabs?.create !== 'function') throw secondError;
      // Self-heal 2: if the reloaded tab is still stuck, replace it with a fresh English 1sec.email tab.
      if (typeof debugEvent === 'function') await debugEvent(ownerTabId, 'tempmail.self_heal_recreate', { oldTabId: tab.id, reason: secondError?.message });
      const freshTab = await chrome.tabs.create({ url: 'https://1sec.email/en/', active: false });
      if (typeof bindDebugTab === 'function') bindDebugTab(freshTab.id, ownerTabId);
      if (typeof chrome.tabs?.remove === 'function') chrome.tabs.remove(tab.id).catch?.(() => {});
      return readFresh(freshTab.id, true);
    }
  }
}

async function runFill(request) {
  const { tabId, useTempMail } = request;
  if (!Number.isInteger(tabId) || !request.values) throw new Error('Invalid fill request.');
  if (runningTabs.has(tabId)) return { message: 'A fill/check is already running on this tab.' };
  if (useTempMail && mailBusy) return { message: 'Another temp-mail workflow is running. Please wait.' };
  beginRun(tabId);
  const myEpoch = runEpoch.get(tabId) || 0;
  if (useTempMail) { mailBusy = true; mailBusyOwner = tabId; }
  const stateKey = `fillState:${tabId}`;
  const progress = async (message, extra = {}) => {
    assertRunActive(tabId, myEpoch);
    touchActivity(tabId);
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'step', { message });
    return chrome.storage.session.set({ [stateKey]: { running: true, updatedAt: Date.now(), message, ...extra } });
  };
  let result = {};
  let email;
  let username;
  let selfHeal = false;
  try {
    const target = await chrome.tabs.get(tabId);
    if (target.url?.startsWith('https://1sec.email/')) throw new Error('Open the registration form tab before clicking Fill Tab.');
    let values = { ...request.values };
    let ignoredIds = [];
    for (let attempt = 0; attempt < (useTempMail ? 5 : 1); attempt++) {
      if (useTempMail) {
        await progress(`Step 1/5: Getting fresh email (attempt ${attempt + 1}/5)…`, { email, username });
        email = await freshEmail(tabId);
        values.email = email;
        if (request.autoVerify) ignoredIds = (await readInbox(email, tabId)).map((message) => message.id);
      }
      await progress('Step 2/5: Filling fields and checking ID, then email…', { email, username });
      const [injection] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({
        target: { tabId }, world: 'MAIN', func: fillForm, args: [values]
      });
      result = injection?.result;
      if (!result) throw new Error('The form page did not return a result.');
      username = result.username || username;
      email = result.email || email;
      if (!useTempMail || result.emailStatus !== 'duplicate') break;
      if (attempt === 4) {
        result.message = 'Email still duplicate after 5 checks. Stopped; check manually.';
        break;
      }
      // Retry only email; preserve the already checked ID and all other fields.
      values = { email };
    }
    result = { ...result, email, username };
    if (useTempMail && request.autoVerify && result.emailStatus === 'available') {
      const otpTimeoutMs = request.otpTimeoutMs || 30000;
      const maxOtpRotations = 2;
      let verification;
      for (let rotation = 0; rotation <= maxOtpRotations; rotation++) {
        try {
          verification = await verifyEmail(tabId, email, progress, ignoredIds, { timeoutMs: otpTimeoutMs });
          break;
        } catch (otpError) {
          if (otpError?.code !== 'OTP_TIMEOUT' || rotation === maxOtpRotations) throw otpError;
          // Smart recovery: if OTP did not arrive within 30s, rotate to a fresh email.
          // For mail.tm, try another zero-tab mail.tm address first; use 1sec.email tab mode only on rotation 2 or when custom Mail API domain failed.
          const forceTabMail = getMailApiConfig() ? true : (isMailTmEnabled() && rotation >= 1);
          if (typeof debugEvent === 'function') await debugEvent(tabId, 'verify.otp_timeout_rotate', { rotation: rotation + 1, forceTabMail });
          let rotatedOk = false;
          for (let emailTry = 0; emailTry < 3; emailTry++) {
            await progress(`Step 3/5: OTP delayed — switching to fresh email (${rotation + 1}/${maxOtpRotations})…`, { email, username });
            email = await freshEmail(tabId, { forceTabMail });
            ignoredIds = (await readInbox(email, tabId)).map((message) => message.id);
            const [recheck] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({
              target: { tabId }, world: 'MAIN', func: fillForm, args: [{ email }, { allowResend: true }]
            });
            if (recheck?.result?.emailStatus === 'available') {
              result = { ...result, ...recheck.result, email, username };
              rotatedOk = true;
              break;
            }
            if (recheck?.result?.emailStatus !== 'duplicate') break;
          }
          if (!rotatedOk) throw otpError;
        }
      }
      result.emailVerified = verification === 'Email verification successful.';
      result.message += ` ${verification}`;
    }
    if (request.clickRobot && result.emailStatus === 'available' && (!request.autoVerify || result.emailVerified)) {
      await progress('Step 5/5: Checking robot checkbox and Buster…', { email, username });
      const note = await tryRobotCheckbox(tabId);
      if (note) result.message += ` ${note}`;
    }
  } catch (error) {
    if (error?.cancelled || !isRunActive(tabId, myEpoch)) return { message: error.message, email, username };
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'workflow.error', {message:error.message,stack:error.stack});
    if (isTransientTransitionError(error)) {
      selfHeal = true;
      result = { message: `Slow loading hiccup (${error.message}); self-healing automatically…`, email, username, running: true, updatedAt: Date.now() };
    } else {
      result = { message: `Could not complete: ${error.message}`, email, username };
    }
  } finally {
    if (isRunActive(tabId, myEpoch)) {
      endRun(tabId);
      if (useTempMail) { mailBusy = false; if (mailBusyOwner === tabId) mailBusyOwner = null; }
    }
  }
  if (!isRunActive(tabId, myEpoch)) return result;
  if (selfHeal) {
    await chrome.storage.session.set({ [stateKey]: result });
    setTimeout(() => { autoResume(tabId); }, 2000);
    return result;
  }
  const waitingForSignIn = /Clicked "Sign up complete"/i.test(result.message || '');
  if (waitingForSignIn) {
    result = { ...result, running: true, message: 'Signed up! Waiting for "Sign in" button…' };
    await chrome.storage.session.set({ [stateKey]: { ...result, updatedAt: Date.now() } });
    watchAndClickSignIn(tabId);
  } else {
    await chrome.storage.session.set({ [stateKey]: { ...result, running: false } });
  }
  if (queuedTabs.size > 0) setTimeout(() => { drainQueuedTabs(); }, 0);
  return result;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (request?.type === 'start-workflow') runWithDiagnostics(request.tabId).then(sendResponse, (error) => sendResponse({ message: error.message }));
  else if (request?.type === 'force-restart') forceRestartWorkflow(request.tabId).then(sendResponse, (error) => sendResponse({ message: error.message }));
  else if (request?.type === 'get-debug-report') chrome.storage.local.get(`debugReport:${request.tabId}`).then(data => sendResponse(data[`debugReport:${request.tabId}`] || { message: 'No debug run yet. Press Start first.' }));
  else if (request?.type === 'workflow-status') workflowStatus(request.tabId).then(sendResponse, (error) => sendResponse({ message: error.message }));
  else if (request?.type === 'fill-tab') runFill(request).then(sendResponse, (error) => sendResponse({ message: error.message }));
  else if (request?.type === 'verify-email') resumeVerification(request.tabId).then(sendResponse, (error) => sendResponse({ message: error.message }));
  else if (request?.type === 'click-robot') tryRobotCheckbox(request.tabId).then((message) => sendResponse({ message: message || 'No visible reCAPTCHA checkbox found.' }));
  else if (request?.type === 'click-buster') tryBusterClick(request.tabId).then((message) => sendResponse({ message }), (error) => sendResponse({ message: error.message }));
  else return;
  return true;
});

async function runWithDiagnostics(tabId) {
  try {
    if (runningTabs.has(tabId)) return { running: true, message: 'This form is already running.' };
    if (typeof startDebugRun === 'function') await startDebugRun(tabId);
    const result = await startWorkflow(tabId);
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'run.finished', { message: result?.message, running: result?.running, emailVerified: result?.emailVerified });
    return result;
  } catch (error) {
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'run.error', { message: error.message, stack: error.stack });
    return { message: `${error.message} Open Debug report for details.`, running: false };
  }
}

async function resumeVerification(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('Invalid tab.');
  if (runningTabs.has(tabId) || mailBusy) return { message: 'A workflow is already running. Please wait.' };
  beginRun(tabId);
  const myEpoch = runEpoch.get(tabId) || 0;
  mailBusy = true;
  mailBusyOwner = tabId;
  const key = `fillState:${tabId}`;
  const progress = async (message, extra = {}) => {
    assertRunActive(tabId, myEpoch);
    touchActivity(tabId);
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'step', { message });
    return chrome.storage.session.set({ [key]: { running: true, updatedAt: Date.now(), message, ...extra } });
  };
  let result;
  let email;
  try {
    const [inspection] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: applyVerificationCode, args: [null] });
    email = inspection?.result?.email;
    // Resume only for the address currently displayed in the user's temp-mail tab (unless Mail API or mail.tm session is active).
    if (!getMailApiConfig() && !(await getMailTmSession(email))) {
      const tabs = await chrome.tabs.query({ url: 'https://1sec.email/*' });
      let found = false;
      for (const tab of tabs) {
        const [mail] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId: tab.id }, func: () => document.querySelector('span.font-mono.select-all.truncate')?.textContent.trim() });
        if (mail?.result === email) { found = true; break; }
      }
      if (!found) throw new Error('Open the 1sec.email inbox matching the form email, then retry Verify Email.');
    }
    result = { email, message: await verifyEmail(tabId, email, progress) };
    result.emailVerified = result.message === 'Email verification successful.';
    if (result.message === 'Email verification successful.') {
      const note = await tryRobotCheckbox(tabId);
      if (note) result.message += ` ${note}`;
    }
  } catch (error) {
    if (error?.cancelled || !isRunActive(tabId, myEpoch)) return { email, message: error.message };
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'verification.error', {message:error.message,stack:error.stack});
    result = { email, message: `Could not verify: ${error.message}` };
  }
  finally {
    if (isRunActive(tabId, myEpoch)) {
      endRun(tabId);
      mailBusy = false;
      if (mailBusyOwner === tabId) mailBusyOwner = null;
    }
  }
  if (!isRunActive(tabId, myEpoch)) return result;
  const waitingForSignIn = /Clicked "Sign up complete"/i.test(result?.message || '');
  if (waitingForSignIn) {
    result = { ...result, running: true, message: 'Signed up! Waiting for "Sign in" button…' };
    await chrome.storage.session.set({ [key]: { ...result, updatedAt: Date.now() } });
    watchAndClickSignIn(tabId);
  } else {
    await chrome.storage.session.set({ [key]: { ...result, running: false } });
  }
  if (queuedTabs.size > 0) setTimeout(() => { drainQueuedTabs(); }, 0);
  return result;
}

function advancePreFormStep() {
  const visible = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const enabled = (el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
  const btnText = (el) => ((el.tagName === 'INPUT' ? el.value : el.textContent) || '').replace(/\s+/g, ' ').trim();

  const buttons = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')).filter(enabled);
  const pageText = document.body?.innerText || '';

  // 1. Dismiss blocking modals FIRST (search document-wide so header/notification dialogs never hide Benefits or Cookie buttons).
  const isVisibleOverlay = (el) => {
    if (!visible(el)) return false;
    const text = el.textContent || '';
    const isBenefits = /membership\s*benefits/i.test(text) && /continue\s*to\s*sign\s*up|do\s*not\s*show\s*again/i.test(text);
    const isCookie = /consent\s*to\s*use\s*cookies|provide\s*the\s*best\s*experience/i.test(text) && /full\s*agreement|cookie\s*settings/i.test(text);
    return isBenefits || isCookie;
  };
  const cookieModal = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], div')).filter((el) =>
    visible(el) && /consent\s*to\s*use\s*cookies|provide\s*the\s*best\s*experience/i.test(el.textContent || '') && /full\s*agreement|cookie\s*settings/i.test(el.textContent || '')
  ).sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
  if (cookieModal) {
    const cookieBtns = Array.from(cookieModal.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')).filter(enabled);
    const cookieAgreeBtn = cookieBtns.find((el) => /^full\s*agreement$/i.test(btnText(el)) || /^accept\s*all(?:\s*cookies)?$/i.test(btnText(el)));
    if (cookieAgreeBtn) {
      cookieAgreeBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
      cookieAgreeBtn.click();
      return { acted: true, action: 'accept-cookies-full-agreement' };
    }
  }
  const continueCandidates = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], span, div, p'))
    .filter((el) => enabled(el) && /^continue\s*to\s*sign\s*up$/i.test(btnText(el)));
  const continueLeaf = continueCandidates.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
  const continueModalBtn = continueLeaf ? (continueLeaf.closest?.('button, a, [role="button"], input[type="button"], input[type="submit"]') || continueLeaf) : null;
  if (continueModalBtn && enabled(continueModalBtn)) {
    continueModalBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
    continueModalBtn.click();
    return { acted: true, action: 'dismiss-benefits-modal' };
  }
  if (/please agree to the mandatory terms|mandatory terms and conditions/i.test(pageText)) {
    const modalConfirm = buttons.find((el) => /^confirm$/i.test(btnText(el)));
    if (modalConfirm) {
      modalConfirm.scrollIntoView({ block: 'center', behavior: 'instant' });
      modalConfirm.click();
      return { acted: true, action: 'dismiss-terms-modal' };
    }
  }
  const openModal = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], div')).filter((el) =>
    visible(el) && (el.matches?.('[role="dialog"], [aria-modal="true"]') || isVisibleOverlay(el))
  ).sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
  const isBenefitsOpen = !!openModal && /membership\s*benefits/i.test(openModal.textContent || '') && /continue\s*to\s*sign\s*up|do\s*not\s*show\s*again/i.test(openModal.textContent || '');
  if (isBenefitsOpen) {
    // Membership Benefits modal is open — never click × (returns to homepage) and never click underneath it.
    return { acted: false, stage: 'benefits-modal-open' };
  }
  if (openModal && !/notifications|select\s+(?:language|currency)/i.test(openModal.textContent || '')) {
    const modalButtons = Array.from(openModal.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')).filter(enabled);
    const closeModalBtn = modalButtons.find((el) => /^confirm$|^close$/i.test(btnText(el)) || /close|닫기/i.test(el.getAttribute?.('aria-label') || '') || /^[×✕x]$/.test(btnText(el)));
    if (closeModalBtn) {
      closeModalBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
      closeModalBtn.click();
      return { acted: true, action: 'dismiss-benefits-modal' };
    }
  }

  // If registration form text inputs are already visible and no modal covers them, we are ready on the form page.
  const textInputs = Array.from(document.querySelectorAll('input')).filter((el) =>
    visible(el) && !['checkbox', 'radio', 'hidden', 'submit', 'button'].includes((el.type || 'text').toLowerCase())
  );
  if (textInputs.length >= 2) return { acted: false, stage: 'form' };

  // 2. Entry page: "Sign up for LOTTE HOTEL REWARDS"
  const entryBtn = buttons.find((el) => /^sign\s*up\s*for\s*lotte\s*hotel\s*rewards$/i.test(btnText(el)));
  if (entryBtn) {
    entryBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
    entryBtn.click();
    return { acted: true, action: 'click-signup-entry' };
  }

  // 3. Terms & Conditions page: prefer "Full agreement" checkbox; fallback to (Essential) checkboxes, then advance.
  const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]')).filter((el) => !el.disabled);
  if (checkboxes.length > 0 && /terms\s*(?:and|&)\s*conditions|mandatory terms|full\s*agreement|\(essential\)/i.test(pageText)) {
    const labelFor = (cb) => {
      const linked = cb.id ? document.querySelector('label[for="' + CSS.escape(cb.id) + '"]') : null;
      const container = linked || cb.closest('label, li, div');
      return { container, text: (container?.textContent || '').replace(/\s+/g, ' ').trim() };
    };
    const fullAgree = checkboxes.find((cb) => /full\s*agreement|agree\s*to\s*all|전체\s*동의/i.test(labelFor(cb).text));
    if (fullAgree) {
      if (!fullAgree.checked) {
        const { container } = labelFor(fullAgree);
        (container || fullAgree).scrollIntoView?.({ block: 'center', behavior: 'instant' });
        fullAgree.click();
        return { acted: true, action: 'check-full-agreement' };
      }
    } else {
      let checkedAny = false;
      for (const cb of checkboxes) {
        if (cb.checked) continue;
        const { container, text } = labelFor(cb);
        if (/\(essential\)|\(required\)|mandatory|필수/i.test(text)) {
          (container || cb).scrollIntoView?.({ block: 'center', behavior: 'instant' });
          cb.click();
          checkedAny = true;
        }
      }
      if (checkedAny) return { acted: true, action: 'check-essential-terms' };
    }

    const nextBtn = buttons.find((el) => /^(?:next|agree|continue|confirm|i\s*consent|consent|sign\s*up|다음|동의)$/i.test(btnText(el)));
    if (nextBtn) {
      nextBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
      nextBtn.click();
      return { acted: true, action: 'submit-terms' };
    }
  }

  return { acted: false, stage: 'unknown' };
}

async function advancePreFormPages(tabId, epoch) {
  const key = `fillState:${tabId}`;
  for (let step = 0; step < 12; step++) {
    if (epoch !== undefined) assertRunActive(tabId, epoch);
    await waitForTabReady(tabId, 45000);
    const [res] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({
      target: { tabId }, world: 'MAIN', func: advancePreFormStep
    });
    const outcome = res?.result;
    if (!outcome?.acted) return;
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'preform.step', { action: outcome.action });
    if (epoch === undefined || isRunActive(tabId, epoch)) {
      await chrome.storage.session.set({ [key]: { running: true, updatedAt: Date.now(), message: `Preparing registration page (${outcome.action})…` } });
    }
    // Wait briefly for modal close / checkbox React state / page navigation to settle.
    const delayMs = outcome.action === 'submit-terms' ? 1800
      : /^(?:check-essential-terms|dismiss-terms-modal|dismiss-benefits-modal|accept-cookies-full-agreement)$/.test(outcome.action || '') ? 600
      : 1200;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

// The popup has one action. Resume the visible step instead of replacing a live mailbox.
function inspectWorkflowPage() {
  if (typeof window !== 'undefined') window.__qffLiveTab = true;
  const fieldRole = (el) => {
    const linked = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null;
    const label = (linked?.textContent || el.closest?.('label')?.textContent || '').replace(/[*:]/g,'').trim().toLowerCase();
    const name = (el.name || '').toLowerCase().replace(/[-_]/g,'');
    const id = (el.id || '').split(':').pop().toLowerCase().replace(/[-_]/g,'');
    const placeholder = (el.placeholder || '').toLowerCase();
    if (el.type === 'password') return 'password';
    if (el.autocomplete === 'one-time-code' || /enter\s*code|verification\s*(?:number|code)|인증\s*(?:번호|코드)/i.test(label + ' ' + placeholder) || /^(otp|verificationcode|verifycode|authcode|certno|certinum)$/.test(name)) return 'code';
    // A specific visible label wins over generic type/name/placeholder hints.
    if (/^(?:id|user\s*id|username|login\s*id|member\s*id)$/.test(label)) return 'username';
    if (/^e-?mail(?: address)?$/.test(label)) return 'email';
    const idRoles = /^(?:userid|username|loginid|memberid|mbrid|accountid|id)$/;
    if (el.autocomplete === 'username' || idRoles.test(id) || idRoles.test(name) || (name === 'emailid' && /email\s+or\s+id/i.test(placeholder))) return 'username';
    if (el.type === 'email' || /^(?:email|emailaddress|emailaddr|mail)$/.test(name)) return 'email';
    return null;
  };


  const inputs = Array.from(document.querySelectorAll('input'));
  const email = inputs.find(el => fieldRole(el) === 'email')?.value.trim();
  const username = inputs.find(el => fieldRole(el) === 'username')?.value.trim();
  const text = document.body.innerText || '';
  return {
    email, username,
    pending: /verification code has been sent|인증.*발송/i.test(text),
    verified: /email (?:has been |is )?verified|(?:verification|authentication) (?:has been |is )?(?:complete|completed|successful)|인증.*완료/i.test(text)
  };
}

async function workflowStatus(tabId) {
  const key = `fillState:${tabId}`;
  const data = await chrome.storage.session.get(key);
  const state = data[key];
  if (state?.running && !runningTabs.has(tabId) && !startingTabs.has(tabId) && !pendingSignInTabs.has(tabId)) {
    // The service worker was evicted mid-run (slow network / low memory).
    // Recover automatically and continue the remaining steps instead of giving up.
    const recovering = { ...state, running: true, message: 'Recovering interrupted run; continuing the remaining steps…' };
    await chrome.storage.session.set({ [key]: recovering });
    autoResume(tabId);
    return recovering;
  }
  return state;
}

async function startWorkflow(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('Open the form tab and press Start.');
  if (runningTabs.has(tabId) || startingTabs.has(tabId)) return { running: true, message: 'This form is already running.' };
  if (mailBusy) {
    queuedTabs.add(tabId);
    startKeepAlive();
    const queued = { running: true, queued: true, updatedAt: Date.now(), message: 'Queued; will start automatically when the active form finishes…' };
    await chrome.storage.session.set({ [`fillState:${tabId}`]: queued });
    return queued;
  }
  startingTabs.add(tabId);
  const myEpoch = nextRunEpoch(tabId);
  startKeepAlive();
  const initialKey = `fillState:${tabId}`;
  if (typeof chrome !== 'undefined' && typeof chrome.storage?.session?.set === 'function') {
    const existing = (typeof chrome.storage?.session?.get === 'function' ? (await chrome.storage.session.get(initialKey))?.[initialKey] : null) || {};
    if (!existing.running) {
      await chrome.storage.session.set({ [initialKey]: { ...existing, running: true, updatedAt: Date.now(), message: 'Preparing registration page…' } });
    }
  }
  prewarmTempMailTab();
  try {
    await waitForTabReady(tabId, 45000);
    await advancePreFormPages(tabId, myEpoch);
    const [page] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: inspectWorkflowPage });
    const current = page?.result || {};
    if (current.username?.includes('@')) {
      const repair = createWorkflowValues({}).username;
      const [fixed] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, world: 'MAIN', func: fillForm, args: [{ username: repair }] });
      if (fixed?.result?.usernameStatus !== 'available') throw new Error('Step 2/5: Incorrect email in ID field could not be repaired and checked. Stopped.');
    }
    const stateKey = `fillState:${tabId}`;
    const previous = (await chrome.storage.session.get(stateKey))[stateKey] || {};
    const sameEmail = current.email && current.email === previous.email;
    const [challenge] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
    if (challenge?.result || current.verified || (sameEmail && previous.emailVerified)) {
      beginRun(tabId);
      const key = `fillState:${tabId}`;
      let result;
      try {
        await chrome.storage.session.set({ [key]: { running: true, message: 'Continuing CAPTCHA step…', email: current.email } });
        result = { email: current.email, emailVerified: !!(current.verified || (sameEmail && previous.emailVerified)), message: await tryRobotCheckbox(tabId) };
      } catch (error) { result = { message: error.message }; }
      finally { endRun(tabId); }
      const waitingForSignIn = /Clicked "Sign up complete"/i.test(result?.message || '');
      if (waitingForSignIn) {
        result = { ...result, running: true, message: 'Signed up! Waiting for "Sign in" button…' };
        await chrome.storage.session.set({ [key]: { ...result, updatedAt: Date.now() } });
        watchAndClickSignIn(tabId);
      } else {
        await chrome.storage.session.set({ [key]: { ...result, running: false } });
      }
      return result;
    }
    if (current.email && current.pending) return resumeVerification(tabId);
    const saved = await chrome.storage.local.get(['email','username','firstName','lastName','phone','password','birthDate','country','address','city','zip']);
    return runFill({ tabId, values: createWorkflowValues(saved), ...WORKFLOW_RULES });
  } finally {
    startingTabs.delete(tabId);
    stopKeepAlive();
  }
}
