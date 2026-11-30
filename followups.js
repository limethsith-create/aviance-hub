/* ===================== AVIANCE OS — follow-ups after a cold call (followups.js) =====================
   The owner rings somebody, then sends them three short emails from here. This file is the
   owner's side of that: start one, see who is actually interested, stop one.

   What "interested" means here, strongest first, and nothing else (decision 4, BUILD.md):
     Replied  >  Booked  >  Read the page  >  Sent (n of 3)  >  Queued
   Each email carries one plain link to a personal page (p.html). The page counts a read only
   after real engagement, and the database checks the rules itself (20261211_followups.sql:
   followup_seen). There is no pixel, so there is no such thing as "opened" — the word never
   appears on this screen, because a screen that says it would be lying most of the time.

   Inbound replies are not stored anywhere in the database (checked live), so "Replied" is the
   owner's button. Booking stops the sequence on its own (a trigger on discovery_bookings).

   Drawn inside the Prospects screen (prospects.js puts it behind its first tab). Owner only:
   every function it calls refuses anybody else in the database, whatever this file does.

   Conventions (SCHEMA.md): data functions return {ok,data,error} and never throw; renders are
   pure functions of fuS and `now`; the prefix is fu; every error is a sentence.
   ========================================================================= */

const FU_TEMPLATES = {
  interested: {label:'They were interested', hint:'They asked for details, or said "send me something".'},
  later:      {label:'Not now',              hint:'Bad timing, next quarter, call me later. No pitch, just the page.'},
  doubtful:   {label:'Doubts it works',      hint:'Burned by an agency before, or sure cold email is dead. Leads with the guarantee.'}
};
const FU_TEMPLATE_KEYS = ['interested', 'later', 'doubtful'];
/* The zones a cold-called prospect is most likely in. '' means "not sure": the database then
   sends on US Eastern business hours, which is what most of the list is. */
const FU_ZONES = [
  ['', 'Not sure (sent on US Eastern)'],
  ['America/New_York', 'US Eastern'], ['America/Chicago', 'US Central'], ['America/Denver', 'US Mountain'],
  ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'US Pacific'], ['America/Toronto', 'Toronto'],
  ['America/Vancouver', 'Vancouver'], ['Europe/London', 'UK'], ['Europe/Dublin', 'Ireland'],
  ['Europe/Amsterdam', 'Netherlands'], ['Europe/Berlin', 'Germany'], ['Asia/Dubai', 'Dubai'],
  ['Asia/Kolkata', 'India'], ['Asia/Colombo', 'Sri Lanka'], ['Asia/Singapore', 'Singapore'],
  ['Australia/Sydney', 'Sydney'], ['Pacific/Auckland', 'New Zealand']
];
const FU_WARM_DAYS = 7;
const FU_PAGE = 'https://aviance.store/p#';

function fuBlank(){ return {name:'', email:'', company:'', note:'', template:'interested', zone:''} }
const fuS = {
  rows:null, err:'', seq:0,
  open:false,                 /* the start form is showing */
  draft:fuBlank(), formErr:'', preview:null, previewErr:''
};

/* ---- plumbing, from core.js ---- */
const fuOk = coreOk, fuErr = coreErr, fuX = coreEsc, fuA = coreAttr;
async function fuRun(fn, whenEmpty){
  try { return coreWrap(await fn(), whenEmpty); } catch (e) { return fuErr(e); }
}
function fuPaint(html){
  if (typeof document === 'undefined' || !document.getElementById) return;
  const el = document.getElementById('fuHost');
  if (el) el.innerHTML = html;
}
function fuToast(m){ try { if (typeof toast === 'function') toast(m); } catch (e) { /* no toast, no matter */ } }

/* ---- time, in words ---- */

/* 'Tue 3 Dec, 10:05' in a named zone (theirs, for when an email lands), or in this browser's
   own zone (the owner's, for when something happened). Intl does the zone arithmetic. */
