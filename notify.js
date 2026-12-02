/* =====================================================================
   notify.js — Aviance OS pops a notification on the owner's laptop for
   every alert, the moment it is raised.

   Every alert already goes into owner_alerts (20261210_care.sql) and from
   there to the phone. This file listens to that same table over Supabase
   realtime (20261213_pilot.sql puts it on the feed) while the hub is open
   in any browser tab, even a background one, and shows each new row as a
   system notification. Clicking one brings the hub forward on the right
   screen. Owner only: the database refuses the rows to anyone else anyway.

   The browser asks once for permission; that has to come from a click, so
   the Live screen has a button for it (ntPanel). Turned off here, it stays
   off on this laptop until turned back on.
   ===================================================================== */

const nt = {rt: null, seen: new Set(), shown: 0};
const NT_OFF_KEY = 'aviance.laptopAlerts.off';
const NT_FRESH_MS = 3 * 60 * 1000;   /* older rows (a reconnect replaying) are not shown */

function ntOk(data){ return {ok: true, data: data == null ? null : data, error: ''} }
function ntErr(words){ return {ok: false, data: null, error: String(words || 'Something went wrong.')} }
function ntEsc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])) }

function ntIsOwner(){
  try { return typeof authUser !== 'undefined' && !!authUser && authUser.role === 'admin'; } catch (e) { return false; }
}
function ntSupported(){ return typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function' }
function ntPermission(){ return ntSupported() ? String(Notification.permission || 'default') : 'unsupported' }
function ntTurnedOff(){ try { return localStorage.getItem(NT_OFF_KEY) === '1'; } catch (e) { return false; } }
function ntSetOff(off){ try { if (off) localStorage.setItem(NT_OFF_KEY, '1'); else localStorage.removeItem(NT_OFF_KEY); } catch (e) {} }
function ntOn(){ return ntPermission() === 'granted' && !ntTurnedOff() }

/* What one alert row looks like on the laptop. Pure. */
function ntShape(row){
  const r = row || {};
  const lines = String(r.text || '').split('\n').map(s => s.trim()).filter(Boolean);
  const title = typeof lvKindLabel === 'function' ? lvKindLabel(r.kind) : String(r.kind || 'Alert').replace(/_/g, ' ');
  const link = /^#[A-Za-z0-9_/.:-]{1,160}$/.test(String(r.link || '')) ? String(r.link) : '';
  return {title: 'Aviance · ' + title, body: (lines[0] || '').slice(0, 240) + (lines.length > 1 ? ' …' : ''), tag: 'aviance-' + String(r.id || ''), link};
}

/* Should this row become a notification? Pure, given the clock. */
function ntWorthShowing(row, nowMs){
  const r = row || {};
  if (!r.id || !String(r.text || '').trim()) return false;
  if (r.kind === 'digest') return false;              /* the morning roll-up repeats what was already shown */
  const at = Date.parse(r.created_at || '');
  if (Number.isFinite(at) && (nowMs == null ? Date.now() : nowMs) - at > NT_FRESH_MS) return false;
  return true;
}

function ntShow(row){
  if (!ntOn() || !ntWorthShowing(row)) return ntOk(false);
  const key = String(row.id);
  if (nt.seen.has(key)) return ntOk(false);
  nt.seen.add(key);
  const s = ntShape(row);
  try {
    const n = new Notification(s.title, {body: s.body, tag: s.tag});
    n.onclick = () => {
      try { window.focus(); } catch (e) {}
      try { if (s.link) location.hash = s.link; else if (typeof render === 'function') render('live'); } catch (e) {}
      try { n.close(); } catch (e) {}
    };
    nt.shown++;
    return ntOk(true);
  } catch (e) {
    return ntErr('The laptop did not show it: ' + (e && e.message || 'notifications are blocked'));
  }
}

function ntListen(){
  if (nt.rt) return true;
  try {
    if (typeof sb === 'undefined' || !sb || typeof sb.channel !== 'function') return false;
    nt.rt = sb.channel('nt-owner-alerts')
      .on('postgres_changes', {event: 'INSERT', schema: 'public', table: 'owner_alerts'}, p => { if (p && p.new) ntShow(p.new); })
      .subscribe();
    return true;
  } catch (e) { nt.rt = null; return false; }
}
function ntUnlisten(){
  if (!nt.rt) return true;
  try { if (typeof sb !== 'undefined' && sb && typeof sb.removeChannel === 'function') sb.removeChannel(nt.rt); } catch (e) {}
  nt.rt = null;
  return true;
}

/* The shell calls this after every render (RENDER_HOOKS). Listening is cheap and
   only ever for the owner; signed out or staff, it stops. */
function ntOnRender(){
  if (ntIsOwner()) ntListen(); else ntUnlisten();
  return !!nt.rt;
}

/* The button: asks the browser (that needs a click), or switches back on. */
async function ntTurnOn(){
  if (!ntSupported()) return ntSay(ntErr('This browser cannot show notifications. Use Chrome, Edge or Safari on the laptop.'));
  ntSetOff(false);
  let p = ntPermission();
  if (p === 'default') { try { p = await Notification.requestPermission(); } catch (e) { p = ntPermission(); } }
  if (p !== 'granted') {
    return ntSay(ntErr('The browser said no. Click the padlock beside the address bar, allow Notifications for this site, then press the button again.'));
  }
  ntListen();
  ntShow({id: 'test-' + Date.now(), kind: 'test', text: 'Laptop notifications are on. You will see one of these for every alert.', created_at: new Date().toISOString()});
  return ntSay(ntOk('Laptop notifications are on.'));
}
function ntTurnOff(){
  ntSetOff(true);
  return ntSay(ntOk('Laptop notifications are off on this laptop. Your phone still gets them.'));
}
function ntSay(r){
  try { if (typeof toast === 'function') toast(r.ok ? r.data : r.error); } catch (e) {}
  try { const h = document.getElementById('ntPanel'); if (h) h.outerHTML = ntPanel(); } catch (e) {}
  return r;
}

/* The card on the Live screen. Pure: state in, HTML out. */
function ntPanel(){
  const p = ntPermission(), off = ntTurnedOff();
  let words, btn;
  if (p === 'unsupported') { words = 'This browser cannot show notifications.'; btn = ''; }
  else if (p === 'denied') { words = 'Blocked in this browser. Click the padlock beside the address bar and allow Notifications for this site.'; btn = '<button type="button" class="btn ghost" onclick="ntTurnOn()">Try again</button>'; }
  else if (p === 'granted' && !off) { words = 'On. Every alert pops up on this laptop while Aviance OS is open in a tab, even in the background.'; btn = '<button type="button" class="btn ghost" onclick="ntTurnOff()">Turn off</button>'; }
  else { words = 'Off. Turn them on to see every alert on this laptop while Aviance OS is open in a tab.'; btn = '<button type="button" class="btn" onclick="ntTurnOn()">Turn on laptop notifications</button>'; }
  return `<div class="card nt-panel" id="ntPanel"><b>Laptop notifications</b><p class="muted">${ntEsc(words)}</p>${btn}</div>`;
}
