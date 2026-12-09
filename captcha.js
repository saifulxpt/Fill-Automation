// Locate the checkbox; use browser mouse input instead of JavaScript click().
function locateRobotButton() {
  if (!/^https:\/\/(?:www\.google\.com|www\.recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/anchor(?:\?|$)/.test(location.href)) return null;
  const checkbox = document.querySelector('#recaptcha-anchor');
  if (!checkbox || !checkbox.getClientRects().length) return null;
  if (checkbox.getAttribute('aria-checked') === 'true') return { done: true, checked: true };
  if (window.__quickFormRobotClicked) return { done: true };
  if (checkbox.getAttribute('aria-disabled') === 'true') return null;
  const rect = checkbox.getBoundingClientRect();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  if (hit !== checkbox && !checkbox.contains(hit)) return null;
  return { x, y };
}

async function clickSignUpComplete(tabId) {
  const [res] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({
    target: { tabId },
    func: () => {
      const candidates = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], a[role="button"]'));
      const btn = candidates.find((el) => {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || !el.getClientRects().length) return false;
        const text = (el.tagName === 'INPUT' ? el.value : el.textContent) || '';
        return /^\s*sign\s*up\s*complete\s*$/i.test(text);
      });
      if (!btn) return false;
      btn.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      btn.click();
      return true;
    }
  });
  return res?.result ? 'CAPTCHA checkbox is checked. Clicked "Sign up complete".' : 'CAPTCHA checkbox is checked.';
}

async function tryRobotCheckbox(tabId) {
  if (typeof advancePreFormStep === 'function') {
    await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, world: 'MAIN', func: advancePreFormStep }).catch(() => {});
  }
  const [open] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
  let message = '';
  if (!open?.result) {
    for (let robotTry = 0; robotTry < 8; robotTry++) {
      message = await tryWidgetMouseClick(tabId, 'robot');
      if (message === 'CAPTCHA checkbox is already checked.') return clickSignUpComplete(tabId);
      if (/Sent one browser mouse click|already checked|already clicked/.test(message)) break;
      if (!/No visible, ready|already running|obscured or off screen|CAPTCHA changed/i.test(message) || robotTry === 7) return message;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  let busterNote = '';
  let transientBusterRetries = 0;
  let retriedRobotClick = false;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      if (!busterNote) {
        const [challenge] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
        if (challenge?.result) {
          const note = await tryBusterClick(tabId);
          if (note.startsWith('Sent one browser mouse click to Buster')) {
            busterNote = note;
          } else if (/obscured or off screen|CAPTCHA changed|already running/i.test(note) && transientBusterRetries < 4) {
            transientBusterRetries++;
          } else if (!note.startsWith('No visible, ready') || attempt === 89) {
            return [message, note].filter(Boolean).join(' ');
          }
        }
      }
      const frames = await chrome.webNavigation.getAllFrames({ tabId });
      const anchors = (frames || []).filter((frame) => /^https:\/\/(?:www\.google\.com|www\.recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/anchor(?:\?|$)/.test(frame.url));
      if (anchors.length === 1) {
        const [status] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId, frameIds: [anchors[0].frameId] }, func: () => document.querySelector('#recaptcha-anchor')?.getAttribute('aria-checked') === 'true' });
        if (status?.result) return clickSignUpComplete(tabId);
        // If after 8s the checkbox is still unchecked and no challenge opened, clear the click flag and retry once.
        if (!busterNote && !retriedRobotClick && attempt === 16) {
          retriedRobotClick = true;
          await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId, frameIds: [anchors[0].frameId] }, func: () => { window.__quickFormRobotClicked = false; } });
          const retryMsg = await tryWidgetMouseClick(tabId, 'robot');
          if (retryMsg === 'CAPTCHA checkbox is already checked.') return clickSignUpComplete(tabId);
        }
      }
    } catch (_) {
      // Transient frame navigation / slow network error while CAPTCHA is loading; keep waiting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (busterNote) return [message, busterNote].filter(Boolean).join(' ');
  return message + ' No completed checkbox or ready challenge was detected. Press Start to resume.';
}