function fuWhen(v, zone){
  const d = v ? new Date(v) : null;
  if (!d || isNaN(d.getTime())) return '';
  try {
    const o = {weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit', hour12:false};
    if (zone) o.timeZone = zone;
    return new Intl.DateTimeFormat('en-GB', o).format(d);
  } catch (e) { return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }
}
function fuZoneLabel(z){
  for (let i = 0; i < FU_ZONES.length; i++) if (FU_ZONES[i][0] === (z || '')) return FU_ZONES[i][1];
  return z ? String(z).replace(/_/g, ' ') : 'US Eastern';
}
function fuAgo(v, now){ return coreAgo(v, '', now) }

/* ================= what each follow-up shows ================= */

/* ONE status, the strongest that is true. The ladder is the whole point of the screen: a reply
   beats a booking (a reply is a person; a booking can be an assistant), a booking beats a read,
   a read beats a send. */
function fuStatus(r, now){
  const x = r || {};
  const n = parseInt(x.reads, 10) || 0;
  const sent = parseInt(x.sent, 10) || 0;
  if (x.replied_at) return {key:'replied', label:'Replied', detail:fuAgo(x.replied_at, now)};
  if (x.booked_at) return {key:'booked', label:'Booked',
    detail: x.call_at ? 'call ' + fuWhen(x.call_at) : fuAgo(x.booked_at, now)};
  if (n > 0) return {key:'read', label:'Read the page',
    detail:(n === 1 ? 'once' : n + ' times') + (x.last_read_at ? ', last ' + fuAgo(x.last_read_at, now) : '')};
  if (sent > 0) return {key:'sent', label:'Sent ' + Math.min(sent, 3) + ' of 3',
    detail: x.next_at && !x.stopped_at ? 'next ' + fuWhen(x.next_at, x.timezone || 'America/New_York') + ' their time' : ''};
  return {key:'queued', label:'Queued',
    detail: x.next_at && !x.stopped_at ? 'first one ' + fuWhen(x.next_at, x.timezone || 'America/New_York') + ' their time' : ''};
}

/* Why it is not running any more, if it is not. Shown under the status, never instead of it. */
function fuEnded(r){
  const x = r || {};
  if (x.unsubscribed_at || x.stop_reason === 'unsubscribed') return 'They asked us to stop';
  if (x.stop_reason === 'owner') return 'You stopped it';
  /* booked or replied: the status already says why it stopped */
  if (!x.stopped_at && (parseInt(x.queued, 10) || 0) === 0 && (parseInt(x.sent, 10) || 0) >= 3) return 'All three sent';
  return '';
}
function fuRunning(r){
  const x = r || {};
  return !x.stopped_at && (parseInt(x.queued, 10) || 0) > 0;
}

/* Warm: read the page in the last seven days and not booked. They are the people to ring. */
function fuWarm(rows, now){
  const t = now == null ? Date.now() : now;
  const since = t - FU_WARM_DAYS * 86400000;
  return (Array.isArray(rows) ? rows : []).filter(r => {
    if (!r || r.booked_at || r.unsubscribed_at || !(parseInt(r.reads, 10) > 0) || !r.last_read_at) return false;
    const at = new Date(r.last_read_at).getTime();
    return !isNaN(at) && at >= since;
  }).sort((a, b) => new Date(b.last_read_at) - new Date(a.last_read_at));
}
/* For the Prospects tab label. Never throws, so a shell that asks early gets ''. */
function fuWarmCount(now){
  try { const n = fuWarm(fuS.rows, now).length; return n ? String(n) : ''; } catch (e) { return ''; }
}

/* The page link the owner may open. '?preview' makes the page record nothing. */
function fuPageUrl(token, preview){
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return '';
  return FU_PAGE + token + (preview ? '?preview' : '');
}

/* What is wrong with the form, as the sentence he reads, or ''. The database checks again. */
function fuValidate(d){
  const x = d || {};
  if (!String(x.name || '').trim()) return 'Type their name.';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(x.email || '').trim())) return 'That email address does not look right.';
  if (FU_TEMPLATE_KEYS.indexOf(x.template) < 0) return 'Pick one of the three follow-ups.';
  if (String(x.note || '').length > 200) return 'Keep what they said to one line: 200 characters at most.';
  return '';
}

/* ================= reading and writing ================= */

