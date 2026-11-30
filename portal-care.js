/* ===================== AVIANCE — client care in the portal (portal-care.js) ==========
   Three small doors a client used to find shut (05-client-rehearsal H2, H3):

   1. "Something's not right?" — a quiet link under the message box. One sentence becomes a
      request of kind 'complaint' (portal_care_raise), which alerts the owner at once as
      client_unhappy (allowed through quiet hours), and puts the same words in their channel
      with the reply promise: a person replies here within one working day.
   2. Notice. The agreement they signed (clause 7.1, live) asks for notice BY EMAIL. A client
      who types "we want to cancel the contract" into Chat is told, plainly and before they
      send, that a chat message is not notice and where the email goes. Nothing is blocked.
   3. "Forgot your password?" on the sign-in page. It asks portal_password_reset, which emails
      a link to set a new one (through mail_outbox, like every other email) and answers the
      same words whether or not the address has a login.

   portal.html draws the sign-in and the chat itself; this file only adds to them, so it
   touches nothing those pages own: the chat parts hang off PC.mounts / PC.actions (see
   portal-client.js), and the sign-in link is put in when the sign-in form appears.

   Every global is prefixed `pcc`. Data functions return {ok,data,error} and never throw;
   the *Html functions are pure.
   ======================================================================================= */

const PCC_MAX = 300;                 /* one sentence; portal_care_raise refuses more */
const PCC_REPLY = 'one working day'; /* what portal_care_raise promises in the channel too */

/* Words that read as someone trying to END the agreement in chat. Deliberately narrower than
   "unhappy": this is about notice, and "can we cancel Tuesday's call?" must not trigger it. */
const PCC_LEAVING = /\b(cancel(l?ing)?\s+(the\s+|our\s+|my\s+|this\s+)?(contract|agreement|subscription|service|retainer|plan)|end(ing)?\s+(the|our|this|my)\s+(contract|agreement|subscription|service)|terminat(e|ing|ion)|give\s+(you\s+)?(our\s+|my\s+)?notice|(our|my|this is|formal)\s+notice|notice\s+to\s+(end|cancel|terminate|quit|leave)|we\s+want\s+out|(stop|leave|leaving|quit)\s+aviance|stop\s+(the|our)\s+(campaign|service|contract))\b/i;

const pcc = {
  info: null,          /* portal_care_info(), once per channel open */
  infoAsked: false,
  open: false,         /* the panel under the message box */
  busy: false,
  sent: null,          /* {owner} after a send: the panel thanks them instead */
  err: '',
  forgot: { open: false, busy: false, said: '', err: '' },
};

/* ---- words ---------------------------------------------------------- */

function pccOwner(info){
  const n = info && String(info.owner_name || '').trim();
  return n || 'The founder';
}

/* How notice is given, in one sentence, from what the agreement actually says.
   notice_by_email: true  -> name the address
                    false -> say nothing (the agreement allows another way)
                    null   -> we could not read it: point at the clause, invent nothing */
function pccNoticeWords(info){
  const i = info || {};
  if (i.notice_by_email === false) return '';
  if (i.notice_by_email !== true) {
    return 'Want to end the agreement instead? Clause 7 of your agreement says how to give notice. A message here may not count as notice.';
  }
  const days = Number(i.notice_days) > 0 ? Number(i.notice_days) + ' days’ ' : '';
  const to = String(i.notice_email || '').trim();
  return 'Want to end the agreement instead? Clause 7.1 asks for ' + days + 'notice by email'
    + (to ? ', sent to ' + to : '') + '. A message here does not count as notice.';
}

function pccLeaving(text){ return PCC_LEAVING.test(String(text || '')); }

/* ---- drawing (pure) ------------------------------------------------- */

