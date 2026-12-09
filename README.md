# Quick Form Filler

Load this folder as an unpacked Chrome/Chromium extension. After an update, reload the extension and refresh the form page.

## One-button workflow

Open the extension from the registration form tab and press **Start**. There are no popup inputs or separate Save, Fill, Verify, robot, or Buster controls. The debugger permission is declared as a required manifest permission because Chrome does not support it as optional. Reload and re-enable the updated extension if the browser asks you to accept the changed permissions. Chrome may briefly display a debugger banner while a mouse click is sent.

Start follows the rules in **rules.js**:

1. Generate random names, ID, and birth date; reuse any other previously saved values and code defaults.
2. Reuse/open a background tab at https://1sec.email/, click New Address, and read the new address. Leave this inbox tab open.
3. Fill the form, check ID duplicates (maximum five checks), then check email duplicates (maximum five checks, generating another real mailbox as needed).
4. Read the matching tab's rendered inbox for up to two minutes, extract one labelled numeric verification code from its message subject/preview, fill it, click Verify, and require an explicit verification success response. No extra inbox API requests are made.
5. Scroll the robot checkbox into view and send a measured browser mouse click. Wait up to ten seconds for a checked checkbox or a visible challenge with a ready Buster button.
6. If a challenge opens and Buster is installed, send one measured browser mouse click to its button. No image tiles or audio are processed by this extension. The installed Buster extension handles its own action after the click. A click does not confirm that the CAPTCHA was solved.

Keep the registration tab active while browser mouse input runs. The extension does not click the final registration button.

## Resume

The same Start button resumes a pending email-code step or continues an already verified form's CAPTCHA step without replacing its mailbox. An already open challenge goes directly to Buster. While a run is active, a keepalive heartbeat keeps the MV3 service worker from idling out; if Chrome still evicts it under low memory or slow network conditions, a persistent watchdog alarm, tab activation/load hooks, and popup status checks automatically recover and resume the remaining steps. Reopening the popup shows current progress.

An open challenge, a ready Buster button, and a form already waiting for email verification are detected from the page. If an unfamiliar site uses different markup or wording, the flow stops with a status instead of guessing. Resume email verification requires an open 1sec.email tab showing the matching address.

## Rules and permissions

Edit **rules.js** for workflow defaults; popup settings were removed because the workflow is driven by code. Previously saved profile values remain available, but old temp-mail and auto-verification toggles no longer disable those steps. Random identity and all automatic steps default to enabled.

Start checks that the required debugger permission is present; it does not request an optional runtime permission. Browser input attaches only to the active form tab, remeasures after attaching, validates the visible frame, sends one mouse press/release, and detaches. The extension stops for missing/obscured controls, changed frames, unsupported transforms, a debugger conflict, multiple codes, network errors, or unknown responses. It does not use fixed screenshot coordinates. OTPs and passwords are not copied into progress storage.

Use 1sec.email in English so New Address is identifiable. This integration uses the site's current address display and Email inbox list markup. Blank addresses and loading inboxes are treated as pending. Only message rows in the matching inbox are read; blog text and empty-state placeholders are excluded. The registration site's URL/markup was not provided. Automated tests mock browser APIs; the complete flow has not been validated against the user's live SunBrowser/Buster setup. Browser policy prevented opening the local popup preview in this session.

## Checks

Run JavaScript syntax checks on the source files, then:

~~~sh
node --test tests/*.test.cjs
~~~

## Step validation in 1.6.4

Progress reports Step 1/5 (mailbox), 2/5 (field filling and duplicate checks), 3/5 (waiting for mail), 4/5 (typing and verifying code), and 5/5 (CAPTCHA). ID and email use separate field roles, with explicit labels taking priority over broad hints. Code fields are excluded from ordinary filling. A previously misplaced email in an identified ID field is repaired and checked before a pending email verification is resumed.

Code entry uses focused browser Input.insertText. The value is read back before Verify is clicked. A missing or cleared value stops the step, and an unknown verification response is an error rather than a claim that the code was filled. CAPTCHA only runs after explicit email verification success. Automated checks cover field confusion, cleared codes, browser typing, and step order; live site validation is still outstanding.

## Local debug report (1.6.5)

Run Start again after reloading the extension to capture a new report. Open the collapsed Debug report section and click Copy debug report. Paste the copied JSON into the support chat; nothing is transmitted automatically. If clipboard access fails, the report is displayed and selected for manual copying.

The report persists locally across popup closure/extension reload and keeps the latest 300 events for the last run on that form tab. It records version, timestamps, progress steps, script names/world/frame, returned-result metadata, field matches, serialized page exceptions with stacks, and field/button/frame metadata when a script fails or returns nothing. Mailbox operations are included in the form report. It excludes script arguments, actual input values, mail contents, password values, and numeric OTPs. Origin/path are recorded without query strings.

The screenshot message "The form page did not return a result" alone does not identify the cause. Page exceptions are now explicitly returned to the extension and included in the report rather than being reduced to that message. Generate a fresh failing run before sharing the report.

## Response-driven duplicate checks (1.6.6)

Independent profile fields are filled first. ID and email are identified but deferred: fill ID, wait for its value to remain stable and its check button to be ready, then click once and wait for a terminal response. Only an available ID allows email to be filled and checked. A duplicate ID receives a replacement and repeats the same sequence. The checked values are validated again before leaving this step.

Each duplicate response has a 25-second deadline; button readiness has a ten-second deadline. DOM response text must be new/changed since the click and stable for 300 ms. Old status text and merely enabling/disabling a button are not success. If the field changes or is removed while waiting, its result is discarded. Explicit alerts are processed as responses, not as elapsed-time assumptions. Timeout/network/unknown results stop further dependent steps. Debug reports include each duplicate check's field, attempt, status, and duration without the field value.

## LOTTE field mapping correction (1.6.7)

The supplied 1.6.6 debug report stopped at Step 2 with Multiple fields matched email. Its ID input has name emailId and React-generated id :r2:accountId; the actual email input is :r2:email. Field-role matching now examines both name and the semantic suffix of id separately, prioritizing accountId as username. The same correction is applied to ordinary filling, verification-code selection, and Start/resume inspection. The reported certiNum code-field name is also recognized. Regression fixtures use these exact field attributes, rather than generic username-only inputs.

## Pending code field and dependent date controls (1.6.8)

The 1.6.7 report confirms that certiNum existed but was disabled immediately after the email check. Inspection now identifies the field even while disabled and reports codeFieldReady. Actual entry waits up to twenty seconds for the field to become editable, rechecks the email, and reacquires the field after rerenders. It never removes the site's disabled attribute. Timeout is reported as not-ready rather than missing-field. CAPTCHA remains gated on verified email.

Native birth-date selects are processed sequentially with a render interval and reacquired by id. This handles a month change replacing the day control. LOTTE birthYear/birthMonth/birthDay values are checked before duplicate checks so an unfilled day cannot silently pass. Regression tests reproduce both the disabled certiNum state and a rerendered birthDay select.

## Independent profile validation (1.6.9)

The supplied 1.6.8 report stopped on the birthMonth validator before deferred ID/email filling. That ordering was a regression. Birth-date repair/readback now occurs after the ID/email checks, uses displayed numeric option labels when the component encodes different values, reacquires dependent controls, and retries a bounded number of times. An unresolved date is reported explicitly in profileWarnings rather than preventing independent email verification. This does not mean the profile is complete, and final registration is still not submitted. Debug reports capture available birth-date options on a profile warning. A regression test verifies that an unavailable birth month cannot prevent ID/email filling and duplicate checks.