async function fuList(){
  const r = await fuRun(() => sb.rpc('followup_list'), []);
  if (!r.ok) return r;
  return fuOk(Array.isArray(r.data) ? r.data : []);
}
function fuArgs(d){
  return {p_name:String(d.name || '').trim(), p_email:String(d.email || '').trim(),
          p_company:String(d.company || '').trim(), p_note:String(d.note || '').trim(),
          p_template:d.template, p_zone:d.zone || null};
}
async function fuStartOne(d){
  const bad = fuValidate(d);
  if (bad) return fuErr(bad);
  return fuRun(() => sb.rpc('followup_start', fuArgs(d)), null);
}
async function fuPreviewOne(d){
  /* a preview needs no address: it writes nothing and sends nothing */
  const bad = fuValidate(Object.assign({}, d, {name:(d && d.name) || 'there', email:'preview@example.com'}));
  if (bad) return fuErr(bad);
  const a = fuArgs(d); delete a.p_email;
  return fuRun(() => sb.rpc('followup_preview', a), null);
}
async function fuStopOne(id, reason){
  if (!id) return fuErr('Pick a follow-up first.');
  return fuRun(() => sb.rpc('followup_stop', {p_id:id, p_reason:reason}), null);
}

async function fuLoad(){
  const mine = ++fuS.seq;
  const r = await fuList();
  if (fuS.seq !== mine) return;               /* a newer read is on its way */
  fuS.err = r.ok ? '' : r.error;
  fuS.rows = r.ok ? r.data : (fuS.rows || []);
  fuPaint(fuRender());
  try { if (typeof prTabCount === 'function') prTabCount(); } catch (e) { /* the tab label waits */ }
}

/* ---- the buttons ---- */
function fuOpenForm(){ fuS.open = true; fuS.formErr = ''; fuPaint(fuRender()); fuFocus('fuName'); }
function fuCloseForm(){ fuS.open = false; fuS.formErr = ''; fuS.preview = null; fuS.previewErr = ''; fuPaint(fuRender()); }
function fuFocus(id){ try { const el = document.getElementById(id); if (el && el.focus) el.focus(); } catch (e) { /* not drawn */ } }
function fuSet(key, value){
  if (!(key in fuS.draft)) return;
  fuS.draft[key] = String(value == null ? '' : value).slice(0, key === 'note' ? 240 : 200);
  if (key === 'template' || key === 'zone') { fuS.preview = null; fuPaint(fuRender()); }
}
async function fuDoPreview(btn){
  const r = await coreOnce('fu-preview', () => fuPreviewOne(fuS.draft), btn);
  fuS.preview = r.ok ? r.data : null;
  fuS.previewErr = r.ok ? '' : r.error;
  fuPaint(fuRender());
  return r;
}
async function fuDoStart(btn){
  const r = await coreOnce('fu-start', () => fuStartOne(fuS.draft), btn);
  if (!r.ok) { fuS.formErr = r.error; fuPaint(fuRender()); return r; }
  const who = fuS.draft.name.trim();
  const first = r.data && Array.isArray(r.data.send_after) ? r.data.send_after[0] : null;
  fuS.draft = fuBlank(); fuS.open = false; fuS.formErr = ''; fuS.preview = null;
  fuToast('Follow-up started for ' + who + (first ? '. The first email goes ' + fuWhen(first, r.data.zone) + ' their time.' : '.'));
  await fuLoad();
  return r;
}
const FU_STOP_SAY = {
  replied:'Marked as replied. Nothing else will be sent.',
  unsubscribed:'Done. They will not be emailed again from here.',
  owner:'Stopped. Nothing else will be sent.'
};
async function fuDoStop(id, reason, btn){
  if (reason === 'owner' && typeof confirm === 'function' && !confirm('Stop this follow-up? The emails not sent yet are cancelled.')) return fuErr('Nothing was changed.');
  const r = await coreOnce('fu-stop-' + id, () => fuStopOne(id, reason), btn);
  if (!r.ok) { fuS.err = r.error; fuPaint(fuRender()); return r; }
  fuToast(FU_STOP_SAY[reason] || FU_STOP_SAY.owner);
  await fuLoad();
  return r;
}

/* ================= drawing ================= */

function fuTag(st){
  return `<span class="fu-status fu-s-${fuX(st.key)}">${fuX(st.label)}</span>`;
}
function fuWho(r){
  const co = r.company ? `<small>${fuX(r.company)}</small>` : '';
  return `<span class="fu-who"><b>${fuX(r.name || r.email || 'Somebody')}</b>${co}</span>`;
}
/* The owner's buttons for one row. A finished or stopped one keeps only "They replied", because
   a reply can come days after the last email and is still the best news there is. */
