/* ===================== AVIANCE OS — Instagram (instagram.js) ==============
   A daily list of people to message on Instagram, by hand.

   Nothing on this screen sends a message. Instagram has no approved way for a
   program to write to a stranger, and an account that tries is restricted. So
   the hub does everything around the sending, and the owner does the sending
   from their own phone:

     the database keeps a pool of people (ig_prospects)
     every hour, in US waking hours, it tops today's queue up to the daily
       number and tells the owner once that it is ready (ig_tick)
     this screen shows the queue, with each person's message already written
     one tap copies the message and opens the conversation
     the owner pastes, sends, and taps Sent

   Three tabs:
     Today     the queue, the people already messaged, and who replied
     People    the pool: the finder that fills it by itself, add one, paste
               many, see who is left
     Message   the words (with {a|b} choices so no two read alike), and
               how many a day

   A person is only offered while it is daytime where they are: between the
   window's start and end on their own clock, worked out from their state.

   Every data function returns {ok, data, error} and never throws.
   Every global is prefixed `ig`, except viewInstagram, which index.html mounts.
   ========================================================================= */

/* ---- plumbing (the house shape, from core.js) --------------------- */
const igOk = coreOk;
const igErr = coreErr;
const igEsc = coreEsc;

const IG_EVERY = 60000;            /* the screen re-reads this often while it is open */
const IG_OWNER_OFFSET_MIN = 330;   /* the owner's clock: Sri Lanka, a fixed +05:30 */
const IG_PER_HOUR = 5;             /* more than this in an hour starts to look like a machine */
const IG_TZ = 'America/New_York';  /* "today" is the US east-coast day, as the database counts it */
const IG_COLS = 'id,handle,full_name,first_name,company,role,state,tz,note,status,queued_on,sent_at,replied_at,created_at';
/* The finder's fit number and its reasons (20261227_instagram_fit.sql). Asked
   for until the database says it does not have them; then the screen works
   as it did before, without the "Why" line. */
const IG_FIT_COLS = ',fit,why';
const IG_NO_FIT = 'The Instagram list has no fit column yet. Run 20261227_instagram_fit.sql in Supabase.';

function igBlank(){
  return {
    settings: null, queue: null, sent: null, people: null, counts: null, runs: null,
    err: '', loaded: false, seq: 0, timer: null,
    tab: 'today',
    fitCols: true,   /* false once the database has said it has no fit/why columns */
    note: {},        /* what each part last told the owner: {text, bad} */
    painted: {},     /* the HTML each host holds, so nothing is redrawn for nothing */
    copied: 0,       /* the person whose message was last copied */
    navQueued: null, navAsked: false,
  };
}
const ig = igBlank();

function igEl(id){
  return (typeof document !== 'undefined' && document && typeof document.getElementById === 'function')
    ? document.getElementById(id) : null;
}
function igVal(id){ const e = igEl(id); return e ? String(e.value == null ? '' : e.value).trim() : ''; }
function igIsOwner(){ return typeof authUser !== 'undefined' && !!authUser && authUser.role === 'admin'; }

async function igRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return igErr(igWords(error));
    return igOk(data);
  } catch (e) {
    return igErr(igWords(e));
  }
}

/* A database complaint, in a sentence. */
function igWords(e){
  const m = String((e && e.message) || e || '');
  if (/\b(fit|why)\b/.test(m) && /column/i.test(m) && /does not exist|not find|schema cache/i.test(m)) return IG_NO_FIT;
  if (/ig_prospects|ig_settings|ig_fill_queue/i.test(m) && /does not exist|not find|schema cache/i.test(m)) {
    return 'The Instagram list is not set up yet. Run 20261223_instagram_queue.sql in Supabase and this screen fills itself in.';
  }
  if (/permission|rls|policy|Only the owner/i.test(m)) return 'Only the owner can use the Instagram list.';
  if (/duplicate key|ig_prospects_handle_key/i.test(m)) return 'That person is already on the list.';
  if (/ig_prospects_handle_check/i.test(m)) return 'That does not look like an Instagram name. Use letters, numbers, dots and underscores.';
  return m || 'Could not reach the Instagram list. Try again in a moment.';
}

/* ---- pure helpers -------------------------------------------------- */

/* An Instagram name the way Instagram spells it: no @, no address, lower
   case. '' when what was typed cannot be one. */
