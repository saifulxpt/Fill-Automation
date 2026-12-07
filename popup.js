const startButton = document.getElementById('start');
const statusEl = document.getElementById('status');
let targetTabId;
function render(state) {
  if (!state) return;
  statusEl.textContent = state.message;
  startButton.disabled = !!state.running;
  startButton.textContent = state.running ? 'Working…' : 'Start';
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
    render({ ...result, running: false });
  } catch (error) { render({ running: false, message: error.message }); }
});
chrome.storage.onChanged.addListener((changes, area) => {
  const state = changes['fillState:' + targetTabId];
  if (area === 'session' && state) render(state.newValue);
});
chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
  if (!tab?.id) return;
  targetTabId = tab.id;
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
