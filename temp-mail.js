// Runs only on https://1sec.email/ to generate and read its displayed address.
async function generateTempMail() {
  const visible = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const read = () => {
    const addresses = Array.from(document.querySelectorAll('span.font-mono.select-all.truncate'))
      .filter(visible).map((el) => el.textContent.trim())
      .filter((text) => /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(text));
    const unique = [...new Set(addresses)];
    return unique.length === 1 ? unique[0] : null;
  };
  const waitFor = async (getValue) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const value = getValue();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('1sec.email has not displayed a ready address. Wait for the address and inbox to load in its tab, then press Start.');
  };
  const previous = await waitFor(read);
  const button = await waitFor(() => Array.from(document.querySelectorAll('button'))
    .find((el) => visible(el) && !el.disabled &&
      /^(?:\+\s*)?new address$/i.test((el.getAttribute('aria-label') || el.textContent).trim())));
  button.click();
  return waitFor(() => { const next = read(); return next && next !== previous ? next : null; });
}

// Read only the matching mailbox's rendered inbox. Do not make private API requests.
async function readMailboxPage(email) {
  if (location.origin !== 'https://1sec.email') return { error: 'Mailbox tab navigated away from 1sec.email.' };
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const addresses = Array.from(document.querySelectorAll('span.font-mono.select-all.truncate')).filter(visible).map(el => el.textContent.trim()).filter(Boolean);
  if (!addresses.length) return { pending: true, emails: [] };
  if (!addresses.includes(email)) return { mismatch: true };
  const inbox = document.querySelector('[role="listbox"][aria-label="Email inbox"]');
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
