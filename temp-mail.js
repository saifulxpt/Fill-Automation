// Runs only on https://1sec.email/ to generate and read its displayed address.
async function generateTempMail(allowDirectEmpty = false) {
  const visible = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const read = () => {
    const addresses = Array.from(document.querySelectorAll('span.font-mono.select-all.truncate'))
      .filter(visible).map((el) => el.textContent.trim())
      .filter((text) => /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(text));
    const unique = [...new Set(addresses)];
    return unique.length === 1 ? unique[0] : null;
  };
  const waitFor = async (getValue, label, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = getValue();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`1sec.email timed out while ${label}. Wait for the address and inbox to load in its tab, then press Start.`);
  };
  const previous = await waitFor(read, 'waiting for initial address');
  const newAddressRe = /^(?:\+\s*)?(?:new address|nueva direcci[oó]n|novo endere[cç]o|nouvelle adresse|neue adresse|nuovo indirizzo|새\s*주소|新しいアドレス|新地址|новый адрес)$/i;
  const findNewAddressButton = () => Array.from(document.querySelectorAll('button'))
    .find((el) => visible(el) && !el.disabled &&
      newAddressRe.test((el.getAttribute('aria-label') || el.title || el.textContent).replace(/\s+/g, ' ').trim()));
  const hasEmptyInbox = () => {
    const inbox = document.querySelector?.('[role="listbox"][aria-label="Email inbox"]') || document.querySelector?.('[role="listbox"]');
    if (!inbox) return true;
    const rows = Array.from(inbox.querySelectorAll('[role="option"]')).filter((el) => visible(el) && el.getAttribute('aria-disabled') !== 'true');
    return rows.length === 0;
  };
  // On a brand-new 1sec.email tab with an empty inbox, use the freshly generated address immediately.
  if (allowDirectEmpty && hasEmptyInbox()) return previous;
  const button = await waitFor(findNewAddressButton, 'waiting for New Address button', 8000).catch(() => null);
  if (!button) {
    if (hasEmptyInbox()) return previous;
    throw new Error('1sec.email timed out while waiting for New Address button.');
  }
  button.click();
  // If the first click was ignored during background hydration, re-click after 2.5s.
  const firstWindow = Date.now() + 2500;
  let retriedClick = false;
  try {
    return await waitFor(() => {
      const next = read();
      if (next && next !== previous) return next;
      if (!retriedClick && Date.now() >= firstWindow) {
        retriedClick = true;
        const retryBtn = findNewAddressButton();
        if (retryBtn) retryBtn.click();
      }
      return null;
    }, 'waiting for New Address to change', 5000);
  } catch (err) {
    // If New Address is rate-limited on this proxy IP but the current mailbox is fresh & empty, use it.
    if (previous && hasEmptyInbox()) return previous;
    throw err;
  }
}

// Read only the matching mailbox's rendered inbox. Do not make private API requests.
async function readMailboxPage(email) {
  if (location.origin !== 'https://1sec.email') return { error: 'Mailbox tab navigated away from 1sec.email.' };
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const addresses = Array.from(document.querySelectorAll('span.font-mono.select-all.truncate')).filter(visible).map(el => el.textContent.trim()).filter(Boolean);
  if (!addresses.length) return { pending: true, emails: [] };
  if (!addresses.includes(email)) return { mismatch: true };
  const inbox = document.querySelector('[role="listbox"][aria-label="Email inbox"]') || document.querySelector('[role="listbox"]');
  if (!inbox || !visible(inbox)) return { pending: true, emails: [] };
  const rows = Array.from(inbox.querySelectorAll('[role="option"]')).filter(el => visible(el) && el.getAttribute('aria-disabled') !== 'true');
  const emails = rows.map(row => {
    // Subject + preview are full DOM strings even when CSS visually truncates them.
    // Exclude sender/date/delete controls so IDs remain stable as relative times update.
    const subject = row.querySelector('span.font-semibold')?.textContent.trim() || '';
    const previews = Array.from(row.querySelectorAll('span.leading-relaxed, span.opacity-70')).map(el => el.textContent.trim()).filter(Boolean);
    const text = previews.length ? [...new Set(previews)].join(' ') : row.textContent.trim();
    const identity = subject + '\n' + text;
    return { id: 'dom:' + identity, subject, text };
  }).filter(mail => mail.subject || mail.text);
  return { emails, pending: /loading inbox/i.test(inbox.textContent || '') };
}