function igCleanHandle(s){
  let h = String(s == null ? '' : s).trim().toLowerCase();
  h = h.replace(/^https?:\/\//, '').replace(/^(www\.)?instagram\.com\//, '').replace(/^ig\.me\/m\//, '');
  h = h.replace(/[/?#].*$/, '').replace(/^@+/, '');
  return /^[a-z0-9._]{1,30}$/.test(h) ? h : '';
}

/* A pasted list, one person a line: name, full name, company, state.
   Commas or tabs. Lines that have no usable Instagram name come back in `bad`. */
function igParseLines(text){
  const rows = [], bad = [], seen = {};
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split(line.indexOf('\t') >= 0 ? '\t' : ',').map(c => c.trim());
    const handle = igCleanHandle(cells[0]);
    if (!handle || /^(handle|instagram|username)$/.test(handle)) { if (!/^(handle|instagram|username)\b/i.test(line)) bad.push(line.slice(0, 80)); continue; }
    if (seen[handle]) continue;
    seen[handle] = true;
    rows.push({handle, full_name: (cells[1] || '').slice(0, 120), company: (cells[2] || '').slice(0, 160), state: (cells[3] || '').slice(0, 60)});
  }
  return {rows, bad};
}

/* A small repeatable dice: the same person always gets the same wording. */
function igRand(seed){
  let a = (Number(seed) || 1) >>> 0;
  return function(){
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* The message for one person. The {a|b} choices and {{first_name|there}}
   blanks are filled by the same writer the emails use (sender-brain.js). */
function igMessage(p, template, shift){
  const lead = {first_name: (p && p.first_name) || '', company: (p && p.company) || '', email: '', custom: {state: (p && p.state) || ''}};
  /* [[...]] is said only when every {{blank}} inside it can be filled, so
     "[[, saw you run {{company}}]]" vanishes for a person with no company */
  const tpl = String(template == null ? '' : template).replace(/\[\[([\s\S]*?)\]\]/g, (m, seg) => {
    const names = [...seg.matchAll(/\{\{\s*([a-z_]+)\s*(?:\|[^{}]*)?\}\}/gi)].map(x => x[1].toLowerCase());
    return names.every(n => String(n === 'state' ? lead.custom.state : lead[n] || '').trim()) ? seg : '';
  });
  const rand = igRand(((p && Number(p.id)) || 1) * 7919 + (Number(shift) || 0));
  if (typeof snbRender === 'function') {
    try {
      const r = snbRender({subject: 'x', body: tpl}, lead, rand);
      if (r && r.body) return r.body;
    } catch (e) { /* fall through to the plain version */ }
  }
  return tpl.replace(/\{\{\s*first_name\s*(\|([^{}]*))?\}\}/g, (m, a, b) => lead.first_name || b || '')
    .replace(/\{\{[^{}]*\}\}/g, '').replace(/\{([^{}|]*)\|[^{}]*\}/g, '$1').trim();
}

/* The clock somewhere else: {y, m, d, h, mi}. */
function igParts(ms, tz){
  const out = {y: 1970, m: 1, d: 1, h: 0, mi: 0};
  let fmt;
  const opt = {hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'};
  try { fmt = new Intl.DateTimeFormat('en-US', Object.assign({timeZone: tz || IG_TZ}, opt)); }
  catch (e) { fmt = new Intl.DateTimeFormat('en-US', Object.assign({timeZone: IG_TZ}, opt)); }
  for (const part of fmt.formatToParts(new Date(Number(ms)))) {
    const n = parseInt(part.value, 10);
    if (part.type === 'year') out.y = n; else if (part.type === 'month') out.m = n; else if (part.type === 'day') out.d = n;
    else if (part.type === 'hour') out.h = n % 24; else if (part.type === 'minute') out.mi = n;
  }
  return out;
}
function igDay(ms, tz){
  const p = igParts(ms, tz);
  return p.y + '-' + String(p.m).padStart(2, '0') + '-' + String(p.d).padStart(2, '0');
}

/* '3:40pm' */
function igClock(h, mi){
  const hh = ((Number(h) % 24) + 24) % 24;
  return ((hh % 12) || 12) + ':' + String(Number(mi) || 0).padStart(2, '0') + (hh < 12 ? 'am' : 'pm');
}
function igOwnerClock(ms){
  const d = new Date(Number(ms) + IG_OWNER_OFFSET_MIN * 60000);
  return igClock(d.getUTCHours(), d.getUTCMinutes());
}

/* '07:00:00' -> 420 */
function igMins(t){
  const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(t == null ? '' : t));
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : NaN;
}

/* '07:00:00' -> '7:00am'; `fallback` is minutes, for a time nobody set. */
function igClockOf(t, fallback){
  const m = igMins(t);
  const v = Number.isFinite(m) ? m : Number(fallback) || 0;
  return igClock(Math.floor(v / 60), v % 60);
}

/* Is it a decent hour where this person is? {ok, their, wait, opens}.
   `wait` is minutes until their window opens; `opens` is that moment on the
   owner's clock. */
function igWhen(p, settings, nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const s = settings || {};
  let start = igMins(s.window_start), end = igMins(s.window_end);
  if (!Number.isFinite(start)) start = 420;
  if (!Number.isFinite(end)) end = 1320;
  const c = igParts(now, (p && p.tz) || IG_TZ);
  const at = c.h * 60 + c.mi;
  const ok = at >= start && at < end;
  const wait = ok ? 0 : (at < start ? start - at : 1440 - at + start);
  return {ok, their: igClock(c.h, c.mi), wait, opens: ok ? '' : igOwnerClock(now + wait * 60000)};
}

/* The queue in the order to work it: people who can be messaged now first,
   then whoever opens soonest. */
function igSorted(queue, settings, nowMs){
  return (queue || []).map(p => ({p, w: igWhen(p, settings, nowMs)}))
    .sort((a, b) => (a.w.ok === b.w.ok ? 0 : a.w.ok ? -1 : 1) || a.w.wait - b.w.wait || Number(a.p.id) - Number(b.p.id));
}

/* How many went out in the last hour, and whether to slow down. */
function igPace(sent, nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const times = (sent || []).map(r => Date.parse((r && r.sent_at) || '')).filter(t => Number.isFinite(t) && t > now - 3600000 && t <= now).sort((a, b) => a - b);
  const hold = times.length >= IG_PER_HOUR;
  return {lastHour: times.length, hold, until: hold ? igOwnerClock(times[times.length - IG_PER_HOUR] + 3600000) : ''};
}

/* Sent on today's US east-coast day: what the daily number counts. */
function igSentToday(sent, nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const day = igDay(now, IG_TZ);
  return (sent || []).filter(r => r && r.sent_at && igDay(Date.parse(r.sent_at), IG_TZ) === day).length;
}

function igName(p){ return (p && (p.full_name || p.first_name)) || ('@' + ((p && p.handle) || '')); }
function igDmLink(p){ return 'https://ig.me/m/' + encodeURIComponent((p && p.handle) || ''); }
function igProfileLink(p){ return 'https://www.instagram.com/' + encodeURIComponent((p && p.handle) || '') + '/'; }

/* ---- the badge the sidebar shows ---------------------------------- */

/* How many messages are waiting to be sent. '' when none. */
function igNavCount(){
  const n = ig.queue ? ig.queue.length : (ig.navQueued == null ? 0 : ig.navQueued);
  return n > 0 ? String(n) : '';
}

/* ---- reading ------------------------------------------------------ */

async function igCount(status){
  try {
    const r = await sb.from('ig_prospects').select('id', {count: 'exact', head: true}).eq('status', status);
    if (!r || r.error || r.count == null) return null;
    return r.count;
  } catch (e) { return null; }
}

async function igLoad(nowMs){
  const seq = ++ig.seq;
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const since = new Date(now - 14 * 86400000).toISOString();
  const cols = IG_COLS + (ig.fitCols ? IG_FIT_COLS : '');
  /* the pool in the order the database offers it: best fit first, then oldest */
  const pool = () => { const q = sb.from('ig_prospects').select(cols).eq('status', 'new'); return (ig.fitCols ? q.order('fit', {ascending: false}) : q).order('id', {ascending: true}).limit(100); };
  const [s, q, sent, people, cNew, cSent, cRep, cSkip, runs] = await Promise.all([
    igRun(() => sb.from('ig_settings').select('*').eq('id', 1).maybeSingle()),
    igRun(() => sb.from('ig_prospects').select(cols).eq('status', 'queued').order('id', {ascending: true}).limit(100)),
    igRun(() => sb.from('ig_prospects').select(cols).in('status', ['sent', 'replied']).gte('sent_at', since).order('sent_at', {ascending: false}).limit(300)),
    igRun(pool),
    igCount('new'), igCount('sent'), igCount('replied'), igCount('skipped'),
    igRun(() => sb.from('ig_finder_runs').select('id,day,started_at,terms,status,found,kept,added,note').order('id', {ascending: false}).limit(5)),
  ]);
  if (seq !== ig.seq) return igOk(null);
  if (ig.fitCols && [q, sent, people].some(x => !x.ok && x.error === IG_NO_FIT)) { ig.fitCols = false; return igLoad(nowMs); }
  ig.loaded = true;
  ig.err = !s.ok ? s.error : !q.ok ? q.error : '';
  ig.settings = s.ok ? (s.data || null) : null;
  ig.queue = q.ok ? (q.data || []) : null;
  ig.sent = sent.ok ? (sent.data || []) : null;
  ig.people = people.ok ? (people.data || []) : null;
  ig.counts = {new: cNew, sent: cSent, replied: cRep, skipped: cSkip};
  ig.runs = runs.ok ? (runs.data || []) : null;   /* null: the finder is not set up in this database yet */
  return ig.err ? igErr(ig.err) : igOk(null);
}

/* ---- doing --------------------------------------------------------- */

/* Put the message on the clipboard. The link the owner tapped opens the
   conversation by itself; this only has to copy. */
function igCopy(id){
  const p = (ig.queue || []).find(x => String(x.id) === String(id));
  if (!p) return false;
  const text = igMessage(p, ig.settings && ig.settings.message);
  ig.copied = p.id;
  let done = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).catch(() => {});
      done = true;
    }
  } catch (e) { done = false; }
  if (!done && typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const t = document.createElement('textarea');
      t.value = text; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      done = !!document.execCommand('copy');
      document.body.removeChild(t);
    } catch (e) { done = false; }
  }
  igSay('today', done ? 'Message copied for ' + igName(p) + '. Paste it in Instagram, send it, then tap Sent.'
    : 'Could not copy by itself. Press and hold the message to copy it.', !done);
  return done;
}

