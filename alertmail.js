/* Alerts to your email (alertmail.js) — one small card, prefix `am`.

   The hub raises alerts (public.owner_alerts). The owner can have the outreach
   ones emailed to an address of his choosing, so the Gmail app on his phone
   buzzes. This card is the switch, the address and the choice of how much. The
   sending itself is done by the alert-mail edge function, every minute; this
   file only reads and writes the one settings row (public.owner_alert_mail).

   Rules worth not breaking:
     * only the owner sees or changes it
     * it cannot be turned on without an address that looks like one
     * everything shown is escaped
     * it does not know which screen it is on: amMount(hostId) paints into
       whatever element it is given, and the only globals are named am*

   Depends on core.js (coreOk, coreErr, coreEsc, coreAgo) and the page's `sb`. */

/* ---- plumbing (the house shape, from core.js) --------------------- */
const amOk = coreOk;
const amErr = coreErr;
const amEsc = coreEsc;

const AM_COLS = 'enabled,email,scope,last_sent_at,last_error,updated_at';
const AM_ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const AM_SCOPES = [
  ['outreach', 'Outreach only (email replies, Instagram, Facebook)'],
  ['all', 'Everything the hub alerts about'],
];
const AM_HELP = 'Every alert email starts with "Aviance Alert". In the Gmail app on your phone, make a label for those and turn on its notifications so your phone buzzes.';
const AM_NOT_SET_UP = 'Alerts by email are not set up yet. Run 20261226_alert_mail.sql in Supabase and this card fills itself in.';
const AM_OWNER_ONLY = 'Only the owner can set alert email.';

function amBlank(){
  return {
    row: null,       /* the settings row, once read */
    err: '',         /* why it could not be read, in a sentence */
    loaded: false,
    note: null,      /* what the last save told the owner: {text, bad} */
    host: '',        /* the element the card was last painted into */
    busy: false,
  };
}
const am = amBlank();

/* Sign-out, or a different person: nothing of the last one stays. */
function amForget(){
  const fresh = amBlank();
  for (const k of Object.keys(fresh)) am[k] = fresh[k];
}

function amEl(id){
  return (typeof document !== 'undefined' && document && typeof document.getElementById === 'function')
    ? document.getElementById(id) : null;
}
function amIsOwner(){ return typeof authUser !== 'undefined' && !!authUser && authUser.role === 'admin'; }

/* A database complaint, in a sentence. */
function amWords(e){
  const m = String((e && e.message) || e || '');
  if (/owner_alert_mail/i.test(m) && /does not exist|not find|schema cache/i.test(m)) return AM_NOT_SET_UP;
  if (/owner_alert_mail_needs_address/i.test(m)) return 'Add the email address first, then turn it on.';
  if (/owner_alert_mail_email_check/i.test(m)) return 'That does not look like an email address.';
  if (/permission|rls|policy|Only the owner/i.test(m)) return AM_OWNER_ONLY;
  return m || 'Could not reach the alert email settings. Try again in a moment.';
}

async function amRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return amErr(amWords(error));
    return amOk(data);
  } catch (e) {
    return amErr(amWords(e));
  }
}

/* ---- pure: what was typed -> what may be saved --------------------- */

/* {ok:true, data:{enabled, email, scope}} or {ok:false, error:'a sentence'}.
   A blank address is fine while it is off; never while it is on. */
function amCheck(v){
  const src = v || {};
  const enabled = src.enabled === true || src.enabled === 'true' || src.enabled === 'on';
  const email = String(src.email == null ? '' : src.email).trim();
  const scope = String(src.scope == null ? 'outreach' : src.scope);
  if (!AM_SCOPES.some(s => s[0] === scope)) return amErr('Choose which alerts to email.');
  if (email.length > 254) return amErr('That email address is too long.');
  if (email && !AM_ADDRESS.test(email)) return amErr('That does not look like an email address.');
  if (enabled && !email) return amErr('Add the email address to send alerts to, then turn it on.');
  return amOk({enabled, email, scope});
}

/* What the card's own fields hold right now. */
function amFormValues(){
  const on = amEl('amOn'), mail = amEl('amEmail');
  let scope = (am.row && am.row.scope) || 'outreach';
  for (const s of AM_SCOPES) { const r = amEl('amScope_' + s[0]); if (r && r.checked) scope = s[0]; }
  return {
    enabled: on ? !!on.checked : !!(am.row && am.row.enabled),
    email: mail ? String(mail.value == null ? '' : mail.value) : ((am.row && am.row.email) || ''),
    scope,
  };
}

/* ---- reading and writing ------------------------------------------ */

