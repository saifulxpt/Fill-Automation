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

async function tryRobotCheckbox(tabId) {
  const [open] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
  let message = '';
  if (!open?.result) {
    message = await tryWidgetMouseClick(tabId, 'robot');
    if (!/Sent one browser mouse click|already checked|already clicked/.test(message)) return message;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const [challenge] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId }, func: locateBusterFrame });
    if (challenge?.result) {
      const note = await tryBusterClick(tabId);
      if (!note.startsWith('No visible, ready') || attempt === 19) return [message, note].filter(Boolean).join(' ');
    }
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const anchors = (frames || []).filter((frame) => /^https:\/\/(?:www\.google\.com|www\.recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/anchor(?:\?|$)/.test(frame.url));
    if (anchors.length === 1) {
      const [status] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId, frameIds: [anchors[0].frameId] }, func: () => document.querySelector('#recaptcha-anchor')?.getAttribute('aria-checked') === 'true' });
      if (status?.result) return 'CAPTCHA checkbox is checked.';
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return message + ' No completed checkbox or ready challenge was detected. Press Start to resume.';
}
