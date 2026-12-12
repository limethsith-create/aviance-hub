/* ===================== AVIANCE OS — Facebook (facebook.js) ================
   People in the owner's Facebook groups who are asking for clients, each with
   a reply ready to paste.

   Nothing on this screen posts, comments or messages on Facebook. Facebook
   has no approved way for a program to do that, and an account that tries is
   restricted. So the hub does everything around the answering, and the owner
   does the answering himself:

     a Chrome add-on on his laptop reads his groups feed every half hour
     facebook-spotter.js decides which posts are somebody asking for help
       getting clients, and writes a reply for each
     the database keeps each one once and tells him once (fb_report)
     this screen shows them: one tap copies the reply, one opens Facebook
     he pastes, posts, and taps Replied

   Three tabs:
     Leads     posts waiting for an answer, newest first
     Done      the ones answered or skipped
     Settings  on or off, how often, his own reply wording, whether the
               add-on is running, and how to set it up

   Every data function returns {ok, data, error} and never throws.
   Every global is prefixed `fb`, except viewFacebook, which index.html mounts.
   (facebook-spotter.js, loaded before this file, owns the `fbs` names.)
   ========================================================================= */

/* ---- plumbing (the house shape, from core.js) --------------------- */
const fbOk = coreOk;
const fbErr = coreErr;
const fbEsc = coreEsc;

const FB_EVERY = 60000;                 /* the screen re-reads this often while it is open */
const FB_QUIET_MS = 2 * 3600000;        /* no scan for this long, while on, means the add-on is not running */
const FB_CLIP = 280;                    /* a post longer than this is cut, with "more" to open it */
const FB_INTERVALS = [20, 30, 45, 60];
const FB_DAY_MS = 24 * 3600000;
const FB_KINDS = [['pay', 'Wants to pay someone'], ['struggling', 'Can’t find clients'], ['howto', 'Asking how']];
const FB_COLS = 'id,post_key,kind,why,text,reply,group_id,group_name,author_id,author_name,group_url,author_url,post_url,status,found_at,replied_at';

function fbBlank(){
  return {
    settings: null, leads: null, done: null, scans: null,
    groups: null,    /* every group the add-on knows, and when each was last read; null = not known (older database) */
    day: null,       /* the scans of the last 24 hours: [{at, seen}] */
    err: '', loaded: false, seq: 0, timer: null,
    tab: 'leads',
    note: {},        /* what each part last told the owner: {text, bad} */
    painted: {},     /* the HTML each host holds, so nothing is redrawn for nothing */
    edits: {},       /* a reply the owner changed before copying it, by lead id */
    open: {},        /* long posts the owner opened with "more" */
    draft: {},       /* settings typed but not saved yet: {every, pay, struggling, howto} */
    copied: 0,       /* the lead whose reply was last copied */
    navNew: null, navAsked: false,
  };
}
const fb = fbBlank();

function fbEl(id){
  return (typeof document !== 'undefined' && document && typeof document.getElementById === 'function')
    ? document.getElementById(id) : null;
}
function fbVal(id){ const e = fbEl(id); return e ? String(e.value == null ? '' : e.value).trim() : ''; }
function fbIsOwner(){ return typeof authUser !== 'undefined' && !!authUser && authUser.role === 'admin'; }

async function fbRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return fbErr(fbWords(error));
    return fbOk(data);
  } catch (e) {
    return fbErr(fbWords(e));
  }
}

/* A database complaint, in a sentence. */
function fbWords(e){
  const m = String((e && e.message) || e || '');
  if (/fb_leads|fb_settings|fb_scans|fb_mark|fb_report/i.test(m) && /does not exist|not find|schema cache/i.test(m)) {
    return 'The Facebook lead spotter is not set up yet. Run 20261225_facebook_leads.sql in Supabase and this screen fills itself in.';
  }
  if (/permission|rls|policy|Only the owner/i.test(m)) return 'Only the owner can use the Facebook leads.';
  return m || 'Could not reach the Facebook leads. Try again in a moment.';
}

/* ---- pure helpers -------------------------------------------------- */

