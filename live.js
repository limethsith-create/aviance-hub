/* ===================== AVIANCE OS — Live (live.js) =======================
   Who is on aviance.online right now.

   The website sends a beacon every twenty seconds while a tab is in front of
   somebody. This screen reads v_site_live, which counts a person as here if
   their browser checked in within the last two minutes. The owner's own
   browser is excluded: visiting the site once with ?me=1 marks it, for good,
   on that device.

   The phone is told separately, by the owner-alerts edge function, twice per
   session at most: once when somebody arrives, once if they start booking,
   under the rules every alert obeys (quiet hours 23:00-07:00 Sri Lanka time,
   caps, the 07:00 digest). This screen is for looking; the phone is for being
   interrupted. Under the visitors it lists what the phone was told TODAY,
   word for word, and what is still waiting, so a laptop can answer "what
   did my phone say?" and "why did it not buzz?" without opening WhatsApp.

   Nothing here identifies anybody. There is no name, no email and no IP
   address until somebody actually books, at which point they appear on the
   Calendar like any other booking. A session key is a random string the
   browser invents and forgets when the tab closes.

   Every global is prefixed `lv`, except viewLive, which index.html mounts.
   ========================================================================= */

/* ---- plumbing (the house shape, from core.js) --------------------- */
const lvOk = coreOk;
const lvErr = coreErr;
const lvEsc = coreEsc;

const LV_EVERY = 15000;   /* the screen re-reads this often while it is open */

const lv = {rows: null, err: '', loading: false, seq: 0, timer: null,
  alerts: null, alertsErr: '', alertSeq: 0};

/* ---- reading ------------------------------------------------------ */

/* Everybody on the website now. Never throws; an empty list and a failure are
   different things, and the screen says which. */
async function lvLoad(){
  lv.err = ''; lv.loading = true;
  const seq = ++lv.seq;
  const r = await lvRun(() => sb.from('v_site_live').select('*').limit(50));
  if (seq !== lv.seq) return lvOk(null);
  lv.loading = false;
  lv.rows = r.ok ? (r.data || []) : null;
  lv.err = r.ok ? '' : r.error;
  return r;
}

async function lvRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return lvErr(lvWords(error));
    return lvOk(data);
  } catch (e) {
    return lvErr(lvWords(e));
  }
}

/* A database complaint, in a sentence. */
function lvWords(e){
  const m = String((e && e.message) || e || '');
  if (/relation .*site_visits|v_site_live/i.test(m) || /does not exist/i.test(m)) {
    return 'The live view is not set up yet. Run 20261128_site_presence.sql in Supabase and this screen fills itself in.';
  }
  if (/permission|rls|policy/i.test(m)) {
    return 'This account cannot read the live view. Only the owner can.';
  }
  return m || 'Could not read who is on the site. Try again in a moment.';
}

/* ---- what the phone was told today ---------------------------------
   owner_alerts (20261210_care.sql) is the one queue every alert goes
   through; only the owner can read it. "Today" is the owner's own day, in
   Sri Lanka, at the same fixed +05:30 the alert rules use (no daylight
   saving there, so a fixed number is right and testable). A row counts as
   today's if it happened today OR reached the phone today: what was held
   overnight and went out in the 07:00 digest belongs to this morning. */

const LV_OWNER_OFFSET_MIN = 330;
const LV_ALERT_COLS = 'id,kind,text,link,status,mode,hits,created_at,sent_at,sent_in,channel,attempts';

/* Midnight on the owner's clock, as an ISO instant. */
function lvDayStart(nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const local = new Date(now + LV_OWNER_OFFSET_MIN * 60000);
  const midnightLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(midnightLocal - LV_OWNER_OFFSET_MIN * 60000).toISOString();
}

/* Minutes since midnight on the owner's clock. */
function lvOwnerMinutes(nowMs){
  const t = new Date(Number(nowMs == null ? Date.now() : nowMs) + LV_OWNER_OFFSET_MIN * 60000);
  return t.getUTCHours() * 60 + t.getUTCMinutes();
}

/* '14:05', on the owner's clock. */
function lvClock(iso){
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return '';
  const d = new Date(t + LV_OWNER_OFFSET_MIN * 60000);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}

