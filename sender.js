/* ===================== AVIANCE OS — Outreach (sender.js) =================
   Aviance's own cold email, sent from the owner's own Gmail inboxes. The
   owner sees this screen as "Outreach"; the route, the files, the functions
   and the database still say "sender", and must (tests and tables hold them).

   The sending is not done here. A timer in the database wakes the engine
   (supabase/functions/sender-tick) every two minutes, and the engine's "brain"
   (sender-brain.js) decides which inbox sends what and when. This screen is
   where the owner feeds it and watches it:

     a status strip, always there: the switch, rehearsal, today's numbers
     and then ONE tab at a time:
       Emails    every reply, and every cold email sent
       Inboxes   the inboxes (added with a Google app password)
       Leads     a CSV, read in the browser, imported in chunks
       Message   several versions, so no two inboxes send the same copy
       Settings  the rules, the do-not-email list, and the activity log

   THE APP PASSWORD. It is typed into one field, read once into a local
   variable, handed to the database rule sender_add_inbox (which puts it in the
   Vault), and the field is emptied. It is never kept in `sn`, never logged,
   never drawn back onto the screen, and if a failure message ever repeated it
   the message is scrubbed before it is shown. tests/sender.test.mjs proves it.

   WHY THE SCREEN IS DRAWN IN PIECES. It re-reads every thirty seconds, and it
   is full of forms. Each piece has its own host and is only redrawn when its
   HTML actually changed, and never while somebody is typing in it, so a
   re-read cannot empty a form under the owner's hands. Every host is always
   on the page; the tabs only hide the ones that are not theirs, so the same
   rule holds on a tab nobody is looking at.

   The database's own words for an inbox or a lead that is mid-send are written
   here in double quotes or as bare object keys. tests/vocabulary.test.mjs
   forbids two of them in single quotes, because they were once client stages.

   Every data function returns {ok, data, error} and never throws.
   Every global is prefixed `sn`, except viewSender, which index.html mounts.
   ========================================================================= */

/* ---- plumbing (the house shape, from core.js) --------------------- */
const snOk = coreOk;
const snErr = coreErr;
const snEsc = coreEsc;
const snAttr = coreAttr;

const SN_EVERY = 30000;          /* the screen re-reads this often while it is open */
const SN_DASH = '—';        /* a figure nobody has is a dash, never a zero */
const SN_TZ = 'America/New_York';
const SN_CHUNK = 1000;           /* leads per import call (the database takes 5,000 at most) */
const SN_FILE_MAX = 8 * 1024 * 1024;

function snBlank(){
  return {
    settings: null, inboxes: null, messages: null, leads: null, counts: null,
    today: null, supp: null, events: null,
    replies: null, sent: null,   /* the Emails tab; [] when the database has no such table yet */
    tab: 'emails',       /* which tab is showing: see SN_TABS */
    open: {},            /* the emails opened to read, so a redraw does not shut them */
    seen: {},            /* replies read in this sitting: id -> when */
    errs: {},            /* what each read said when it failed, by name */
    loaded: false, seq: 0, timer: null,
    navStates: null, navAsked: false,   /* the sidebar badge, before the screen was ever opened */
    note: {},            /* what each section last told the owner: {text, bad} */
    painted: {},         /* the HTML each host holds, so nothing is redrawn for nothing */
    replaceFor: '',      /* the inbox whose password is being replaced, or '' */
    csv: null,           /* the list being checked: see snCsvRead */
    msgEdit: null,       /* null = no form, '' = a new message, an id = that message */
    seed: 1,             /* which version the preview shows */
    rulesDirty: false,   /* the rules form has unsaved typing in it */
  };
}
const sn = snBlank();

function snEl(id){
  return (typeof document !== 'undefined' && document && typeof document.getElementById === 'function')
    ? document.getElementById(id) : null;
}
function snVal(id){ const e = snEl(id); return e ? String(e.value == null ? '' : e.value).trim() : ''; }

/* ---- reading ------------------------------------------------------ */

async function snRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return snErr(snWords(error));
    return snOk(data);
  } catch (e) {
    return snErr(snWords(e));
  }
}

/* A head count. null when the database did not say. */
async function snCount(fn){
  try {
    const r = await fn();
    if (!r || r.error || r.count == null) return null;
    const n = Number(r.count);
    return Number.isFinite(n) ? n : null;
  } catch (e) { return null; }
}

/* A database complaint, in a sentence. Our own rules (sender_add_inbox and the
   rest) already speak plain English, and core.js lets those through as they
   are; only the plumbing is reworded. */
function snWords(e){
  const raw = coreRawText(e);
  if (/relation .*sender_|could not find the (function|table).*sender_|schema cache/i.test(raw)) {
    return 'Outreach is not set up in the database yet. Once its tables are there this screen fills itself in.';
  }
  if (/permission denied|row-level security/i.test(raw)) return 'Only the owner can use Outreach.';
  return coreErrText(e);
}

/* Never let a secret ride out on a failure message. The database does not
   repeat the password, but this screen does not depend on that. */
function snScrub(text, secret){
  let out = String(text == null ? '' : text);
  const bits = [String(secret || ''), String(secret || '').replace(/\s+/g, '')].filter(s => s.length >= 4);
  for (const b of bits) out = out.split(b).join('(hidden)');
  return out;
}

/* ---- the clock: the Sender's day is the day in its own time zone ---- */

