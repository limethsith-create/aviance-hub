/* =====================================================================
   reach-channels.js — one Outreach place, three ways of reaching out.

   Email (sender.js), Instagram (instagram.js) and Facebook (facebook.js)
   each stay their own screen, with their own timers and their own tests.
   What this file adds is the row of buttons that sits on top of all three,
   so the sidebar needs one "Outreach" entry instead of three, and a fourth
   button, Alerts, for where the alerts go (alertmail.js).

   The sidebar's Outreach button opens the channel he used last on this
   device; a link in an alert (#instagram, #facebook) opens that channel.
   ===================================================================== */

const OC_KEY = 'aviance.outreach.channel';
/* view name, the word on the button, the screen's own function, its badge function, the badge's words */
const OC_CHANNELS = [
  ['sender', 'Email', 'viewSender', 'snNavCount', 'inbox needs you', 'inboxes need you'],
  ['instagram', 'Instagram', 'viewInstagram', 'igNavCount', 'message to send', 'messages to send'],
  ['facebook', 'Facebook', 'viewFacebook', 'fbNavCount', 'new lead', 'new leads'],
  ['outreachAlerts', 'Alerts', 'ocAlertsHtml', '', '', ''],
];

function ocEsc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function ocIs(v){ return OC_CHANNELS.some(c => c[0] === v); }

/* How many things wait in one channel. '' when nothing does, or it cannot say. */
function ocCount(v){
  const c = OC_CHANNELS.find(x => x[0] === v);
  if (!c || !c[3]) return '';
  try { const n = typeof globalThis[c[3]] === 'function' ? globalThis[c[3]]() : ''; return n ? n : ''; } catch (e) { return ''; }
}
/* The sidebar's one badge: everything waiting across the three. */
function ocNavCount(){
  let n = 0;
  for (const c of OC_CHANNELS) { const k = Number(ocCount(c[0])); if (Number.isFinite(k)) n += k; }
  return n || '';
}
/* Red when an inbox needs him (that stops sending); amber when it is only work waiting. */
function ocNavTone(){ return ocCount('sender') ? 'red' : 'amber'; }
function ocNavTitle(){
  const parts = [];
  for (const c of OC_CHANNELS) { const k = ocCount(c[0]); if (k) parts.push(k + ' ' + (String(k) === '1' ? c[4] : c[5])); }
  return parts.join(', ');
}

/* The channel he used last on this device. Email when it has never been said. */
function ocLast(){
  let v = '';
  try { v = String(localStorage.getItem(OC_KEY) || ''); } catch (e) { v = ''; }
  return ocIs(v) && v !== 'outreachAlerts' ? v : 'sender';
}
function ocRemember(v){ if (ocIs(v) && v !== 'outreachAlerts') { try { localStorage.setItem(OC_KEY, v); } catch (e) {} } }

/* The row of buttons. `on` is the view that is showing. */
function ocSwitchHtml(on){
  return `<div class="oc-switch" role="tablist" aria-label="Outreach channel">${OC_CHANNELS.map(([v, label]) => {
    const k = ocCount(v);
    return `<button type="button" class="oc-btn${on === v ? ' on' : ''}" role="tab" aria-selected="${on === v ? 'true' : 'false'}" onclick="render('${v}')">${ocEsc(label)}${
      k ? ` <span class="oc-count">${ocEsc(k)}</span>` : ''}</button>`;
  }).join('')}</div>`;
}

/* One channel's whole screen: the row, then the channel's own screen under it. */
function ocView(v){
  const c = OC_CHANNELS.find(x => x[0] === v);
  let body = '';
  try { body = c && typeof globalThis[c[2]] === 'function' ? globalThis[c[2]]() : ''; } catch (e) { body = ''; }
  if (!body) body = '<div class="card" role="status">This part of Outreach has not loaded. Reload the page.</div>';
  ocRemember(v);
  return ocSwitchHtml(v) + body;
}

/* The Alerts button: where outreach alerts go. The email part is alertmail.js;
   the pop-ups on the laptop come from the hub while it is open, and from the
   Chrome add-on when it is not. */
function ocAlertsHtml(){
  let mail = '';
  try { mail = typeof amPanelHtml === 'function' ? amPanelHtml() : ''; } catch (e) { mail = ''; }
  return `<div class="oc-alerts">
    <div id="amHost">${mail || '<div class="card" role="status">The email alerts panel has not loaded. Reload the page.</div>'}</div>
    <div class="card oc-note">
      <h3>Pop-ups on this laptop</h3>
      <p>While the hub is open in a tab, every alert pops up on this laptop. Turn that on from the Live screen.</p>
      <p>To get pop-ups when the hub is closed, install the Aviance Spotter add-on in Chrome and sign in to it. The steps are under Facebook, in Settings. Chrome has to be open; the hub does not.</p>
    </div>
  </div>`;
}

/* After any screen is drawn: when the Alerts button is the one showing, read its settings. */
function ocOnRender(v){
  if (v !== 'outreachAlerts') return;
  try { if (typeof amMount === 'function') amMount('amHost'); } catch (e) {}
}