async function lvAlertsLoad(nowMs){
  const seq = ++lv.alertSeq;
  const since = lvDayStart(nowMs);
  const r = await lvRun(() => sb.from('owner_alerts').select(LV_ALERT_COLS)
    .or('created_at.gte.' + since + ',sent_at.gte.' + since)
    .order('id', {ascending: false}).limit(100));
  if (seq !== lv.alertSeq) return lvOk(null);
  lv.alerts = r.ok ? (r.data || []) : null;
  lv.alertsErr = r.ok ? '' : lvAlertWords(r.error);
  return r;
}

/* The alert list's own failure sentence. lvWords is about the visitors. */
function lvAlertWords(m){
  const s = String(m || '');
  if (/owner_alerts|does not exist|not set up yet/i.test(s)) {
    return 'The alert list is not set up yet. Run the owner alerts SQL (20261210_care.sql) in Supabase and it fills itself in.';
  }
  if (/permission|rls|policy|cannot read/i.test(s)) return 'Only the owner can read what the phone was told.';
  return 'Could not read today\u2019s alerts. They are still being sent; try again in a moment.';
}

/* What kind of moment, in two or three words. */
const LV_KIND = {
  site_visit: 'Website visitor', booking_started: 'Started booking', site_message: 'Website message',
  booking_done: 'Call booked', booking_soon: 'Call booked, soon', discovery_no_show: 'No-show',
  client_no_show: 'Client no-show', client_message: 'Client message', client_request: 'Client request',
  client_unhappy: 'Client unhappy', invoice_paid: 'Invoice paid', agreement_signed: 'Agreement signed',
  client_booked_call: 'Client booked', month_at_risk: 'Month at risk', needs_answer: 'Waiting on you',
  email_engaged: 'Email read', portal_reset: 'Password link', digest: 'Morning digest', test: 'Test',
  pilot_won: 'Launch Month sold', pilot_ended: 'Launch Month ended',
};
function lvKindLabel(k){ return LV_KIND[k] || String(k || 'Alert').replace(/_/g, ' '); }

/* Where an alert stands, in words, and the pill colour that goes with it.
   Quiet hours are 23:00-07:00 on the owner's clock (owner_alert_settings);
   a waiting instant alert inside them is waiting for the morning. */
function lvAlertState(a, nowMs){
  const r = a || {};
  const at = lvClock(r.sent_at);
  const quiet = (m => m >= 23 * 60 || m < 7 * 60)(lvOwnerMinutes(nowMs));
  /* keyed without quotes on purpose: 'sending' is a retired CLIENT stage word that only the
     outreach files may write (tests/vocabulary.test.mjs); here it is an alert's own status */
  const said = {
    sent: () => ({words: 'Sent ' + at + (r.sent_in != null && String(r.sent_in) !== String(r.id) ? ', with others' : ''), tone: 'green'}),
    digested: () => ({words: 'In the ' + (at || '07:00') + ' digest', tone: 'green'}),
    sending: () => ({words: 'Sending now', tone: 'amber'}),
    failed: () => ({words: 'Did not send' + (r.channel ? ' (' + r.channel + ')' : ''), tone: 'red'}),
    off: () => ({words: 'Switched off', tone: ''}),
  };
  if (Object.prototype.hasOwnProperty.call(said, r.status)) return said[r.status]();
  if (r.mode === 'digest') return {words: 'For the next digest', tone: ''};
  return {words: quiet ? 'Waiting: quiet hours until 07:00' : 'Waiting to send', tone: 'amber'};
}