/* 'YYYY-MM-DD' where the Sender is. */
function snDay(nowMs, tz){
  const d = new Date(Number(nowMs));
  try {
    const p = new Intl.DateTimeFormat('en-CA', {timeZone: tz || SN_TZ, year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(d);
    const g = k => (p.find(x => x.type === k) || {}).value || '';
    if (g('year') && g('month') && g('day')) return g('year') + '-' + g('month') + '-' + g('day');
  } catch (e) { /* an unknown zone: fall through to UTC */ }
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/* How far that zone is from UTC at that instant, in milliseconds. */
function snTzOffsetMs(ms, tz){
  try {
    const p = new Intl.DateTimeFormat('en-US', {timeZone: tz || SN_TZ, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}).formatToParts(new Date(ms));
    const g = k => Number((p.find(x => x.type === k) || {}).value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute'), g('second')) - Math.floor(ms / 1000) * 1000;
  } catch (e) { return 0; }
}

/* Midnight where the Sender is, as an instant. Asked twice, so the answer is
   right on the two days a year the clocks change. */
function snDayStartMs(nowMs, tz){
  const day = snDay(nowMs, tz);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Number(nowMs);
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const first = guess - snTzOffsetMs(guess, tz);
  return guess - snTzOffsetMs(first, tz);
}

/* '09:00' -> '9am', '17:30' -> '5:30pm'. */
function snHour(hm){
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hm || ''));
  if (!m) return '';
  const h = Number(m[1]), min = m[2];
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return h12 + (min === '00' ? '' : ':' + min) + (h < 12 ? 'am' : 'pm');
}
/* 'America/New_York' -> 'New York'. */
function snTzName(tz){
  const s = String(tz || '');
  return (s.split('/').pop() || s).replace(/_/g, ' ');
}
/* '2026-12-12' -> 'Sat 12 Dec'. Built in UTC so the day cannot slide. */
const SN_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function snDateWord(day){
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''));
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (isNaN(d.getTime())) return '';
  return SN_DAYS[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + SN_MONTHS[d.getUTCMonth()];
}
/* A moment, on the Sender's clock: '10 Dec 14:05'. */
function snWhen(iso, tz){
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  try {
    const p = new Intl.DateTimeFormat('en-GB', {timeZone: tz || SN_TZ, hourCycle: 'h23',
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).formatToParts(new Date(t));
    const g = k => (p.find(x => x.type === k) || {}).value || '';
    return g('day') + ' ' + g('month') + ' ' + g('hour') + ':' + g('minute');
  } catch (e) { return new Date(t).toISOString().slice(0, 16).replace('T', ' '); }
}
function snTz(){ return (sn.settings && sn.settings.timezone) || SN_TZ; }

/* A count for the screen. Unknown is a dash. */
function snNum(v){
  if (v == null || v === '') return SN_DASH;
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-US') : SN_DASH;
}

/* ---- the one read -------------------------------------------------- */

const SN_INBOX_COLS = 'id,email,display_name,age_class,account_created_on,state,state_since,rest_until,daily_cap,active_days,warm_days_done,sent_total,bounce_total,reply_total,consecutive_errors,last_error,last_send_at,created_at';
const SN_LEAD_COLS = 'id,email,first_name,last_name,company,title,website,custom,batch,status,skip_reason,added_at,sent_at';

/* What a lead's status is called on the screen, in the order shown. */
const SN_LEAD_WORD = {
  new: 'Waiting', sending: 'Being sent', sent: 'Sent', replied: 'Replied',
  bounced: 'Bounced', unsubscribed: 'Asked to stop', skipped: 'Skipped',
};
const SN_LEAD_TONE = {new: 'blue', sending: 'amber', sent: 'grey', replied: 'green', bounced: 'red', unsubscribed: 'grey', skipped: 'grey'};

/* Everything the screen shows, read together. Each part fails on its own: a
   diary that cannot be read does not blank the inboxes. Never throws. */
async function snLoad(nowMs){
  const seq = ++sn.seq;
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const s = await snRun(() => sb.from('sender_settings').select('*').eq('id', 1).maybeSingle());
  if (seq !== sn.seq) return snOk(null);
  const tz = (s.ok && s.data && s.data.timezone) || SN_TZ;
  const day = snDay(now, tz);
  const since = new Date(snDayStartMs(now, tz)).toISOString();
  const statuses = Object.keys(SN_LEAD_WORD);
  const head = () => sb.from('sender_leads').select('id', {count: 'exact', head: true});
  /* on its own, beside the rest: its table may not exist yet, and that must cost nothing else */
  const mail = snLoadEmails();
  const got = await Promise.all([
    snRun(() => sb.from('sender_inboxes').select(SN_INBOX_COLS).order('created_at', {ascending: true}).limit(1000)),
    snRun(() => sb.from('sender_messages').select('*').order('created_at', {ascending: true}).limit(200)),
    snRun(() => sb.from('sender_leads').select(SN_LEAD_COLS).order('added_at', {ascending: false}).limit(50)),
    /* cold mail only: the warm-up circle is the brain's business, not a number the owner steers by */
    snRun(() => sb.from('sender_slots').select('inbox_id,status').eq('day', day).eq('kind', 'cold').limit(1000)),
    snRun(() => sb.from('sender_suppressions').select('email,reason,added_at').order('added_at', {ascending: false}).limit(200)),
    snRun(() => sb.from('sender_events').select('id,at,inbox_id,kind,detail').order('at', {ascending: false}).limit(40)),
    snCount(() => head().gte('replied_at', since)),
    snCount(() => head().gte('bounced_at', since)),
    ...statuses.map(st => snCount(() => head().eq('status', st))),
  ]);
  const emails = await mail;
  if (seq !== sn.seq) return snOk(null);
  sn.replies = emails.replies.map(r => (r && !r.seen_at && sn.seen[r.id]) ? Object.assign({}, r, {seen_at: sn.seen[r.id]}) : r);
  sn.sent = emails.sent;
  const [inb, msg, leads, slots, supp, ev, replies, bounces] = got;
  const part = (r) => r.ok ? (r.data || []) : null;
  sn.settings = s.ok ? (s.data || null) : null;
  sn.inboxes = part(inb); sn.messages = part(msg); sn.leads = part(leads);
  sn.supp = part(supp); sn.events = part(ev);
  sn.errs = {settings: s.ok ? '' : s.error, inboxes: inb.ok ? '' : inb.error, messages: msg.ok ? '' : msg.error,
    leads: leads.ok ? '' : leads.error, supp: supp.ok ? '' : supp.error, events: ev.ok ? '' : ev.error};
  const counts = {};
  statuses.forEach((st, i) => { counts[st] = got[8 + i]; });
  sn.counts = counts;
  sn.today = snToday(slots.ok ? (slots.data || []) : null, replies, bounces);
  if (sn.inboxes) sn.navStates = sn.inboxes.map(b => b && b.state);
  sn.loaded = true;
  return snOk(true);
}

/* The Emails tab: every reply, and every cold email sent, newest first. The
   replies table and the body of a sent email arrive with a later database
   change, so a read that fails here is an empty list, never an error: the
   rest of the screen must not notice. Never throws. {replies, sent} */
const SN_MAIL_MAX = 200;
async function snLoadEmails(){
  const list = (r) => (r && r.ok && Array.isArray(r.data)) ? r.data.filter(Boolean) : [];
  const sentRead = (cols) => snRun(() => sb.from('sender_slots').select(cols)
    .eq('status', 'sent').eq('kind', 'cold').order('done_at', {ascending: false}).limit(SN_MAIL_MAX));
  const [rep, first] = await Promise.all([
    snRun(() => sb.from('sender_replies').select('id,lead_id,inbox_id,from_email,subject,body,kind,received_at,seen_at')
      .order('received_at', {ascending: false}).limit(SN_MAIL_MAX)),
    sentRead('id,inbox_id,to_email,subject,body,done_at'),
  ]);
  /* an older database keeps no body: ask again without it, once */
  const sent = first.ok ? first : await sentRead('id,inbox_id,to_email,subject,done_at');
  return {replies: list(rep), sent: list(sent)};
}

/* Today's cold mail, from today's slots. Pure. */
function snToday(slots, replies, bounces){
  const t = {planned: null, sent: null, left: null, replies: replies == null ? null : replies,
    bounces: bounces == null ? null : bounces, byInbox: null};
  if (!slots) return t;
  t.planned = 0; t.sent = 0; t.left = 0; t.byInbox = {};
  for (const s of slots) {
    if (!s) continue;
    const mine = t.byInbox[s.inbox_id] || (t.byInbox[s.inbox_id] = {planned: 0, sent: 0});
    t.planned++; mine.planned++;
    if (s.status === 'sent') { t.sent++; mine.sent++; }
    if (s.status === 'due' || s.status === 'claimed') t.left++;
  }
  return t;
}

/* ---- the badge the sidebar shows ---------------------------------- */

/* How many inboxes have stopped and are waiting for the owner (in practice:
   Google refused the app password). '' when none: a grey zero is noise. */
function snNavCount(){
  const states = sn.inboxes ? sn.inboxes.map(b => b && b.state) : sn.navStates;
  if (!states) return '';
  const n = states.filter(s => s === 'needs_attention').length;
  return n ? String(n) : '';
}

function snIsOwner(){
  try { return typeof authUser !== 'undefined' && !!authUser && authUser.role === 'admin'; } catch (e) { return false; }
}

/* ===================== 1. THE STATUS BAR ===================== */

/* How many cold emails a day it will send as things stand: the inboxes that
   are sending, topped up from the reserve to the number the rules ask for. */
function snDailyEstimate(){
  if (!sn.inboxes || !sn.settings) return null;
  const target = Math.max(Number(sn.settings.active_target) || 0, 0);
  const pool = sn.inboxes.filter(b => b && b.state === 'active')
    .concat(sn.inboxes.filter(b => b && b.state === 'ready')).slice(0, target || undefined);
  if (!pool.length) return null;
  return {perDay: pool.reduce((a, b) => a + (Number(b.daily_cap) || 0), 0), inboxes: pool.length};
}

function snWindowWords(){
  const s = sn.settings || {};
  const a = snHour(s.window_start), b = snHour(s.window_end);
  return (a && b ? a + '–' + b + ' ' : '') + snTzName(s.timezone || SN_TZ) + ' time';
}

/* The one line under the switch. */
function snStateLine(){
  const s = sn.settings;
  if (!s) return '';
  if (!s.enabled) return 'Off — nothing is being sent';
  if (s.rehearsal) return 'Rehearsal — planning the day, sending nothing';
  return 'Sending ' + snWindowWords() + ', every day';
}

/* What stands between the owner and working outreach, in red. Each line is
   only said once the thing it is about has actually been read. Pure. */
function snWarnings(){
  const out = [];
  if (sn.inboxes && !sn.inboxes.length) out.push('No inboxes yet. Add one under Inboxes.');
  if (sn.inboxes && sn.inboxes.length) {
    const stuck = sn.inboxes.filter(b => b && b.state === 'needs_attention').length;
    if (stuck) out.push(stuck + (stuck === 1 ? ' inbox needs you. It has stopped sending until you replace its app password.' : ' inboxes need you. They have stopped sending until you replace their app passwords.'));
  }
  if (sn.messages && !sn.messages.some(m => m && m.active)) out.push('No active message. Write one, or switch one on, under Message.');
  if (sn.counts && sn.counts.new === 0) out.push('No leads are waiting. Add a verified list under Leads.');
  if (sn.settings && !String(sn.settings.postal_address || '').trim()) {
    out.push('The postal address is empty. US law (CAN-SPAM) expects one in commercial email. Add it under Settings.');
  }
  return out;
}

function snNoteHtml(key){
  const n = sn.note[key];
  if (!n || !n.text) return '';
  return `<p class="sn-note${n.bad ? ' sn-bad' : ''}" role="${n.bad ? 'alert' : 'status'}">${snEsc(n.text)}</p>`;
}

/* The strip that is always there: the switch, rehearsal, today's three
   numbers, one line in words. Red lines only when something is missing. */
function snStatusHtml(){
  if (sn.errs.settings) return `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.settings)}</b></div>`;
  if (!sn.loaded) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.settings) return `<div class="card sn-pad" role="alert"><b>This account cannot read Outreach. Only the owner can.</b></div>`;
  const s = sn.settings, t = sn.today || {};
  const on = !!s.enabled;
  const num = (label, v) => `<div class="sn-num"><dt>${snEsc(label)}</dt><dd class="fig">${snEsc(snNum(v))}</dd></div>`;
  const warns = snWarnings();
  return `<div class="card sn-status ${on ? 'sn-on' : 'sn-off'}">
    <div class="sn-status-top">
      <div class="sn-status-say">
        <span class="pill ${on ? (s.rehearsal ? 'amber' : 'green') : 'grey'}">${on ? 'On' : 'Off'}</span>
        <p class="sn-line">${snEsc(snStateLine())}</p>
      </div>
      <dl class="sn-nums" aria-label="Today">
        ${num('Sent today', t.sent)}${num('Replies', t.replies)}${num('Bounces', t.bounces)}
      </dl>
      <div class="sn-switches">
        ${on
          ? `<button type="button" class="btn ghost" onclick="snSetEnabled(false,this)">Turn off</button>`
          : `<button type="button" class="btn" onclick="snSetEnabled(true,this)">Turn on</button>`}
        <label class="sn-check" for="snRehearsal"><input type="checkbox" id="snRehearsal"${s.rehearsal ? ' checked' : ''} onchange="snSetRehearsal(this.checked,this)"> <span>Rehearsal (send nothing)</span></label>
      </div>
    </div>
    ${warns.length ? `<ul class="sn-warn" role="alert">${warns.map(w => `<li>${snEsc(w)}</li>`).join('')}</ul>` : ''}
    ${snNoteHtml('status')}
  </div>`;
}

/* What the confirm says before the switch goes on. Pure. */
function snOnQuestion(){
  const s = sn.settings || {};
  if (s.rehearsal) return 'Turn Outreach on in rehearsal? It plans each day as if it were real, and sends nothing until you switch rehearsal off.';
  const e = snDailyEstimate();
  if (!e) return 'Turn Outreach on? It sends real email as soon as an inbox is ready and a lead is waiting.';
  return 'Turn Outreach on? It will send real email: about ' + e.perDay + ' a day from ' + e.inboxes +
    (e.inboxes === 1 ? ' inbox' : ' inboxes') + ', ' + snWindowWords() + '.';
}

async function snSaveSettings(patch){
  const row = Object.assign({}, patch, {updated_at: new Date().toISOString()});
  const r = await snRun(() => sb.from('sender_settings').update(row).eq('id', 1).select().maybeSingle());
  if (!r.ok) return r;
  /* a rule that lets nothing through answers with no row and no error */
  if (!r.data) return snErr('Nothing was changed. Only the owner can change Outreach.');
  sn.settings = r.data;
  return r;
}

function snSetEnabled(on, btn){
  return coreOnce('sn:enabled', async () => {
    if (!sn.settings) return snErr('Outreach has not been read yet.');
    if (on && typeof confirm === 'function' && !confirm(snOnQuestion())) return snErr('Left off.');
    const r = await snSaveSettings({enabled: !!on});
    snSay('status', r.ok ? (on ? 'Outreach is on.' : 'Outreach is off. Nothing more will be sent.') : r.error, !r.ok);
    return r;
  }, btn);
}

function snSetRehearsal(on, box){
  return coreOnce('sn:rehearsal', async () => {
    if (!sn.settings) return snErr('Outreach has not been read yet.');
    /* leaving rehearsal while it is on is the moment real mail starts */
    if (!on && sn.settings.enabled && typeof confirm === 'function' &&
        !confirm('Switch rehearsal off? Outreach is on, so real email starts going out.')) {
      if (box) box.checked = true;
      return snErr('Left in rehearsal.');
    }
    const r = await snSaveSettings({rehearsal: !!on});
    if (!r.ok && box) box.checked = !on;
    snSay('status', r.ok ? (on ? 'Rehearsal is on. Nothing is sent.' : 'Rehearsal is off.') : r.error, !r.ok);
    return r;
  });
}

/* ===================== 2. INBOXES ===================== */

const SN_GROUPS = ['active', 'reserve', 'resting', 'needs', 'paused'];

/* Which group an inbox is listed under. */
function snGroupOf(b){
  const st = b && b.state;
  if (st === 'active') return 'active';
  if (st === 'resting') return 'resting';
  if (st === 'needs_attention') return 'needs';
  if (st === 'paused') return 'paused';
  return 'reserve';   /* ready, or still warming up */
}

/* An inbox's state, in the owner's words, with the colour of its chip. Pure. */
function snStateWord(b){
  const st = b && b.state;
  if (st === 'active') return {word: 'Sending', tone: 'green'};
  if (st === 'ready') return {word: 'In reserve', tone: 'blue'};
  if (st === "warming") {
    const s = sn.settings || {};
    const need = Number(b.age_class === 'new' ? s.warm_days_new : s.warm_days_dormant);
    const done = Number(b.warm_days_done);
    const day = Number.isFinite(need) && need > 0 && Number.isFinite(done)
      ? ', day ' + Math.min(done + 1, need) + ' of ' + need : '';
    return {word: 'Warming up' + day, tone: 'amber'};
  }
  if (st === 'resting') {
    const until = snDateWord(b.rest_until);
    return {word: until ? 'Resting until ' + until : 'Resting', tone: 'grey'};
  }
  if (st === 'needs_attention') {
    const why = /\b535\b|password|credential|auth/i.test(String(b.last_error || ''))
      ? 'Google refused the password' : 'it stopped with an error';
    return {word: 'Needs you: ' + why, tone: 'red'};
  }
  if (st === 'paused') return {word: 'Paused by you', tone: 'grey'};
  return {word: SN_DASH, tone: 'grey'};
}

function snGroupTitle(g, n){
  if (g === 'active') {
    const target = sn.settings ? Number(sn.settings.active_target) : NaN;
    return 'Active (' + n + ' of ' + (Number.isFinite(target) ? target : SN_DASH) + ')';
  }
  return ({reserve: 'In reserve', resting: 'Resting', needs: 'Needs you', paused: 'Paused'})[g] + ' (' + n + ')';
}

function snInboxRow(b){
  const w = snStateWord(b);
  const mine = sn.today && sn.today.byInbox ? (sn.today.byInbox[b.id] || {sent: 0}) : null;
  const act = (label, call, cls) => `<button type="button" class="btn ghost sn-sm${cls || ''}" onclick="${call}" aria-label="${snEsc(label + ' ' + (b.email || ''))}">${snEsc(label)}</button>`;
  const id = snAttr(b.id);
  return `<tr>
    <td><b class="sn-mail">${snEsc(b.email)}</b>${b.display_name ? `<span class="sn-sub">${snEsc(b.display_name)}</span>` : ''}</td>
    <td><span class="pill ${w.tone} sn-chip">${snEsc(w.word)}</span></td>
    <td class="fig">${snEsc(snNum(b.daily_cap))}</td>
    <td class="fig">${snEsc(snNum(mine ? mine.sent : null))}</td>
    <td class="fig">${snEsc(snNum(b.sent_total))}</td>
    <td class="fig">${snEsc(snNum(b.reply_total))}</td>
    <td class="fig">${snEsc(snNum(b.bounce_total))}</td>
    <td class="sn-lasterr">${b.last_error ? snEsc(b.last_error) : ''}</td>
    <td class="sn-acts">${b.state === 'paused' ? act('Resume', `snPause(${id},false,this)`) : act('Pause', `snPause(${id},true,this)`)}${act('Replace password', `snReplaceOpen(${id})`)}${act('Remove', `snRemoveInbox(${id},this)`)}</td>
  </tr>`;
}

function snInboxesHtml(){
  if (sn.errs.inboxes) return `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.inboxes)}</b></div>`;
  if (sn.inboxes === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.inboxes.length) {
    return `<div class="card sn-pad"><b>No inboxes yet.</b><p>Add your first Gmail inbox below.</p></div>${snNoteHtml('inboxes')}`;
  }
  const by = {};
  for (const b of sn.inboxes) { if (b) (by[snGroupOf(b)] || (by[snGroupOf(b)] = [])).push(b); }
  const body = SN_GROUPS.filter(g => g === 'active' || (by[g] && by[g].length)).map(g => {
    const rows = by[g] || [];
    return `<tbody><tr class="sn-grp"><th colspan="9" scope="colgroup">${snEsc(snGroupTitle(g, rows.length))}</th></tr>${
      rows.length ? rows.map(snInboxRow).join('')
        : `<tr><td colspan="9" class="sn-quiet">None sending yet.</td></tr>`}</tbody>`;
  }).join('');
  return `<div class="sn-scroll"><table class="sn-tab">
    <thead><tr><th scope="col">Inbox</th><th scope="col">State</th><th scope="col">Cap today</th><th scope="col">Sent today</th><th scope="col">Sent in all</th><th scope="col">Replies</th><th scope="col">Bounces</th><th scope="col">Last error</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
    ${body}</table></div>${snNoteHtml('inboxes')}`;
}

/* The form. Its HTML depends on nothing the re-read changes, so it is never
   redrawn under somebody's typing. The password field is drawn empty, always:
   there is no value to draw. */
function snInboxFormHtml(){
  const b = sn.replaceFor && sn.inboxes ? sn.inboxes.find(x => x && String(x.id) === String(sn.replaceFor)) : null;
  const pass = `<div class="field"><label for="snInPass">App password (16 letters, from Google)</label><input id="snInPass" name="sn-app-password" type="password" autocomplete="new-password" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="snInHelp"></div>`;
  const help = `<ol class="sn-help" id="snInHelp">
      <li>In that Google account, switch on 2-Step Verification.</li>
      <li>Open myaccount.google.com/apppasswords and make an app password.</li>
      <li>Paste the 16 letters here. They are never shown again.</li>
    </ol>`;
  if (b) {
    return `<form class="card sn-form" onsubmit="return snAddInbox(event)" autocomplete="off">
      <h4>Replace the password for ${snEsc(b.email)}</h4>
      ${help}${pass}
      <div class="sn-act"><button type="submit" class="btn" id="snInBtn">Replace the password</button><button type="button" class="btn ghost" onclick="snReplaceClose()">Cancel</button></div>
    </form>`;
  }
  return `<form class="card sn-form" onsubmit="return snAddInbox(event)" autocomplete="off">
    <h4>Add an inbox</h4>
    ${help}
    <div class="field row2">
      <div><label for="snInEmail">Gmail address</label><input id="snInEmail" type="email" autocomplete="off" placeholder="name@gmail.com"></div>
      <div><label for="snInName">From name</label><input id="snInName" type="text" autocomplete="off" maxlength="120"></div>
    </div>
    ${pass}
    <p class="sn-hint">Gmail only.</p>
    <div class="sn-act"><button type="submit" class="btn" id="snInBtn">Add this inbox</button></div>
  </form>`;
}

/* Add an inbox, or replace the password of one. The password lives in ONE
   local variable for the length of this call and nowhere else.
   Nobody is asked how old the account is any more: the engine reads the
   mailbox and works that out. A new inbox goes in as the cautious middle
   ('dormant': it warms up first) until the engine has looked. */
function snAddInbox(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  coreOnce('sn:addInbox', async () => {
    const field = snEl('snInPass');
    let pass = field ? String(field.value == null ? '' : field.value) : '';
    if (field) field.value = '';              /* read once; the field is empty from here on */
    const old = sn.replaceFor && sn.inboxes ? sn.inboxes.find(x => x && String(x.id) === String(sn.replaceFor)) : null;
    const email = (old ? String(old.email || '') : snVal('snInEmail')).toLowerCase();
    const args = {p_email: email, p_app_password: '', p_display_name: old ? '' : snVal('snInName'),
      p_age_class: old ? (old.age_class || 'aged') : 'dormant',
      p_created_on: old ? (old.account_created_on || null) : null};
    if (!email) { pass = ''; return snSay('inboxForm', 'Write the Gmail address first.', true); }
    if (!pass.trim()) { pass = ''; return snSay('inboxForm', 'Paste the 16-letter app password.', true); }
    args.p_app_password = pass;
    const r = await snRun(() => sb.rpc('sender_add_inbox', args));
    /* the database's own sentence, as it is — minus the password, if it were ever in it */
    const said = r.ok ? '' : snScrub(r.error, pass);
    args.p_app_password = ''; pass = '';
    if (!r.ok) return snSay('inboxForm', said, true);
    for (const id of ['snInEmail', 'snInName']) { const e = snEl(id); if (e) e.value = ''; }
    sn.replaceFor = '';
    snSay('inboxForm', old ? email + ': password replaced.'
      : email + ' added. It is checked first, then starts when it is ready.', false);
    snKick();
    return r;
  }, snEl('snInBtn'));
  return false;
}

function snReplaceOpen(id){
  sn.replaceFor = String(id || '');
  sn.note.inboxForm = null;
  snPaint(true);
  const f = snEl('snInPass');
  if (f && typeof f.focus === 'function') { try { f.focus(); } catch (e) {} }
}
function snReplaceClose(){ sn.replaceFor = ''; sn.note.inboxForm = null; snPaint(true); }

function snPause(id, paused, btn){
  return coreOnce('sn:pause:' + id, async () => {
    const r = await snRun(() => sb.rpc('sender_pause_inbox', {p_id: id, p_paused: !!paused}));
    snSay('inboxes', r.ok ? (paused ? 'Paused. It sends nothing until you resume it.' : 'Resumed.') : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, btn);
}

function snRemoveInbox(id, btn){
  const b = (sn.inboxes || []).find(x => x && String(x.id) === String(id));
  const who = b ? b.email : 'this inbox';
  if (typeof confirm === 'function' && !confirm('Remove ' + who + '? Its app password is deleted and it stops sending. What it already sent stays in the counts.')) return Promise.resolve(snErr('Left alone.'));
  return coreOnce('sn:remove:' + id, async () => {
    const r = await snRun(() => sb.rpc('sender_remove_inbox', {p_id: id}));
    if (r.ok && String(sn.replaceFor) === String(id)) sn.replaceFor = '';
    snSay('inboxes', r.ok ? who + ' removed.' : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, btn);
}

/* ===================== 3. LEADS ===================== */

/* ---- the CSV reader ------------------------------------------------
   Small on purpose, and ours: no library is loaded for it. It reads what a
   spreadsheet's "Download as CSV" writes — quoted fields, commas and line
   breaks inside quotes, a doubled quote for a quote, Windows line ends, and
   the invisible mark (BOM) Excel puts first. Blank lines are skipped. */

/* Which character separates the columns: the commonest of comma, semicolon
   and tab on the header line, outside quotes. Excel in much of Europe writes
   semicolons and still calls the file .csv. */
function snCsvDelim(text){
  const n = {',': 0, ';': 0, '\t': 0};
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') q = !q;
    else if (!q && (c === '\n' || c === '\r')) { if (n[','] + n[';'] + n['\t'] > 0 || i > 0) break; }
    else if (!q && c in n) n[c]++;
  }
  return n[';'] > n[','] && n[';'] >= n['\t'] ? ';' : (n['\t'] > n[','] ? '\t' : ',');
}

/* Text -> rows of fields. Never throws. */
function snCsvParse(text){
  let s = String(text == null ? '' : text);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  const d = snCsvDelim(s);
  const rows = [];
  let row = [], cell = '', q = false, quoted = false;
  const endCell = () => { row.push(quoted ? cell : cell.trim()); cell = ''; quoted = false; };
  const endRow = () => {
    endCell();
    if (row.some(c => c !== '')) rows.push(row);   /* a blank line is not a lead */
    row = [];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"' && cell.trim() === '') { q = true; quoted = true; cell = ''; }
    else if (c === d) endCell();
    else if (c === '\r') { if (s[i + 1] === '\n') i++; endRow(); }
    else if (c === '\n') endRow();
    else if (!quoted) cell += c;   /* stray text after a closing quote is dropped */
  }
  if (cell !== '' || row.length) endRow();
  return rows.map(r => r.map(c => String(c).trim()));
}

/* How people spell the columns we know. Compared with everything but letters
   and digits removed, so 'First Name', 'first_name' and 'FIRSTNAME' are one. */
const SN_CSV_ALIASES = {
  email: ['email', 'emailaddress', 'mail', 'workemail', 'contactemail', 'emailid'],
  first_name: ['firstname', 'first', 'fname', 'givenname', 'forename'],
  last_name: ['lastname', 'last', 'lname', 'surname', 'familyname'],
  company: ['company', 'companyname', 'organization', 'organisation', 'organizationname', 'business', 'businessname', 'account', 'accountname'],
  title: ['title', 'jobtitle', 'position', 'role', 'jobrole'],
  website: ['website', 'url', 'domain', 'web', 'site', 'companywebsite', 'companydomain', 'companyurl', 'websiteurl'],
};
const SN_CSV_FULLNAME = ['name', 'fullname', 'contactname', 'contact'];
const SN_FIELD_WORD = {email: 'Email', first_name: 'First name', last_name: 'Last name', company: 'Company',
  title: 'Job title', website: 'Website'};

/* A header nobody recognises becomes the key of a custom field: lower case,
   words joined by underscores, 40 characters at most (the database's limit). */
function snCsvSnake(h){
  return String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40).replace(/_+$/, '');
}

/* The header row -> where each column goes. Each known field is taken by the
   first column that spells it; a second one is kept as a custom field. */
function snCsvMap(headers){
  const taken = {}, out = [];
  const used = new Set(Object.keys(SN_CSV_ALIASES));
  (headers || []).forEach((h, i) => {
    const flat = String(h == null ? '' : h).toLowerCase().replace(/[^a-z0-9]+/g, '');
    let to = '';
    for (const k of Object.keys(SN_CSV_ALIASES)) { if (!taken[k] && SN_CSV_ALIASES[k].includes(flat)) { to = k; break; } }
    if (to) { taken[to] = true; out.push({header: String(h), to, known: true}); return; }
    if (!taken.__full && SN_CSV_FULLNAME.includes(flat)) { taken.__full = true; out.push({header: String(h), to: '__full', known: true}); return; }
    let key = snCsvSnake(h) || ('column_' + (i + 1));
    let n = 2; const base = key;
    while (used.has(key)) key = base.slice(0, 37) + '_' + (n++);
    used.add(key);
    out.push({header: String(h), to: key, known: false});
  });
  /* a 'Name' column only fills first and last name when the file has neither */
  for (const m of out) { if (m.to === '__full' && (taken.first_name || taken.last_name)) { m.to = 'name'; m.known = false; } }
  return out;
}

/* A pasted or uploaded list -> the leads in it, or one sentence about why not.
   Pure. {ok, error, map, rows, noEmail, repeats} */
function snCsvRead(text){
  const table = snCsvParse(text);
  const bad = (error) => ({ok: false, error, map: [], rows: [], noEmail: 0, repeats: 0});
  if (!table.length) return bad('There is nothing to read. Paste the list with its first row as the column names.');
  const map = snCsvMap(table[0]);
  if (!map.some(m => m.to === 'email')) {
    if (table[0].some(c => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c))) {
      return bad('The first row looks like a lead, not column names. Add a first row that names the columns, for example: email, first name, company.');
    }
    return bad('This list has no email column. The first row must be the column names, and one of them must be Email.');
  }
  if (table.length < 2) return bad('The list has column names but no leads under them.');
  const rows = [], seen = new Set();
  let noEmail = 0, repeats = 0;
  for (const line of table.slice(1)) {
    const lead = {};
    map.forEach((m, i) => {
      const v = String(line[i] == null ? '' : line[i]).trim();
      if (!v) return;
      if (m.to === '__full') {
        const at = v.indexOf(' ');
        lead.first_name = at < 0 ? v : v.slice(0, at);
        if (at >= 0) lead.last_name = v.slice(at + 1).trim();
      } else lead[m.to] = v;
    });
    const email = String(lead.email || '').toLowerCase();
    if (!email) { noEmail++; continue; }
    if (seen.has(email)) { repeats++; continue; }
    seen.add(email);
    lead.email = email;
    rows.push(lead);
  }
  if (!rows.length) return bad('No row in this list has an email address in it.');
  return {ok: true, error: '', map, rows, noEmail, repeats};
}

function snMapWord(m){
  if (m.to === '__full') return 'First name and last name (split at the first space)';
  if (m.known) return SN_FIELD_WORD[m.to] || m.to;
  return 'Extra field, written {{' + m.to + '}} in a message';
}

/* The pasted text or the chosen file, checked and shown before anything is sent. */
function snCsvCheck(text, name){
  const c = snCsvRead(text);
  c.name = String(name || ''); c.result = null; c.done = 0; c.busy = false; c.total = c.rows.length;
  sn.csv = c;
  sn.note.csv = null;
  const batch = snEl('snBatch');
  if (c.ok && batch && !String(batch.value || '').trim()) {
    batch.value = (c.name.replace(/\.[A-Za-z0-9]+$/, '') || 'Added ' + snDay(Date.now(), snTz())).slice(0, 120);
  }
  snPaint(true);
  return c;
}
function snCsvPaste(){
  const box = snEl('snCsvText');
  return snCsvCheck(box ? box.value : '', '');
}
function snCsvFile(input){
  const f = input && input.files && input.files[0];
  if (!f) return Promise.resolve(null);
  if (Number(f.size) > SN_FILE_MAX) {
    sn.csv = {ok: false, error: 'That file is larger than 8 MB. Split it into smaller lists.', map: [], rows: [], noEmail: 0, repeats: 0};
    snPaint(true);
    return Promise.resolve(sn.csv);
  }
  return Promise.resolve().then(() => f.text()).then(t => snCsvCheck(t, f.name), () => {
    sn.csv = {ok: false, error: 'That file could not be read. Save it again as CSV and try once more.', map: [], rows: [], noEmail: 0, repeats: 0};
    snPaint(true);
    return sn.csv;
  });
}
function snCsvClear(){
  sn.csv = null; sn.note.csv = null;
  for (const id of ['snCsvText', 'snCsvFile', 'snBatch']) { const e = snEl(id); if (e) e.value = ''; }
  snPaint(true);
}

function snResultWords(t){
  return snNum(t.added) + ' added, ' + snNum(t.duplicates) + ' already here, ' + snNum(t.invalid) +
    ' not a valid address, ' + snNum(t.suppressed) + ' on the do-not-email list.';
}

/* The check, the preview and the totals. Drawn from sn.csv alone. */
function snCsvHtml(){
  const c = sn.csv;
  if (!c) return snNoteHtml('csv');
  if (!c.ok) return `<div class="card sn-pad" role="alert"><b>${snEsc(c.error)}</b></div>`;
  if (c.result) {
    return `<div class="card sn-pad" role="status"><b>Import finished${c.result.stopped ? ' early' : ''}.</b>
      <p>${snEsc(snResultWords(c.result))}</p>${c.result.stopped ? `<p class="sn-bad">${snEsc(c.result.stopped)}</p>` : ''}
      <div class="sn-act"><button type="button" class="btn ghost" onclick="snCsvClear()">Add another list</button></div></div>`;
  }
  const cols = ['email', 'first_name', 'last_name', 'company', 'title', 'website'];
  const extras = c.map.filter(m => !m.known).map(m => m.to);
  const left = [];
  if (c.noEmail) left.push(snNum(c.noEmail) + (c.noEmail === 1 ? ' row had no email and was left out' : ' rows had no email and were left out'));
  if (c.repeats) left.push(snNum(c.repeats) + (c.repeats === 1 ? ' repeat inside the list was left out' : ' repeats inside the list were left out'));
  return `<div class="card sn-pad">
    <b>${snEsc(snNum(c.total))} ${c.total === 1 ? 'lead' : 'leads'} ready to import${c.name ? ' from ' + snEsc(c.name) : ''}.</b>
    ${left.length ? `<p>${snEsc(left.join('; ') + '.')}</p>` : ''}
    <div class="sn-scroll"><table class="sn-tab sn-map"><caption>Where each column goes</caption>
      <thead><tr><th scope="col">Column in your list</th><th scope="col">Goes to</th></tr></thead>
      <tbody>${c.map.map(m => `<tr><td>${snEsc(m.header)}</td><td>${snEsc(snMapWord(m))}</td></tr>`).join('')}</tbody></table></div>
    <div class="sn-scroll"><table class="sn-tab"><caption>The first ${Math.min(5, c.rows.length)} of them</caption>
      <thead><tr>${cols.map(k => `<th scope="col">${snEsc(SN_FIELD_WORD[k])}</th>`).join('')}${extras.length ? '<th scope="col">Extra fields</th>' : ''}</tr></thead>
      <tbody>${c.rows.slice(0, 5).map(r => `<tr>${cols.map(k => `<td>${snEsc(r[k] || '')}</td>`).join('')}${
        extras.length ? `<td>${snEsc(extras.filter(k => r[k]).map(k => k + ': ' + r[k]).join(', '))}</td>` : ''}</tr>`).join('')}</tbody></table></div>
    <div class="sn-act"><button type="button" class="btn" id="snImportBtn" onclick="snImport(this)"${c.busy ? ' disabled' : ''}>Import ${snEsc(snNum(c.total))} ${c.total === 1 ? 'lead' : 'leads'}</button>
      <button type="button" class="btn ghost" onclick="snCsvClear()"${c.busy ? ' disabled' : ''}>Cancel</button>
      ${c.busy ? `<span class="sn-note" role="status">Importing… ${snEsc(snNum(c.done))} of ${snEsc(snNum(c.total))}</span>` : ''}</div>
    ${snNoteHtml('csv')}
  </div>`;
}

/* Send the checked list to the database, a thousand at a time. A chunk that
   fails stops the run and says how far it got: what went in stays in, and
   importing the same list again only skips those as already here. */
function snImport(btn){
  return coreOnce('sn:import', async () => {
    const c = sn.csv;
    if (!c || !c.ok || !c.rows.length || c.result) return snErr('There is no checked list to import.');
    const batch = (snVal('snBatch') || c.name.replace(/\.[A-Za-z0-9]+$/, '') || 'Added ' + snDay(Date.now(), snTz())).slice(0, 120);
    const t = {rows: 0, added: 0, duplicates: 0, invalid: 0, suppressed: 0, stopped: ''};
    c.busy = true; c.done = 0; snPaint(true);
    for (let i = 0; i < c.rows.length; i += SN_CHUNK) {
      const chunk = c.rows.slice(i, i + SN_CHUNK);
      const r = await snRun(() => sb.rpc('sender_import_leads', {p_rows: chunk, p_batch: batch}));
      if (sn.csv !== c) return snErr('The list was put away before it finished.');
      if (!r.ok) { t.stopped = 'It stopped after ' + snNum(c.done) + ' of ' + snNum(c.total) + ': ' + r.error; break; }
      const d = r.data || {};
      for (const k of ['rows', 'added', 'duplicates', 'invalid', 'suppressed']) t[k] += Number(d[k]) || 0;
      c.done = Math.min(i + chunk.length, c.total);
      snPaint(true);
    }
    c.busy = false; c.result = t; c.rows = [];   /* the list itself is not kept once it is in */
    for (const id of ['snCsvText', 'snCsvFile']) { const e = snEl(id); if (e) e.value = ''; }
    snPaint(true);
    snKick();
    return t.stopped ? snErr(t.stopped) : snOk(t);
  }, btn);
}

function snLeadFormHtml(){
  return `<div class="card sn-form">
    <h4>Add leads</h4>
    <p class="sn-hint">The first row must be the column names. Only an email column is needed.</p>
    <div class="field"><label for="snCsvFile">Pick a .csv file</label><input id="snCsvFile" type="file" accept=".csv,text/csv,text/plain" onchange="snCsvFile(this)"></div>
    <div class="field"><label for="snCsvText">or paste the list here</label><textarea id="snCsvText" rows="5" spellcheck="false" placeholder="email,first name,company"></textarea></div>
    <div class="field"><label for="snBatch">Name for this list</label><input id="snBatch" type="text" maxlength="120" autocomplete="off"></div>
    <div class="sn-act"><button type="button" class="btn ghost" onclick="snCsvPaste()">Check the pasted list</button></div>
  </div>`;
}

function snLeadRow(l){
  const st = String(l.status || '');
  const name = [l.first_name, l.last_name].filter(Boolean).join(' ');
  return `<tr>
    <td class="sn-mail">${snEsc(l.email)}</td>
    <td>${snEsc(name)}</td>
    <td>${snEsc(l.company || '')}</td>
    <td><span class="pill ${SN_LEAD_TONE[st] || 'grey'}">${snEsc(SN_LEAD_WORD[st] || st || SN_DASH)}</span>${l.skip_reason ? `<span class="sn-sub">${snEsc(l.skip_reason)}</span>` : ''}</td>
    <td>${snEsc(l.batch || '')}</td>
    <td class="fig">${snEsc(snWhen(l.added_at, snTz()))}</td>
  </tr>`;
}

function snLeadsHtml(){
  const verify = `<p class="sn-verify"><b>Upload verified lists only.</b> Addresses are not checked here, and bounces get inboxes banned.</p>`;
  if (sn.errs.leads) return verify + `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.leads)}</b></div>`;
  if (sn.leads === null) return verify + `<div class="card view-loading" role="status">Looking…</div>`;
  const counts = sn.counts || {};
  const chips = `<dl class="sn-nums sn-leadnums" aria-label="Leads by status">${Object.keys(SN_LEAD_WORD).map(k =>
    `<div class="sn-num"><dt>${snEsc(SN_LEAD_WORD[k])}</dt><dd class="fig">${snEsc(snNum(counts[k]))}</dd></div>`).join('')}</dl>`;
  const table = sn.leads.length
    ? `<div class="sn-scroll"><table class="sn-tab"><caption>The latest ${sn.leads.length} added</caption>
        <thead><tr><th scope="col">Email</th><th scope="col">Name</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col">List</th><th scope="col">Added</th></tr></thead>
        <tbody>${sn.leads.map(snLeadRow).join('')}</tbody></table></div>
       <div class="sn-act"><button type="button" class="btn ghost" onclick="snClearUnsent(this)">Remove unsent leads</button></div>`
    : `<div class="card sn-pad"><b>No leads yet.</b></div>`;
  return verify + chips + table + snNoteHtml('leads');
}

function snClearUnsent(btn){
  const n = sn.counts ? sn.counts.new : null;
  const ask = 'Remove ' + (n == null ? 'every lead' : 'the ' + snNum(n) + (n === 1 ? ' lead' : ' leads')) +
    ' still waiting? Leads already emailed stay. This cannot be undone.';
  if (typeof confirm === 'function' && !confirm(ask)) return Promise.resolve(snErr('Left alone.'));
  return coreOnce('sn:clear', async () => {
    const r = await snRun(() => sb.rpc('sender_clear_unsent_leads', {p_batch: null}));
    const took = Number(r.data);
    snSay('leads', r.ok ? (Number.isFinite(took) ? snNum(took) + (took === 1 ? ' unsent lead removed.' : ' unsent leads removed.') : 'Unsent leads removed.') : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, btn);
}

/* ---- the do-not-email list ---------------------------------------- */

/* What somebody typed -> the row to store, or ''. An address, or a whole
   domain written @domain.com (a bare domain.com is read as that). */
function snSuppKey(v){
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return s;
  if (/^@?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return s[0] === '@' ? s : '@' + s;
  return '';
}

function snSuppHtml(){
  const form = `<form class="sn-inline" onsubmit="return snSuppAdd(event)">
      <label for="snSuppIn">Never email this address or domain</label>
      <div class="sn-inline-row"><input id="snSuppIn" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="200" placeholder="name@company.com or @company.com">
      <button type="submit" class="btn ghost" id="snSuppBtn">Add</button></div>
    </form>`;
  if (sn.errs.supp) return form + `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.supp)}</b></div>`;
  if (sn.supp === null) return form + `<div class="card view-loading" role="status">Looking…</div>`;
  const list = sn.supp.length
    ? `<ul class="sn-list">${sn.supp.map(x => `<li><span class="sn-mail">${snEsc(x.email)}</span><span class="sn-sub">${snEsc(x.reason || '')}</span>
        <button type="button" class="btn ghost sn-sm" onclick="snSuppRemove(${snAttr(x.email)},this)" aria-label="${snEsc('Take ' + x.email + ' off the do-not-email list')}">Take off</button></li>`).join('')}</ul>${
        sn.supp.length >= 200 ? '<p class="sn-hint">Showing the latest 200.</p>' : ''}`
    : `<p class="sn-quiet">Nobody is on the do-not-email list yet.</p>`;
  return form + list + snNoteHtml('supp');
}

function snSuppAdd(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  coreOnce('sn:suppAdd', async () => {
    const key = snSuppKey(snVal('snSuppIn'));
    if (!key) return snSay('supp', 'Write an email address, or a domain as @company.com.', true);
    const r = await snRun(() => sb.from('sender_suppressions').insert({email: key, reason: 'Added by you'}));
    if (r.ok) { const e = snEl('snSuppIn'); if (e) e.value = ''; }
    snSay('supp', r.ok ? key + ' will not be emailed.' : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, snEl('snSuppBtn'));
  return false;
}

function snSuppRemove(email, btn){
  return coreOnce('sn:suppDel:' + email, async () => {
    const r = await snRun(() => sb.from('sender_suppressions').delete().eq('email', email));
    snSay('supp', r.ok ? email + ' taken off the list.' : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, btn);
}

/* ===================== 4. MESSAGES ===================== */

/* Words spam filters weigh. A warning, never a block: the owner decides. */
const SN_SPAM_WORDS = ['free', 'guarantee', 'guaranteed', 'act now', 'limited time', 'risk-free', 'risk free',
  'no obligation', 'click here', 'buy now', 'order now', 'winner', 'cash', 'urgent', 'cheap', 'earn money',
  'make money', 'double your', '100%', 'once in a lifetime', 'special offer', 'best price'];

/* Roughly how many words the longest version of a message has: each {a|b}
   counts as its longest choice, each {{variable}} as one word. */
function snWordCount(body){
  let s = String(body == null ? '' : body).replace(/\{\{[^{}]*\}\}/g, 'word');
  for (let i = 0; i < 20 && /\{[^{}]*\}/.test(s); i++) {
    s = s.replace(/\{([^{}]*)\}/g, (m, inner) => inner.split('|').reduce((a, b) => b.length > a.length ? b : a, ''));
  }
  const w = s.trim().split(/\s+/).filter(Boolean);
  return w.length;
}

/* What might hurt this message, as sentences. Pure. Warnings, not blocks. */
function snMsgWarnings(subject, body){
  const sub = String(subject == null ? '' : subject), text = String(body == null ? '' : body);
  const out = [];
  if (/https?:\/\/|\bwww\./i.test(text) || /(^|[^@\w.-])[a-z0-9-]+\.(com|net|org|io|co|ai|app|dev|biz|info)(\/|\b)/i.test(text)) {
    out.push('There is a link in the body. A link in a first cold email is one of the commonest reasons it lands in spam.');
  }
  const words = snWordCount(text);
  if (words > 120) out.push('About ' + words + ' words. Short emails get more replies; aim for under 120.');
  const letters = sub.replace(/\{\{[^{}]*\}\}/g, '').replace(/[^A-Za-z]/g, '');
  if (letters.length >= 4 && letters === letters.toUpperCase()) out.push('The subject is ALL CAPITALS, which reads as shouting and trips spam filters.');
  const both = (sub + '\n' + text).toLowerCase();
  const hit = SN_SPAM_WORDS.filter(w => new RegExp('(^|[^a-z0-9])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])').test(both));
  if (hit.length) out.push('Words spam filters watch for: ' + hit.map(w => '“' + w + '”').join(', ') + '.');
  const bare = [...new Set([...(sub + '\n' + text).matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map(m => m[1]))];
  if (bare.length) {
    out.push('A lead with no ' + bare.join(' or ') + ' is skipped for this message. Give a fallback like {{' + bare[0] + '|there}} to send to them anyway.');
  }
  return out;
}

/* The person the preview is written to. Not a real lead. Extra fields are
   borrowed from the newest lead that has any, so {{a_custom_field}} shows. */
function snSampleLead(){
  const withExtra = (sn.leads || []).find(l => l && l.custom && typeof l.custom === 'object' && Object.keys(l.custom).length);
  return {email: 'maya@northwinddental.example', first_name: 'Maya', last_name: 'Chen', company: 'Northwind Dental',
    title: 'Practice Manager', website: 'northwinddental.example', custom: withExtra ? Object.assign({}, withExtra.custom) : {}};
}

/* The same numbers for the same seed, so the preview does not reshuffle
   itself every time the screen re-reads. */
function snRand(seed){
  let a = (Number(seed) || 1) >>> 0;
  return function(){
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* What the email under the message says: the opt-out line, then the address. */
function snFooter(){
  const s = sn.settings || {};
  if (typeof snbFooter === 'function') { try { return String(snbFooter(s) || ''); } catch (e) { /* fall through */ } }
  return [s.optout_line, s.postal_address].map(x => String(x || '').trim()).filter(Boolean).join('\n');
}

/* One version of the message, as a lead would get it. The brain's own
   renderer does it when its file is loaded; without it the text is shown as
   written, and says so. Pure. {subject, body, skip, plain} */
function snPreview(subject, body, seed){
  const tpl = {subject: String(subject == null ? '' : subject), body: String(body == null ? '' : body)};
  if (typeof snbRender === 'function') {
    try {
      const out = snbRender(tpl, snSampleLead(), snRand(seed));
      if (out && out.skip) return {subject: '', body: '', skip: String(out.skip), plain: false};
      if (out && (out.subject != null || out.body != null)) return {subject: String(out.subject || ''), body: String(out.body || ''), skip: '', plain: false};
    } catch (e) { /* fall through to the plain text */ }
  }
  return {subject: tpl.subject, body: tpl.body, skip: '', plain: true};
}

/* What is in the form right now, or the saved message when there is no form. */
function snMsgDraft(){
  const sub = snEl('snMsgSubject'), body = snEl('snMsgBody');
  if (sub && body) return {subject: String(sub.value || ''), body: String(body.value || '')};
  const m = sn.msgEdit ? (sn.messages || []).find(x => x && String(x.id) === String(sn.msgEdit)) : null;
  return {subject: m ? String(m.subject || '') : '', body: m ? String(m.body || '') : ''};
}

function snMsgPreviewHtml(){
  if (sn.msgEdit === null) return '';
  const d = snMsgDraft();
  if (!d.subject.trim() && !d.body.trim()) {
    return `<div class="card sn-pad sn-preview"><b>Preview</b><p class="sn-quiet">Start writing to see it.</p></div>`;
  }
  const p = snPreview(d.subject, d.body, sn.seed);
  const warns = snMsgWarnings(d.subject, d.body);
  const foot = snFooter();
  const lead = snSampleLead();
  const mail = p.skip
    ? `<p class="sn-bad" role="status">A lead like this one would be skipped: ${snEsc(p.skip)}.</p>`
    : `<p class="sn-prev-sub"><span class="sn-sub">Subject</span>${snEsc(p.subject)}</p><pre class="sn-prev-body">${snEsc(p.body)}${foot ? '\n\n' + snEsc(foot) : ''}</pre>`;
  return `<div class="card sn-pad sn-preview">
    <div class="sn-prev-head"><b>Preview</b><span class="sn-sub">to a made-up lead: ${snEsc(lead.first_name + ' ' + lead.last_name + ', ' + lead.company)}</span>
      ${p.plain ? '' : `<button type="button" class="btn ghost sn-sm" onclick="snPreviewAgain()">Show another version</button>`}</div>
    ${p.plain ? `<p class="sn-hint">Shown as written: the {choices} and {{names}} are not filled in here.</p>` : ''}
    ${mail}
    ${warns.length ? `<ul class="sn-soft" aria-label="Things to look at">${warns.map(w => `<li>${snEsc(w)}</li>`).join('')}</ul>` : ''}
  </div>`;
}
function snPreviewAgain(){ sn.seed = (sn.seed % 100000) + 1; snPaintOne('snMsgPreviewHost'); }
function snMsgTyped(){ snPaintOne('snMsgPreviewHost'); }

function snMsgsHtml(){
  if (sn.errs.messages) return `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.messages)}</b></div>`;
  if (sn.messages === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  const add = sn.msgEdit === null ? `<div class="sn-act"><button type="button" class="btn" onclick="snMsgOpen('')">Write a new message</button></div>` : '';
  if (!sn.messages.length) {
    return `<div class="card sn-pad"><b>No messages yet.</b><p>Write two or three versions of the same email; each lead gets one of them.</p></div>${add}${snNoteHtml('messages')}`;
  }
  const rows = sn.messages.map(m => {
    const id = snAttr(m.id);
    return `<tr>
      <td><b>${snEsc(m.name)}</b><span class="sn-sub">${snEsc(m.subject)}</span></td>
      <td><label class="sn-check"><input type="checkbox"${m.active ? ' checked' : ''} onchange="snMsgActive(${id},this.checked,this)" aria-label="${snEsc('Send ' + (m.name || 'this message'))}"> <span>${m.active ? 'In use' : 'Not in use'}</span></label></td>
      <td class="fig">${snEsc(snNum(m.sent_total))}</td>
      <td class="fig">${snEsc(snNum(m.reply_total))}</td>
      <td class="sn-acts"><button type="button" class="btn ghost sn-sm" onclick="snMsgOpen(${id})" aria-label="${snEsc('Edit ' + (m.name || 'this message'))}">Edit</button><button type="button" class="btn ghost sn-sm" onclick="snMsgDelete(${id},this)" aria-label="${snEsc('Delete ' + (m.name || 'this message'))}">Delete</button></td>
    </tr>`;
  }).join('');
  return `<div class="sn-scroll"><table class="sn-tab">
    <thead><tr><th scope="col">Message</th><th scope="col">In use</th><th scope="col">Sent</th><th scope="col">Replies</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
    <tbody>${rows}</tbody></table></div>${add}${snNoteHtml('messages')}`;
}

function snMsgFormHtml(){
  if (sn.msgEdit === null) return '';
  const m = sn.msgEdit ? (sn.messages || []).find(x => x && String(x.id) === String(sn.msgEdit)) : null;
  const v = m || {name: '', subject: '', body: '', active: true};
  return `<form class="card sn-form" onsubmit="return snMsgSave(event)">
    <h4>${m ? 'Edit ' + snEsc(m.name) : 'A new message'}</h4>
    <div class="field"><label for="snMsgName">Name (only you see it)</label><input id="snMsgName" type="text" maxlength="120" autocomplete="off" value="${snEsc(v.name)}"></div>
    <div class="field"><label for="snMsgSubject">Subject</label><input id="snMsgSubject" type="text" maxlength="200" autocomplete="off" value="${snEsc(v.subject)}" oninput="snMsgTyped()"></div>
    <div class="field"><label for="snMsgBody">Body (plain text)</label><textarea id="snMsgBody" rows="10" maxlength="5000" aria-describedby="snMsgHelp" oninput="snMsgTyped()">${snEsc(v.body)}</textarea></div>
    <div id="snMsgHelp" class="sn-hint">
      <p><span class="fig">{{first_name|there}}</span> is the lead’s first name, or “there” when there is none. Also <span class="fig">{{last_name}}</span>, <span class="fig">{{company}}</span>, <span class="fig">{{title}}</span>, <span class="fig">{{website}}</span> and any extra column in your list.</p>
      <p><span class="fig">{Hi|Hello|Hey}</span> picks one each time.</p>
      <p>The opt-out line and postal address are added for you.</p>
    </div>
    <label class="sn-check" for="snMsgOn"><input type="checkbox" id="snMsgOn"${v.active ? ' checked' : ''}> <span>Use this message when sending</span></label>
    <div class="sn-act"><button type="submit" class="btn" id="snMsgBtn">${m ? 'Save the changes' : 'Save this message'}</button><button type="button" class="btn ghost" onclick="snMsgClose()">Cancel</button></div>
    ${snNoteHtml('msgForm')}
  </form>`;
}

function snMsgOpen(id){
  sn.msgEdit = String(id || '');
  sn.note.msgForm = null; sn.note.messages = null;
  snPaint(true);
  const f = snEl('snMsgName');
  if (f && typeof f.focus === 'function') { try { f.focus(); } catch (e) {} }
}
function snMsgClose(){ sn.msgEdit = null; sn.note.msgForm = null; snPaint(true); }

/* What must be true before a message is saved. '' when it is fine. Pure. */
function snMsgCheck(f){
  const g = f || {};
  if (!String(g.name || '').trim()) return 'Give the message a name, so you can tell the versions apart.';
  if (!String(g.subject || '').trim()) return 'Write a subject.';
  if (!String(g.body || '').trim()) return 'Write the body.';
  if (String(g.name).trim().length > 120) return 'The name is too long (120 characters at most).';
  if (String(g.subject).trim().length > 200) return 'The subject is too long (200 characters at most).';
  if (String(g.body).length > 5000) return 'The body is too long (5,000 characters at most).';
  return '';
}

function snMsgSave(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  coreOnce('sn:msgSave', async () => {
    if (sn.msgEdit === null) return snErr('No message is open.');
    const bodyEl = snEl('snMsgBody'), onEl = snEl('snMsgOn');
    const f = {name: snVal('snMsgName'), subject: snVal('snMsgSubject'),
      body: bodyEl ? String(bodyEl.value || '').replace(/\r\n/g, '\n').trim() : '', active: onEl ? !!onEl.checked : true};
    const bad = snMsgCheck(f);
    /* said beside the list, not inside the form: redrawing the form to say it
       would throw away what was just typed */
    if (bad) return snSay('messages', bad, true);
    const id = sn.msgEdit;
    const r = id
      ? await snRun(() => sb.from('sender_messages').update(Object.assign({}, f, {updated_at: new Date().toISOString()})).eq('id', id).select().maybeSingle())
      : await snRun(() => sb.from('sender_messages').insert(f).select().maybeSingle());
    if (!r.ok) return snSay('messages', r.error, true);
    if (!r.data) return snSay('messages', 'Nothing was saved. Only the owner can change the messages.', true);
    sn.msgEdit = null;
    snSay('messages', '“' + f.name + '” saved' + (f.active ? ' and in use.' : ', not in use yet.'), false);
    snKick();
    return r;
  }, snEl('snMsgBtn'));
  return false;
}

function snMsgActive(id, on, box){
  return coreOnce('sn:msgOn:' + id, async () => {
    const r = await snRun(() => sb.from('sender_messages').update({active: !!on, updated_at: new Date().toISOString()}).eq('id', id).select().maybeSingle());
    const ok = r.ok && !!r.data;
    if (!ok && box) box.checked = !on;
    if (ok && sn.messages) sn.messages = sn.messages.map(m => m && String(m.id) === String(id) ? r.data : m);
    snSay('messages', ok ? (on ? 'In use.' : 'Not in use. It will not be sent.') : (r.ok ? 'Nothing was changed. Only the owner can change the messages.' : r.error), !ok);
    return r;
  });
}

function snMsgDelete(id, btn){
  const m = (sn.messages || []).find(x => x && String(x.id) === String(id));
  const name = m ? m.name : 'this message';
  if (typeof confirm === 'function' && !confirm('Delete “' + name + '”? Its sent and reply counts go with it.')) return Promise.resolve(snErr('Left alone.'));
  return coreOnce('sn:msgDel:' + id, async () => {
    const r = await snRun(() => sb.from('sender_messages').delete().eq('id', id));
    if (r.ok && String(sn.msgEdit) === String(id)) sn.msgEdit = null;
    snSay('messages', r.ok ? '“' + name + '” deleted.' : r.error, !r.ok);
    if (r.ok) snKick();
    return r;
  }, btn);
}

/* ===================== 5. RULES ===================== */

/* [column, label, lowest, highest, what it means]. The ranges are the
   database's own checks, so the form refuses what the database would. */
const SN_RULES = [
  ['active_target', 'Inboxes sending at once', 1, 200, 'How many inboxes send cold email at the same time. The rest wait in reserve.'],
  ['reserve_target', 'Inboxes to keep in reserve', 0, 200, 'Spare inboxes kept ready, so one that rests or is refused always has a replacement.'],
  ['aged_start', 'Start number: used for years', 1, 20, 'Emails a day an account that has been used for years starts on.'],
  ['dormant_start', 'Start number: old but not used lately', 1, 20, 'Emails a day an old, quiet account starts on once it has warmed up.'],
  ['new_start', 'Start number: new', 1, 20, 'Emails a day a new account starts on once it has warmed up.'],
  ['ceiling', 'Ceiling', 1, 20, 'The most any inbox sends in a day. 20 is the hard limit for free Gmail here; 15 is the safe default.'],
  ['grow_every_days', 'Grow every (days)', 1, 60, 'Past 10 a day, an inbox earns one more email a day only this often.'],
  ['work_days', 'Work days', 1, 60, 'Days in a row an inbox sends before it is rested.'],
  ['rest_days', 'Rest days', 1, 60, 'Days it rests before it goes back to the reserve.'],
];

function snHm(v){ const m = /^(\d{2}):(\d{2})/.exec(String(v || '')); return m ? m[1] + ':' + m[2] : ''; }

/* What must be true before the rules are saved. '' when they are fine. Pure. */
function snRulesCheck(f){
  const g = f || {};
  for (const [k, label, lo, hi] of SN_RULES) {
    const raw = String(g[k] == null ? '' : g[k]).trim();
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < lo || n > hi) return '“' + label + '” has to be a whole number from ' + lo + ' to ' + hi + '.';
  }
  for (const [k, label] of [['aged_start', 'used for years'], ['dormant_start', 'old but not used lately'], ['new_start', 'new']]) {
    if (Number(g[k]) > Number(g.ceiling)) return 'The start number for “' + label + '” cannot be above the ceiling.';
  }
  const hm = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (!hm.test(String(g.window_start || ''))) return 'The start of the sending window has to look like 09:00.';
  if (!hm.test(String(g.window_end || ''))) return 'The end of the sending window has to look like 17:00.';
  if (String(g.window_end) <= String(g.window_start)) return 'The sending window has to end after it starts.';
  if (!String(g.optout_line || '').trim()) return 'Write the opt-out line. Every email has to say how to stop getting them.';
  if (String(g.optout_line).trim().length > 300) return 'The opt-out line is too long (300 characters at most).';
  if (String(g.postal_address || '').trim().length > 300) return 'The postal address is too long (300 characters at most).';
  return '';
}

function snRulesHtml(){
  if (sn.errs.settings) return `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.settings)}</b></div>`;
  if (!sn.loaded) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.settings) return `<div class="card sn-pad"><b>The rules cannot be read from this account.</b></div>`;
  const s = sn.settings;
  const row = (id, label, help, field) => `<div class="sn-rule"><label for="${id}">${snEsc(label)}</label><div class="sn-rule-f">${field}<small id="${id}Help">${snEsc(help)}</small></div></div>`;
  const nums = SN_RULES.map(([k, label, lo, hi, help]) => row('snR_' + k, label, help,
    `<input id="snR_${k}" type="number" inputmode="numeric" min="${lo}" max="${hi}" step="1" value="${snEsc(s[k] == null ? '' : s[k])}" aria-describedby="snR_${k}Help" oninput="snRulesTyped()">`)).join('');
  const tz = snTzName(s.timezone || SN_TZ);
  return `<form class="card sn-form sn-rules" onsubmit="return snRulesSave(event)">
    ${nums}
    ${row('snR_window_start', 'Sending window starts', 'The earliest a cold email goes out, ' + tz + ' time.',
      `<input id="snR_window_start" type="time" value="${snEsc(snHm(s.window_start))}" aria-describedby="snR_window_startHelp" oninput="snRulesTyped()">`)}
    ${row('snR_window_end', 'Sending window ends', 'The latest a cold email goes out, ' + tz + ' time. Emails are spread across the window at uneven times.',
      `<input id="snR_window_end" type="time" value="${snEsc(snHm(s.window_end))}" aria-describedby="snR_window_endHelp" oninput="snRulesTyped()">`)}
    ${row('snR_optout_line', 'Opt-out line', 'Added under every email. It tells the reader how to stop getting them.',
      `<input id="snR_optout_line" type="text" maxlength="300" value="${snEsc(s.optout_line || '')}" aria-describedby="snR_optout_lineHelp" oninput="snRulesTyped()">`)}
    ${row('snR_postal_address', 'Postal address', 'Added under the opt-out line. US law (CAN-SPAM) expects a postal address in commercial email.',
      `<input id="snR_postal_address" type="text" maxlength="300" autocomplete="off" value="${snEsc(s.postal_address || '')}" aria-describedby="snR_postal_addressHelp" oninput="snRulesTyped()">`)}
    <div class="sn-act"><button type="submit" class="btn" id="snRulesBtn">Save the rules</button></div>
  </form>`;
}
function snRulesTyped(){ sn.rulesDirty = true; }

function snRulesSave(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  coreOnce('sn:rules', async () => {
    const f = {};
    for (const [k] of SN_RULES) f[k] = snVal('snR_' + k);
    for (const k of ['window_start', 'window_end', 'optout_line', 'postal_address']) f[k] = snVal('snR_' + k);
    f.window_start = snHm(f.window_start); f.window_end = snHm(f.window_end);
    const bad = snRulesCheck(f);
    if (bad) return snSay('rules', bad, true);
    const patch = {window_start: f.window_start, window_end: f.window_end, optout_line: f.optout_line, postal_address: f.postal_address};
    for (const [k] of SN_RULES) patch[k] = Number(f[k]);
    const r = await snSaveSettings(patch);
    if (r.ok) sn.rulesDirty = false;
    snSay('rules', r.ok ? 'Rules saved. They apply from the next day.' : r.error, !r.ok);
    return r;
  }, snEl('snRulesBtn'));
  return false;
}

/* ===================== 6. ACTIVITY (the diary the brain keeps) ===================== */

function snDiaryHtml(){
  if (sn.errs.events) return `<div class="card sn-pad" role="alert"><b>${snEsc(sn.errs.events)}</b></div>`;
  if (sn.events === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.events.length) return `<p class="sn-quiet">Nothing yet.</p>`;
  const tz = snTz();
  return `<ul class="sn-diary">${sn.events.map(e => `<li><span class="sn-when fig">${snEsc(snWhen(e && e.at, tz))}</span><span class="sn-what">${snEsc((e && e.detail) || String((e && e.kind) || '').replace(/_/g, ' '))}</span></li>`).join('')}</ul>
    <p class="sn-hint">Times are ${snEsc(snTzName(tz))} time.</p>`;
}

/* ===================== 7. EMAILS: every reply, everything sent ===================== */

/* The address of one of the inboxes already read, or '' (it may be gone). */
function snInboxMail(id){
  const b = (sn.inboxes || []).find(x => x && String(x.id) === String(id));
  return b ? String(b.email || '') : '';
}
/* How many replies nobody has opened yet. */
function snUnseen(){ return (sn.replies || []).filter(r => r && !r.seen_at).length; }

/* One email in a list. With a body it opens and shuts (a real <details>, so
   the keyboard works it); without one it is a plain line. `key` is what
   sn.open remembers it by, so a redraw leaves an open email open. */
function snMailRow(key, top, subject, meta, body, fresh){
  const line = `<span class="sn-mailwho">${top}</span><span class="sn-mailsub">${snEsc(subject || '(no subject)')}</span><span class="sn-mailmeta fig">${snEsc(meta)}</span>`;
  if (body == null) return `<li class="sn-mailrow"><div class="sn-mailline">${line}</div></li>`;
  return `<li class="sn-mailrow${fresh ? ' sn-unseen' : ''}"><details${sn.open[key] ? ' open' : ''} ontoggle="snMailToggle(${snAttr(key)},this.open)">
    <summary class="sn-mailline" id="${snEsc('snMail-' + key)}">${line}</summary>
    <pre class="sn-prev-body">${snEsc(body || '(no text)')}</pre></details></li>`;
}

function snRepliesHtml(){
  if (sn.replies === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.replies.length) return `<p class="sn-quiet">No replies yet.</p>`;
  const tz = snTz();
  return `<ul class="sn-mails">${sn.replies.map(r => {
    const fresh = !r.seen_at, inbox = snInboxMail(r.inbox_id);
    const top = (fresh ? '<span class="pill red">New</span> ' : '') + `<b class="sn-mail">${snEsc(r.from_email)}</b>` +
      (r.kind === 'optout' ? ' <span class="pill grey">Asked to stop</span>' : '');
    return snMailRow('r:' + r.id, top, r.subject, snWhen(r.received_at, tz) + (inbox ? ' · to ' + inbox : ''), String(r.body || ''), fresh);
  }).join('')}</ul>${sn.replies.length >= SN_MAIL_MAX ? `<p class="sn-hint">Showing the latest ${SN_MAIL_MAX}.</p>` : ''}`;
}

function snSentHtml(){
  if (sn.sent === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!sn.sent.length) return `<p class="sn-quiet">Nothing sent yet.</p>`;
  const tz = snTz();
  return `<ul class="sn-mails">${sn.sent.map(m => {
    const inbox = snInboxMail(m.inbox_id);
    /* an email sent before bodies were kept has none: the subject line is all there is */
    const body = (m.body == null || m.body === '') ? null : String(m.body);
    return snMailRow('s:' + m.id, `<b class="sn-mail">${snEsc(m.to_email)}</b>`, m.subject,
      snWhen(m.done_at, tz) + (inbox ? ' · from ' + inbox : ''), body, false);
  }).join('')}</ul>${sn.sent.length >= SN_MAIL_MAX ? `<p class="sn-hint">Showing the latest ${SN_MAIL_MAX}.</p>` : ''}`;
}

/* An email was opened or shut. Opening a reply is reading it. */
function snMailToggle(key, open){
  const k = String(key || '');
  if (!open) { delete sn.open[k]; return Promise.resolve(snOk(null)); }
  sn.open[k] = true;
  return k.slice(0, 2) === 'r:' ? snMarkSeen(k.slice(2)) : Promise.resolve(snOk(null));
}

/* Mark one reply read. It is read on the screen at once; if the database
   refuses, it stays read for this sitting and is not asked again. */
async function snMarkSeen(id){
  const r = (sn.replies || []).find(x => x && String(x.id) === String(id));
  if (!r || r.seen_at) return snOk(null);
  const at = new Date().toISOString();
  sn.seen[r.id] = at;
  sn.replies = sn.replies.map(x => x === r ? Object.assign({}, r, {seen_at: at}) : x);
  snPaintOne('snRepliesHost', true);
  snPaintOne('snTabsHost', true);
  return snRun(() => sb.from('sender_replies').update({seen_at: at}).eq('id', r.id));
}

/* ===================== THE TABS ===================== */

/* One section shows at a time. Every section's hosts stay on the page; the
   tabs only hide the panes that are not theirs. */
const SN_TABS = [['emails', 'Emails'], ['inboxes', 'Inboxes'], ['leads', 'Leads'], ['message', 'Message'], ['settings', 'Settings']];
function snTabOf(t){ return SN_TABS.some(x => x[0] === t) ? t : 'emails'; }

function snTabsHtml(){
  const on = snTabOf(sn.tab);
  const fresh = snUnseen();
  const stuck = (sn.inboxes || []).filter(b => b && b.state === 'needs_attention').length;
  const count = {emails: fresh ? fresh + ' new' : '', inboxes: stuck ? stuck + (stuck === 1 ? ' needs you' : ' need you') : ''};
  return `<div class="sn-tabs" role="tablist" aria-label="Outreach">${SN_TABS.map(([k, label]) =>
    `<button type="button" class="sn-tabbtn${on === k ? ' on' : ''}" role="tab" id="snTab-${k}" aria-selected="${on === k ? 'true' : 'false'}" aria-controls="snPane-${k}" tabindex="${on === k ? '0' : '-1'}" onclick="snSetTab('${k}')" onkeydown="snTabKey(event)">${snEsc(label)}${
      count[k] ? ` <span class="sn-tabcount">${snEsc(count[k])}</span>` : ''}</button>`).join('')}</div>`;
}

/* Show one tab. The choice lives in sn.tab, so a re-read leaves it alone. */
function snSetTab(t){
  sn.tab = snTabOf(t);
  for (const [k] of SN_TABS) { const p = snEl('snPane-' + k); if (p) p.hidden = k !== sn.tab; }
  snPaintOne('snTabsHost', true);
  const b = snEl('snTab-' + sn.tab);
  if (b && typeof b.focus === 'function') { try { b.focus(); } catch (e) {} }
  return sn.tab;
}

/* Left and right arrows, Home and End move along the tabs. */
function snTabKey(ev){
  const key = ev && ev.key;
  const i = SN_TABS.findIndex(x => x[0] === snTabOf(sn.tab));
  const to = key === 'ArrowRight' ? (i + 1) % SN_TABS.length
    : key === 'ArrowLeft' ? (i + SN_TABS.length - 1) % SN_TABS.length
    : key === 'Home' ? 0 : key === 'End' ? SN_TABS.length - 1 : -1;
  if (to < 0) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  snSetTab(SN_TABS[to][0]);
}

/* ===================== DRAWING AND KEEPING IT LIVE ===================== */

/* Every host on the screen and the function that fills it. */
const SN_HOSTS = [
  ['snStatusHost', snStatusHtml],
  ['snTabsHost', snTabsHtml],
  ['snRepliesHost', snRepliesHtml],
  ['snSentHost', snSentHtml],
  ['snInboxHost', snInboxesHtml],
  ['snInboxFormHost', snInboxFormHtml],
  ['snInboxNoteHost', () => snNoteHtml('inboxForm')],
  ['snLeadHost', snLeadsHtml],
  ['snLeadFormHost', snLeadFormHtml],
  ['snCsvHost', snCsvHtml],
  ['snMsgHost', snMsgsHtml],
  ['snMsgFormHost', snMsgFormHtml],
  ['snMsgPreviewHost', snMsgPreviewHtml],
  ['snRulesHost', snRulesHtml],
  ['snRulesNoteHost', () => snNoteHtml('rules')],
  ['snSuppHost', snSuppHtml],
  ['snDiaryHost', snDiaryHtml],
];

/* Which hosts sit under which tab, top to bottom. A string is a heading. */
const SN_PANES = {
  emails: ['Replies', 'snRepliesHost', 'Sent', 'snSentHost'],
  inboxes: ['snInboxHost', 'snInboxFormHost', 'snInboxNoteHost'],
  leads: ['snLeadHost', 'snLeadFormHost', 'snCsvHost'],
  message: ['snMsgHost', 'snMsgFormHost', 'snMsgPreviewHost'],
  settings: ['Rules', 'snRulesHost', 'snRulesNoteHost', 'Do-not-email list', 'snSuppHost', 'Activity', 'snDiaryHost'],
};

/* Is somebody typing inside this host right now? */
function snTypingIn(host){
  try {
    const a = typeof document !== 'undefined' ? document.activeElement : null;
    if (!a || !host || typeof host.contains !== 'function' || !host.contains(a)) return false;
    return /^(INPUT|TEXTAREA|SELECT)$/.test(String(a.tagName || ''));
  } catch (e) { return false; }
}

function snPaintOne(id, byHand){
  const pair = SN_HOSTS.find(h => h[0] === id);
  const host = snEl(id);
  if (!pair || !host) return;
  let html = '';
  try { html = pair[1](); } catch (e) { html = `<div class="card sn-pad" role="alert"><b>This part could not be drawn.</b></div>`; }
  if (sn.painted[id] === html) return;
  /* a re-read never redraws under somebody's typing; a button they pressed may */
  if (!byHand && id !== 'snMsgPreviewHost' && (snTypingIn(host) || (id === 'snRulesHost' && sn.rulesDirty))) return;
  /* a tab or an email the keyboard was on keeps the keyboard after the redraw */
  let keep = '';
  try {
    const a = typeof document !== 'undefined' ? document.activeElement : null;
    if (a && a.id && typeof host.contains === 'function' && host.contains(a)) keep = String(a.id);
  } catch (e) { keep = ''; }
  host.innerHTML = html;
  sn.painted[id] = html;
  if (keep) { const e = snEl(keep); if (e && typeof e.focus === 'function') { try { e.focus(); } catch (x) {} } }
}

/* byHand: the owner pressed something, so what they see must change now. */
function snPaint(byHand){
  for (const [id] of SN_HOSTS) snPaintOne(id, id === 'snMsgPreviewHost' ? true : byHand);
}

/* Say something beside the part it is about. */
function snSay(key, text, bad){
  sn.note[key] = {text: String(text == null ? '' : text), bad: !!bad};
  snPaint(true);
  return bad ? {ok: false, data: null, error: sn.note[key].text} : snOk(null);
}

function snKick(){
  return snLoad().then(() => { snPaint(false); try { renderNav(); } catch (e) {} });
}

/* index.html mounts this. It hands back every host already filled in with
   what is known, so the screen draws at once; snOnRender then reads. The
   status strip and the tabs are always there; under them, every pane is on
   the page and all but the chosen one are hidden. */
function viewSender(){
  const draw = (id) => {
    const pair = SN_HOSTS.find(h => h[0] === id);
    let html = '';
    try { html = pair[1](); } catch (e) { html = ''; }
    sn.painted[id] = html;
    return `<div id="${id}">${html}</div>`;
  };
  const on = snTabOf(sn.tab);
  sn.rulesDirty = false;
  return `<div class="sn">
    ${draw('snStatusHost')}
    ${draw('snTabsHost')}
    ${SN_TABS.map(([k]) => `<div class="sn-pane" id="snPane-${k}" role="tabpanel" aria-labelledby="snTab-${k}"${on === k ? '' : ' hidden'}>${
      SN_PANES[k].map(x => /^sn[A-Z]\w*Host$/.test(x) ? draw(x) : `<div class="section-head"><h3>${snEsc(x)}</h3></div>`).join('')}</div>`).join('')}
  </div>`;
}

/* While the screen is open it re-reads every thirty seconds. It stops the
   moment the owner goes somewhere else: a timer left running behind another
   screen is some twenty requests every thirty seconds for nothing. */
function snOnRender(v){
  if (sn.timer) { clearInterval(sn.timer); sn.timer = null; }
  if (v !== 'sender') {
    /* the sidebar's red badge should not wait for the screen to be opened:
       one small read, once, and only for the owner */
    if (!sn.navAsked && !sn.loaded && snIsOwner()) {
      sn.navAsked = true;
      snRun(() => sb.from('sender_inboxes').select('id,state').limit(1000)).then(r => {
        if (r.ok && !sn.loaded) { sn.navStates = (r.data || []).map(b => b && b.state); try { renderNav(); } catch (e) {} }
      });
    }
    return;
  }
  snKick();
  if (typeof setInterval === 'function') {
    sn.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      snKick();
    }, SN_EVERY);
  }
}

/* Sign-out: stop the timer and forget every row, so the next person on this
   device starts clean. */
function snForget(){
  if (sn.timer) { clearInterval(sn.timer); }
  const seq = sn.seq + 1;          /* any read still out is dropped when it lands */
  Object.assign(sn, snBlank(), {seq});
}