/* The quiet link, and the panel when it is open. */
function pccBoxHtml(state, info){
  const s = state || {};
  if (s.sent) {
    return `<div class="pcc-panel" role="status">
      <p class="pcc-h">Thank you. ${pcEsc(pccOwner(info))} has it.</p>
      <p class="pc-small">You will get a reply from a person here, in your channel, within ${PCC_REPLY}.</p>
      <button type="button" class="pc-btn pc-btn-quiet" data-pc-act="pccClose">Close</button>
    </div>`;
  }
  if (!s.open) {
    return `<p class="pcc-quiet"><button type="button" class="pcc-link" data-pc-act="pccOpen" aria-expanded="false" aria-controls="pccBox">Something’s not right?</button></p>`;
  }
  const notice = pccNoticeWords(info);
  return `<div class="pcc-panel" role="group" aria-labelledby="pccH">
    <p class="pcc-h" id="pccH">Something not right? Tell us in one sentence.</p>
    <label class="pc-sr" for="pccText">What is not right</label>
    <input class="pc-input" id="pccText" type="text" maxlength="${PCC_MAX}" autocomplete="off" aria-describedby="pccWho pccErr" placeholder="For example: we have had no calls this week and nobody has said why">
    <p class="pc-small" id="pccWho">This goes straight to ${pcEsc(pccOwner(info))}, not to a bot. He replies here, in your channel, within ${PCC_REPLY}.</p>
    ${notice ? `<p class="pc-small pcc-notice">${pcEsc(notice)}</p>` : ''}
    <p class="pc-err" id="pccErr" role="alert" aria-live="assertive">${pcEsc(s.err || '')}</p>
    <div class="pcc-acts">
      <button type="button" class="pc-btn" data-pc-act="pccSend"${s.busy ? ' disabled' : ''}>${s.busy ? 'Sending…' : 'Send'}</button>
      <button type="button" class="pc-btn pc-btn-quiet" data-pc-act="pccClose">Not now</button>
    </div>
  </div>`;
}

/* The line under the message box when what they are typing reads as notice. */
function pccNoticeHintHtml(info){
  const words = pccNoticeWords(info);
  if (!words) return '';
  return `<p class="pc-small pcc-hint">${pcEsc(words.replace(/^Want to end the agreement instead\? /, 'Ending the agreement? '))}
    Prefer to talk it through first? <button type="button" class="pcc-link" data-pc-act="pccOpen">Tell us what is not right</button>.</p>`;
}

/* The sign-in page's link, and the small form it opens. */
function pccForgotHtml(f){
  const s = f || {};
  const link = `<button type="button" class="pcc-link" id="pccForgot" aria-expanded="${s.open ? 'true' : 'false'}" aria-controls="pccForgotBox">Forgot your password?</button>`;
  if (!s.open) return `<p class="pc-small pc-under" id="pccForgotRow">${link}</p>`;
  return `<div class="pc-under" id="pccForgotRow">${link}
    <div id="pccForgotBox" class="pcc-forgot">
      ${s.said
        ? `<p class="pc-small" role="status">${pcEsc(s.said)}</p>`
        : `<p class="pc-small">We will email a link to set a new password to the address above. It lasts 24 hours.</p>
           <button type="button" class="pc-btn" id="pccForgotGo"${s.busy ? ' disabled' : ''}>${s.busy ? 'Sending…' : 'Email me a link'}</button>`}
      <p class="pc-err" id="pccForgotErr" role="alert" aria-live="assertive">${pcEsc(s.err || '')}</p>
    </div></div>`;
}

/* ---- data ----------------------------------------------------------- */

async function pccInfo(ctx){
  if (!ctx || typeof ctx.rpc !== 'function') return pcErr('There is no portal open.');
  try { return await ctx.rpc('portal_care_info', {}); } catch (e) { return pcErr(e); }
}

/* One sentence in, a complaint request out. Checked here first so the database is not asked
   about something it would refuse; the database checks again (it is the one that counts). */
async function pccRaise(ctx, text){
  const t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (t.length < 3) return pcErr('Say in a sentence what is not right.');
  if (t.length > PCC_MAX) return pcErr('Keep it to one sentence (' + PCC_MAX + ' characters at most). You can say more in Chat.');
  if (!ctx || typeof ctx.rpc !== 'function') return pcErr('There is no portal open.');
  let r;
  try { r = await ctx.rpc('portal_care_raise', { p_text: t }); } catch (e) { return pcErr(e); }
  if (r && !r.ok && r.missing) return pcErr('This is not switched on yet. Please write it in Chat instead and we will see it there.');
  return r;
}