async function igMark(id, patch, said){
  const r = await igRun(() => sb.from('ig_prospects').update(patch).eq('id', id));
  if (!r.ok) return igSay('today', r.error, true);
  await igLoad();
  igSay('today', said || '', false);
  try { renderNav(); } catch (e) {}
  return igOk(null);
}
function igSent(id){ return igMark(id, {status: 'sent', sent_at: new Date().toISOString()}, 'Marked as sent.'); }
function igSkip(id){ return igMark(id, {status: 'skipped'}, 'Skipped. They will not be offered again.'); }
function igUndo(id){ return igMark(id, {status: 'queued', sent_at: null, replied_at: null}, 'Put back in today’s list.'); }
function igReplied(id, on){
  return igMark(id, on ? {status: 'replied', replied_at: new Date().toISOString()} : {status: 'sent', replied_at: null},
    on ? 'Marked as replied.' : 'Marked as not replied.');
}

/* Ask the database to top the queue up now, not at the next hour. */
async function igFillNow(){
  const r = await igRun(() => sb.rpc('ig_fill_queue'));
  if (!r.ok) return igSay('today', r.error, true);
  await igLoad();
  const n = Number(r.data) || 0;
  igSay('today', n ? n + (n === 1 ? ' person' : ' people') + ' added to today’s list.'
    : 'Nothing to add: today’s list is full, or the pool is empty.', false);
  try { renderNav(); } catch (e) {}
  return igOk(n);
}

