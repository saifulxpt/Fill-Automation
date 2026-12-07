importScripts('diagnostics.js', 'rules.js', 'form-filler.js', 'temp-mail.js', 'verification.js', 'captcha.js', 'buster.js');

const runningTabs = new Set();
const pendingSignInTabs = new Set();
let mailBusy = false;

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
  (async () => {
    const deadline = Date.now() + 25000;
    try {
      while (Date.now() < deadline && pendingSignInTabs.has(tabId)) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (!pendingSignInTabs.has(tabId)) break;
        try {
          const outcome = await clickSignInOnTab(tabId);
          if (outcome === 'clicked-signin' || outcome === 'signed-in') {
            pendingSignInTabs.delete(tabId);
            const key = `fillState:${tabId}`;
            const prev = (await chrome.storage.session.get(key))[key] || {};
            const note = outcome === 'signed-in' ? 'Done! Signed in successfully.' : 'Done! Clicked "Sign in".';
            await chrome.storage.session.set({ [key]: { ...prev, message: note, running: false } });
            break;
          }
        } catch (_) {}
      }
    } finally {
      pendingSignInTabs.delete(tabId);
    }
  })();
}

if (typeof chrome !== 'undefined' && chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !pendingSignInTabs.has(tabId)) return;
    try {
      const outcome = await clickSignInOnTab(tabId);
      if (outcome === 'clicked-signin' || outcome === 'signed-in' || (outcome === 'other' && !/sign-up/i.test(tab?.url || ''))) {
        pendingSignInTabs.delete(tabId);
        const key = `fillState:${tabId}`;
        const prev = (await chrome.storage.session.get(key))[key] || {};
        const note = outcome === 'clicked-signin' ? 'Done! Clicked "Sign in".' : 'Done! Signed in successfully.';
        await chrome.storage.session.set({ [key]: { ...prev, message: note, running: false } });
      }
    } catch (_) {}
  });
}

async function readInbox(email, ownerTabId) {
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

async function verifyEmail(tabId, email, progress, ignoredIds = []) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '')) throw new Error('No valid email to verify.');
  const deadline = Date.now() + 120000;
  let code;
  while (Date.now() < deadline) {
    await progress('Step 3/5: Waiting for email verification code…', { email });
    // This also catches navigation or a user changing the form email while waiting.
    await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: applyVerificationCode, args: [null, email] });
    code = extractVerificationCode(await readInbox(email, tabId), ignoredIds);
    if (code) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (!code) throw new Error('No unambiguous code appeared in the matching inbox within 2 minutes. Check its address and incoming mail, then press Start.');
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

