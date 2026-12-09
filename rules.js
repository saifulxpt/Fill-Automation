// Edit these rules instead of adding fields to the popup.
const WORKFLOW_RULES = Object.freeze({
  useTempMail: true, autoVerify: true, clickRobot: true, randomizeIdentity: true,
  // Zero-tab Mail API ('mail.tm' or '1sec.email'). With 'mail.tm', no extra browser tab is opened.
  // If mail.tm ever fails or times out, it automatically falls back to 1sec.email tab mode.
  mailProvider: 'mail.tm',
  // Optional self-hosted Proxmox Mail API (currently tested & live at https://mail-api.saifulinfo.com):
  mailApiUrl: '',
  mailApiKey: '',
  defaults: {
  "password": "Saiful@sir420"
}
});

function createWorkflowValues(saved = {}) {
  const fields = ['email','username','firstName','lastName','phone','password','birthDate','country','address','city','zip'];
  const values = Object.fromEntries(fields.map(key => [key, saved[key] || WORKFLOW_RULES.defaults[key] || '']));
  if (WORKFLOW_RULES.randomizeIdentity) {
    const first = ['Alex','Jordan','Taylor','Morgan','Casey','Riley','Sam','Jamie','Avery','Quinn'];
    const last = ['Smith','Johnson','Brown','Lee','Garcia','Miller','Davis','Wilson','Clark','Hall'];
    values.firstName = first[Math.floor(Math.random()*first.length)];
    values.lastName = last[Math.floor(Math.random()*last.length)];
    values.username = 'user' + Math.floor(100000 + Math.random()*900000);
    values.birthDate = (1990+Math.floor(Math.random()*11)) + '-' + String(1+Math.floor(Math.random()*12)).padStart(2,'0') + '-' + String(1+Math.floor(Math.random()*28)).padStart(2,'0');
  }
  return values;
}