/* The sign-in page's request. The answer is the same for every address on purpose. */
async function pccForgotAsk(email){
  const e = String(email == null ? '' : email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return pcErr('Type the email address you sign in with first, above.');
  const r = await pcRpc('anon', 'portal_password_reset', { p_email: e });
  if (!r.ok) {
    if (r.missing) return pcErr('We cannot send a link from here yet. Reply to any email from us and we will send you a new one.');
    return r;
  }
  if (r.data && r.data.ok === false) return pcErr(String(r.data.error || 'That email address does not look right.'));
  return pcOk('If ' + e + ' has a portal login, a link to set a new password is on its way. It lasts 24 hours. '
    + 'Nothing within 10 minutes? Look in your spam folder, or reply to any email from us.');
}

/* ---- the chat: mount and actions ------------------------------------ */

function pccEl(id){ return typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null; }

/* Put the box under the message box once per drawing of the chat, and fill it. */
function pccMount(ctx){
  if (typeof document === 'undefined') return;
  const compose = document.querySelector && document.querySelector('#pcCompose .pc-compose-in');
  if (!compose) return;
  if (!pccEl('pccBox')) {
    const hint = document.createElement('div');
    hint.id = 'pccNotice'; hint.setAttribute('aria-live', 'polite');
    const box = document.createElement('div');
    box.id = 'pccBox'; box.className = 'pcc-box';
    compose.appendChild(hint); compose.appendChild(box);
    pcc.open = false; pcc.sent = null; pcc.err = '';
    pccPaint();
  }
  if (!pcc.infoAsked) {
    pcc.infoAsked = true;
    pccInfo(ctx).then(r => { if (r && r.ok) { pcc.info = r.data || null; pccPaint(); } else pcc.infoAsked = false; });
  }
}

function pccPaint(focusInput){
  const box = pccEl('pccBox');
  if (!box) return;
  const typed = pccEl('pccText') ? pccEl('pccText').value : '';
  box.innerHTML = pccBoxHtml(pcc, pcc.info);
  const input = pccEl('pccText');
  if (input) { input.value = typed; if (focusInput) input.focus(); }
}

async function pccSendAction(el, ctx){
  if (pcc.busy) return;
  const input = pccEl('pccText');
  const text = input ? input.value : '';
  pcc.busy = true; pcc.err = ''; pccPaint();
  let r;
  try { r = await pccRaise(ctx, text); } finally { pcc.busy = false; }
  if (!r || !r.ok) { pcc.err = (r && r.error) || 'That did not go. Please write it in Chat instead.'; pccPaint(true); return; }
  pcc.sent = { owner: (r.data && r.data.owner_name) || pccOwner(pcc.info) };
  pcc.open = false;
  const i = pccEl('pccText'); if (i) i.value = '';
  pccPaint();
  try { if (ctx && typeof ctx.refresh === 'function') ctx.refresh(); } catch (e) { /* the poll shows it */ }
}

if (typeof PC !== 'undefined' && PC) {
  PC.actions = PC.actions || {};
  PC.actions.pccOpen = function(){ pcc.open = true; pcc.sent = null; pcc.err = ''; pccPaint(true); const n = pccEl('pccNotice'); if (n) n.innerHTML = ''; };
  PC.actions.pccClose = function(){ pcc.open = false; pcc.sent = null; pcc.err = ''; pccPaint(); };
  PC.actions.pccSend = pccSendAction;
  if (Array.isArray(PC.mounts)) PC.mounts.push(pccMount);
}

/* ---- the page: the notice hint and the sign-in link ------------------ */

function pccOnInput(e){
  const t = e && e.target;
  if (!t || t.id !== 'pcText') return;
  const box = pccEl('pccNotice');
  if (!box) return;
  const html = pccLeaving(t.value) && !pcc.open ? pccNoticeHintHtml(pcc.info) : '';
  if (box.innerHTML !== html) box.innerHTML = html;
}

/* The sign-in form is drawn by portal.html; when it appears, its "reply to any email" line is
   swapped for the link. Done by watching the page, so portal.html needs no change for it. */
function pccSignInSeen(){
  const form = pccEl('pcInForm');
  if (!form || pccEl('pccForgotRow')) return;
  pcc.forgot = { open: false, busy: false, said: '', err: '' };
  const old = form.querySelector('.pc-under');
  const holder = document.createElement('div');
  holder.innerHTML = pccForgotHtml(pcc.forgot);
  const row = holder.firstElementChild;
  if (old) old.replaceWith(row); else form.appendChild(row);
}

function pccForgotPaint(focusId){
  const row = pccEl('pccForgotRow');
  if (!row) return;
  const holder = document.createElement('div');
  holder.innerHTML = pccForgotHtml(pcc.forgot);
  const next = holder.firstElementChild;
  row.replaceWith(next);
  const f = focusId && pccEl(focusId); if (f && f.focus) f.focus();
}

async function pccOnClick(e){
  const t = e && e.target && e.target.closest ? e.target.closest('#pccForgot,#pccForgotGo') : null;
  if (!t) return;
  e.preventDefault();
  if (t.id === 'pccForgot') {
    pcc.forgot.open = !pcc.forgot.open; pcc.forgot.err = ''; pcc.forgot.said = '';
    pccForgotPaint(pcc.forgot.open ? 'pccForgotGo' : 'pccForgot');
    return;
  }
  if (pcc.forgot.busy) return;
  const emailEl = pccEl('pcInEmail');
  pcc.forgot.busy = true; pcc.forgot.err = ''; pccForgotPaint();
  let r;
  try { r = await pccForgotAsk(emailEl ? emailEl.value : ''); } finally { pcc.forgot.busy = false; }
  if (r.ok) pcc.forgot.said = r.data; else pcc.forgot.err = r.error;
  pccForgotPaint(r.ok ? null : (emailEl && !String(emailEl.value || '').trim() ? 'pcInEmail' : 'pccForgotGo'));
}

/* Its own few lines of style, put in by this file: portal.html takes only a script tag from
   it, and the portal's own stylesheet belongs to portal-client.js. The colours are that
   sheet's own variables, so the link looks like every other quiet link there. */
const PCC_CSS = '.pcc-quiet{margin:6px 0 0;text-align:right}'
  + '.pcc-link{background:none;border:0;padding:6px 0;min-height:32px;font:inherit;font-size:14px;color:var(--pc-grey,#63636A);'
  + 'text-decoration:underline;text-underline-offset:3px;cursor:pointer}'
  + '.pcc-link:hover{color:var(--pc-ink,#0A0A0C)}'
  + '.pcc-panel{margin-top:10px;padding:14px 16px;border:2px solid var(--pc-ink,#0A0A0C);background:var(--pc-paper,#fff)}'
  + '.pcc-h{margin:0 0 10px;font-weight:700}'
  + '.pcc-panel .pc-small{margin:10px 0 0}'
  + '.pcc-notice,.pcc-hint{color:var(--pc-ink,#0A0A0C)}'
  + '.pcc-hint{margin:6px 0 0}'
  + '.pcc-acts{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}'
  + '.pcc-forgot{margin-top:10px;text-align:left}'
  + '.pcc-forgot .pc-btn{margin-top:10px}';

function pccStyle(){
  if (pccEl('pccStyle') || !document.createElement || !document.head) return;
  const st = document.createElement('style');
  st.id = 'pccStyle'; st.textContent = PCC_CSS;
  document.head.appendChild(st);
}

function pccWire(){
  if (typeof document === 'undefined' || !document.addEventListener) return;
  pccStyle();
  document.addEventListener('input', pccOnInput);
  document.addEventListener('click', pccOnClick);
  const root = pccEl('pcRoot');
  if (root && typeof MutationObserver === 'function') {
    new MutationObserver(function(){
      pccSignInSeen();
      /* the chat was drawn again (signed out and in): ask again for the notice words */
      if (!pccEl('pccBox')) pcc.infoAsked = false;
    }).observe(root, { childList: true, subtree: false });
  }
  pccSignInSeen();
}
if (typeof document !== 'undefined' && document.readyState === 'loading' && document.addEventListener) {
  document.addEventListener('DOMContentLoaded', pccWire);
} else {
  pccWire();
}