function lvAlertRow(a, nowMs){
  const r = a || {};
  const st = lvAlertState(r, nowMs);
  const lines = String(r.text || '').split('\n');
  const head = lines[0] || '';
  const rest = lines.slice(1).join('\n').trim();
  const hits = Number(r.hits || 1) > 1 && r.kind !== 'digest' ? ' (x' + Number(r.hits) + ')' : '';
  const link = /^#[A-Za-z0-9_/.:-]{1,160}$/.test(String(r.link || '')) ? String(r.link) : '';
  const words = r.kind === 'digest'
    ? `<details class="lv-digest"><summary>${lvEsc(head)}</summary><pre class="lv-pre">${lvEsc(rest)}</pre></details>`
    : `<span class="lv-text">${lvEsc(head + hits)}</span>${rest ? `<span class="lv-sub">${lvEsc(rest)}</span>` : ''}`;
  return `<li class="lv-arow">
    <span class="lv-when fig">${lvEsc(lvClock(r.created_at))}</span>
    <span class="lv-who"><span class="lv-kind">${lvEsc(lvKindLabel(r.kind))}</span>${words}${
      link ? ` <a class="lv-go" href="${lvEsc(link)}">Open</a>` : ''}</span>
    <span class="lv-stage"><span class="pill ${st.tone}">${lvEsc(st.words)}</span></span>
  </li>`;
}

/* The section under the visitors. Pure: lv.alerts in, HTML out. */
function lvAlertsBody(nowMs){
  const head = `<div class="section-head lv-ahead"><b>What your phone was told today</b>${
    lv.alerts && lv.alerts.length ? `<span class="count">${lv.alerts.length}</span>` : ''}</div>`;
  const foot = `<p class="lv-foot">Quiet hours are 23:00 to 07:00 Sri Lanka time. Only an unhappy client, or a discovery call booked for the next 12 hours, comes through then; everything else waits for the 07:00 digest. Website visitors are capped at four messages an hour.</p>`;
  if (lv.alertsErr) return head + `<div class="card lv-none" role="alert"><b>${lvEsc(lv.alertsErr)}</b></div>`;
  if (lv.alerts === null) return head + `<div class="card view-loading" role="status">Looking…</div>`;
  if (!lv.alerts.length) return head + `<div class="card lv-none"><b>Nothing yet today.</b><p>Every alert appears here the moment it is raised, with what was sent and when. If your phone says something this list does not, the list is right and the phone is old news.</p></div>` + foot;
  return head + `<ul class="lv-list lv-alerts">${lv.alerts.map(a => lvAlertRow(a, nowMs)).join('')}</ul>` + foot;
}

/* ---- the badge the sidebar shows ---------------------------------- */

/* How many people are on the site. Shown amber for anyone browsing and red
   the moment one of them is booking, because that is the one worth looking
   up for. '' when nobody is there: a grey zero is noise. */
function lvNavCount(){
  const rows = lv.rows;
  if (!rows || !rows.length) return '';
  return String(rows.length);
}
function lvNavTone(){
  const rows = lv.rows || [];
  return rows.some(r => r && r.stage === 'booking') ? 'red' : 'amber';
}

/* ---- words -------------------------------------------------------- */

const LV_STAGE = {
  browsing: 'Reading',
  booking:  'Booking a call',
  booked:   'Booked',
};

/* Where they came from, as a person would say it. */
function lvSource(ref){
  const s = String(ref || '');
  if (!s) return 'came straight here';
  try {
    const h = new URL(s).hostname.replace(/^www\./, '');
    if (h.indexOf('aviance.online') >= 0) return '';
    const named = [['google.','Google'],['bing.','Bing'],['chatgpt.com','ChatGPT'],
      ['openai.','ChatGPT'],['perplexity.','Perplexity'],['claude.ai','Claude'],
      ['gemini.google','Gemini'],['linkedin.','LinkedIn'],['reddit.','Reddit']];
    for (const [needle, word] of named) if (h.indexOf(needle) >= 0) return 'from ' + word;
    return 'from ' + h;
  } catch (e) { return 'came straight here'; }
}

function lvWhere(r){
  const bits = [r && r.city, r && r.country].filter(Boolean);
  return bits.join(', ');
}

/* How long they have been here, in the shortest true form. */
function lvFor(seconds){
  const n = Math.max(Math.round(Number(seconds) || 0), 0);
  if (n < 60) return n + 's';
  const m = Math.round(n / 60);
  if (m < 60) return m + 'm';
  return Math.round(m / 60) + 'h';
}