function fuActions(r){
  const id = fuA(r.id);
  const page = fuPageUrl(r.token, true);
  const out = [];
  if (!r.replied_at) out.push(`<button class="btn ghost fu-btn" type="button" onclick="fuDoStop(${id},'replied',this)">They replied</button>`);
  if (fuRunning(r)) {
    out.push(`<button class="btn ghost fu-btn" type="button" onclick="fuDoStop(${id},'unsubscribed',this)">They said no thanks</button>`);
    out.push(`<button class="btn ghost fu-btn" type="button" onclick="fuDoStop(${id},'owner',this)">Stop</button>`);
  }
  if (page) out.push(`<a class="fu-link" href="${fuX(page)}" target="_blank" rel="noopener">Their page</a>`);
  return `<div class="fu-actions">${out.join('')}</div>`;
}

function fuWarmCard(rows, now){
  const warm = fuWarm(rows, now);
  if (!warm.length) {
    return `<section class="card fu-warm fu-warm-none" aria-label="Warm">
      <p class="fu-eyebrow">Warm</p>
      <p class="fu-note">Nobody has read their page in the last ${FU_WARM_DAYS} days. When somebody does, they are listed here and your phone gets a message the first time.</p>
    </section>`;
  }
  const items = warm.map(r => {
    const n = parseInt(r.reads, 10) || 0;
    return `<li class="fu-warm-row">
      ${fuWho(r)}
      <span class="fu-warm-what"><b class="fu-fig">${n === 1 ? 'Once' : n + ' times'}</b>, last ${fuX(fuAgo(r.last_read_at, now))}
        ${r.replied_at ? '<span class="fu-status fu-s-replied">Replied</span>' : ''}</span>
      <a class="fu-mail" href="mailto:${fuX(r.email)}">${fuX(r.email)}</a>
      ${fuActions(r)}
    </li>`;
  }).join('');
  return `<section class="card fu-warm" aria-label="Warm">
    <p class="fu-eyebrow">Warm · read their page in the last ${FU_WARM_DAYS} days, not booked</p>
    <p class="fu-note">These are the ones to ring. A read means they stayed on the page or scrolled it, not that an email arrived.</p>
    <ul class="fu-warm-list">${items}</ul>
  </section>`;
}

function fuForm(){
  const d = fuS.draft;
  if (!fuS.open) {
    return `<div class="fu-start-bar"><button class="btn fu-start" type="button" onclick="fuOpenForm()">Start a follow-up</button>
      <span class="fu-note">After a call: three short emails over a week, each with one link to a page made for them.</span></div>`;
  }
  const opt = (v, label, on) => `<option value="${fuX(v)}"${on ? ' selected' : ''}>${fuX(label)}</option>`;
  const tpl = FU_TEMPLATE_KEYS.map(k => `<label class="fu-tpl${d.template === k ? ' on' : ''}">
      <input type="radio" name="fuTpl" value="${k}"${d.template === k ? ' checked' : ''} onchange="fuSet('template',this.value)">
      <b>${fuX(FU_TEMPLATES[k].label)}</b><small>${fuX(FU_TEMPLATES[k].hint)}</small></label>`).join('');
  const pv = fuS.preview;
  const preview = pv && Array.isArray(pv.mails) ? `<div class="fu-preview">
      ${pv.mails.map(m => `<article class="fu-pv">
        <header><span class="fu-fig">Email ${fuX(m.step)}</span><span>${fuX(fuWhen(m.send_after, pv.zone))} their time</span></header>
        <h5>${fuX(m.subject)}</h5><pre>${fuX(m.body_text)}</pre></article>`).join('')}
    </div>` : (fuS.previewErr ? `<p class="fu-err" role="alert">${fuX(fuS.previewErr)}</p>` : '');
  return `<form class="card fu-form" onsubmit="event.preventDefault();fuDoStart(this.querySelector('.fu-go'))" novalidate>
    <p class="fu-eyebrow">Start a follow-up</p>
    <div class="fu-grid">
      <label class="fu-field"><span>Their name</span><input id="fuName" autocomplete="off" value="${fuX(d.name)}" oninput="fuSet('name',this.value)" required></label>
      <label class="fu-field"><span>Email</span><input type="email" autocomplete="off" value="${fuX(d.email)}" oninput="fuSet('email',this.value)" required></label>
      <label class="fu-field"><span>Company</span><input autocomplete="off" value="${fuX(d.company)}" oninput="fuSet('company',this.value)"></label>
      <label class="fu-field"><span>Their time zone</span><select onchange="fuSet('zone',this.value)">${FU_ZONES.map(z => opt(z[0], z[1], d.zone === z[0])).join('')}</select></label>
      <label class="fu-field fu-wide"><span>What they said on the call, in one line. They will read it.</span>
        <input maxlength="200" value="${fuX(d.note)}" placeholder="you're hiring two SDRs in January and want calls before they ramp"
          oninput="fuSet('note',this.value)"><small class="fu-note">It follows "You mentioned …" in the first email and on their page.</small></label>
    </div>
    <fieldset class="fu-tpls"><legend>Which follow-up</legend>${tpl}</fieldset>
    ${fuS.formErr ? `<p class="fu-err" role="alert">${fuX(fuS.formErr)}</p>` : ''}
    <div class="fu-form-btns">
      <button class="btn fu-go" type="submit">Queue the three emails</button>
      <button class="btn ghost" type="button" onclick="fuDoPreview(this)">Preview them</button>
      <button class="btn ghost" type="button" onclick="fuCloseForm()">Cancel</button>
    </div>
    <p class="fu-note">The first goes within the hour if it is business hours where they are, otherwise at 09:30 their next working morning. Then day 3 and day 7. It stops by itself if they book.</p>
    ${preview}
  </form>`;
}