async function freshEmail(ownerTabId) {
  const tabs = await chrome.tabs.query({ url: 'https://1sec.email/*' });
  let tab = tabs.find((item) => /^https:\/\/1sec\.email\/(?:en\/?)?(?:[?#].*)?$/.test(item.url || ''));
  if (!tab) tab = await chrome.tabs.create({ url: 'https://1sec.email/', active: false });
  if (typeof bindDebugTab === 'function') bindDebugTab(tab.id, ownerTabId);
  const deadline = Date.now() + 20000;
  while ((await chrome.tabs.get(tab.id)).status !== 'complete') {
    if (Date.now() > deadline) throw new Error('1sec.email loading timed out; open its tab and try again.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const [result] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId: tab.id }, func: generateTempMail });
  if (!result?.result) throw new Error('Could not read a fresh address from 1sec.email.');
  return result.result;
}

async function runFill(request) {
  const { tabId, useTempMail } = request;
  if (!Number.isInteger(tabId) || !request.values) throw new Error('Invalid fill request.');
  if (runningTabs.has(tabId)) return { message: 'A fill/check is already running on this tab.' };
  if (useTempMail && mailBusy) return { message: 'Another temp-mail workflow is running. Please wait.' };
  runningTabs.add(tabId);
  if (useTempMail) mailBusy = true;
  const stateKey = `fillState:${tabId}`;
  const progress = async (message, extra = {}) => {
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'step', { message });
    return chrome.storage.session.set({ [stateKey]: { running: true, message, ...extra } });
  };
  let result = {};
  let email;
  let username;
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
      const verification = await verifyEmail(tabId, email, progress, ignoredIds);
      result.emailVerified = verification === 'Email verification successful.';
      result.message += ` ${verification}`;
    }
    if (request.clickRobot && result.emailStatus === 'available' && (!request.autoVerify || result.emailVerified)) {
      await progress('Step 5/5: Checking robot checkbox and Buster…', { email, username });
      const note = await tryRobotCheckbox(tabId);
      if (note) result.message += ` ${note}`;
    }
  } catch (error) {
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'workflow.error', {message:error.message,stack:error.stack});
    result = { message: `Could not complete: ${error.message}`, email, username };
  } finally {
    runningTabs.delete(tabId);
    if (useTempMail) mailBusy = false;
  }
  await chrome.storage.session.set({ [stateKey]: { ...result, running: false } });
  if (/Clicked "Sign up complete"/i.test(result.message || '')) {
    watchAndClickSignIn(tabId);
  }
  return result;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (request?.type === 'start-workflow') runWithDiagnostics(request.tabId).then(sendResponse, (error) => sendResponse({ message: error.message }));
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
  runningTabs.add(tabId);
  mailBusy = true;
  const key = `fillState:${tabId}`;
  const progress = async (message, extra = {}) => {
    if (typeof debugEvent === 'function') await debugEvent(tabId, 'step', { message });
    return chrome.storage.session.set({ [key]: { running: true, message, ...extra } });
  };
  let result;
  let email;
  try {
    const [inspection] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: applyVerificationCode, args: [null] });
    email = inspection?.result?.email;
    // Resume only for the address currently displayed in the user's temp-mail tab.
    const tabs = await chrome.tabs.query({ url: 'https://1sec.email/*' });
    let found = false;
    for (const tab of tabs) {
      const [mail] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId: tab.id }, func: () => document.querySelector('span.font-mono.select-all.truncate')?.textContent.trim() });
      if (mail?.result === email) { found = true; break; }
    }
    if (!found) throw new Error('Open the 1sec.email inbox matching the form email, then retry Verify Email.');
    result = { email, message: await verifyEmail(tabId, email, progress) };
    result.emailVerified = result.message === 'Email verification successful.';
    if (result.message === 'Email verification successful.') {
      const note = await tryRobotCheckbox(tabId);
      if (note) result.message += ` ${note}`;
    }
  } catch (error) { if (typeof debugEvent === 'function') await debugEvent(tabId, 'verification.error', {message:error.message,stack:error.stack}); result = { email, message: `Could not verify: ${error.message}` }; }
  finally { runningTabs.delete(tabId); mailBusy = false; }
  await chrome.storage.session.set({ [key]: { ...result, running: false } });
  if (/Clicked "Sign up complete"/i.test(result?.message || '')) watchAndClickSignIn(tabId);
  return result;
}

// The popup has one action. Resume the visible step instead of replacing a live mailbox.
function inspectWorkflowPage() {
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
    verified: /email (?:has been |is )?verified|verification (?:is )?(?:complete|completed|successful)|인증.*완료/i.test(text)
  };
}

async function workflowStatus(tabId) {
  const key = `fillState:${tabId}`;
  const data = await chrome.storage.session.get(key);
  const state = data[key];
  if (state?.running && !runningTabs.has(tabId)) {
    const recovered = { ...state, running: false, message: 'Previous run was interrupted. Press Start to resume.' };
    await chrome.storage.session.set({ [key]: recovered });
    return recovered;
  }
  return state;
}

async function startWorkflow(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('Open the form tab and press Start.');
  if (runningTabs.has(tabId)) return { running: true, message: 'This form is already running.' };
  if (mailBusy) return { message: 'Another form is running. Wait for it to finish.' };
  const [page] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: inspectWorkflowPage });
  const current = page?.result || {};
  if (current.username?.includes('@')) {
    const repair = createWorkflowValues({}).username;
    const [fixed] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, world: 'MAIN', func: fillForm, args: [{ username: repair }] });
    if (fixed?.result?.usernameStatus !== 'available') throw new Error('Step 2/5: Incorrect email in ID field could not be repaired and checked. Stopped.');
  }
  const previous = await workflowStatus(tabId);
  const sameEmail = current.email && current.email === previous?.email;
  const [challenge] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
  if (challenge?.result || current.verified || (sameEmail && previous.emailVerified)) {
    runningTabs.add(tabId);
    const key = `fillState:${tabId}`;
    let result;
    try {
      await chrome.storage.session.set({ [key]: { running: true, message: 'Continuing CAPTCHA step…', email: current.email } });
      result = { email: current.email, emailVerified: !!(current.verified || (sameEmail && previous.emailVerified)), message: await tryRobotCheckbox(tabId) };
    } catch (error) { result = { message: error.message }; }
    finally { runningTabs.delete(tabId); }
    await chrome.storage.session.set({ [key]: { ...result, running: false } });
    return result;
  }
  if (current.email && current.pending) return resumeVerification(tabId);
  const saved = await chrome.storage.local.get(['email','username','firstName','lastName','phone','password','birthDate','country','address','city','zip']);
  return runFill({ tabId, values: createWorkflowValues(saved), ...WORKFLOW_RULES });
}
