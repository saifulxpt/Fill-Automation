// Local, bounded diagnostic reports. Never log script arguments, input values, OTPs or mail bodies.
const debugQueues = new Map();
const debugOwners = new Map();
const debugSecrets = new Set();
function bindDebugTab(tabId, ownerTabId) { if (Number.isInteger(ownerTabId)) debugOwners.set(tabId, ownerTabId); }
function scrubDebug(value, key = '') {
  if (/password|otp|secret|token|cookie|authorization|^args$|^values$|^text$|^body$/i.test(key)) return '[redacted]';
  if (typeof value === 'string') {
    for (const secret of debugSecrets) if (secret) value = value.split(secret).join('[redacted]');
    return value.replace(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+/g, '[email]').replace(/\b\d{4,}\b/g, '[number]').slice(0, 3000);
  }
  if (Array.isArray(value)) return value.slice(0, 80).map(item => scrubDebug(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 60).map(([k, v]) => [k, scrubDebug(v, k)]));
  return value;
}
async function debugEvent(tabId, event, details = {}) {
  if (!Number.isInteger(tabId)) return;
  const key = `debugReport:${tabId}`;
  const prior = debugQueues.get(tabId) || Promise.resolve();
  const next = prior.catch(() => {}).then(async () => {
    const data = await chrome.storage.local.get(key);
    const report = data[key] || { version: chrome.runtime.getManifest().version, startedAt: new Date().toISOString(), events: [] };
    report.events.push({ at: new Date().toISOString(), event, details: scrubDebug(details) });
    report.events = report.events.slice(-300);
    await chrome.storage.local.set({ [key]: report });
  });
  debugQueues.set(tabId, next);
  try { await next; } catch (_) { /* Diagnostics must not break the workflow. */ }
  finally { if (debugQueues.get(tabId) === next) debugQueues.delete(tabId); }
}
async function startDebugRun(tabId) {
  if (debugQueues.has(tabId)) await debugQueues.get(tabId).catch(() => {});
  await chrome.storage.local.set({ [`debugReport:${tabId}`]: { version: chrome.runtime.getManifest().version, startedAt: new Date().toISOString(), events: [] } });
  await debugEvent(tabId, 'run.start');
}
function diagnosticPageSnapshot() {
  const visible = el => !!el.getClientRects().length;
  return {
    origin: location.origin, path: location.pathname, readyState: document.readyState,
    fields: Array.from(document.querySelectorAll('input,select,textarea')).slice(0, 60).map(el => ({
      tag: el.tagName, type: el.type, id: el.id, name: el.name,
      placeholder: el.placeholder, disabled: el.disabled, readOnly: el.readOnly,
      visible: visible(el), hasValue: !!el.value,
      dateOptions: el.tagName === 'SELECT' && /^birth(?:Year|Month|Day)$/.test(el.id) ? Array.from(el.options || []).slice(0, 36).map(option => ({ value: option.value, label: option.textContent?.trim(), selected: option.selected })) : undefined,
      label: el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent?.trim().slice(0, 100) : undefined
    })),
    buttons: Array.from(document.querySelectorAll('button,input[type="button"],input[type="submit"]')).slice(0, 40).map(el => ({
      id: el.id, label: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 100), disabled: el.disabled, visible: visible(el)
    })),
    frames: Array.from(document.querySelectorAll('iframe')).slice(0, 12).map(el => {
      try { const url = new URL(el.src); return { origin: url.origin, path: url.pathname, visible: visible(el) }; }
      catch (_) { return { visible: visible(el) }; }
    })
  };
}
async function executeLoggedScript(options) {
  const targetTabId = options.target.tabId;
  const tabId = debugOwners.get(targetTabId) || targetTabId;
  if (options.func?.name === 'fillForm' && options.args?.[0]?.password) debugSecrets.add(options.args[0].password);
  const operation = options.func?.name || 'anonymous';
  const started = Date.now();
  await debugEvent(tabId, 'script.start', { operation, targetTabId, world: options.world || 'ISOLATED', frameIds: options.target.frameIds });
  try {
    const results = await chrome.scripting.executeScript(options);
    for (const injection of results || []) {
      if (injection.result?.__qffError) throw Object.assign(new Error(injection.result.__qffError.message), { stack: injection.result.__qffError.stack });
      if (injection.error) throw new Error(injection.error.message || String(injection.error));
    }
    await debugEvent(tabId, 'script.result', {
      operation, durationMs: Date.now() - started,
      frames: (results || []).map(item => ({ frameId: item.frameId, documentId: item.documentId,
        returned: item.result !== undefined, resultType: typeof item.result,
        keys: item.result && typeof item.result === 'object' ? Object.keys(item.result) : [],
        status: item.result?.status, usernameStatus: item.result?.usernameStatus, emailStatus: item.result?.emailStatus,
        profileWarnings: item.result?.profileWarnings, checkHistory: item.result?.checkHistory, fieldMatches: item.result?.fieldMatches, codeFieldReady: item.result?.codeFieldReady, focused: item.result?.focused, codeRetained: item.result?.codeRetained, mailboxCount: item.result?.emails?.length }))
    });
    if (!results?.length || results.some(item => item.result === undefined || item.result?.profileWarnings?.length)) {
      const [snapshot] = await chrome.scripting.executeScript({ target: { tabId: targetTabId }, func: diagnosticPageSnapshot });
      const event = results?.some(item => item.result?.profileWarnings?.length) ? 'script.profile-warning.snapshot' : 'script.empty-result.snapshot';
      await debugEvent(tabId, event, snapshot?.result || {});
    }
    return results;
  } catch (error) {
    await debugEvent(tabId, 'script.error', { operation, message: error.message, stack: error.stack, durationMs: Date.now() - started });
    try {
      const [snapshot] = await chrome.scripting.executeScript({ target: { tabId: targetTabId }, func: diagnosticPageSnapshot });
      await debugEvent(tabId, 'script.error.snapshot', snapshot?.result || {});
    } catch (snapshotError) { await debugEvent(tabId, 'snapshot.error', { message: snapshotError.message }); }
    throw error;
  }
}