function fuRow(r, now){
  const st = fuStatus(r, now);
  const ended = fuEnded(r);
  const failed = parseInt(r.failed, 10) || 0;
  return `<tr class="fu-row">
    <td>${fuWho(r)}<small class="fu-dim">${fuX(r.email || '')}</small></td>
    <td>${fuTag(st)}${st.detail ? `<small class="fu-dim">${fuX(st.detail)}</small>` : ''}
      ${ended ? `<small class="fu-ended">${fuX(ended)}</small>` : ''}
      ${failed ? `<small class="fu-err">${failed === 1 ? 'One email' : failed + ' emails'} could not be sent.</small>` : ''}</td>
    <td class="fu-dim">${fuX((FU_TEMPLATES[r.template] || {}).label || '')}${r.call_note ? `<small>“${fuX(r.call_note)}”</small>` : ''}</td>
    <td class="fu-dim fu-fig">${fuX(fuWhen(r.created_at))}</td>
    <td>${fuActions(r)}</td>
  </tr>`;
}

function fuRender(now){
  const t = now == null ? Date.now() : now;
  if (fuS.rows === null) return `<div class="card fu-pad" role="status">Loading the follow-ups…</div>`;
  const err = fuS.err ? `<div class="card fu-pad fu-err" role="alert">${fuX(fuS.err)}
      <button class="btn ghost" type="button" onclick="fuLoad()">Try again</button></div>` : '';
  const rows = fuS.rows || [];
  const list = rows.length ? `<div class="card fu-tablecard"><div class="fu-scroll"><table class="fu-table">
      <thead><tr><th>Person</th><th>Where they are</th><th>Follow-up</th><th>Started</th><th></th></tr></thead>
      <tbody>${rows.map(r => fuRow(r, t)).join('')}</tbody></table></div></div>`
    : (fuS.err ? '' : `<div class="card fu-pad fu-none"><p class="fu-note">No follow-ups yet. After your next call, press Start a follow-up.</p></div>`);
  return `${err}${fuWarmCard(rows, t)}${fuForm()}${list}`;
}

/* The panel prospects.js drops behind its first tab. */
function fuPanel(){
  fuLoad();
  return `<div id="fuHost" class="fu">${fuRender()}</div>`;
}

/* Sign-out: the next person on this device starts clean. Called from prForget(). */
function fuForget(){
  fuS.rows = null; fuS.err = ''; fuS.open = false; fuS.draft = fuBlank();
  fuS.formErr = ''; fuS.preview = null; fuS.previewErr = ''; fuS.seq = fuS.seq + 1;
}
