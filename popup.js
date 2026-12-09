const startButton = document.getElementById('start');
const restartButton = document.getElementById('restart');
const statusEl = document.getElementById('status');
const badgeEl = document.getElementById('badge');
const progressFillEl = document.getElementById('progressFill');
const stepsEl = document.getElementById('steps');
const emailBadgeEl = document.getElementById('emailBadge');
let targetTabId;

function classifyState(state) {
  const msg = String(state?.message || '');
  const running = !!state?.running;
  let step = -1;
  if (/Preparing registration|Starting|Force restarting/i.test(msg)) step = 0;
  else if (/Step 1\/5|fresh email/i.test(msg)) step = 1;
  else if (/Step 2\/5|Filling fields/i.test(msg)) step = 2;
  else if (/Step 3\/5|Step 4\/5|verification code|Entering code/i.test(msg)) step = 3;
  else if (/Step 5\/5|CAPTCHA|robot|Buster/i.test(msg)) step = 4;
  else if (/Waiting for "Sign in"|Clicked "Sign in"|Signed in successfully|Signed up!/i.test(msg)) step = 5;

  let tone = 'ready';
  let label = 'Ready';
  if (running) {
    if (state?.queued || /Queued|Recovering|self-healing|Temporary hiccup/i.test(msg)) {
      tone = 'queued';
      label = state?.queued ? 'Queued' : 'Healing';
    } else {
      tone = 'working';
      label = 'Working';
    }
  } else if (/^Done!|Signed in successfully|Clicked "Sign in"/i.test(msg)) {
    tone = 'done';
    label = 'Done';
    step = 6;
  } else if (/Could not|stopped|failed|error|timed out|missing|closed|rejected|expired/i.test(msg)) {
    tone = 'error';
    label = 'Stopped';
  }
  const pct = tone === 'done' ? 100 : step >= 0 ? Math.min(95, Math.round(((step + 1) / 6) * 100)) : (running ? 12 : 0);
  return { tone, label, step, pct };
}

function render(state) {
  if (!state) return;
  statusEl.textContent = state.message;
  startButton.disabled = !!state.running;
  startButton.textContent = state.running ? 'Working…' : 'Start';
  if (restartButton && restartButton !== statusEl) restartButton.hidden = !state.running;

  const { tone, label, step, pct } = classifyState(state);
  if (statusEl.dataset) statusEl.dataset.tone = tone;
  if (badgeEl && badgeEl !== statusEl) {
    badgeEl.textContent = label;
    if (badgeEl.dataset) badgeEl.dataset.tone = tone;
  }
  if (progressFillEl && progressFillEl !== statusEl) {
    if (progressFillEl.style) progressFillEl.style.width = `${pct}%`;
    if (progressFillEl.dataset) progressFillEl.dataset.tone = tone;
  }
  if (stepsEl && stepsEl !== statusEl && typeof stepsEl.querySelectorAll === 'function') {
    for (const chip of stepsEl.querySelectorAll('span[data-step]')) {
      const idx = Number(chip.dataset.step);
      chip.dataset.state = idx < step ? 'done' : idx === step && tone !== 'done' ? 'active' : 'idle';
    }
  }
  if (emailBadgeEl && emailBadgeEl !== statusEl) {
    if (state.email) {
      emailBadgeEl.textContent = `✉ ${state.email}`;
      emailBadgeEl.hidden = false;
    } else {
      emailBadgeEl.hidden = true;
    }
  }
}

startButton.addEventListener('click', async () => {
  render({ running: true, message: 'Starting…' });
  try {
    // debugger is a required manifest permission, not an optional runtime request.
    const granted = await chrome.permissions.contains({ permissions: ['debugger'] });
    if (!granted) throw new Error('Mouse-click permission is missing. Reload and enable the updated extension.');
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('Open the form tab and press Start.');
    targetTabId = tab.id;
    const result = await chrome.runtime.sendMessage({ type: 'start-workflow', tabId: tab.id });
    render({ ...result, running: !!result?.running });
  } catch (error) {
    if (targetTabId && /message port closed|receiving end does not exist|extension context/i.test(error?.message || '')) {
      try {
        const recovered = await chrome.runtime.sendMessage({ type: 'workflow-status', tabId: targetTabId });
        if (recovered) { render(recovered); return; }
      } catch (_) {}
    }
    render({ running: false, message: error.message });
  }
});

if (restartButton && restartButton !== statusEl) {
  restartButton.addEventListener('click', async () => {
    render({ running: true, message: 'Force restarting…' });
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('Open the form tab and press Start.');
      targetTabId = tab.id;
      const result = await chrome.runtime.sendMessage({ type: 'force-restart', tabId: tab.id });
      render({ ...result, running: !!result?.running });
    } catch (error) { render({ running: false, message: error.message }); }
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  const state = changes['fillState:' + targetTabId];
  if (area === 'session' && state) render(state.newValue);
});

chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
  if (!tab?.id) return;
  targetTabId = tab.id;
  if (chrome.storage?.session?.get) {
    const cached = (await chrome.storage.session.get(`fillState:${tab.id}`).catch(() => ({})))?.[`fillState:${tab.id}`];
    if (cached) render(cached);
  }
  const result = await chrome.runtime.sendMessage({ type: 'workflow-status', tabId: tab.id });
  render(result);
}).catch(() => {});

document.getElementById('copyDebug').addEventListener('click', async () => {
  const output = document.getElementById('debugOutput');
  try {
    const report = await chrome.runtime.sendMessage({ type: 'get-debug-report', tabId: targetTabId });
    const text = JSON.stringify(report, null, 2);
    output.textContent = text;
    try { await navigator.clipboard.writeText(text); document.getElementById('copyDebug').textContent = 'Copied'; }
    catch (_) { output.focus(); const selection = window.getSelection(); const range = document.createRange(); range.selectNodeContents(output); selection.removeAllRanges(); selection.addRange(range); }
  } catch (error) { output.textContent = error.message; }
});