/* '12 min ago' on a card; '12 minutes ago' in a sentence (`long`). */
function fbAgo(iso, nowMs, long){
  const at = Date.parse(String(iso == null ? '' : iso));
  if (!Number.isFinite(at)) return '';
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const min = Math.floor((now - at) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return min + (long ? (min === 1 ? ' minute' : ' minutes') : ' min') + ' ago';
  const h = Math.floor(min / 60);
  if (h < 24) return h + (h === 1 ? ' hour' : ' hours') + ' ago';
  const d = Math.floor(h / 24);
  if (d === 1) return 'yesterday';
  return d + ' days ago';
}

/* An address is linked only when it is plainly a page on www.facebook.com.
   Anything else (another site, javascript:, something with a space or a quote
   in it) comes back as '' and no link is drawn. */
function fbSafeUrl(u){
  const s = String(u == null ? '' : u).trim();
  if (s.length > 500) return '';
  return /^https:\/\/www\.facebook\.com\/[A-Za-z0-9\/_.?=&%:~+,;@!-]*$/.test(s) ? s : '';
}

/* Where "Open on Facebook" goes: the post itself when the add-on caught its
   address, else that person's posts in the group, else the group. */
function fbOpenUrl(lead){
  const l = lead || {};
  return fbSafeUrl(l.post_url) || fbSafeUrl(l.author_url) || fbSafeUrl(l.group_url);
}

function fbKindWords(kind){
  const k = FB_KINDS.find(x => x[0] === kind);
  return k ? k[1] : 'Asking for help';
}

function fbReplies(){
  const r = fb.settings && fb.settings.replies;
  return r && typeof r === 'object' ? r : {};
}

/* The reply offered for one lead. The owner's own wording for that kind wins
   when he has written one; otherwise what the add-on saved with the post;
   otherwise the built-in wording. */
function fbReplyFor(lead){
  const l = lead || {};
  const own = String(fbReplies()[l.kind] == null ? '' : fbReplies()[l.kind]).trim();
  const make = () => {
    try { return typeof fbsReply === 'function' ? fbsReply(l.kind, l.author_name, fbReplies(), Number(l.id) || 1) : ''; }
    catch (e) { return ''; }
  };
  if (own) return make() || String(l.reply || '');
  return String(l.reply || '') || make();
}

/* What will be copied: the owner's edit when there is one. */
function fbReplyNow(lead){
  const id = lead && lead.id;
  return Object.prototype.hasOwnProperty.call(fb.edits, String(id)) ? fb.edits[String(id)] : fbReplyFor(lead);
}

function fbWho(l){ return String((l && l.author_name) || '').trim() || 'Someone'; }
function fbWhere(l){ return String((l && l.group_name) || '').trim() || 'a Facebook group'; }

function fbDefaults(){
  try { return typeof fbsDefaultReplies === 'function' ? fbsDefaultReplies() : {}; } catch (e) { return {}; }
}

/* How a reply text reads once the blanks are filled, for the settings preview. */
function fbPreviewText(kind, text){
  const own = {}; own[kind] = String(text == null ? '' : text);
  try { return typeof fbsReply === 'function' ? fbsReply(kind, 'Summer Jones', own, 1) : own[kind]; }
  catch (e) { return own[kind]; }
}

/* The last scan, in a sentence, and whether to worry.
   {text, warn}: warn is a calm sentence, or ''. */
function fbScanLine(nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const s = fb.settings || {};
  const last = (fb.scans || [])[0];
  const at = Date.parse((last && last.at) || s.last_scan_at || '');
  if (!Number.isFinite(at)) {
    return {text: 'The add-on has not scanned yet. Set it up with the steps below.', warn: ''};
  }
  const seen = last ? Number(last.seen) || 0 : null;
  const added = last ? Number(last.added) || 0 : null;
  const text = 'Last scan ' + fbAgo(new Date(at).toISOString(), now, true)
    + (last ? ': looked at ' + seen + (seen === 1 ? ' post' : ' posts') + ', ' + added + ' new.' : '.');
  const quiet = !!s.enabled && now - at > FB_QUIET_MS;
  return {text, warn: quiet ? 'The add-on does not seem to be running. The laptop may be asleep, Chrome may be closed, or the add-on may be signed out.' : ''};
}

/* ---- the badge the sidebar shows ---------------------------------- */

/* How many posts are waiting for an answer. 0 before anything is known. */
function fbNavCount(){
  if (fb.leads) return fb.leads.length;
  return fb.navNew == null ? 0 : Number(fb.navNew) || 0;
}

/* ---- reading ------------------------------------------------------ */

async function fbCountNew(){
  try {
    const r = await sb.from('fb_leads').select('id', {count: 'exact', head: true}).eq('status', 'new');
    if (!r || r.error || r.count == null) return null;
    return r.count;
  } catch (e) { return null; }
}

async function fbLoad(){
  const seq = ++fb.seq;
  const [s, leads, done, scans] = await Promise.all([
    fbRun(() => sb.from('fb_settings').select('*').eq('id', 1).maybeSingle()),
    fbRun(() => sb.from('fb_leads').select(FB_COLS).eq('status', 'new').order('found_at', {ascending: false}).limit(200)),
    fbRun(() => sb.from('fb_leads').select(FB_COLS).in('status', ['replied', 'skipped']).order('found_at', {ascending: false}).limit(100)),
    fbRun(() => sb.from('fb_scans').select('id,at,seen,matched,added,note').order('id', {ascending: false}).limit(5)),
  ]);
  /* beside the rest, on their own: the groups table arrives with a later database
     change, and its absence must cost nothing else on the screen */
  const [groups, day] = await Promise.all([
    fbRun(() => sb.from('fb_groups').select('group_id,name,last_read_at,last_direct_at,last_posts,posts_total,reads').order('last_read_at', {ascending: false, nullsFirst: false}).limit(400)),
    fbRun(() => sb.from('fb_scans').select('at,seen').gte('at', new Date(Date.now() - FB_DAY_MS).toISOString()).order('id', {ascending: false}).limit(200)),
  ]);
  if (seq !== fb.seq) return fbOk(null);
  fb.loaded = true;
  fb.err = !s.ok ? s.error : !leads.ok ? leads.error : '';
  fb.settings = s.ok ? (s.data || null) : null;
  fb.leads = leads.ok ? (leads.data || []) : null;
  fb.done = done.ok ? (done.data || []) : null;
  fb.scans = scans.ok ? (scans.data || []) : null;
  fb.groups = groups.ok ? (groups.data || []) : null;
  fb.day = day.ok ? (day.data || []) : null;
  return fb.err ? fbErr(fb.err) : fbOk(null);
}

/* ---- doing --------------------------------------------------------- */

function fbFind(id){
  return (fb.leads || []).concat(fb.done || []).find(x => String(x.id) === String(id)) || null;
}

/* The owner typed in a reply: keep it, so a re-read does not lose it. */
function fbEdit(id, value){
  fb.edits[String(id)] = String(value == null ? '' : value);
}

/* Put the reply on the clipboard. That is all it does: the owner pastes it
   under the post himself. */
function fbCopy(id){
  const l = fbFind(id);
  if (!l) return false;
  const box = fbEl('fbReply-' + l.id);
  const text = box && box.value != null ? String(box.value) : fbReplyNow(l);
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
  fb.copied = done ? l.id : 0;
  fbSay('leads', done ? 'Reply copied for ' + fbWho(l) + '. Open the post, paste it as a comment, then tap Replied.'
    : 'Could not copy by itself. Select the reply and copy it by hand.', !done);
  if (done && typeof setTimeout === 'function') {
    setTimeout(() => { if (String(fb.copied) === String(l.id)) { fb.copied = 0; fbPaint(true); } }, 2500);
  }
  return done;
}

function fbMore(id){
  fb.open[String(id)] = !fb.open[String(id)];
  fbPaint(true);
  return !!fb.open[String(id)];
}

async function fbMark(id, status){
  const st = ['new', 'replied', 'skipped'].indexOf(status) >= 0 ? status : '';
  const key = st === 'new' ? 'done' : 'leads';
  if (!st) return fbSay(key, 'A lead is new, replied or skipped.', true);
  const r = await fbRun(() => sb.rpc('fb_mark', {p_id: Number(id), p_status: st}));
  if (!r.ok) return fbSay(key, r.error, true);
  delete fb.edits[String(id)];
  delete fb.open[String(id)];
  await fbLoad();
  fbSay(key, st === 'replied' ? 'Marked as replied.' : st === 'skipped' ? 'Skipped. It will not be shown again.' : 'Put back under Leads.', false);
  try { renderNav(); } catch (e) {}
  return fbOk(null);
}

async function fbSetEnabled(on){
  const r = await fbRun(() => sb.from('fb_settings').update({enabled: !!on, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return fbSay('settings', r.error, true);
  await fbLoad();
  return fbSay('settings', on ? 'On. The add-on looks at your groups again at its next check.' : 'Off. No new posts are saved and you get no alerts.', false);
}

async function fbSaveSettings(ev){
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  const n = Math.round(Number(fbVal('fbEvery')));
  if (FB_INTERVALS.indexOf(n) < 0) return fbSay('settings', 'Choose how often: every 20, 30, 45 or 60 minutes.', true);
  const replies = {};
  for (const [k, label] of FB_KINDS) {
    const text = fbVal('fbText-' + k);
    if (text.length > 600) return fbSay('settings', 'Keep the reply for “' + label + '” under 600 characters. A comment should be two or three sentences.', true);
    if (/https?:\/\/|www\./i.test(text)) return fbSay('settings', 'Leave links out of a reply. A link in a comment from a stranger is what Facebook hides.', true);
    if (text) replies[k] = text;
  }
  const r = await fbRun(() => sb.from('fb_settings').update({interval_minutes: n, replies, updated_at: new Date().toISOString()}).eq('id', 1));
  if (!r.ok) return fbSay('settings', r.error, true);
  fb.edits = {};
  fb.draft = {};
  await fbLoad();
  return fbSay('settings', 'Saved.', false);
}

/* The settings preview, redrawn as the owner types. What was typed is kept,
   so the once-a-minute re-read does not wipe a reply that is half written. */
function fbPreview(kind){
  const box = fbEl('fbText-' + kind), out = fbEl('fbPrev-' + kind);
  if (box) fb.draft[kind] = String(box.value == null ? '' : box.value);
  const text = fbPreviewText(kind, box ? box.value : '');
  if (out) out.textContent = text;
  return text;
}

/* ---- drawing (pure: state in, HTML out) ---------------------------- */

function fbNoteHtml(key){
  const n = fb.note[key];
  return n && n.text ? `<p class="fb-note${n.bad ? ' fb-bad' : ''}" role="${n.bad ? 'alert' : 'status'}">${fbEsc(n.text)}</p>` : '';
}

function fbStatusHtml(nowMs){
  if (fb.err) return `<div class="card fb-pad" role="alert"><b>${fbEsc(fb.err)}</b></div>`;
  if (!fbIsOwner()) return `<div class="card fb-pad" role="status"><b>Only the owner can use the Facebook leads.</b></div>`;
  if (!fb.loaded) return `<div class="card view-loading" role="status">Looking…</div>`;
  const s = fb.settings || {};
  const on = !!s.enabled;
  const scan = fbScanLine(nowMs);
  const line = on
    ? `On: the Chrome add-on checks your Facebook groups every ${Number(s.interval_minutes) || 30} minutes. You answer by hand.`
    : 'Off. No new posts are saved and you get no alerts.';
  return `<div class="card fb-status${on ? ' fb-on' : ''}">
    <p class="fb-line">${fbEsc(line)}</p>
    <p class="fb-hint">${fbEsc(scan.text)}</p>
    ${scan.warn ? `<p class="fb-warn" role="status">${fbEsc(scan.warn)}</p>` : ''}
  </div>`;
}

const FB_TABS = [['leads', 'Leads'], ['done', 'Done'], ['groups', 'Groups'], ['settings', 'Settings']];
function fbTabOf(t){ return FB_TABS.some(x => x[0] === t) ? t : 'leads'; }

function fbTabsHtml(){
  const on = fbTabOf(fb.tab);
  const waiting = (fb.leads || []).length;
  return `<div class="fb-tabs" role="tablist" aria-label="Facebook">${FB_TABS.map(([k, label]) =>
    `<button type="button" class="fb-tabbtn${on === k ? ' on' : ''}" role="tab" id="fbTab-${k}" aria-selected="${on === k ? 'true' : 'false'}" aria-controls="fbPane-${k}" tabindex="${on === k ? '0' : '-1'}" onclick="fbSetTab('${k}')" onkeydown="fbTabKey(event)">${fbEsc(label)}${
      k === 'leads' && waiting ? ` <span class="fb-tabcount">${waiting}</span>` : ''}</button>`).join('')}</div>`;
}

function fbSetTab(t){
  fb.tab = fbTabOf(t);
  for (const [k] of FB_TABS) { const p = fbEl('fbPane-' + k); if (p) p.hidden = k !== fb.tab; }
  fbPaintOne('fbTabsHost', true);
  const b = fbEl('fbTab-' + fb.tab);
  if (b && typeof b.focus === 'function') { try { b.focus(); } catch (e) {} }
  return fb.tab;
}
function fbTabKey(ev){
  const key = ev && ev.key;
  const i = FB_TABS.findIndex(x => x[0] === fbTabOf(fb.tab));
  const to = key === 'ArrowRight' ? (i + 1) % FB_TABS.length
    : key === 'ArrowLeft' ? (i + FB_TABS.length - 1) % FB_TABS.length
    : key === 'Home' ? 0 : key === 'End' ? FB_TABS.length - 1 : -1;
  if (to < 0) return;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  fbSetTab(FB_TABS[to][0]);
}

/* The post's own words, cut when long, with a button to open them. */
function fbPostHtml(l){
  const text = String(l.text || '');
  const id = Number(l.id);
  const long = text.length > FB_CLIP;
  const open = !!fb.open[String(l.id)];
  const shown = long && !open ? text.slice(0, FB_CLIP).replace(/\s+\S*$/, '') + '…' : text;
  return `<p class="fb-post">${fbEsc(shown)}${long
    ? ` <button type="button" class="fb-more" onclick="fbMore(${id})" aria-expanded="${open ? 'true' : 'false'}">${open ? 'less' : 'more'}</button>` : ''}</p>`;
}

/* One post waiting for an answer. */
function fbCard(l, nowMs){
  const id = Number(l.id);
  const url = fbOpenUrl(l);
  const copied = String(fb.copied) === String(l.id);
  return `<li class="card fb-card${copied ? ' fb-copied' : ''}">
    <div class="fb-who"><b>${fbEsc(fbWho(l))}</b> <span class="fb-sub">in ${fbEsc(fbWhere(l))} · ${fbEsc(fbAgo(l.found_at, nowMs))}</span></div>
    <div class="fb-kind"><span class="pill">${fbEsc(fbKindWords(l.kind))}</span></div>
    ${fbPostHtml(l)}
    <div class="field fb-replyfield"><label for="fbReply-${id}">Your reply. Change a word or two if you like</label>
      <textarea id="fbReply-${id}" class="fb-reply" rows="5" maxlength="800" oninput="fbEdit(${id}, this.value)">${fbEsc(fbReplyNow(l))}</textarea></div>
    <div class="fb-act">
      <button type="button" class="btn" onclick="fbCopy(${id})">${copied ? 'Copied' : 'Copy reply'}</button>
      ${url ? `<a class="btn ghost" href="${fbEsc(url)}" target="_blank" rel="noopener noreferrer">Open on Facebook</a>` : ''}
      <button type="button" class="btn ghost" onclick="fbMark(${id}, 'replied')" aria-label="${fbEsc('Replied to ' + fbWho(l))}">Replied</button>
      <button type="button" class="btn ghost fb-quiet" onclick="fbMark(${id}, 'skipped')" aria-label="${fbEsc('Skip ' + fbWho(l))}">Skip</button>
    </div>
  </li>`;
}

function fbLeadsHtml(nowMs){
  if (fb.err || !fb.loaded) return '';
  const rows = fb.leads || [];
  if (!rows.length) {
    return `${fbNoteHtml('leads')}<div class="card fb-pad"><b>Nobody is asking right now.</b>
      <p>When somebody in one of your Facebook groups asks for help getting clients, their post appears here with a reply ready to copy. The Chrome add-on must be installed and signed in for that to happen: see Settings.</p></div>`;
  }
  return `${fbNoteHtml('leads')}
    <p class="fb-hint">Paste each reply as a comment under the post yourself. Nothing is posted for you.</p>
    <div class="section-head"><b>Waiting for an answer</b><span class="count">${rows.length}</span></div>
    <ul class="fb-list">${rows.map(l => fbCard(l, nowMs)).join('')}</ul>`;
}

function fbDoneHtml(nowMs){
  if (fb.err || !fb.loaded) return '';
  const rows = fb.done || [];
  if (!rows.length) return `${fbNoteHtml('done')}<div class="card fb-pad"><p>Nothing yet. Posts you answer or skip are kept here.</p></div>`;
  const replied = rows.filter(r => r.status === 'replied').length;
  return `${fbNoteHtml('done')}<div class="section-head"><b>Answered or skipped</b><span class="count">${rows.length}</span>${replied ? `<span class="pill green">${replied} replied</span>` : ''}</div>
    <ul class="fb-rows">${rows.map(r => {
      const url = fbOpenUrl(r);
      const text = String(r.text || '');
      return `<li>
      <span class="fb-rowwho"><b>${fbEsc(fbWho(r))}</b> <span class="fb-sub">in ${fbEsc(fbWhere(r))} · ${fbEsc(fbAgo(r.found_at, nowMs))} · ${fbEsc(fbKindWords(r.kind))}</span>
        <span class="fb-sub">${fbEsc(text.length > 140 ? text.slice(0, 140).replace(/\s+\S*$/, '') + '…' : text)}</span></span>
      <span class="fb-rowacts"><span class="pill${r.status === 'replied' ? ' green' : ''}">${r.status === 'replied' ? 'Replied' : 'Skipped'}</span>
        ${url ? `<a class="btn ghost fb-sm" href="${fbEsc(url)}" target="_blank" rel="noopener noreferrer" aria-label="${fbEsc('Open ' + fbWho(r) + ' on Facebook')}">Open</a>` : ''}
        <button type="button" class="btn ghost fb-sm fb-quiet" onclick="fbMark(${Number(r.id)}, 'new')" aria-label="${fbEsc('Put ' + fbWho(r) + ' back under Leads')}">Put back</button></span>
    </li>`; }).join('')}</ul>`;
}

function fbSettingsHtml(nowMs){
  if (fb.err || !fb.loaded) return '';
  const s = fb.settings || {};
  const on = !!s.enabled;
  const saved = FB_INTERVALS.indexOf(Number(s.interval_minutes)) >= 0 ? Number(s.interval_minutes) : 30;
  const every = FB_INTERVALS.indexOf(Number(fb.draft.every)) >= 0 ? Number(fb.draft.every) : saved;
  const own = fbReplies();
  const defaults = fbDefaults();
  const scan = fbScanLine(nowMs);
  return `${fbNoteHtml('settings')}
  <div class="card fb-form fb-switch${on ? ' fb-on' : ''}">
    <div class="fb-status-top"><h4>Facebook lead spotter</h4>
      ${on ? `<button type="button" class="btn ghost" onclick="fbSetEnabled(false)">Turn off</button>`
           : `<button type="button" class="btn" onclick="fbSetEnabled(true)">Turn on</button>`}</div>
    <p class="fb-hint">${on ? 'On. The add-on reads your groups feed, keeps the posts where somebody asks for help getting clients, and tells you once for each. It never posts, comments or messages.'
      : 'Off. The add-on saves nothing and you get no alerts until you turn it on.'}</p>
    <p class="fb-note" role="status">${fbEsc(scan.text)}</p>
    ${scan.warn ? `<p class="fb-warn" role="status">${fbEsc(scan.warn)}</p>` : ''}
  </div>
  <form class="card fb-form" onsubmit="fbSaveSettings(event);return false">
    <h4>How often, and what to say</h4>
    <div class="field fb-narrow"><label for="fbEvery">Check my groups every</label>
      <select id="fbEvery" onchange="fb.draft.every = this.value">${FB_INTERVALS.map(n => `<option value="${n}"${n === every ? ' selected' : ''}>${n} minutes</option>`).join('')}</select></div>
    <p class="fb-hint">Each reply is a comment from you, so keep it to two or three sentences with no link. Leave a box empty to use the wording shown in grey. {this|that} is a choice and {{first_name|there}} is their name.</p>
    ${FB_KINDS.map(([k, label]) => {
      const mine = Object.prototype.hasOwnProperty.call(fb.draft, k) ? String(fb.draft[k]) : String(own[k] == null ? '' : own[k]);
      return `<div class="field"><label for="fbText-${k}">Reply when they are: ${fbEsc(label)}</label>
      <textarea id="fbText-${k}" rows="5" maxlength="600" placeholder="${fbEsc(defaults[k] || '')}" oninput="fbPreview('${k}')" aria-describedby="fbPrevWrap-${k}">${fbEsc(mine)}</textarea>
      <p class="fb-preview" id="fbPrevWrap-${k}"><span class="fb-sub">How it reads to Summer</span><span id="fbPrev-${k}">${fbEsc(fbPreviewText(k, mine))}</span></p></div>`; }).join('')}
    <div class="fb-act"><button type="submit" class="btn">Save</button></div>
  </form>
  <div class="card fb-form">
    <h4>Set up the add-on</h4>
    <ol class="fb-steps">
      <li>Open <span class="fig">chrome://extensions</span> and turn on Developer mode.</li>
      <li>Click “Load unpacked” and choose the <span class="fig">aviance-spotter</span> folder.</li>
      <li>Click the add-on’s icon and sign in with your hub email and password.</li>
      <li>Leave Chrome open; it checks your groups every ${saved} minutes.</li>
    </ol>
    <p class="fb-hint">It only works while the laptop is awake and Chrome is open. It reads the groups you are already in, and nothing else.</p>
  </div>`;
}

/* ---- painting and keeping it live ---------------------------------- */

/* ---- which groups were read ---------------------------------------- */

/* The last 24 hours in numbers: how many groups the add-on knows, how many of
   them it read, and how many posts it looked at. Pure, given the clock. */
function fbCoverage(nowMs){
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const groups = fb.groups || [];
  const fresh = g => { const at = Date.parse((g && g.last_read_at) || ''); return Number.isFinite(at) && now - at <= FB_DAY_MS; };
  const posts = (fb.day || []).reduce((n, r) => { const at = Date.parse((r && r.at) || ''); return n + (Number.isFinite(at) && now - at <= FB_DAY_MS ? Number(r.seen) || 0 : 0); }, 0);
  return {total: groups.length, read: groups.filter(fresh).length, never: groups.filter(g => !g.last_read_at).length, posts, scans: (fb.day || []).length};
}

/* A group's own page, or '' when its id is not one. */
function fbGroupUrl(id){
  return /^[A-Za-z0-9._-]{1,80}$/.test(String(id || '')) ? 'https://www.facebook.com/groups/' + id + '/' : '';
}

function fbGroupsHtml(nowMs){
  if (fb.err || !fb.loaded) return '';
  if (fb.groups == null) return '<div class="card fb-pad" role="status"><p>The list of groups is not in the database yet. Once it is, this fills itself in.</p></div>';
  const now = Number(nowMs == null ? Date.now() : nowMs);
  const groups = fb.groups;
  if (!groups.length) return '<div class="card fb-pad"><p>No group has been read yet. After the add-on\u2019s next scan, every group you are in is listed here with when it was last read.</p></div>';
  const c = fbCoverage(now);
  const num = n => Number(n || 0).toLocaleString('en-US');
  const row = g => {
    const url = fbGroupUrl(g.group_id);
    const name = String(g.name || '').trim() || 'A group (' + String(g.group_id) + ')';
    const at = Date.parse(g.last_read_at || '');
    const stale = Number.isFinite(at) && now - at > FB_DAY_MS;
    const when = !Number.isFinite(at) ? 'Not read yet'
      : 'Read ' + fbAgo(g.last_read_at, now) + ' \u00b7 ' + num(g.last_posts) + (Number(g.last_posts) === 1 ? ' post' : ' posts') + ' that time \u00b7 ' + num(g.posts_total) + ' in all';
    return `<li><span class="fb-rowwho"><b>${fbEsc(name)}</b> <span class="fb-sub">${fbEsc(when)}</span></span>
      <span class="fb-rowacts">${!Number.isFinite(at) ? '<span class="pill">Waiting</span>' : stale ? '<span class="pill amber">Over a day ago</span>' : '<span class="pill green">Read today</span>'}
        ${url ? `<a class="btn ghost fb-sm" href="${fbEsc(url)}" target="_blank" rel="noopener noreferrer" aria-label="${fbEsc('Open ' + name + ' on Facebook')}">Open</a>` : ''}</span></li>`;
  };
  return `<dl class="fb-nums">
      <div class="fb-num"><dt>Groups read, last 24 hours</dt><dd>${num(c.read)} <span class="fb-of">of ${num(c.total)}</span></dd></div>
      <div class="fb-num"><dt>Posts looked at, last 24 hours</dt><dd>${num(c.posts)} <span class="fb-of">in ${num(c.scans)} ${c.scans === 1 ? 'scan' : 'scans'}</span></dd></div>
    </dl>
    <p class="fb-sub fb-gap">Each scan opens the groups read longest ago and reads at least 15 posts down each one. ${c.never ? num(c.never) + (c.never === 1 ? ' group is' : ' groups are') + ' still waiting for a first turn.' : 'Every group has had a turn.'}</p>
    <ul class="fb-rows">${groups.map(row).join('')}</ul>`;
}

const FB_HOSTS = [
  ['fbStatusHost', fbStatusHtml],
  ['fbTabsHost', fbTabsHtml],
  ['fbLeadsHost', fbLeadsHtml],
  ['fbDoneHost', fbDoneHtml],
  ['fbGroupsHost', fbGroupsHtml],
  ['fbSettingsHost', fbSettingsHtml],
];
const FB_PANES = {leads: ['fbLeadsHost'], done: ['fbDoneHost'], groups: ['fbGroupsHost'], settings: ['fbSettingsHost']};

/* A host is redrawn only when its HTML changed, and never under somebody's
   typing unless they pressed something themselves. */
function fbPaintOne(id, byHand){
  const host = fbEl(id);
  if (!host) return;
  const pair = FB_HOSTS.find(h => h[0] === id);
  let html = '';
  try { html = pair[1](); } catch (e) { html = ''; }
  if (fb.painted[id] === html) return;
  if (!byHand && typeof document !== 'undefined' && document.activeElement && typeof host.contains === 'function'
      && host.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(String(document.activeElement.tagName || ''))) return;
  host.innerHTML = html;
  fb.painted[id] = html;
}
function fbPaint(byHand){ for (const [id] of FB_HOSTS) fbPaintOne(id, byHand); }

function fbSay(key, text, bad){
  fb.note[key] = {text: String(text == null ? '' : text), bad: !!bad};
  fbPaint(true);
  return bad ? {ok: false, data: null, error: fb.note[key].text} : fbOk(null);
}

function fbKick(){
  return fbLoad().then(() => { fbPaint(false); try { renderNav(); } catch (e) {} });
}

/* index.html mounts this. Every host is on the page; the tabs hide the panes
   that are not theirs. */
function viewFacebook(){
  const draw = (id) => {
    const pair = FB_HOSTS.find(h => h[0] === id);
    let html = '';
    try { html = pair[1](); } catch (e) { html = ''; }
    fb.painted[id] = html;
    return `<div id="${id}">${html}</div>`;
  };
  const on = fbTabOf(fb.tab);
  return `<div class="fb">
    ${draw('fbStatusHost')}
    ${draw('fbTabsHost')}
    ${FB_TABS.map(([k]) => `<div class="fb-pane" id="fbPane-${k}" role="tabpanel" aria-labelledby="fbTab-${k}"${on === k ? '' : ' hidden'}>${FB_PANES[k].map(draw).join('')}</div>`).join('')}
  </div>`;
}

/* While the screen is open it re-reads every minute, so a post the add-on
   just found appears without a reload and "12 min ago" keeps moving. It stops
   when the owner goes elsewhere. Elsewhere, it asks once how many are waiting,
   for the badge in the sidebar. */
function fbOnRender(v){
  if (fb.timer) { clearInterval(fb.timer); fb.timer = null; }
  if (v !== 'facebook') {
    if (!fb.navAsked && !fb.loaded && fbIsOwner()) {
      fb.navAsked = true;
      fbCountNew().then(n => { if (n != null && !fb.loaded) { fb.navNew = n; try { renderNav(); } catch (e) {} } });
    }
    return;
  }
  if (!fbIsOwner()) return;
  fbKick();
  if (typeof setInterval === 'function') {
    fb.timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      fbKick();
    }, FB_EVERY);
  }
}

/* Sign-out: stop the timer and forget every row. */
function fbForget(){
  if (fb.timer) { clearInterval(fb.timer); }
  const seq = fb.seq + 1;
  Object.assign(fb, fbBlank(), {seq});
}