async function igAddOne(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const handle = igCleanHandle(igVal('igAddHandle'));
  if (!handle) return igSay('people', 'Type their Instagram name, like @janedoe.', true);
  const row = {handle, full_name: igVal('igAddName').slice(0, 120), company: igVal('igAddCompany').slice(0, 160), state: igVal('igAddState').slice(0, 60)};
  const r = await igRun(() => sb.from('ig_prospects').insert(row));
  if (!r.ok) return igSay('people', r.error, true);
  for (const id of ['igAddHandle', 'igAddName', 'igAddCompany', 'igAddState']) { const e = igEl(id); if (e) e.value = ''; }
  await igLoad();
  return igSay('people', '@' + handle + ' added.', false);
}

async function igAddMany(){
  const {rows, bad} = igParseLines(igVal('igPaste'));
  if (!rows.length) return igSay('people', 'Nothing to add. Put one person on each line: name, full name, company, state.', true);
  const r = await igRun(() => sb.from('ig_prospects').upsert(rows, {onConflict: 'handle', ignoreDuplicates: true}).select('id'));
  if (!r.ok) return igSay('people', r.error, true);
  const added = (r.data || []).length;
  const e = igEl('igPaste'); if (e) e.value = '';
  await igLoad();
  return igSay('people', added + (added === 1 ? ' person' : ' people') + ' added'
    + (rows.length - added ? ', ' + (rows.length - added) + ' already on the list' : '')
    + (bad.length ? ', ' + bad.length + ' line' + (bad.length === 1 ? '' : 's') + ' skipped (no Instagram name)' : '') + '.', false);
}

async function igRemove(id){
  const r = await igRun(() => sb.from('ig_prospects').delete().eq('id', id).eq('status', 'new'));
  if (!r.ok) return igSay('people', r.error, true);
  await igLoad();
  return igSay('people', 'Removed.', false);
}

