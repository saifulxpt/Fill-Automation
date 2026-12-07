// Locate one visible CAPTCHA frame. Button input is measured within this frame.
function locateBusterFrame(kind = 'bframe', scroll = false) {
  if (!['anchor', 'bframe'].includes(kind)) return null;
  const frames = Array.from(document.querySelectorAll('iframe')).filter(frame => {
    try {
      const url = new URL(frame.src);
      return url.protocol === 'https:' && ['www.google.com','www.recaptcha.net'].includes(url.hostname) &&
        new RegExp('^/recaptcha/(?:api2|enterprise)/' + kind + '$').test(url.pathname) &&
        frame.getClientRects().length && getComputedStyle(frame).visibility !== 'hidden';
    } catch (_) { return false; }
  });
  if (frames.length !== 1) return null;
  const frame = frames[0];
  if (scroll) frame.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const rect = frame.getBoundingClientRect();
  if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return null;
  for (let el = frame; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return null;
    if (style.transform && style.transform !== 'none') {
      const matrix = new DOMMatrixReadOnly(style.transform);
      if (!matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0) return null;
    }
  }
  if (!frame.offsetWidth || !frame.offsetHeight) return null;
  const sx = rect.width/frame.offsetWidth, sy = rect.height/frame.offsetHeight;
  return { url: frame.src, x: rect.left+frame.clientLeft*sx, y: rect.top+frame.clientTop*sy, sx, sy };
}

function locateBusterButton() {
  if (!/^https:\/\/(?:www\.google\.com|www\.recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/bframe(?:\?|$)/.test(location.href)) return null;
  if (window.__quickFormBusterClicked) return { done: true };
  const holder = document.querySelector('.help-button-holder');
  const root = holder && chrome.dom?.openOrClosedShadowRoot(holder);
  const button = root?.querySelector('#solver-button');
  if (!button || button.disabled || button.classList.contains('working') || !button.getClientRects().length) return null;
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
  const hit = root.elementFromPoint(x, y);
  if (hit !== button && !button.contains(hit)) return null;
  return { x, y };
}

const busterClicksInProgress = new Set();
async function tryBusterClick(tabId) { return tryWidgetMouseClick(tabId, 'buster'); }

async function tryWidgetMouseClick(tabId, kind = 'buster') {
  const robot = kind === 'robot';
  const label = robot ? 'Robot checkbox' : 'Buster';
  if (!Number.isInteger(tabId)) return 'No valid form tab.';
  if (!await chrome.permissions.contains({ permissions: ['debugger'] })) return 'Mouse-click permission is needed. Open the popup and press Start.';
  if (busterClicksInProgress.has(tabId)) return 'A Buster click is already running.';
  busterClicksInProgress.add(tabId);
  let attached = false;
  let pressed = false;
  let point;
  const target = { tabId };
  const inspect = async () => {
    const [page] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target, func: locateBusterFrame, args: [robot ? 'anchor' : 'bframe', robot] });
    if (!page?.result) return null;
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const matches = (frames || []).filter((frame) => frame.url === page.result.url);
    if (matches.length !== 1) return null;
    const frameId = matches[0].frameId;
    const [button] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId, frameIds: [frameId] }, func: robot ? locateRobotButton : locateBusterButton });
    if (button?.result?.done) return { done: true, checked: !!button.result.checked };
    if (!button?.result) return null;
    return { x: page.result.x + button.result.x * page.result.sx, y: page.result.y + button.result.y * page.result.sy, frameId, url: page.result.url };
  };
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== tabId) return 'Open the form tab before clicking Buster.';
    point = await inspect();
    if (point?.done) return point.checked ? 'CAPTCHA checkbox is already checked.' : `${label} was already clicked. Check its result manually.`;
    if (!point) return `No visible, ready ${label} button found. Check the CAPTCHA manually.`;
    await chrome.debugger.attach(target, '1.3');
    attached = true;
    // Debugger UI can resize the page: measure again after attaching.
    const fresh = await inspect();
    if (!fresh || fresh.done || fresh.url !== point.url || fresh.frameId !== point.frameId) throw new Error('CAPTCHA changed; click stopped.');
    point = fresh;
    const [hit] = await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target, args: [point.x, point.y, point.url], func: (x, y, url) => {
      const frame = document.elementFromPoint(x, y);
      return frame?.tagName === 'IFRAME' && frame.src === url;
    } });
    if (!hit?.result) throw new Error('Buster is obscured or off screen; click stopped.');
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (current?.id !== tabId) throw new Error('Active tab changed; click stopped.');
    // Claim the attempt before mouse input; no repeated solver clicks for this frame.
    await (typeof executeLoggedScript === 'function' ? executeLoggedScript : chrome.scripting.executeScript)({ target: { tabId, frameIds: [point.frameId] }, args: [robot], func: (robot) => { if (robot) window.__quickFormRobotClicked = true; else window.__quickFormBusterClicked = true; } });
    const params = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mouseMoved', button: 'none' });
    pressed = true;
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mousePressed', buttons: 1 });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { ...params, type: 'mouseReleased', buttons: 0 });
    pressed = false;
    return robot ? 'Sent one browser mouse click to the robot checkbox.' : 'Sent one browser mouse click to Buster. Check its result; CAPTCHA completion is not confirmed.';
  } catch (error) { return `${label} click stopped: ${error.message}`; }
  finally {
    if (attached) {
      if (pressed) await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }).catch(() => {});
      await chrome.debugger.detach(target).catch(() => {});
    }
    busterClicksInProgress.delete(tabId);
  }
}
