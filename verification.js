// Never guess an OTP from dates, phone numbers or multiple competing codes.
function extractVerificationCode(messages, ignoredIds = []) {
  const ignored = new Set(ignoredIds.map(String));
  const codes = new Set();
  for (const message of messages) {
    if (ignored.has(String(message.id))) continue;
    const text = [message.subject, message.text, message.body, message.html]
      .filter((value) => typeof value === 'string').join(' ')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ');
    for (const match of text.matchAll(/(?:verification\s*(?:number|code)|authentication\s*(?:number|code)|security\s*code|confirmation\s*code|one[- ]time\s*(?:password|code)|OTP|인증\s*(?:번호|코드))\D{0,70}\b(\d{4,8})\b/gi)) {
      codes.add(match[1]);
    }
    // Some templates put the code before its description.
    for (const match of text.matchAll(/\b(\d{4,8})\b\s*(?:is your|is the)\s*(?:verification|security|confirmation|one[- ]time|OTP)/gi)) codes.add(match[1]);
  }
  if (codes.size > 1) throw new Error('Multiple verification codes found. Check the inbox manually.');
  return codes.size === 1 ? [...codes][0] : null;
}

// Runs on the form page. An omitted code inspects the existing form for resume mode.
async function applyVerificationCode(code, expectedEmail, mode) {
  try {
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

  const visible = (el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const hint = (el) => {
    const label = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
    return [el.name, el.id, el.placeholder, el.autocomplete, el.getAttribute('aria-label'), label?.textContent].filter(Boolean).join(' ');
  };
  const fields = Array.from(document.querySelectorAll('input')).filter(visible);
  const emails = fields.filter((el) => fieldRole(el) === 'email');
  if (emails.length !== 1 || !emails[0].value) throw new Error('Could not identify the current form email.');
  const email = emails[0].value.trim();
  if (expectedEmail && email !== expectedEmail) throw new Error('Form email changed; verification stopped.');
  const codeFields = fields.filter((el) => fieldRole(el) === 'code');
  if (codeFields.length !== 1) throw new Error('Could not identify one verification-code field.');
  let input = codeFields[0];
  // Inspection is allowed while the mail-send request still has the field disabled.
  if (!code && mode !== 'focus') return { email, codeFieldReady: !input.disabled && !input.readOnly };
  const readyDeadline = Date.now() + 45000;
  while (input.disabled || input.readOnly) {
    if (Date.now() >= readyDeadline) throw new Error('Step 4/5: Code field is still disabled after waiting for email sending to finish. Press Start after it becomes ready.');
    await new Promise(resolve => setTimeout(resolve, 200));
    const current = Array.from(document.querySelectorAll('input')).filter(el => visible(el) && fieldRole(el) === 'code');
    if (current.length !== 1) throw new Error('Step 4/5: Code field changed while waiting.');
    input = current[0];
    if (emails[0].value.trim() !== email) throw new Error('Form email changed while waiting for code entry.');
  }
  if (mode === 'focus') {
    input.scrollIntoView({ block: 'center', behavior: 'instant' });
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { email, focused: document.activeElement === input };
  }
  if (!code) return { email };
  if (mode === 'verify-existing' && input.value !== code) throw new Error('Step 4/5: Typed code was not found in the code field. Verify was not clicked.');
  if (mode !== 'verify-existing') {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, code);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.dispatchEvent(new Event('blur', { bubbles: true }));
  }
  const findButton = () => {
    const buttons = Array.from(document.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"]'))
      .filter((el) => visible(el) && /^(?:verify|확인|인증)$/i.test((el.textContent || el.value || '').trim()));
    for (let parent = input.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const nearby = buttons.filter((el) => parent.contains(el));
      if (nearby.length === 1) return nearby[0];
      if (nearby.length > 1) return null;
    }
    return null;
  };
  let button;
  for (let attempt = 0; attempt < 20; attempt++) {
    button = findButton();
    if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  if (input.value !== code || input.isConnected === false) throw new Error('Step 4/5: Verification code did not stay in the code field; Verify was not clicked.');
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') throw new Error('Code filled, but Verify button is missing or disabled.');
  const classify = (text) => {
    if (/invalid|incorrect|expired|failed|mismatch|오류|만료|일치하지/i.test(text)) return 'failed';
    if (/successfully verified|(?:verification|authentication) (?:has been |is )?(?:complete|successful|completed)|(?:email|e-mail|code|number) (?:has been |is )?verified|인증.*완료/i.test(text)) return 'verified';
    return null;
  };
  return new Promise((resolve) => {
    const originalAlert = window.alert;
    let finished = false;
    let timer;
    let lastObservedText = '';
    const wasInputDisabled = input.disabled || input.readOnly;
    const finish = (status) => {
      if (finished) return;
      finished = true;
      observer.disconnect();
      clearTimeout(timer);
      if (window.alert === captureAlert) window.alert = originalAlert;
      resolve({ email, status, codeRetained: input.value === code, buttonClicked: true, ...(status === 'unknown' && lastObservedText ? { observedText: lastObservedText } : {}) });
    };
    const captureAlert = (message) => {
      const status = classify(String(message));
      if (status) finish(status);
      else { lastObservedText = String(message).trim().slice(0, 120); finish('unknown'); originalAlert.call(window, message); }
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const nodes = record.type === 'attributes' ? [record.target] : [...record.addedNodes, record.target];
        for (const node of nodes) {
          const el = node.nodeType === 1 ? node : node.parentElement;
          if (!el || !visible(el)) continue;
          const text = (el.textContent || '').trim();
          const status = classify(text);
          if (status && !el.contains(input)) { finish(status); return; }
          if (text && !el.contains(input) && text.length <= 160) lastObservedText = text;
        }
      }
      if (!wasInputDisabled && (input.disabled || input.readOnly)) {
        finish('verified');
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'disabled', 'readonly'] });
    window.alert = captureAlert;
    timer = setTimeout(() => finish('unknown'), 25000);
    // Block a default form submission; this step is only email verification.
    const preventSubmit = (event) => event.preventDefault();
    const form = input.form;
    form?.addEventListener('submit', preventSubmit, true);
    try { button.click(); } catch (_) { finish('failed'); }
    finally { form?.removeEventListener('submit', preventSubmit, true); }
  });
  } catch (error) { return { __qffError: { message: error.message, stack: error.stack } }; }
}
