async function fillForm(vals, timing = {}) {
  const responseTimeoutMs = timing.responseTimeoutMs || 45000;
  const settleMs = timing.settleMs || 400;
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const dismissPromoModal = async () => {
    if (typeof document === 'undefined') return;
    const modals = Array.from(document.querySelectorAll?.('[role="dialog"], [aria-modal="true"], div') || [])
      .filter((el) => el.offsetParent !== null && (
        (/membership\s*benefits/i.test(el.textContent || '') && /continue\s*to\s*sign\s*up|do\s*not\s*show\s*again/i.test(el.textContent || '')) ||
        (/consent\s*to\s*use\s*cookies|provide\s*the\s*best\s*experience/i.test(el.textContent || '') && /full\s*agreement|cookie\s*settings/i.test(el.textContent || ''))
      ));
    const modal = modals.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
    if (!modal) return;
    const isBenefitsModal = /membership\s*benefits/i.test(modal.textContent || '');
    const btns = Array.from(modal.querySelectorAll?.('button, [role="button"], a') || []).filter((el) => el.offsetParent !== null);
    const continueEl = btns.find((el) => /^continue\s*to\s*sign\s*up$/i.test((el.textContent || '').trim()))
      || Array.from(modal.querySelectorAll?.('button, [role="button"], a, div, span, p') || []).filter((el) => el.offsetParent !== null).find((el) => /^continue\s*to\s*sign\s*up$/i.test((el.textContent || '').trim()));
    // Never click the close cross (×) on Membership Benefits — LOTTE redirects back to the homepage on ×.
    const actionBtn = btns.find((el) => /^full\s*agreement$/i.test((el.textContent || '').trim()))
      || continueEl
      || (isBenefitsModal ? null : (
        btns.find((el) => /close|닫기/i.test((el.getAttribute?.('aria-label') || '') + ' ' + (el.className || '') + ' ' + (el.textContent || '')))
        || btns.find((el) => /^[×✕x]?$/i.test((el.textContent || '').trim()) && !/continue|do\s*not\s*show/i.test(el.getAttribute?.('aria-label') || ''))
      ));
    if (actionBtn) { actionBtn.click(); await pause(250); }
  };
  if (typeof document !== 'undefined') {
    await dismissPromoModal();
    const cookieBtn = Array.from(document.querySelectorAll?.('button, a, [role="button"]') || [])
      .find((el) => /^full\s*agreement$/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
    if (cookieBtn) { cookieBtn.click(); await pause(300); }
    const rewardsBtn = Array.from(document.querySelectorAll?.('button, a, [role="button"]') || [])
      .find((el) => /sign\s*up\s*for\s*lotte\s*hotel\s*rewards/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
    if (rewardsBtn) { rewardsBtn.click(); await pause(1200); }
    for (let w = 0; w < 10; w++) {
      const consentBtn = Array.from(document.querySelectorAll?.('button, a, [role="button"]') || [])
        .find((el) => /^i\s*consent$/i.test((el.textContent || '').trim()) && el.offsetParent !== null);
      if (consentBtn) {
        const agreeLabel = Array.from(document.querySelectorAll?.('label, span, p, div') || [])
          .filter((el) => /full\s*agreement\s*\(including\s*optional\s*items\)/i.test((el.textContent || '').trim()) && el.offsetParent !== null)
          .pop();
        const visibleBoxes = Array.from(document.querySelectorAll?.('input[type="checkbox"]') || []).filter((el) => el.offsetParent !== null);
        const agreeBox = agreeLabel?.closest?.('label')?.querySelector?.('input[type="checkbox"]') || agreeLabel?.parentElement?.querySelector?.('input[type="checkbox"]') || visibleBoxes[0];
        if (agreeBox && !agreeBox.checked) { agreeBox.click(); await pause(300); }
        if ((!agreeBox || !agreeBox.checked) && agreeLabel) { agreeLabel.click(); await pause(300); }
        consentBtn.click();
        await pause(1200);
        break;
      }
      if (!rewardsBtn) break;
      await pause(400);
    }
    await dismissPromoModal();
  }
  const checkHistory = [];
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

      if (window.__quickFormFillerRunning) return { message: "A fill/check is already running on this page." };
      window.__quickFormFillerRunning = true;
      try {
        const getHint = (el) => {
          const label = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
          return [
            el.name,
            el.id,
            el.placeholder,
            el.autocomplete,
            el.getAttribute("aria-label"),
            label?.textContent,
            el.closest("label")?.textContent
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
        };

        const matchers = [
          { key: "email", test: (el, h) => el.type === "email" || h.includes("email") || h.includes("e-mail") },
          { key: "password", test: (el, h) => el.type === "password" || h.includes("password") },
          { key: "phone", test: (el, h) => el.type === "tel" || /phone|mobile|tel/.test(h) },
          { key: "firstName", test: (_el, h) => /first|fname|given/.test(h) },
          { key: "lastName", test: (_el, h) => /last|lname|family|sur/.test(h) },
          { key: "username", test: (_el, h) => /user|login|account.?id|or id|\b(?:member.?id|id)\b/.test(h) },
          { key: "birthDate", test: (el, h) => el.type === "date" || /birth|dob/.test(h) },
          { key: "country", test: (_el, h) => /country|nation/.test(h) },
          { key: "address", test: (_el, h) => /address|street/.test(h) },
          { key: "city", test: (_el, h) => /city|town/.test(h) },
          { key: "zip", test: (_el, h) => /zip|postal|post.?code/.test(h) }
        ];

        let filled = 0;
        const matchedFields = {};

        const setNativeValue = (el, value) => {
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, value);
          else el.value = value;
        };

        const triggerEvents = (el) => {
          el.dispatchEvent(new Event("focus", { bubbles: true }));
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.dispatchEvent(new Event("blur", { bubbles: true }));
        };

        document.querySelectorAll("input, textarea").forEach((el) => {
          if (el.disabled || el.readOnly || ["hidden", "submit", "button", "checkbox", "radio", "file"].includes(el.type)) {
            return;
          }
          const role = fieldRole(el);
          if (role === "code") return;
          const hint = getHint(el);
          for (const m of matchers) {
            if (vals[m.key] && (role ? m.key === role : m.test(el, hint))) {
              if (m.key === 'username' || m.key === 'email') {
                if (matchedFields[m.key]) throw new Error('Multiple fields matched ' + m.key + '; stopped to avoid filling the wrong field.');
                matchedFields[m.key] = el;
              } else {
                setNativeValue(el, vals[m.key]);
                triggerEvents(el);
                filled++;
              }
              break;
            }
          }
        });

        for (const originalSelect of document.querySelectorAll("select")) {
          const sel = originalSelect.id ? document.getElementById(originalSelect.id) || originalSelect : originalSelect;
          if (sel.disabled) continue;
          const hint = getHint(sel);
          const firstOpt = sel.options[0]?.textContent?.trim().toLowerCase() || "";
          const [yyyy, mm, dd] = (vals.birthDate || "").split("-");

          const selectMatch = (target) => {
            if (!target) return false;
            const t = target.toLowerCase();
            const tNoZero = String(Number(target));
            const opt = Array.from(sel.options).find((o) => {
              const ov = o.value.trim().toLowerCase();
              const ot = o.textContent.trim().toLowerCase();
              return ov === t || ot === t || ov === tNoZero || ot === tNoZero;
            });
            if (opt) {
              const setter = typeof HTMLSelectElement !== "undefined" ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set : null;
              if (setter) setter.call(sel, opt.value);
              else sel.value = opt.value;
              triggerEvents(sel);
              filled++;
              return true;
            }
            return false;
          };

          if (yyyy && (/year|yyyy/.test(hint) || firstOpt === "yyyy")) {
            if (selectMatch(yyyy)) { await pause(250); continue; }
          }
          if (mm && (/month|mm/.test(hint) || firstOpt === "mm")) {
            if (selectMatch(mm)) { await pause(250); continue; }
          }
          if (dd && (/day|dd/.test(hint) || firstOpt === "dd")) {
            if (selectMatch(dd)) { await pause(250); continue; }
          }

          for (const m of matchers) {
            if (vals[m.key] && m.test(sel, hint)) {
              if (selectMatch(vals[m.key].trim())) break;
            }
          }
        }

        // Generic support for custom/ARIA dropdowns (e.g. YYYY / MM / DD)
        const [yyyy, mm, dd] = (vals.birthDate || "").split("-");
        const isShown = (el) => !!el && (el.offsetParent !== null || (typeof el.getClientRects === "function" && el.getClientRects().length > 0 && typeof getComputedStyle === "function" && getComputedStyle(el).visibility !== "hidden"));
        const findFieldContainer = (control) => {
          for (let p = control?.parentElement, depth = 0; p && p !== document.body && depth < 4; p = p.parentElement, depth++) {
            const birthSelects = Array.from(p.querySelectorAll?.('select[id^="birth"]') || []);
            if (birthSelects.length > 1) break;
            if (p.querySelector?.('button, [role="combobox"], [aria-haspopup]')) return p;
          }
          return null;
        };
        const findDropdownOption = (value, { container, trigger, beforeSet, digitsPattern }) => {
          const t = String(value).toLowerCase();
          const tNoZero = String(Number(value));
          const isMatch = (el) => {
            if (!el || el === trigger || !isShown(el)) return false;
            if (trigger && typeof el.contains === "function" && el.contains(trigger)) return false;
            const txt = (el.textContent || "").trim().toLowerCase();
            if (digitsPattern && !digitsPattern.test(txt)) return false;
            return txt === t || txt === tNoZero;
          };
          const optionSelectors = '[role="option"], [role="listbox"] li, [role="listbox"] button, ul li button, ul li';
          const scoped = container ? Array.from(container.querySelectorAll?.(optionSelectors) || []).filter(isMatch) : [];
          if (scoped.length) return scoped.find((el) => !beforeSet?.has(el)) || scoped[0];
          const globalOpts = Array.from(document.querySelectorAll(optionSelectors)).filter(isMatch);
          const newlyVisible = globalOpts.filter((el) => !beforeSet?.has(el));
          if (newlyVisible.length) return newlyVisible[0];
          if (globalOpts.length) return globalOpts[0];
          const fallback = Array.from(document.querySelectorAll('li, [role="option"], button, div, span')).filter((el) =>
            isMatch(el) && !beforeSet?.has(el) && (el.children.length === 0 || el.getAttribute?.("role") === "option")
          );
          return fallback[0] || null;
        };
        const customTargets = [
          { label: "yyyy", value: yyyy, id: "birthYear", digitsPattern: /^\d{4}$/ },
          { label: "mm", value: mm, id: "birthMonth", digitsPattern: /^\d{1,2}$/ },
          { label: "dd", value: dd, id: "birthDay", digitsPattern: /^\d{1,2}$/ }
        ];

        for (const item of customTargets) {
          if (!item.value) continue;
          const control = document.getElementById?.(item.id);
          const container = findFieldContainer(control);
          const trigger = (container && Array.from(container.querySelectorAll('button, [role="combobox"], [aria-haspopup="listbox"]')).find((el) => isShown(el) && el.textContent.trim().toLowerCase() === item.label))
            || Array.from(document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], button')).find((el) => isShown(el) && el.textContent.trim().toLowerCase() === item.label);
          if (!trigger) continue;

          const beforeSet = new Set(Array.from(document.querySelectorAll('[role="option"], [role="listbox"] li, [role="listbox"] button, ul li button, ul li, button, div, span')).filter(isShown));
          trigger.click();
          await pause(200);

          const opt = findDropdownOption(item.value, { container, trigger, beforeSet, digitsPattern: item.digitsPattern });
          if (opt) {
            opt.click();
            filled++;
            await pause(250);
          } else {
            trigger.click();
            await pause(100);
          }
        }

        const visible = (el) => !!el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
        const classify = (message) => {
          const text = message.toLowerCase().replace(/\s+/g, " ").trim();
          if (/not (?:a )?duplicate|no duplicates? (?:found|exists?)/.test(text)) return "available";
          if (/not available|unavailable|already (?:in use|used|exists|registered|taken)|duplicate (?:id|email|e-mail|user)|(?:id|email|e-mail|user\w*) (?:is )?(?:a duplicate|duplicated|taken)|중복된|이미.*(?:사용|등록)/.test(text)) return "duplicate";
          if (/not (?:a )?duplicate|no duplicates? (?:found|exists?)|available|can (?:be )?use[d]?|사용 가능/.test(text)) return "available";
          if (/invalid|incorrect|error|failed|try again|network|올바르지|오류/.test(text)) return "error";
          return "unknown";
        };
        const findButton = (input) => {
          const allButtons = Array.from(document.querySelectorAll('button, input[type="button"], input[type="submit"], [role="button"], a'))
            .filter((el) => visible(el));
          const matchInScope = (pattern) => {
            const buttons = allButtons.filter((el) => pattern.test(el.textContent || el.value || ""));
            // Bind only inside a container with exactly one ID/email field.
            for (let parent = input.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
              const fieldsHere = Object.values(matchedFields).filter((el) => parent.contains(el));
              const candidates = buttons.filter((el) => parent.contains(el));
              if (fieldsHere.length === 1 && candidates.length === 1) return candidates[0];
              if (fieldsHere.length > 1) break;
            }
            // Common forms put both columns directly in one container.
            const rect = input.getBoundingClientRect();
            const sameRow = buttons.filter((button) => {
              const b = button.getBoundingClientRect();
              return b.left >= rect.right - 5 && Math.abs((b.top + b.bottom - rect.top - rect.bottom) / 2) < Math.min(rect.height, b.height) / 2;
            });
            return sameRow.length === 1 ? sameRow[0] : null;
          };
          return matchInScope(/check\s*(?:for\s*)?duplicates?|중복\s*확인/i)
            || (timing.allowResend ? matchInScope(/resend|send\s*(?:verification|code)|재전송/i) : null);
        };
        const checkOnce = async (input, button) => {
          const checkedValue = input.value;
          const baseline = new WeakMap();
          for (const el of document.querySelectorAll('*')) baseline.set(el, (el.textContent || '').trim());
          return new Promise((resolve) => {
            let finished = false;
            const originalAlert = window.alert;
            let timer;
            let confirmTimer;
            let changedValueTimer;
            const finish = (result) => {
              if (finished) return;
              finished = true;
              observer.disconnect();
              clearTimeout(timer);
              clearTimeout(confirmTimer);
              clearTimeout(changedValueTimer);
              if (window.alert === captureAlert) window.alert = originalAlert;
              resolve(result);
            };
            const captureAlert = function (message) {
              if (input.value !== checkedValue || input.isConnected === false) { finish('field changed'); return; }
              const result = classify(String(message));
              if (result !== "unknown") finish(result);
              else { finish("unknown"); originalAlert.call(window, message); }
            };
            const related = (el) => {
              const refs = `${input.getAttribute("aria-describedby") || ""} ${input.getAttribute("aria-errormessage") || ""}`.split(/\s+/);
              if (el.id && refs.includes(el.id)) return true;
              if (el.matches('[role="alert"], [role="status"], [aria-live], [role="dialog"]')) return true;
              for (let parent = input.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
                const peers = Object.values(matchedFields).filter(field => parent.contains(field));
                if (peers.length > 1) break;
                if (parent.contains(el) && !el.contains(input)) return true;
              }
              return false;
            };
            const observer = new MutationObserver((records) => {
              const candidates = new Set();
              for (const record of records) {
                const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                if (target) candidates.add(target);
                for (const node of record.addedNodes) {
                  const el = node.nodeType === 1 ? node : node.parentElement;
                  if (el) candidates.add(el);
                }
              }
              for (const el of candidates) {
                if (!visible(el)) continue;
                const response = el.closest('[role="alert"], [role="status"], [aria-live], [role="dialog"]') || el;
                if (!related(response)) continue;
                const message = (response.textContent || '').trim();
                if (baseline.get(response) === message) continue;
                const result = classify(message);
                if (result !== 'unknown') {
                  clearTimeout(confirmTimer);
                  confirmTimer = setTimeout(() => {
                    if (input.value !== checkedValue || input.isConnected === false) finish('field changed');
                    else if ((response.textContent || '').trim() === message && visible(response)) finish(result);
                  }, 300);
                  break;
                }
              }
            });
            observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden"] });
            window.alert = captureAlert;
            timer = setTimeout(() => finish('timeout'), responseTimeoutMs);
            const watchValue = () => {
              if (finished) return;
              if (input.value !== checkedValue || input.isConnected === false) { finish('field changed'); return; }
              changedValueTimer = setTimeout(watchValue, 100);
            };
            watchValue();
            try { button.click(); } catch (_) { finish("error"); }
          });
        };
        if (vals.username && !matchedFields.username) throw new Error('Step 2/5: ID field was not identified; stopped before checking email.');
        if (vals.email && !matchedFields.email) throw new Error('Step 2/5: Email field was not identified.');
        if (matchedFields.username && matchedFields.username === matchedFields.email) throw new Error('Step 2/5: ID and email matched the same field.');
        const messages = [];
        const statuses = {};
        const approvedValues = {};
        for (const key of ["username", "email"]) {
          const input = matchedFields[key];
          if (!input) continue;
          let expected = vals[key];
          setNativeValue(input, expected);
          triggerEvents(input);
          filled++;
          const waitForStableValue = async () => {
            let stableSince = Date.now();
            const deadline = Date.now() + 20000;
            while (Date.now() < deadline) {
              if (input.isConnected === false || input.value !== expected) throw new Error('Step 2/5: ' + key + ' field changed while waiting.');
              const pending = input.getAttribute('aria-busy') === 'true';
              if (pending) stableSince = Date.now();
              if (!pending && Date.now() - stableSince >= settleMs) return;
              await pause(100);
            }
            throw new Error('Step 2/5: ' + key + ' did not become stable.');
          };
          const label = key === "username" ? "ID" : "Email";
          let result;
          let attempts = 0;
          for (; attempts < 5; attempts++) {
            await waitForStableValue();
            let button;
            const readyDeadline = Date.now() + 20000;
            while (Date.now() < readyDeadline) {
              button = findButton(input);
              if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getAttribute('aria-busy') !== 'true') break;
              await pause(100);
            }
            if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || button.getAttribute('aria-busy') === 'true') { result = 'button not ready'; break; }
            if (input.value !== expected) { result = 'field changed'; break; }
            const checkStarted = Date.now();
            result = await checkOnce(input, button);
            checkHistory.push({ field: key, attempt: attempts + 1, result, durationMs: Date.now() - checkStarted });
            if (result !== "duplicate" || key === "email" || attempts === 4) break;
            const suffix = String(Math.floor(100000 + Math.random() * 900000));
            const limit = input.maxLength > 0 ? input.maxLength : 30;
            if (limit < 7) { result = "ID length needs manual adjustment"; break; }
            const base = (vals.username || "user").replace(/\d+$/, "") || "user";
            expected = base.slice(0, limit - suffix.length) + suffix;
            setNativeValue(input, expected);
            triggerEvents(input);

          }
          statuses[key] = result;
          if (result === 'available') approvedValues[key] = input.value;
          if (result === "available") messages.push(`${label} available`);
          else if (key === "email" && result === "duplicate") messages.push("Email already used; enter another email");
          else if (result === "duplicate") messages.push("ID still duplicate after 5 checks");
          else messages.push(`${label}: ${result}; check manually`);
          if (result !== "available") break;
        }
        const profileWarnings = [];
        if (vals.birthDate) {
          for (const [id, expected, placeholder, digitsPattern] of [
            ['birthYear', yyyy, 'yyyy', /^\d{4}$/],
            ['birthMonth', mm, 'mm', /^\d{1,2}$/],
            ['birthDay', dd, 'dd', /^\d{1,2}$/]
          ]) {
            const matches = control => {
              if (!control) return true;
              const chosen = control.options?.[control.selectedIndex];
              // Custom controls can encode values independently of the displayed date.
              if (chosen && /^\d+$/.test(chosen.textContent.trim())) return Number(chosen.textContent.trim()) === Number(expected);
              return !!control.value && Number(control.value) === Number(expected);
            };
            for (let attempt = 0; attempt < 4; attempt++) {
              const control = document.getElementById?.(id);
              if (!control || matches(control)) break;
              const options = Array.from(control.options || []);
              const option = options.find(o => o.value && /^\d+$/.test(o.textContent.trim()) && Number(o.textContent.trim()) === Number(expected)) || options.find(o => o.value && Number(o.value) === Number(expected));
              if (!option || control.disabled) { await pause(300); continue; }
              const setter = typeof HTMLSelectElement !== 'undefined' ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set : null;
              if (setter) setter.call(control, option.value); else control.value = option.value;
              triggerEvents(control);
              await pause(350);
              const latest = document.getElementById?.(id);
              if (!matches(latest)) {
                const container = findFieldContainer(latest || control);
                const trigger = (container && Array.from(container.querySelectorAll('button, [role="combobox"], [aria-haspopup]')).find(isShown))
                  || Array.from(document.querySelectorAll('button, [role="combobox"], [aria-haspopup]')).find(el => isShown(el) && (el.textContent || '').trim().toLowerCase() === placeholder);
                if (trigger) {
                  const beforeSet = new Set(Array.from(document.querySelectorAll('[role="option"], [role="listbox"] li, [role="listbox"] button, ul li button, ul li, button, div, span')).filter(isShown));
                  trigger.click();
                  await pause(250);
                  const targetOpt = findDropdownOption(expected, { container, trigger, beforeSet, digitsPattern });
                  if (targetOpt) { targetOpt.click(); await pause(300); }
                  else { trigger.click(); await pause(150); }
                }
              }
            }
            if (!matches(document.getElementById?.(id))) profileWarnings.push(id + ' needs manual selection');
          }
        }
        if (profileWarnings.length) messages.push('Profile incomplete: ' + profileWarnings.join(', '));
        for (const [key, checkedValue] of Object.entries(approvedValues)) {
          if (matchedFields[key].value !== checkedValue || matchedFields[key].isConnected === false) throw new Error('Step 2/5: Previously checked ' + key + ' changed. Its availability must be checked again.');
        }
        return { message: `Filled ${filled} field(s). ${messages.join(". ")}`, username: matchedFields.username?.value, email: matchedFields.email?.value, profileWarnings, checkHistory, usernameStatus: statuses.username, emailStatus: statuses.email, fieldMatches: Object.fromEntries(Object.entries(matchedFields).map(([role, el]) => [role, {id:el.id,name:el.name,type:el.type}])) };
      } catch (error) { return { __qffError: { message: error.message, stack: error.stack } }; } finally { window.__quickFormFillerRunning = false; }
}