async function amLoad(){
  if (!amIsOwner()) { am.row = null; am.loaded = true; am.err = AM_OWNER_ONLY; return amErr(AM_OWNER_ONLY); }
  const r = await amRun(() => sb.from('owner_alert_mail').select(AM_COLS).eq('id', 1).maybeSingle());
  am.loaded = true;
  if (!r.ok) { am.row = null; am.err = r.error; return r; }
  const row = Array.isArray(r.data) ? (r.data[0] || null) : (r.data || null);
  if (!row) { am.row = null; am.err = AM_NOT_SET_UP; return amErr(AM_NOT_SET_UP); }
  am.row = row; am.err = '';
  return amOk(row);
}

/* Save what was chosen. With no argument it reads the card's own fields. */
async function amSave(values){
  if (!amIsOwner()) return amSay(AM_OWNER_ONLY, true);
  const c = amCheck(values == null ? amFormValues() : values);
  if (!c.ok) return amSay(c.error, true, c);
  const patch = {enabled: c.data.enabled, email: c.data.email, scope: c.data.scope, updated_at: new Date().toISOString()};
  const r = await amRun(() => sb.from('owner_alert_mail').update(patch).eq('id', 1));
  if (!r.ok) return amSay(r.error, true, r);
  am.row = Object.assign({}, am.row || {}, patch);
  await amLoad();
  amSay(c.data.enabled ? 'Saved. Alerts are emailed to ' + c.data.email + '.' : 'Saved. Alert email is off.', false);
  return amOk(am.row);
}

async function amSubmit(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  if (am.busy) return null;
  am.busy = true;
  try { return await amSave(); } finally { am.busy = false; }
}

function amSay(text, bad, result){
  am.note = {text: String(text || ''), bad: !!bad};
  amPaint();
  return result || (bad ? amErr(text) : amOk(null));
}

/* ---- drawing (pure: state in, HTML out) ---------------------------- */

function amNoteHtml(){
  const n = am.note;
  return n && n.text ? `<p class="am-note${n.bad ? ' am-bad' : ''}" role="${n.bad ? 'alert' : 'status'}">${amEsc(n.text)}</p>` : '';
}

/* "Last sent 3 minutes ago." / what went wrong the last time. */
function amLastHtml(row){
  const r = row || {};
  const bits = [];
  if (r.last_error) bits.push(`<span class="am-bad">${amEsc('Last try did not go: ' + r.last_error)}</span>`);
  if (r.last_sent_at) bits.push(amEsc('Last sent ' + (typeof coreAgo === 'function' ? coreAgo(r.last_sent_at, 'a while ago') : 'a while ago') + '.'));
  if (!bits.length) bits.push(amEsc(r.enabled ? 'Nothing sent yet. The next outreach alert will be emailed within a minute or two.' : 'Nothing sent yet.'));
  return `<p class="am-last" role="status">${bits.join(' ')}</p>`;
}

function amPanelHtml(){
  if (!amIsOwner()) return '';
  const head = '<h4 class="am-title">Alerts to your email</h4>';
  if (!am.loaded) return `<div class="card am-card">${head}<p class="am-hint" role="status">Looking…</p></div>`;
  if (am.err || !am.row) return `<div class="card am-card">${head}<p class="am-hint" role="status">${amEsc(am.err || AM_NOT_SET_UP)}</p></div>`;
  const r = am.row;
  const scope = AM_SCOPES.some(s => s[0] === r.scope) ? r.scope : 'outreach';
  return `<div class="card am-card${r.enabled ? ' am-on' : ''}">
    ${head}
    ${amNoteHtml()}
    <form class="am-form" onsubmit="amSubmit(event);return false" novalidate>
      <label class="am-switch" for="amOn"><input type="checkbox" id="amOn" role="switch"${r.enabled ? ' checked' : ''}> <span>Email me alerts</span></label>
      <div class="field am-field"><label for="amEmail">Send them to</label><input id="amEmail" type="email" inputmode="email" autocomplete="email" autocapitalize="off" spellcheck="false" maxlength="254" placeholder="you@example.com" value="${amEsc(r.email || '')}"></div>
      <fieldset class="am-scope"><legend>Which alerts</legend>
        ${AM_SCOPES.map(s => `<label class="am-choice" for="amScope_${s[0]}"><input type="radio" name="amScope" id="amScope_${s[0]}" value="${s[0]}"${scope === s[0] ? ' checked' : ''}> <span>${amEsc(s[1])}</span></label>`).join('')}
      </fieldset>
      <div class="am-act"><button type="submit" class="btn">Save</button></div>
    </form>
    ${amLastHtml(r)}
    <p class="am-hint">${amEsc(AM_HELP)}</p>
  </div>`;
}

function amPaint(){
  const host = am.host ? amEl(am.host) : null;
  if (host) host.innerHTML = amPanelHtml();
}

/* Paint the card into the element with this id, then read the row and paint
   again. Safe to call on any screen, and again whenever that screen opens. */
async function amMount(hostId){
  am.host = String(hostId || '');
  amPaint();
  const r = await amLoad();
  amPaint();
  return r;
}