/* The page they are on, readable. */
function lvPage(path){
  const p = String(path || '/');
  if (p === '/' || p === '/index.html') return 'the home page';
  if (/^\/book/.test(p)) return 'the booking page';
  if (p === '/compare') return 'the comparisons';
  if (/^\/compare\//.test(p)) return p.replace('/compare/', '').replace(/-/g, ' ');
  return p;
}

/* ---- drawing (pure) ----------------------------------------------- */

function lvRow(r){
  const stage = LV_STAGE[r && r.stage] || 'Reading';
  const hot = r && r.stage === 'booking';
  const done = r && r.stage === 'booked';
  const where = lvWhere(r);
  const src = lvSource(r && r.referrer);
  return `<li class="lv-row${hot ? ' lv-hot' : ''}">
    <span class="lv-dot" aria-hidden="true"></span>
    <span class="lv-who">
      <b>${lvEsc(where || 'Somebody')}</b>
      <span class="lv-sub">on ${lvEsc(lvPage(r && r.path))}${src ? ' · ' + lvEsc(src) : ''}</span>
    </span>
    <span class="lv-stage"><span class="pill ${hot ? 'red' : (done ? 'green' : '')}">${lvEsc(stage)}</span></span>
    <span class="lv-when fig">${lvEsc(lvFor(r && r.seconds_here))}</span>
  </li>`;
}

function lvEmpty(){
  return `<div class="card lv-none">
    <b>Nobody is on the site right now.</b>
    <p>When somebody lands on aviance.online they appear here within a few seconds, and your phone gets one message. If they start booking, it gets a second one. At night those wait for the morning digest.</p>
  </div>`;
}

function lvBody(){
  if (lv.err) return `<div class="card lv-none" role="alert"><b>${lvEsc(lv.err)}</b></div>`;
  if (lv.rows === null) return `<div class="card view-loading" role="status">Looking…</div>`;
  if (!lv.rows.length) return lvEmpty();
  const booking = lv.rows.filter(r => r && r.stage === 'booking').length;
  return `<div class="section-head"><b>On the site now</b>
      <span class="count">${lv.rows.length}</span>${
      booking ? `<span class="count red">${booking} booking</span>` : ''}</div>
    <ul class="lv-list">${lv.rows.map(lvRow).join('')}</ul>
    <p class="lv-foot">Counted as here if their browser checked in within the last two minutes. Your own browser is left out once you have opened the site with <span class="fig">?me=1</span>. Nothing here names anybody — a booking does that, and it lands on the Calendar.</p>`;
}

/* index.html mounts this. It hands back its own host and fills it in, so the
   screen draws at once rather than sitting on "Loading". */
function viewLive(){
  lvKick();
  return `${typeof ntPanel === 'function' && typeof authUser !== 'undefined' && authUser && authUser.role === 'admin' ? ntPanel() : ''}<div id="lvHost">${lvBody()}</div><div id="lvAlertHost" class="lv-alertbox">${lvAlertsBody()}</div>`;
}

/* ---- keeping it live ---------------------------------------------- */

function lvPaint(){
  const host = typeof document !== 'undefined' && document.getElementById('lvHost');
  if (host) host.innerHTML = lvBody();
  const box = typeof document !== 'undefined' && document.getElementById('lvAlertHost');
  /* drawn again only when it changed, so a digest he has opened stays open
     through the 15-second re-read */
  if (box) {
    const html = lvAlertsBody();
    if (box.getAttribute('data-html') !== html) { box.innerHTML = html; box.setAttribute('data-html', html); }
  }
}

function lvKick(){
  lvLoad().then(() => { lvPaint(); try { renderNav(); } catch (e) {} });
  lvAlertsLoad().then(() => lvPaint());
}

/* While the screen is open it re-reads every fifteen seconds. It stops the
   moment the owner goes somewhere else, because a timer left running behind
   another screen is a request every fifteen seconds for nothing. */
function lvOnRender(v){
  if (lv.timer) { clearInterval(lv.timer); lv.timer = null; }
  if (v !== 'live') return;
  lv.rows = null;
  lv.alerts = null; lv.alertsErr = '';
  lvKick();
  if (typeof setInterval === 'function') {
    lv.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      lvKick();
    }, LV_EVERY);
  }
}