async function igSaveMessage(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const message = igVal('igMsgText');
  const n = Math.round(Number(igVal('igTarget')));
  if (!message) return igSay('message', 'Write the message first.', true);
  if (message.length > 1000) return igSay('message', 'Keep it under 1,000 characters. A first message should be two or three lines.', true);
  if (/https?:\/\/|www\./i.test(message)) return igSay('message', 'Leave links out of a first message. Instagram treats a link from a stranger as spam.', true);
  if (!(n >= 1 && n <= 40)) return igSay('message', 'The daily number is between 1 and 40.', true);
  const r = await igRun(() => sb.from('ig_settings').update({message, daily_target: n, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return igSay('message', r.error, true);
  await igLoad();
  return igSay('message', 'Saved.', false);
}

/* What the finder costs at Apify's price for the free plan: $2.70 per 1,000
   profiles read. A month of days, in whole dollars. */
function igFinderCost(perDay){
  const n = Math.max(0, Number(perDay) || 0);
  return Math.round(n * 30 * 2.7 / 1000);
}

async function igSaveFinder(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const n = Math.round(Number(igVal('igFinderN')));
  if (!(n >= 20 && n <= 250)) return igSay('finder', 'Between 20 and 250 profiles a day.', true);
  const r = await igRun(() => sb.from('ig_settings').update({finder_results_per_day: n, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return igSay('finder', r.error, true);
  await igLoad();
  return igSay('finder', 'Saved.', false);
}

async function igSetFinder(on){
  const r = await igRun(() => sb.from('ig_settings').update({finder_enabled: !!on, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return igSay('finder', r.error, true);
  await igLoad();
  return igSay('finder', on ? 'On. It searches once a day.' : 'Off. Nobody new is found until you turn it on.', false);
}

async function igSetEnabled(on){
  const r = await igRun(() => sb.from('ig_settings').update({enabled: !!on, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return igSay('today', r.error, true);
  await igLoad();
  return igSay('today', on ? 'On. Today’s list fills by itself.' : 'Off. No new people are added to the list.', false);
}

/* ---- drawing (pure: state in, HTML out) ---------------------------- */

function igNoteHtml(key){
  const n = ig.note[key];
  return n && n.text ? `<p class="ig-note${n.bad ? ' ig-bad' : ''}" role="${n.bad ? 'alert' : 'status'}">${igEsc(n.text)}</p>` : '';
}

function igNum(v){ return v == null ? '—' : String(v); }

function igStatusHtml(nowMs){
  if (ig.err) return `<div class="card ig-pad" role="alert"><b>${igEsc(ig.err)}</b></div>`;
  if (!ig.loaded) return `<div class="card view-loading" role="status">Looking…</div>`;
  const s = ig.settings || {};
  const on = !!s.enabled;
  const today = igSentToday(ig.sent, nowMs);
  const waiting = (ig.queue || []).length;
  const c = ig.counts || {};
  const line = on
    ? `On: ${Number(s.daily_target) || 20} a day, sent by you, between ${igClockOf(s.window_start, 420)} and ${igClockOf(s.window_end, 1320)} on each person’s own clock.`
    : 'Off. Nobody new is being added to the list.';
  return `<div class="card ig-status${on ? ' ig-on' : ''}">
    <div class="ig-status-top"><p class="ig-line">${igEsc(line)}</p>
      ${on ? `<button type="button" class="btn ghost" onclick="igSetEnabled(false)">Turn off</button>`
           : `<button type="button" class="btn" onclick="igSetEnabled(true)">Turn on</button>`}</div>
    <dl class="ig-nums">
      <div class="ig-num"><dt>To send</dt><dd>${waiting}</dd></div>
      <div class="ig-num"><dt>Sent today</dt><dd>${today}</dd></div>
      <div class="ig-num"><dt>Replies</dt><dd>${igNum(c.replied)}</dd></div>
      <div class="ig-num"><dt>Left in the pool</dt><dd>${igNum(c.new)}</dd></div>
    </dl>
  </div>`;
}

const IG_TABS = [['today', 'Today'], ['people', 'People'], ['message', 'Message']];
function igTabOf(t){ return IG_TABS.some(x => x[0] === t) ? t : 'today'; }

function igTabsHtml(){
  const on = igTabOf(ig.tab);
  const waiting = (ig.queue || []).length;
  return `<div class="ig-tabs" role="tablist" aria-label="Instagram">${IG_TABS.map(([k, label]) =>
    `<button type="button" class="ig-tabbtn${on === k ? ' on' : ''}" role="tab" id="igTab-${k}" aria-selected="${on === k ? 'true' : 'false'}" aria-controls="igPane-${k}" tabindex="${on === k ? '0' : '-1'}" onclick="igSetTab('${k}')" onkeydown="igTabKey(event)">${igEsc(label)}${
      k === 'today' && waiting ? ` <span class="ig-tabcount">${waiting}</span>` : ''}</button>`).join('')}</div>`;
}

function igSetTab(t){
  ig.tab = igTabOf(t);
  for (const [k] of IG_TABS) { const p = igEl('igPane-' + k); if (p) p.hidden = k !== ig.tab; }
  igPaintOne('igTabsHost', true);
  const b = igEl('igTab-' + ig.tab);
  if (b && typeof b.focus === 'function') { try { b.focus(); } catch (e) {} }
  return ig.tab;
}
function igTabKey(ev){
  const key = ev && ev.key;
  const i = IG_TABS.findIndex(x => x[0] === igTabOf(ig.tab));
  const to = key === 'ArrowRight' ? (i + 1) % IG_TABS.length
    : key === 'ArrowLeft' ? (i + IG_TABS.length - 1) % IG_TABS.length
    : key === 'Home' ? 0 : key === 'End' ? IG_TABS.length - 1 : -1;
  if (to < 0) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  igSetTab(IG_TABS[to][0]);
}

/* One person in today's list. */
function igCard(p, w){
  const msg = igMessage(p, ig.settings && ig.settings.message);
  const sub = [p.company, p.role, p.state].filter(Boolean).join(' · ');
  const when = w.ok
    ? `<span class="pill green">Good time: ${igEsc(w.their)} for them</span>`
    : `<span class="pill">Not yet: it is ${igEsc(w.their)} for them. Opens at ${igEsc(w.opens)} your time</span>`;
  return `<li class="card ig-card${w.ok ? '' : ' ig-later'}${String(ig.copied) === String(p.id) ? ' ig-copied' : ''}">
    <div class="ig-who"><b>${igEsc(igName(p))}</b> <a class="ig-handle" href="${igEsc(igProfileLink(p))}" target="_blank" rel="noopener noreferrer">@${igEsc(p.handle)}</a>
      ${sub ? `<span class="ig-sub">${igEsc(sub)}</span>` : ''}${p.note ? `<span class="ig-sub">${igEsc(p.note)}</span>` : ''}${String(p.why || '').trim() ? `<span class="ig-sub ig-why">Why: ${igEsc(String(p.why).trim())}</span>` : ''}</div>
    <div class="ig-when">${when}</div>
    <p class="ig-msg">${igEsc(msg)}</p>
    <div class="ig-act">${w.ok ? `
      <a class="btn" href="${igEsc(igDmLink(p))}" target="_blank" rel="noopener noreferrer" onclick="igCopy(${Number(p.id)})">Copy and open chat</a>
      <button type="button" class="btn ghost" onclick="igSent(${Number(p.id)})" aria-label="${igEsc('Sent to ' + igName(p))}">Sent</button>` : ''}
      <button type="button" class="btn ghost ig-quiet" onclick="igSkip(${Number(p.id)})" aria-label="${igEsc('Skip ' + igName(p))}">Skip</button>
    </div>
  </li>`;
}

function igTodayHtml(nowMs){
  if (ig.err || !ig.loaded) return '';
  const rows = igSorted(ig.queue, ig.settings, nowMs);
  const pace = igPace(ig.sent, nowMs);
  const paceLine = pace.hold
    ? `<p class="ig-note ig-bad" role="status">You have sent ${pace.lastHour} in the last hour. Leave it until ${igEsc(pace.until)} before the next one, so it does not look like a machine.</p>`
    : `<p class="ig-hint">Send no more than ${IG_PER_HOUR} an hour, a few minutes apart. Change a word or two if you like.</p>`;
  if (!rows.length) {
    const pool = ig.counts && ig.counts.new;
    return `${igNoteHtml('today')}<div class="card ig-pad"><b>Nobody is waiting.</b>
      <p>${pool ? 'The list fills by itself every hour, in US daytime. Or fill it now.' : 'The pool is empty. Add people under People, and the list fills itself.'}</p>
      ${pool ? `<div class="ig-act"><button type="button" class="btn" onclick="igFillNow()">Fill today’s list now</button></div>` : ''}</div>`;
  }
  const ready = rows.filter(x => x.w.ok).length;
  return `${igNoteHtml('today')}${paceLine}
    <div class="section-head"><b>To send</b><span class="count">${rows.length}</span>${ready < rows.length ? `<span class="ig-sub">${ready} can go now</span>` : ''}</div>
    <ul class="ig-list">${rows.map(x => igCard(x.p, x.w)).join('')}</ul>`;
}

function igSentHtml(){
  if (ig.err || !ig.loaded) return '';
  const rows = ig.sent || [];
  if (!rows.length) return `<div class="section-head"><b>Sent</b></div><div class="card ig-pad"><p>Nobody yet. People you message appear here, and you mark the ones who answer.</p></div>`;
  const replied = rows.filter(r => r.status === 'replied').length;
  return `<div class="section-head"><b>Sent, last 14 days</b><span class="count">${rows.length}</span>${replied ? `<span class="pill green">${replied} replied</span>` : ''}</div>
    <ul class="ig-rows">${rows.map(r => `<li>
      <span class="ig-rowwho"><b>${igEsc(igName(r))}</b> <a class="ig-handle" href="${igEsc(igProfileLink(r))}" target="_blank" rel="noopener noreferrer">@${igEsc(r.handle)}</a>
        <span class="ig-sub">${igEsc([r.company, 'sent ' + igDay(Date.parse(r.sent_at), IG_TZ).slice(5)].filter(Boolean).join(' \u00b7 '))}</span></span>
      <span class="ig-rowacts">${r.status === 'replied'
        ? `<span class="pill green">Replied</span>
           <button type="button" class="btn ghost ig-sm ig-quiet" onclick="igReplied(${Number(r.id)},false)" aria-label="${igEsc('Mark ' + igName(r) + ' as not replied')}">Undo</button>`
        : `<button type="button" class="btn ghost ig-sm" onclick="igReplied(${Number(r.id)},true)" aria-label="${igEsc(igName(r) + ' replied')}">They replied</button>
           <button type="button" class="btn ghost ig-sm ig-quiet" onclick="igUndo(${Number(r.id)})" aria-label="${igEsc('Not sent to ' + igName(r) + ' after all')}">Not sent</button>`}</span>
    </li>`).join('')}</ul>`;
}

function igPeopleHtml(){
  if (ig.err || !ig.loaded) return '';
  const c = ig.counts || {};
  const rows = ig.people || [];
  const list = rows.length
    ? `<p class="ig-hint">The next ${rows.length} to be offered, in order.</p><ul class="ig-rows">${rows.map(r => `<li>
        <span class="ig-rowwho"><b>${igEsc(igName(r))}</b> <a class="ig-handle" href="${igEsc(igProfileLink(r))}" target="_blank" rel="noopener noreferrer">@${igEsc(r.handle)}</a>
          ${[r.company, r.state].filter(Boolean).length ? `<span class="ig-sub">${igEsc([r.company, r.state].filter(Boolean).join(' \u00b7 '))}</span>` : ''}</span>
        <span class="ig-rowacts"><button type="button" class="btn ghost ig-sm ig-quiet" onclick="igRemove(${Number(r.id)})" aria-label="${igEsc('Remove ' + igName(r))}">Remove</button></span>
      </li>`).join('')}</ul>`
    : `<div class="card ig-pad"><b>The pool is empty.</b><p>Add the owners you want to reach. Use the person’s own Instagram, not the company page: a page rarely answers.</p></div>`;
  return `<div class="section-head"><b>The pool</b><span class="ig-sub">${igNum(c.new)} left \u00b7 ${igNum(c.sent)} sent · ${igNum(c.replied)} replied · ${igNum(c.skipped)} skipped</span></div>${list}`;
}

/* What the last search did, in a sentence. */
function igRunLine(r){
  if (!r) return 'It has not searched yet. The first search starts within a day.';
  const when = String(r.day || '').slice(5);
  if (r.status === 'running') return 'Searching now (' + when + '). The people it finds appear here within the hour.';
  if (r.status === 'failed') return 'The search on ' + when + ' did not work. ' + (r.note || 'It will try again tomorrow.');
  return 'On ' + when + ' it read ' + (Number(r.found) || 0) + ' profiles and added ' + (Number(r.added) || 0)
    + ((Number(r.added) || 0) === 1 ? ' owner.' : ' owners.') + (r.note ? ' ' + r.note : '');
}

/* The finder: the part that fills the pool by itself. */
function igFinderHtml(){
  if (ig.err || !ig.loaded) return '';
  if (ig.runs === null) return '';
  const s = ig.settings || {};
  const on = !!s.finder_enabled;
  const n = Number(s.finder_results_per_day) || 100;
  const last = ig.runs[0];
  const key = last && last.status === 'failed' && /key|APIFY_TOKEN/i.test(String(last.note || ''));
  return `${igNoteHtml('finder')}<div class="card ig-form ig-finder${on ? ' ig-on' : ''}">
    <div class="ig-status-top"><h4>Finding people by itself</h4>
      ${on ? `<button type="button" class="btn ghost" onclick="igSetFinder(false)">Turn off</button>`
           : `<button type="button" class="btn" onclick="igSetFinder(true)">Turn on</button>`}</div>
    <p class="ig-hint">${on ? 'Once a day it searches Instagram for people whose own profile says they own or run a US staffing agency, and adds them to the pool. Company pages, coaches and people outside the US are left out.'
      : 'Off. The pool only grows when you add people yourself.'}</p>
    <p class="ig-note${last && last.status === 'failed' ? ' ig-bad' : ''}" role="status">${igEsc(igRunLine(last))}</p>
    ${key || !ig.runs.length ? `<p class="ig-hint">It needs your Apify key to search. In Supabase, open Edge Functions, then Secrets, and add one named <span class="fig">APIFY_TOKEN</span>. Paste the key there and nowhere else.</p>` : ''}
    <form onsubmit="igSaveFinder(event);return false">
      <div class="field ig-narrow"><label for="igFinderN">Profiles to read a day (20 to 250)</label><input id="igFinderN" type="number" min="20" max="250" step="10" inputmode="numeric" value="${n}"></div>
      <p class="ig-hint">The finder ranks people by how clearly they look like an agency owner. It cannot know who will buy.</p>
      <p class="ig-hint">Apify charges for each profile read: about $${igFinderCost(n)} a month at ${n} a day. Most profiles read are not owners, so expect a handful of new people a day.</p>
      <div class="ig-act"><button type="submit" class="btn ghost">Save</button></div>
    </form>
  </div>`;
}

function igAddHtml(){
  if (ig.err || !ig.loaded) return '';
  return `${igNoteHtml('people')}
  <form class="card ig-form" onsubmit="igAddOne(event);return false" autocomplete="off">
    <h4>Add one person</h4>
    <div class="ig-grid">
      <div class="field"><label for="igAddHandle">Instagram name</label><input id="igAddHandle" type="text" maxlength="80" placeholder="@janedoe" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
      <div class="field"><label for="igAddName">Their name</label><input id="igAddName" type="text" maxlength="120"></div>
      <div class="field"><label for="igAddCompany">Company</label><input id="igAddCompany" type="text" maxlength="160"></div>
      <div class="field"><label for="igAddState">US state</label><input id="igAddState" type="text" maxlength="60" placeholder="TX"></div>
    </div>
    <div class="ig-act"><button type="submit" class="btn">Add</button></div>
  </form>
  <div class="card ig-form">
    <h4>Or paste a list</h4>
    <div class="field"><label for="igPaste">One person on each line: Instagram name, their name, company, state</label>
      <textarea id="igPaste" rows="6" spellcheck="false" placeholder="janedoe, Jane Doe, Apex Staffing, TX"></textarea></div>
    <div class="ig-act"><button type="button" class="btn" onclick="igAddMany()">Add them all</button></div>
  </div>`;
}

function igMessageHtml(){
  if (ig.err || !ig.loaded) return '';
  const s = ig.settings || {};
  const sample = {id: 1, first_name: 'Sarah', company: 'Apex Staffing', state: 'TX'};
  const blank = {id: 2, first_name: '', company: '', state: ''};
  const shows = [igMessage(sample, s.message, 0), igMessage(sample, s.message, 1), igMessage(blank, s.message, 2)];
  return `${igNoteHtml('message')}
  <form class="card ig-form" onsubmit="igSaveMessage(event);return false">
    <h4>The first message</h4>
    <div class="field"><label for="igMsgText">Words. Use {this|that} for a choice and {{first_name|there}} for their name</label>
      <textarea id="igMsgText" rows="7" maxlength="1000" aria-describedby="igMsgHelp">${igEsc(s.message || '')}</textarea></div>
    <p class="ig-hint" id="igMsgHelp">Two or three lines, no link. A link in a first message from a stranger is what Instagram hides.</p>
    <div class="field ig-narrow"><label for="igTarget">How many a day (1 to 40)</label><input id="igTarget" type="number" min="1" max="40" step="1" inputmode="numeric" value="${Number(s.daily_target) || 20}"></div>
    <p class="ig-hint">20 a day is a safe pace for cold messages. More than that, sent to people who do not follow you, is what gets an account limited.</p>
    <div class="ig-act"><button type="submit" class="btn">Save</button></div>
  </form>
  <div class="section-head"><b>How it reads</b><span class="ig-sub">Each person gets one of these wordings, and always the same one</span></div>
  <ul class="ig-list">${shows.map((t, i) => `<li class="card ig-card"><span class="ig-sub">${i === 2 ? 'With no name on file' : 'To Sarah'}</span><p class="ig-msg">${igEsc(t)}</p></li>`).join('')}</ul>`;
}

/* ---- painting and keeping it live ---------------------------------- */

const IG_HOSTS = [
  ['igStatusHost', igStatusHtml],
  ['igTabsHost', igTabsHtml],
  ['igTodayHost', igTodayHtml],
  ['igSentHost', igSentHtml],
  ['igFinderHost', igFinderHtml],
  ['igAddHost', igAddHtml],
  ['igPeopleHost', igPeopleHtml],
  ['igMessageHost', igMessageHtml],
];
const IG_PANES = {today: ['igTodayHost', 'igSentHost'], people: ['igFinderHost', 'igAddHost', 'igPeopleHost'], message: ['igMessageHost']};

/* A host is redrawn only when its HTML changed, and never under somebody's
   typing unless they pressed something themselves. */
function igPaintOne(id, byHand){
  const host = igEl(id);
  if (!host) return;
  const pair = IG_HOSTS.find(h => h[0] === id);
  let html = '';
  try { html = pair[1](); } catch (e) { html = ''; }
  if (ig.painted[id] === html) return;
  if (!byHand && typeof document !== 'undefined' && document.activeElement && typeof host.contains === 'function'
      && host.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(String(document.activeElement.tagName || ''))) return;
  host.innerHTML = html;
  ig.painted[id] = html;
}
function igPaint(byHand){ for (const [id] of IG_HOSTS) igPaintOne(id, byHand); }

function igSay(key, text, bad){
  ig.note[key] = {text: String(text == null ? '' : text), bad: !!bad};
  igPaint(true);
  return bad ? {ok: false, data: null, error: ig.note[key].text} : igOk(null);
}

function igKick(){
  return igLoad().then(() => { igPaint(false); try { renderNav(); } catch (e) {} });
}

/* index.html mounts this. Every host is on the page; the tabs hide the panes
   that are not theirs. */
function viewInstagram(){
  const draw = (id) => {
    const pair = IG_HOSTS.find(h => h[0] === id);
    let html = '';
    try { html = pair[1](); } catch (e) { html = ''; }
    ig.painted[id] = html;
    return `<div id="${id}">${html}</div>`;
  };
  const on = igTabOf(ig.tab);
  return `<div class="ig">
    ${draw('igStatusHost')}
    ${draw('igTabsHost')}
    ${IG_TABS.map(([k]) => `<div class="ig-pane" id="igPane-${k}" role="tabpanel" aria-labelledby="igTab-${k}"${on === k ? '' : ' hidden'}>${IG_PANES[k].map(draw).join('')}</div>`).join('')}
  </div>`;
}

/* While the screen is open it re-reads every minute, which also moves people
   from "wait" to "good time" as their morning arrives. It stops when the owner
   goes elsewhere. */
function igOnRender(v){
  if (ig.timer) { clearInterval(ig.timer); ig.timer = null; }
  if (v !== 'instagram') {
    if (!ig.navAsked && !ig.loaded && igIsOwner()) {
      ig.navAsked = true;
      igCount('queued').then(n => { if (n != null && !ig.loaded) { ig.navQueued = n; try { renderNav(); } catch (e) {} } });
    }
    return;
  }
  igKick();
  if (typeof setInterval === 'function') {
    ig.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      igKick();
    }, IG_EVERY);
  }
}

/* Sign-out: stop the timer and forget every row. */
function igForget(){
  if (ig.timer) { clearInterval(ig.timer); }
  const seq = ig.seq + 1;
  Object.assign(ig, igBlank(), {seq});
}
