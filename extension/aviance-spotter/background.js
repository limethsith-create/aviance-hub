/* =====================================================================
   background.js — Aviance Spotter's service worker (Manifest V3, classic).

   JOB 1  Every N minutes (N from the hub, never under 20, plus 0–4 random
          minutes) open the owner's Facebook groups feed in a small window,
          let scan.js scroll and read it, judge what it read with
          spotter-brain.js, and report to the hub (rpc fb_report).
   JOB 2  Every minute ask the hub for new owner alerts and show each as a
          laptop notification (unless the hub is open in a tab: it shows
          its own).
   SIGN-IN The owner's own Supabase sign-in, typed in the popup. Only the
          session tokens are kept (chrome.storage.local); never the password.

   No AI, no remote code. Nothing here ever writes to Facebook: this file
   opens Facebook pages and closes them; scan.js only scrolls and reads.
   State lives in chrome.storage and timing in chrome.alarms, so a
   service-worker restart loses nothing.
   ===================================================================== */
'use strict';

/* The hub's public address and PUBLISHABLE key (the same two values that
   are public in the hub's index.html). No secret key belongs in this file. */
const SUPA_URL = 'https://zjbxnkpktbghhudjbxhk.supabase.co';
const SUPA_KEY = 'sb_publishable_WV4FANV2hNsmbzK3DbiLFg_9bjiB8Z1';
const HUB_URL = 'https://aviance.store/';

/* Where a scan page opens: 'tab' (a background tab in the window already open,
   which never comes in front of anything) or 'window' (its own small unfocused
   window). A background tab is the quiet one and is what we use.

   Chrome tells a page when it is in the background, and Facebook then stops
   loading the feed: measured on the live site, six scrolls while the page
   believed it was hidden added no posts at all, and the same six scrolls
   believing it was visible took the feed from 6 posts to 20. awake.js keeps
   the ONE page we open believing it is on screen, which is what makes reading
   from a background tab work. */
const SCAN_SURFACE = 'tab';
const SCAN_WINDOW = {width: 480, height: 800, left: 0, top: 0};

/* The marker that tells awake.js this is our page and not one of his. */
const SP_AWAKE = '#avsawake';
const FB_FEED_URL = 'https://www.facebook.com/groups/feed/' + SP_AWAKE;
const SP_MIN_INTERVAL = 20, SP_DEFAULT_INTERVAL = 30, SP_MAX_INTERVAL = 1440;   /* minutes */
const SP_JITTER_MS = 4 * 60 * 1000;
const SP_DEFAULT_EXTRA = 200, SP_MAX_EXTRA = 200;
/* Every 6 hours, read the owner's list of groups. The feed only shows the groups that
   posted lately, so without this a quiet group is never known about and never visited. */
const SP_JOINS_URL = 'https://www.facebook.com/groups/joins/' + SP_AWAKE;
const SP_JOINS_EVERY_MS = 6 * 3600 * 1000;
const SP_PAGE_TIMEOUT_MS = 95 * 1000;       /* a page reads for up to about a minute now */
const SP_GAP_MIN_MS = 12 * 1000, SP_GAP_MAX_MS = 25 * 1000;
const SP_SCAN_STALE_MS = 25 * 60 * 1000;      /* a scan older than this is dead (nine deep pages take about ten minutes) */
const SP_SEEN_CAP = 3000;
const SP_REPORT_CAP = 50;
const SP_ALERT_FRESH_MS = 10 * 60 * 1000;
const SP_ALERT_PAGE = 20;
const SP_LINK_RE = /^#[A-Za-z0-9_/.:-]{1,160}$/;
const SP_GROUP_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SP_KINDS = {fb_lead: 'Facebook lead', ig_queue: 'Instagram list ready', sender_reply: 'Email reply'};
const ALARM_SCAN = 'spot-scan', ALARM_STEP = 'spot-step', ALARM_TICK = 'spot-alerts';
const ALARM_IG = 'spot-ig';

/* ---- Instagram scan constants ----------------------------------------- */
/* Search uses Google (site:instagram.com) in a background tab, then fetches
   each profile page from instagram.com for bio data. Google returns ~6-10
   usernames per search vs Instagram's dropdown which gives 1-5. */
const IG_KEEP_MAX = 40;
const IG_PROFILE_DELAY_MS = 3000;    /* delay between fetching each profile page */
const IG_MIN_POOL = 100;             /* keep searching until 100 new prospects in pool */
const IG_SCAN_COOLDOWN_MS = 25 * 60 * 1000;  /* at most once per 25 min */
const IG_MAX_PROFILES = 30;          /* fetch at most 30 profiles per scan */

/* Google search queries. site:instagram.com restricts to IG profiles/posts.
   Each returns ~6-10 usernames. 2 queries per scan.

   Target avatars (from aviance.online — Aviance books B2B sales meetings
   via cold email for companies with $10K+ deals):
   1. Staffing/recruiting agency owners (core niche)
   2. SaaS/tech founders who sell B2B
   3. Marketing/creative/dev agency owners
   4. Consulting firm owners
   5. Insurance/financial services agency owners
   6. IT/managed services/MSP owners
   7. Commercial services (cleaning, construction, logistics)
   8. People actively looking for lead gen / outbound help */
const IG_GOOGLE_QUERIES = [
  /* ---- staffing / recruiting (core niche) ---- */
  'site:instagram.com "staffing agency" "owner"',
  'site:instagram.com "staffing agency" "founder"',
  'site:instagram.com "recruiting agency" "owner"',
  'site:instagram.com "healthcare staffing" "owner"',
  'site:instagram.com "nurse staffing" "agency"',
  'site:instagram.com "recruiting firm" "founder"',
  'site:instagram.com "staffing" "founder" "texas"',
  'site:instagram.com "staffing" "owner" "florida"',
  'site:instagram.com "temp agency" "owner"',
  'site:instagram.com "executive recruiting" "founder"',
  'site:instagram.com "it staffing" "owner"',
  'site:instagram.com "staffing" "owner" "california"',
  /* ---- SaaS / tech founders ---- */
  'site:instagram.com "saas founder" "b2b"',
  'site:instagram.com "saas" "founder" "outbound"',
  'site:instagram.com "b2b saas" "ceo"',
  'site:instagram.com "startup founder" "b2b sales"',
  /* ---- marketing / creative agencies ---- */
  'site:instagram.com "marketing agency" "owner" "b2b"',
  'site:instagram.com "digital agency" "founder"',
  'site:instagram.com "marketing agency" "founder" "clients"',
  'site:instagram.com "web design agency" "owner"',
  'site:instagram.com "branding agency" "founder"',
  'site:instagram.com "seo agency" "owner"',
  /* ---- consulting / professional services ---- */
  'site:instagram.com "consulting firm" "founder"',
  'site:instagram.com "business consultant" "b2b"',
  'site:instagram.com "management consulting" "founder"',
  /* ---- insurance / financial ---- */
  'site:instagram.com "insurance agency" "owner"',
  'site:instagram.com "insurance" "agency owner" "leads"',
  'site:instagram.com "financial advisor" "b2b"',
  /* ---- IT / managed services ---- */
  'site:instagram.com "managed services" "owner"',
  'site:instagram.com "msp" "owner" "it"',
  'site:instagram.com "it services" "founder"',
  'site:instagram.com "cybersecurity" "founder" "b2b"',
  /* ---- real estate / construction / trades ---- */
  'site:instagram.com "commercial real estate" "broker"',
  'site:instagram.com "construction company" "owner" "b2b"',
  'site:instagram.com "commercial cleaning" "owner"',
  /* ---- logistics / supply chain ---- */
  'site:instagram.com "logistics company" "owner"',
  'site:instagram.com "freight broker" "owner"',
  'site:instagram.com "trucking company" "owner"',
  /* ---- accounting / bookkeeping ---- */
  'site:instagram.com "accounting firm" "owner"',
  'site:instagram.com "cpa" "firm owner" "clients"',
  'site:instagram.com "bookkeeping" "business owner"',
  /* ---- law firms / legal services ---- */
  'site:instagram.com "law firm" "founder"',
  'site:instagram.com "attorney" "firm owner"',
  'site:instagram.com "legal services" "founder" "b2b"',
  /* ---- real estate brokerages ---- */
  'site:instagram.com "real estate brokerage" "owner"',
  'site:instagram.com "commercial real estate" "founder"',
  'site:instagram.com "real estate" "broker" "b2b leads"',
  /* ---- home services (high ticket) ---- */
  'site:instagram.com "hvac company" "owner"',
  'site:instagram.com "plumbing company" "owner"',
  'site:instagram.com "electrical contractor" "owner"',
  'site:instagram.com "roofing company" "owner"',
  /* ---- auto / dealerships ---- */
  'site:instagram.com "auto dealer" "owner"',
  'site:instagram.com "car dealership" "owner"',
  'site:instagram.com "auto repair" "shop owner"',
  /* ---- people looking for lead gen help ---- */
  'site:instagram.com "need more clients" "b2b"',
  'site:instagram.com "cold email" "agency owner"',
  'site:instagram.com "lead generation" "founder" "need"'
];
const IG_QUERIES_PER_RUN = 2;         /* 2 Google searches per scan */

/* ---- the judge (generated file; not written here) -------------------- */

let SP_BRAIN = {ok: false, failed: ['spotter-brain.js did not load']};
try {
  importScripts('spotter-brain.js');
  SP_BRAIN = spBrainCheck();
} catch (e) {
  SP_BRAIN = {ok: false, failed: ['spotter-brain.js did not load: ' + String(e && e.message || e).slice(0, 120)]};
}

function spBrainCheck(){
  const need = ['fbsClean', 'fbsKey', 'fbsJudge', 'fbsPick', 'fbsReply', 'fbsSelfTest'];
  const missing = need.filter(n => typeof globalThis[n] !== 'function');
  if (missing.length) return {ok: false, failed: missing.map(n => n + ' is missing')};
  try {
    const r = fbsSelfTest() || {};
    const failed = Array.isArray(r.failed) ? r.failed.map(x => String(x).slice(0, 120)).slice(0, 10) : [];
    return {ok: r.ok === true, failed: r.ok === true ? [] : (failed.length ? failed : ['self-check failed'])};
  } catch (e) {
    return {ok: false, failed: ['self-check threw: ' + String(e && e.message || e).slice(0, 120)]};
  }
}

/* ---- pure helpers (unit-tested) -------------------------------------- */

function spClampInterval(v){
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return SP_DEFAULT_INTERVAL;
  return Math.min(SP_MAX_INTERVAL, Math.max(SP_MIN_INTERVAL, n));
}
function spClampExtra(v){
  const n = Math.floor(Number(v));
  if (v == null || v === '' || !Number.isFinite(n)) return SP_DEFAULT_EXTRA;
  return Math.min(SP_MAX_EXTRA, Math.max(0, n));
}
/* When the next scan is due: the interval plus 0–4 random minutes. */
function spNextScanAt(nowMs, intervalMinutes, rnd){
  const r = rnd == null ? Math.random() : Math.min(0.999999, Math.max(0, Number(rnd) || 0));
  return nowMs + spClampInterval(intervalMinutes) * 60000 + Math.floor(r * SP_JITTER_MS);
}
/* The wait between two Facebook pages: 12–25 s. */
function spGapMs(rnd){
  const r = rnd == null ? Math.random() : Math.min(0.999999, Math.max(0, Number(rnd) || 0));
  return SP_GAP_MIN_MS + Math.floor(r * (SP_GAP_MAX_MS - SP_GAP_MIN_MS));
}
/* A settings row from the hub -> the values used here. */
function spSettingsFrom(row){
  const r = row && typeof row === 'object' ? row : {};
  const replies = {};
  if (r.replies && typeof r.replies === 'object' && !Array.isArray(r.replies)) {
    for (const k of Object.keys(r.replies).slice(0, 40)) if (typeof r.replies[k] === 'string') replies[k] = r.replies[k].slice(0, 4000);
  }
  return {enabled: r.enabled !== false, interval_minutes: spClampInterval(r.interval_minutes), extra_groups: spClampExtra(r.extra_groups), replies};
}
/* Keep the newest SP_SEEN_CAP keys, oldest first, no repeats. */
function spCapKeys(keys, cap){
  const max = cap == null ? SP_SEEN_CAP : cap;
  const out = [], had = new Set();
  const list = Array.isArray(keys) ? keys : [];
  for (let i = list.length - 1; i >= 0 && out.length < max; i--) {
    const k = String(list[i] == null ? '' : list[i]);
    if (!k || had.has(k)) continue;
    had.add(k); out.push(k);
  }
  return out.reverse();
}
function spGroupUrl(id){
  return SP_GROUP_ID_RE.test(String(id || '')) ? 'https://www.facebook.com/groups/' + id + '/?sorting_setting=CHRONOLOGICAL' + SP_AWAKE : '';
}
/* Which single groups get a direct look this time: the ones looked at
   longest ago (never looked at first). groups = {id: {name, seenAt, lastDirect}}.
   When n is 0 the scan skips single groups; otherwise ALL known groups are
   visited, ordered by least-recently-visited first. */
function spPickGroups(groups, n){
  if (spClampExtra(n) === 0) return [];
  const g = groups && typeof groups === 'object' ? groups : {};
  return Object.keys(g).filter(id => SP_GROUP_ID_RE.test(id))
    .sort((a, b) => (Number(g[a].lastDirect) || 0) - (Number(g[b].lastDirect) || 0) || (a < b ? -1 : a > b ? 1 : 0));
}
/* Remember the groups met in the feed; forget ones not met for 30 days. */
function spNoteGroups(groups, posts, nowMs){
  const g = Object.assign({}, groups && typeof groups === 'object' ? groups : {});
  for (const p of posts || []) {
    const id = String(p && p.group_id || '');
    if (!SP_GROUP_ID_RE.test(id)) continue;
    const had = g[id] || {name: '', seenAt: 0, lastDirect: 0};
    g[id] = {name: String(p.group_name || had.name || '').slice(0, 200), seenAt: nowMs, lastDirect: Number(had.lastDirect) || 0};
  }
  const ids = Object.keys(g).filter(id => nowMs - (Number(g[id].seenAt) || 0) < 30 * 86400000)
    .sort((a, b) => (Number(g[b].seenAt) || 0) - (Number(g[a].seenAt) || 0)).slice(0, 150);
  const out = {};
  for (const id of ids) out[id] = g[id];
  return out;
}
/* The groups list read off /groups/joins/ -> the same shape spNoteGroups keeps.
   A group already known keeps when it was last looked at directly. */
function spNoteList(groups, list, nowMs){
  const g = Object.assign({}, groups && typeof groups === 'object' ? groups : {});
  for (const item of Array.isArray(list) ? list.slice(0, 300) : []) {
    const id = String(item && item.id || '');
    if (!SP_GROUP_ID_RE.test(id)) continue;
    const had = g[id] || {name: '', seenAt: 0, lastDirect: 0};
    g[id] = {name: String(item.name || had.name || '').slice(0, 200), seenAt: nowMs, lastDirect: Number(had.lastDirect) || 0};
  }
  return g;
}
/* One post as it came from scan.js -> plain strings, or null. */
function spCleanPost(p){
  if (!p || typeof p !== 'object') return null;
  const s = (v, n) => String(v == null ? '' : v).slice(0, n);
  const text = s(p.text, 8000);
  const gid = s(p.group_id, 80);
  if (!text.trim() || !SP_GROUP_ID_RE.test(gid)) return null;
  const aid = s(p.author_id, 80);
  const url = s(p.post_url, 300);
  return {
    group_id: gid, group_name: s(p.group_name, 200),
    author_id: SP_GROUP_ID_RE.test(aid) ? aid : '', author_name: s(p.author_name, 200),
    text,
    post_url: /^https:\/\/www\.facebook\.com\/groups\/[A-Za-z0-9._-]{1,80}\/(posts|permalink)\/[0-9]{1,40}\/$/.test(url) ? url : ''
  };
}
/* All pages' posts -> each post once (by the brain's key), with its link. */
function spUniquePosts(posts){
  const out = [], urlByKey = {}, at = {};
  for (const raw of posts || []) {
    const p = spCleanPost(raw);
    if (!p) continue;
    let key = '';
    try { key = String(fbsKey({group_id: p.group_id, author_id: p.author_id, text: p.text}) || ''); } catch (e) { key = ''; }
    if (!key) continue;
    if (at[key] === undefined) {
      at[key] = out.length; urlByKey[key] = p.post_url;
      out.push({group_id: p.group_id, group_name: p.group_name, author_id: p.author_id, author_name: p.author_name, text: p.text});
    } else {
      if (!urlByKey[key] && p.post_url) urlByKey[key] = p.post_url;
      if (p.text.length > out[at[key]].text.length) out[at[key]].text = p.text;   /* the reading opened with "See more" wins */
    }
  }
  return {posts: out, urlByKey};
}
function spSeed(key){
  let h = 2166136261;
  const s = String(key || '');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
/* What the brain picked -> the rows fb_report takes. The hub's own reply
   words win over the built-in ones when the hub has any for that kind. */
function spReportRows(picks, urlByKey, replies, seenKeys){
  const seen = new Set(Array.isArray(seenKeys) ? seenKeys : Array.from(seenKeys || []));
  const rows = [];
  const s = (v, n) => String(v == null ? '' : v).slice(0, n);
  for (const p of Array.isArray(picks) ? picks : []) {
    const key = s(p && p.key, 200);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    let reply = s(p.reply, 4000);
    const own = replies && typeof replies[p.kind] === 'string' && replies[p.kind].trim();
    if (own) {
      try { const r = fbsReply(p.kind, p.author_name, replies, spSeed(key)); if (typeof r === 'string' && r.trim()) reply = r.slice(0, 4000); } catch (e) { /* keep the built-in reply */ }
    }
    rows.push({
      post_key: key, kind: s(p.kind, 60), why: s(p.why, 500), text: s(p.text, 8000), reply,
      group_id: s(p.group_id, 80), group_name: s(p.group_name, 200),
      author_id: s(p.author_id, 80), author_name: s(p.author_name, 200),
      post_url: s(urlByKey && urlByKey[key], 300)
    });
  }
  return rows;
}
/* The short plain note the hub shows beside "last scan". pages = one entry
   per Facebook page opened: {count, visibility, signed_out, timed_out, feed_found}. */
function spScanNote(pages){
  const list = Array.isArray(pages) ? pages : [];
  if (!list.length) return 'no page was opened';
  if (list.some(p => p.signed_out)) return 'signed out of Facebook';
  const problems = [];
  let good = 0;
  for (const p of list) {
    if (p.count > 0) { good++; continue; }
    const why = p.timed_out ? 'page did not answer in time'
      : p.visibility === 'hidden' ? 'feed did not load (tab hidden)'
      : p.feed_found ? 'feed was empty' : 'feed did not load';
    if (!problems.includes(why)) problems.push(why);
  }
  if (!problems.length) {
    /* every page read fine. Say so when they were read while out of sight: that is
       awake.js doing its job, and the day it stops this line goes away. */
    return list.every(p => p.visibility === 'hidden') ? 'ok (read in the background)' : 'ok';
  }
  return (problems.join('; ') + ' (' + good + ' of ' + list.length + ' pages read)').slice(0, 200);
}

/* An alert row -> what the laptop shows. Pure. */
function spKindLabel(kind){
  const k = String(kind || '');
  if (SP_KINDS[k]) return SP_KINDS[k];
  const words = k.replace(/_+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Alert';
}
function spAlertShape(row){
  const r = row || {};
  const lines = String(r.text == null ? '' : r.text).split('\n').map(x => x.trim()).filter(Boolean);
  const link = SP_LINK_RE.test(String(r.link || '')) ? String(r.link) : '';
  return {title: 'Aviance · ' + spKindLabel(r.kind), message: (lines[0] || '').slice(0, 240), contextMessage: (lines[1] || '').slice(0, 120), link};
}
/* Only a real hub '#' link is ever followed; anything else opens the hub's front page. */
function spAlertTarget(link){
  return SP_LINK_RE.test(String(link == null ? '' : link)) ? HUB_URL + String(link) : HUB_URL;
}
/* Rows older than 10 minutes are never shown (no backlog after the laptop wakes). */
function spAlertFresh(row, nowMs){
  const r = row || {};
  if (!r.id || !String(r.text || '').trim()) return false;
  const at = Date.parse(r.created_at || '');
  if (!Number.isFinite(at)) return false;
  return nowMs - at <= SP_ALERT_FRESH_MS;
}
function spNoteId(row){ const s = spAlertShape(row); return 'al:' + String(Number(row.id) || 0) + ':' + s.link; }
function spNoteLink(noteId){
  const m = /^al:\d+:(.*)$/.exec(String(noteId || ''));
  return m ? m[1] : '';
}
function spIsHubMain(url){
  try { const u = new URL(String(url || '')); return u.origin === 'https://aviance.store' && (u.pathname === '/' || u.pathname === '/index.html'); }
  catch (e) { return false; }
}
/* A sign-in answer from Supabase -> what is kept. No password in, none out. */
function spAuthFrom(j, nowMs){
  if (!j || typeof j.access_token !== 'string' || !j.access_token || typeof j.refresh_token !== 'string' || !j.refresh_token) return null;
  const nowS = Math.floor(nowMs / 1000);
  let exp = Number(j.expires_at);
  if (!Number.isFinite(exp) || exp < nowS) exp = nowS + (Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600);
  return {access_token: j.access_token, refresh_token: j.refresh_token, expires_at: exp, email: String(j.user && j.user.email || '').slice(0, 200)};
}

/* ---- storage, one-at-a-time ------------------------------------------ */

async function stGet(key, dflt){
  const o = await chrome.storage.local.get(key);
  return o && o[key] !== undefined ? o[key] : dflt;
}
function stSet(obj){ return chrome.storage.local.set(obj); }
function stDrop(key){ return chrome.storage.local.remove(key); }

let spChain = Promise.resolve();
/* Every change to the scan runs through here, so two can never interleave. */
function spSerial(fn){
  const run = spChain.then(fn);
  spChain = run.then(() => {}, () => {});
  return run;
}

/* ---- sign-in ---------------------------------------------------------- */

async function spSignIn(email, password){
  const mail = String(email || '').trim();
  const pass = String(password || '');
  if (!mail || !pass) return {ok: false, error: 'Type your email and password.'};
  let res, j = null;
  try {
    res = await fetch(SUPA_URL + '/auth/v1/token?grant_type=password', {
      method: 'POST', headers: {apikey: SUPA_KEY, 'Content-Type': 'application/json'},
      body: JSON.stringify({email: mail, password: pass})
    });
    j = await res.json().catch(() => null);
  } catch (e) {
    return {ok: false, error: 'Could not reach the hub. Check the internet and try again.'};
  }
  const auth = res.ok ? spAuthFrom(j, Date.now()) : null;
  if (!auth) {
    return {ok: false, error: res.status === 400 || res.status === 401 ? 'That email and password did not match. Use the same ones you sign in with at aviance.store.' : res.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'The hub did not accept the sign-in (' + res.status + ').'};
  }
  if (!auth.email) auth.email = mail.slice(0, 200);
  await stSet({auth, signedOutNotified: false});
  await spEnsureAlarms(true);
  spAlertsTick().catch(() => {});
  return {ok: true};
}

async function spSignOut(){
  const a = await stGet('auth', null);
  await stDrop(['auth', 'alertsLastId']);
  await stSet({signedOutNotified: true});     /* he chose this: no "you are signed out" pop-up */
  if (a && a.access_token) {
    try { await fetch(SUPA_URL + '/auth/v1/logout?scope=local', {method: 'POST', headers: {apikey: SUPA_KEY, Authorization: 'Bearer ' + a.access_token}}); } catch (e) { /* offline: the tokens are gone from here anyway */ }
  }
  return {ok: true};
}

/* The session ended without him asking: say so once. */
async function spLostSession(){
  await stDrop(['auth']);
  if (await stGet('signedOutNotified', false)) return;
  await stSet({signedOutNotified: true});
  try {
    await chrome.notifications.create('signed-out', {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: 'Aviance Spotter',
      message: 'Aviance Spotter is signed out. Click the icon to sign in.', priority: 2, requireInteraction: false
    });
  } catch (e) { /* notifications blocked: the popup still says it */ }
}

let spRefreshing = null;
function spRefresh(){
  if (!spRefreshing) spRefreshing = spDoRefresh().finally(() => { spRefreshing = null; });
  return spRefreshing;
}
async function spDoRefresh(){
  const a = await stGet('auth', null);
  if (!a || !a.refresh_token) return '';
  let res, j = null;
  try {
    res = await fetch(SUPA_URL + '/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', headers: {apikey: SUPA_KEY, 'Content-Type': 'application/json'},
      body: JSON.stringify({refresh_token: a.refresh_token})
    });
    j = await res.json().catch(() => null);
  } catch (e) { return ''; }                       /* offline: try again next time, stay signed in */
  const next = res.ok ? spAuthFrom(j, Date.now()) : null;
  if (next) {
    if (!next.email) next.email = a.email || '';
    await stSet({auth: next});
    return next.access_token;
  }
  if (res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408) await spLostSession();
  return '';
}
/* A usable access token, or ''. Refreshes when under 5 minutes remain. */
async function spToken(force){
  const a = await stGet('auth', null);
  if (!a) return '';
  const left = Number(a.expires_at) * 1000 - Date.now();
  if (!force && left > 5 * 60 * 1000) return a.access_token;
  const fresh = await spRefresh();
  if (fresh) return fresh;
  return !force && left > 15 * 1000 && (await stGet('auth', null)) ? a.access_token : '';
}

/* One call to the hub as the signed-in owner. On a 401 it refreshes once. */
async function spApi(path, init){
  let token = await spToken(false);
  if (!token) return {ok: false, status: 0, data: null, error: 'signed out'};
  let r = await spFetch(path, init, token);
  if (r.status === 401) {
    token = await spToken(true);
    if (!token) return {ok: false, status: 401, data: null, error: 'signed out'};
    r = await spFetch(path, init, token);
  }
  return r;
}
async function spFetch(path, init, token){
  const o = init || {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const hdrs = Object.assign({apikey: SUPA_KEY, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, o.headers || {});
    const res = await fetch(SUPA_URL + path, {
      method: o.method || 'GET', signal: ctl.signal,
      headers: hdrs,
      body: o.body === undefined ? undefined : JSON.stringify(o.body)
    });
    const data = await res.json().catch(() => null);
    return {ok: res.ok, status: res.status, data, error: res.ok ? '' : 'the hub answered ' + res.status};
  } catch (e) {
    return {ok: false, status: 0, data: null, error: 'could not reach the hub'};
  } finally { clearTimeout(timer); }
}

/* ---- settings (they live in the hub, not here) ------------------------ */

/* The hub's settings, or the last known ones when it cannot be reached,
   or null when it has never been reached. */
async function spLoadSettings(){
  const r = await spApi('/rest/v1/fb_settings?id=eq.1&select=enabled,interval_minutes,extra_groups,replies');
  if (r.ok && Array.isArray(r.data)) {
    const s = spSettingsFrom(r.data[0]);
    s.at = Date.now();
    await stSet({settings: s});
    return s;
  }
  return stGet('settings', null);
}

/* ---- JOB 1: the scan --------------------------------------------------- */

async function spScheduleNext(){
  const s = await stGet('settings', null);
  const at = spNextScanAt(Date.now(), s ? s.interval_minutes : SP_DEFAULT_INTERVAL);
  await stSet({nextScanAt: at});
  await chrome.alarms.create(ALARM_SCAN, {when: at});
  return at;
}

async function spEnsureAlarms(soon){
  const tick = await chrome.alarms.get(ALARM_TICK);
  if (!tick) await chrome.alarms.create(ALARM_TICK, {periodInMinutes: 1, delayInMinutes: 1});
  const scan = await chrome.alarms.get(ALARM_SCAN);
  const due = Number(await stGet('nextScanAt', 0)) || 0;
  const never = !(await stGet('lastScan', null));
  /* also reschedule if the alarm exists but its time has passed (laptop slept
     through it) or if no scan is due for a long time */
  const pastDue = scan && due > 0 && due < Date.now() - 60000;
  if (!scan || (soon && never) || pastDue) {
    const at = soon && never ? Date.now() + 60000 : due > Date.now() + 30000 && !pastDue ? due : Date.now() + 60000;
    await stSet({nextScanAt: at});
    await chrome.alarms.create(ALARM_SCAN, {when: at});
  }
}

async function spCloseSurface(scan){
  if (!scan) return;
  try {
    if (scan.windowId != null) await chrome.windows.remove(scan.windowId);
    else if (scan.tabId != null) await chrome.tabs.remove(scan.tabId);
  } catch (e) { /* already closed */ }
  scan.windowId = null; scan.tabId = null;
}

/* Open the scan's current page. It is only ever opened, read and closed. */
async function spOpenPage(scan){
  const page = scan.queue[scan.idx];
  scan.windowId = null; scan.tabId = null;
  try {
    if (SCAN_SURFACE === 'window') {
      const w = await chrome.windows.create(Object.assign({url: page.url, type: 'popup', focused: false}, SCAN_WINDOW));
      scan.windowId = w.id;
      let tab = w.tabs && w.tabs[0];
      if (!tab) tab = (await chrome.tabs.query({windowId: w.id}))[0];
      scan.tabId = tab ? tab.id : null;
    } else {
      const t = await chrome.tabs.create({url: page.url, active: false});
      scan.tabId = t.id;
    }
  } catch (e) { scan.openError = String(e && e.message || e).slice(0, 120); }
  scan.phase = 'page';
  scan.pageOpenedAt = Date.now();
  await stSet({scan});
  await chrome.alarms.create(ALARM_STEP, {when: Date.now() + SP_PAGE_TIMEOUT_MS});
  if (scan.tabId != null) spKick(scan.tabId, scan.token, 0, (scan.queue[scan.idx] || {}).mode);
}

/* Tell scan.js in OUR page to start. It may not be listening yet, so try
   again for a few seconds; it ignores a second start. */
function spKick(tabId, token, tries, mode){
  chrome.tabs.sendMessage(tabId, {type: 'aviance-scan-start', token, mode: mode || 'feed'}).then(
    ack => { if (!(ack && ack.ok) && tries < 12) setTimeout(() => spKick(tabId, token, tries + 1, mode), 1000); },
    () => { if (tries < 12) setTimeout(() => spKick(tabId, token, tries + 1, mode), 1000); }
  );
}

/* Begin a scan. why: 'alarm' or 'manual'. Never two at once. */
function spScanStart(why){
  return spSerial(async () => {
    const cur = await stGet('scan', null);
    if (cur && Date.now() - Number(cur.startedAt || 0) < SP_SCAN_STALE_MS) return {ok: false, why: 'busy', words: 'A scan is already running.'};
    if (cur) { await spCloseSurface(cur); await stDrop('scan'); }
    if (!(await stGet('auth', null))) return {ok: false, why: 'signed-out', words: 'Sign in first.'};
    const s = await spLoadSettings();
    if (!(await stGet('auth', null))) return {ok: false, why: 'signed-out', words: 'Sign in first.'};
    if (!s) {
      await stSet({lastScan: {at: Date.now(), note: 'could not reach the hub', seen: 0, matched: 0, added: 0, known: 0, reported: false}});
      return {ok: false, why: 'offline', words: 'Could not reach the hub.'};
    }
    if (!s.enabled) return {ok: false, why: 'off', words: 'Facebook scanning is turned off in the hub.'};
    if (!SP_BRAIN.ok) {
      const note = 'self-check failed; not scanning';
      const r = await spApi('/rest/v1/rpc/fb_report', {method: 'POST', body: {p_posts: [], p_scan: {seen: 0, matched: 0, note}}});
      await stSet({lastScan: {at: Date.now(), note, seen: 0, matched: 0, added: 0, known: 0, reported: r.ok}});
      return {ok: false, why: 'self-check', words: 'The built-in self-check failed, so nothing is scanned.'};
    }
    const now = Date.now();
    const token = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');
    const scan = {
      token, why: String(why || 'alarm'), startedAt: now, idx: 0, phase: 'page', pages: [], posts: [],
      extra: s.extra_groups, queue: []      /* single groups are added once the feed is read */
    };
    /* the groups list, when it has never been read or was read over 6 hours ago */
    const joinsAt = Number(await stGet('joinsAt', 0)) || 0;
    if (now - joinsAt > SP_JOINS_EVERY_MS) scan.queue.push({url: SP_JOINS_URL, group_id: '', mode: 'joins'});
    scan.queue.push({url: FB_FEED_URL, group_id: '', mode: 'feed'});
    await spOpenPage(scan);
    return {ok: true, words: 'Scanning now.'};
  });
}

/* One page is finished (it reported, or it ran out of time). */
async function spPageDone(scan, res){
  await chrome.alarms.clear(ALARM_STEP);
  await spCloseSurface(scan);
  const r = res || {};
  const posts = (Array.isArray(r.posts) ? r.posts.slice(0, 300) : []).map(spCleanPost).filter(Boolean);
  const url = String(r.url || '');
  let path = '';
  try { path = new URL(url).pathname; } catch (e) { path = ''; }
  scan.pages.push({
    url: scan.queue[scan.idx].url, count: posts.length, visibility: String(r.visibility || ''),
    signed_out: r.signed_out === true || /\/login|\/checkpoint/.test(path),
    timed_out: r.timed_out === true, feed_found: r.feed_found === true
  });
  scan.posts = scan.posts.concat(posts).slice(0, 900);
  const stop = scan.pages[scan.pages.length - 1].signed_out;
  let groups = spNoteGroups(await stGet('groups', {}), posts, Date.now());
  if ((scan.queue[scan.idx] || {}).mode === 'joins') {
    groups = spNoteList(groups, r.groups, Date.now());
    if (!stop) await stSet({joinsAt: Date.now()});
    scan.known = (Array.isArray(r.groups) ? r.groups : []).filter(x => x && SP_GROUP_ID_RE.test(String(x.id || '')))
      .slice(0, 300).map(x => ({id: String(x.id), name: String(x.name || '').slice(0, 120)}));
    scan.pages[scan.pages.length - 1].groups = Object.keys(groups).length;
  }
  if ((scan.queue[scan.idx] || {}).mode === 'feed' && !stop) {   /* the feed is read: now pick the single groups for a direct look */
    for (const id of spPickGroups(groups, scan.extra)) {
      groups[id].lastDirect = Date.now();
      scan.queue.push({url: spGroupUrl(id), group_id: id});
    }
  }
  await stSet({groups});
  scan.idx++;
  if (!stop && scan.idx < scan.queue.length) {
    scan.phase = 'gap';
    await stSet({scan});
    await chrome.alarms.create(ALARM_STEP, {when: Date.now() + spGapMs()});
    return;
  }
  await spFinish(scan);
}

/* What this scan read, group by group, for the hub's "which groups were read"
   list. posts = every post read (already de-duplicated); queue/pages = the
   pages opened. A group opened directly counts as read even when it gave no
   post with words in it. Pure. */
function spCoverage(posts, queue, pages){
  const by = {};
  const touch = (id, name) => {
    if (!SP_GROUP_ID_RE.test(String(id || ''))) return null;
    if (!by[id]) by[id] = {id: String(id), name: '', posts: 0, direct: false};
    if (name && !by[id].name) by[id].name = String(name).slice(0, 120);
    return by[id];
  };
  for (const p of posts || []) { const g = touch(p && p.group_id, p && p.group_name); if (g) g.posts++; }
  (queue || []).forEach((q, i) => {
    const page = (pages || [])[i];
    if (!q || !q.group_id || !page || page.timed_out || page.signed_out) return;
    if (!(page.count > 0 || page.feed_found)) return;     /* it never loaded: not read */
    const g = touch(q.group_id, '');
    if (g) g.direct = true;
  });
  return Object.keys(by).map(k => by[k]).sort((a, b) => b.posts - a.posts).slice(0, 80);
}

/* Judge what was read and tell the hub — on every scan, even an empty one. */
async function spFinish(scan, extraNote){
  await chrome.alarms.clear(ALARM_STEP);
  await spCloseSurface(scan);
  const seenKeys = await stGet('seenKeys', []);
  const settings = await stGet('settings', null);
  let note = spScanNote(scan.pages);
  if (extraNote) note = (note === 'ok' ? extraNote : note + '; ' + extraNote).slice(0, 200);
  let looked = 0, rows = [], cover = [];
  try {
    const u = spUniquePosts(scan.posts);
    looked = u.posts.length;
    cover = spCoverage(u.posts, scan.queue, scan.pages);
    const names = await stGet('groups', {});
    for (const g of cover) if (!g.name && names[g.id] && names[g.id].name) g.name = String(names[g.id].name).slice(0, 120);
    rows = spReportRows(fbsPick(u.posts, seenKeys), u.urlByKey, settings && settings.replies, seenKeys);
  } catch (e) {
    rows = [];
    note = ('could not judge the posts: ' + String(e && e.message || e)).slice(0, 200);
  }
  const matched = rows.length;
  const sent = rows.slice(0, SP_REPORT_CAP);
  const r = await spApi('/rest/v1/rpc/fb_report', {method: 'POST', body: {p_posts: sent, p_scan: {seen: looked, matched, note, groups: cover, known: Array.isArray(scan.known) ? scan.known.slice(0, 300) : undefined}}});
  const last = {at: Date.now(), note, seen: looked, matched, added: 0, known: 0, reported: r.ok, pages: scan.pages.length, groups: cover.length};
  if (r.ok) {
    last.added = Number(r.data && r.data.added) || 0;
    last.known = Number(r.data && r.data.known) || 0;
    await stSet({seenKeys: spCapKeys(seenKeys.concat(sent.map(x => x.post_key)))});
  } else {
    last.error = r.error === 'signed out' ? 'not signed in to the hub' : r.error;
  }
  await stSet({lastScan: last});
  await stDrop('scan');
  return last;
}

/* scan.js reports. Only the page this scan opened, with this scan's token. */
function spOnReport(msg, sender){
  return spSerial(async () => {
    const scan = await stGet('scan', null);
    if (!scan || scan.phase !== 'page' || !sender || !sender.tab || sender.tab.id !== scan.tabId || msg.token !== scan.token) return {ok: false};
    await spPageDone(scan, msg);
    return {ok: true};
  });
}

/* The step alarm: open the next page, or give up on one that never answered. */
function spOnStep(){
  return spSerial(async () => {
    const scan = await stGet('scan', null);
    if (!scan) return;
    if (scan.phase === 'gap') return spOpenPage(scan);
    const waited = Date.now() - Number(scan.pageOpenedAt || 0);
    if (waited < SP_PAGE_TIMEOUT_MS - 2000) { await chrome.alarms.create(ALARM_STEP, {when: Number(scan.pageOpenedAt) + SP_PAGE_TIMEOUT_MS}); return; }
    return spPageDone(scan, {timed_out: true, posts: []});
  });
}

/* A scan that stopped half way (Chrome closed, laptop slept) is wrapped up.
   After cleaning up a stale scan, schedule the next one soon so the system
   resumes scanning right away instead of waiting for a past-due alarm. */
function spSweep(){
  return spSerial(async () => {
    const scan = await stGet('scan', null);
    if (!scan) return;
    const age = Date.now() - Number(scan.startedAt || 0);
    if (age >= SP_SCAN_STALE_MS) {
      await spFinish(scan, 'scan was interrupted');
      /* schedule a fresh scan in 30–60 s so the system resumes right away */
      const at = Date.now() + 30000 + Math.floor(Math.random() * 30000);
      await stSet({nextScanAt: at});
      await chrome.alarms.create(ALARM_SCAN, {when: at});
      return;
    }
    if (!(await chrome.alarms.get(ALARM_STEP))) await chrome.alarms.create(ALARM_STEP, {when: Date.now() + 30000});
  });
}

/* ---- JOB 2: hub alerts as laptop notifications ------------------------ */

let spTicking = null;
function spAlertsTick(){
  if (!spTicking) spTicking = spDoAlertsTick().finally(() => { spTicking = null; });
  return spTicking;
}
async function spHubOpen(){
  try { return (await chrome.tabs.query({url: HUB_URL + '*'})).length > 0; } catch (e) { return false; }
}
async function spDoAlertsTick(){
  if (!(await stGet('auth', null))) return {shown: 0};
  let last = await stGet('alertsLastId', null);
  if (last == null) {                               /* first run: start from now, show nothing */
    const r = await spApi('/rest/v1/owner_alerts?select=id&order=id.desc&limit=1');
    if (r.ok && Array.isArray(r.data)) await stSet({alertsLastId: Number(r.data[0] && r.data[0].id) || 0});
    return {shown: 0};
  }
  last = Number(last) || 0;
  let shown = 0;
  for (let page = 0; page < 25; page++) {           /* a backlog is walked through, not replayed */
    const r = await spApi('/rest/v1/owner_alerts?id=gt.' + last + '&order=id.asc&limit=' + SP_ALERT_PAGE + '&select=id,kind,text,link,created_at');
    if (!r.ok || !Array.isArray(r.data) || !r.data.length) break;
    const hubOpen = await spHubOpen();
    const now = Date.now();
    for (const row of r.data) {
      const id = Number(row && row.id) || 0;
      if (id <= last) continue;
      last = id;
      if (hubOpen || !spAlertFresh(row, now)) continue;
      const s = spAlertShape(row);
      const opts = {type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title: s.title, message: s.message, priority: 2, requireInteraction: false};
      if (s.contextMessage) opts.contextMessage = s.contextMessage;
      try { await chrome.notifications.create(spNoteId(row), opts); shown++; } catch (e) { /* blocked by the system */ }
    }
    await stSet({alertsLastId: last});
    if (r.data.length < SP_ALERT_PAGE) break;
  }
  return {shown};
}

/* A click on a notification: bring the hub forward on the right screen. */
async function spOpenHub(url){
  let tabs = [];
  try { tabs = await chrome.tabs.query({url: HUB_URL + '*'}); } catch (e) { tabs = []; }
  const main = tabs.find(t => spIsHubMain(t.url));
  try {
    if (main) {
      await chrome.tabs.update(main.id, url === HUB_URL ? {active: true} : {active: true, url});
      await chrome.windows.update(main.windowId, {focused: true});
      return;
    }
    await chrome.tabs.create({url});
  } catch (e) {
    try { await chrome.windows.create({url, focused: true}); } catch (e2) { /* nothing to open it in */ }
  }
}

/* ---- the popup's view -------------------------------------------------- */

async function spStatus(fresh){
  const auth = await stGet('auth', null);
  let settings = await stGet('settings', null);
  if (auth && fresh && (!settings || Date.now() - Number(settings.at || 0) > 30000)) {
    try { settings = await spLoadSettings(); } catch (e) { /* keep the last known */ }
  }
  const scan = await stGet('scan', null);
  const still = await stGet('auth', null);
  return {
    signedIn: !!still, email: still ? String(still.email || '') : '',
    enabled: settings ? settings.enabled !== false : null,
    interval: settings ? settings.interval_minutes : null,
    lastScan: await stGet('lastScan', null),
    nextScanAt: Number(await stGet('nextScanAt', 0)) || 0,
    scanning: !!scan && Date.now() - Number(scan.startedAt || 0) < SP_SCAN_STALE_MS,
    brain: {ok: SP_BRAIN.ok, failed: SP_BRAIN.failed.slice(0, 5)},
    igLastScan: await stGet('igLastScan', null)
  };
}

/* ---- JOB 3: Instagram prospect scan (every 30 min, no Apify) ----------- */

/* Searches Google for Instagram profiles (site:instagram.com) in a background
   tab, reads the usernames via ig-google.js content script, then fetches each
   profile page from instagram.com for full bio data, judges with igfJudge,
   and upserts good ones to ig_prospects.
   All read-only: no follows, likes, comments or DMs. */

function igSleep(ms){ return new Promise(r => setTimeout(r, ms)); }

const IG_PAGE_TIMEOUT_MS = 30000;

/* Fetch a user's profile page and extract structured data from the HTML JSON.
   Instagram embeds profile data in <script type="application/json" data-sjs>.
   Retries once after 5 s on failure so a single network hiccup does not lose
   the handle forever. */
async function igFetchProfile(handle){
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await igSleep(5000);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch('https://www.instagram.com/' + encodeURIComponent(handle) + '/', {
        signal: ctl.signal,
        headers: {'Accept': 'text/html,application/xhtml+xml'}
      });
      if (!res.ok) { clearTimeout(timer); continue; }
      const html = await res.text();
      clearTimeout(timer);
      const profile = igParseProfileHtml(html, handle);
      if (profile) return profile;
      /* parsed nothing — retry once in case the page was half-loaded */
      continue;
    } catch (e) { clearTimeout(timer); continue; }
  }
  return null;
}

/* Parse Instagram profile data out of the page HTML. */
function igParseProfileHtml(html, handle){
  const blocks = html.match(/<script[^>]*type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/gi);
  if (!blocks) return null;
  for (const block of blocks) {
    const jsonMatch = block.match(/>(\{[\s\S]*?\})<\/script>/i);
    if (!jsonMatch) continue;
    try {
      const data = JSON.parse(jsonMatch[1]);
      const user = igFindUser(data, handle);
      if (user) return user;
    } catch (e) { /* try next block */ }
  }
  return null;
}

/* Recursively search a parsed JSON object for a user object matching the handle. */
function igFindUser(obj, handle, depth){
  if (!obj || typeof obj !== 'object' || (depth || 0) > 12) return null;
  if (typeof obj.username === 'string' && obj.username.toLowerCase() === handle.toLowerCase() && typeof obj.full_name === 'string') {
    return igNormalizeUser(obj);
  }
  for (const key of Object.keys(obj)) {
    const found = igFindUser(obj[key], handle, (depth || 0) + 1);
    if (found) return found;
  }
  return null;
}

/* Normalize an Instagram user object to the shape igfJudge expects. */
function igNormalizeUser(u){
  const followers = u.edge_followed_by ? u.edge_followed_by.count : u.follower_count;
  const following = u.edge_follow ? u.edge_follow.count : u.following_count;
  const posts = u.edge_owner_to_timeline_media ? u.edge_owner_to_timeline_media.count : u.media_count;
  return {
    username: String(u.username || '').toLowerCase(),
    fullName: String(u.full_name || ''),
    biography: String(u.biography || ''),
    externalUrl: String(u.external_url || ''),
    followersCount: typeof followers === 'number' ? followers : null,
    followingCount: typeof following === 'number' ? following : null,
    postsCount: typeof posts === 'number' ? posts : null,
    private: u.is_private === true,
    verified: u.is_verified === true,
    isBusinessAccount: u.is_business_account === true,
    businessCategoryName: String(u.business_category_name || u.category_name || '')
  };
}

/* Open one Google search in a background tab, send the message to ig-google.js,
   get usernames back, close the tab. */
async function igGoogleSearch(query){
  let tabId = null;
  try {
    const url = 'https://www.google.com/search?q=' + encodeURIComponent(query) + '&num=20';
    const tab = await chrome.tabs.create({url, active: false});
    tabId = tab.id;
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('page load timeout')), 20000);
      const listener = (id, info) => {
        if (id === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timeout);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
    await igSleep(2000);
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('content script timeout')), IG_PAGE_TIMEOUT_MS);
      chrome.tabs.sendMessage(tabId, {type: 'ig-google-read'}, response => {
        clearTimeout(timeout);
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(response || {ok: false, usernames: []});
      });
    });
    return result;
  } catch (e) {
    return {ok: false, usernames: [], error: String(e && e.message || e).slice(0, 120)};
  } finally {
    if (tabId != null) try { await chrome.tabs.remove(tabId); } catch (_) {}
  }
}

/* Rejected handles: skip handles we already judged and rejected in the last 7 days. */
const IG_REJECTED_TTL_MS = 7 * 24 * 3600 * 1000;
const IG_REJECTED_MAX = 2000;
async function igLoadRejected(){
  const raw = await stGet('igRejected', {});
  const now = Date.now(), out = {};
  for (const h of Object.keys(raw)) {
    if (now - (Number(raw[h]) || 0) < IG_REJECTED_TTL_MS) out[h] = raw[h];
  }
  return out;
}
async function igSaveRejected(map){
  /* keep only the IG_REJECTED_MAX most recent entries */
  const entries = Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, IG_REJECTED_MAX);
  const out = {};
  for (const [k, v] of entries) out[k] = v;
  await stSet({igRejected: out});
}

/* The full Instagram scan: Google search for IG profiles, fetch each profile
   page, judge, report to hub. All read-only. */
async function igRunScan(){
  if (!(await stGet('auth', null))) return {ok: false, why: 'signed-out'};
  const now = Date.now();
  const lastIg = await stGet('igLastScan', null);
  if (lastIg && now - Number(lastIg.at || 0) < IG_SCAN_COOLDOWN_MS) return {ok: true, why: 'recent'};

  const poolR = await spApi('/rest/v1/ig_prospects?status=eq.new&select=id', {method: 'GET'});
  const poolSize = poolR.ok && Array.isArray(poolR.data) ? poolR.data.length : 999;
  if (poolSize >= IG_MIN_POOL) {
    await stSet({igLastScan: {at: now, note: 'pool has ' + poolSize + ' prospects, skipping', found: 0, kept: 0}});
    return {ok: true, why: 'pool-full', pool: poolSize};
  }

  /* pick which Google queries to run this scan */
  const runCount = Number(await stGet('igRunCount', 0)) || 0;
  const start = (runCount * IG_QUERIES_PER_RUN) % IG_GOOGLE_QUERIES.length;
  const queries = [];
  for (let i = 0; i < IG_QUERIES_PER_RUN; i++) queries.push(IG_GOOGLE_QUERIES[(start + i) % IG_GOOGLE_QUERIES.length]);

  /* run each Google search and collect usernames */
  const candidates = new Map();
  const queryNotes = [];              /* per-query status for debugging */
  let blocked = false;
  for (let i = 0; i < queries.length; i++) {
    if (i > 0) await igSleep(5000 + Math.floor(Math.random() * 3000));
    const result = await igGoogleSearch(queries[i]);
    if (result.captcha || result.consent || result.blocked) {
      queryNotes.push(queries[i].slice(0, 60) + ' → ' + (result.blocked || 'blocked'));
      blocked = true;
      break;                          /* stop: further queries will also be blocked */
    }
    const found = result.ok && Array.isArray(result.usernames) ? result.usernames.length : 0;
    queryNotes.push(queries[i].slice(0, 60) + ' → ' + found);
    if (result.ok && Array.isArray(result.usernames)) {
      for (const username of result.usernames) {
        if (username && !candidates.has(username)) {
          candidates.set(username, {username});
        }
      }
    }
  }

  if (blocked) {
    await stSet({igLastScan: {at: now, note: 'Google blocked the search (CAPTCHA or consent)', queries: queryNotes.join(' | '), found: 0, kept: 0}});
    await stSet({igRunCount: runCount + 1});
    return {ok: false, why: 'blocked', queries: queryNotes};
  }

  if (candidates.size === 0) {
    await stSet({igLastScan: {at: now, note: 'no results from Google: ' + queryNotes.join(' | '), queries: queryNotes.join(' | '), found: 0, kept: 0}});
    await stSet({igRunCount: runCount + 1});
    return {ok: true, found: 0, kept: 0};
  }

  /* load rejected handles cache (judged & rejected in last 7 days) */
  const rejected = await igLoadRejected();

  /* check which handles are already in the hub BEFORE fetching profiles —
     each fetch takes 3+ seconds, so skipping known handles saves real time */
  const allHandles = Array.from(candidates.keys());
  let existing = new Set();
  if (allHandles.length) {
    const handleChunks = [];
    for (let i = 0; i < allHandles.length; i += 30) handleChunks.push(allHandles.slice(i, i + 30));
    for (const chunk of handleChunks) {
      const filter = 'handle=in.(' + chunk.map(h => '"' + h + '"').join(',') + ')';
      const r = await spApi('/rest/v1/ig_prospects?select=handle&' + filter);
      if (r.ok && Array.isArray(r.data)) for (const row of r.data) existing.add(String(row.handle || ''));
    }
  }

  /* fetch full profiles for each candidate, skipping already-rejected and already-existing handles */
  const full = [];
  let fetched = 0, skippedRejected = 0, skippedExisting = 0;
  for (const [handle, partial] of candidates) {
    if (rejected[handle]) { skippedRejected++; continue; }
    if (existing.has(handle)) { skippedExisting++; continue; }
    if (fetched > 0) await igSleep(IG_PROFILE_DELAY_MS);
    if (fetched >= IG_MAX_PROFILES) break;
    const profile = await igFetchProfile(handle);
    if (profile) {
      full.push(profile);
    } else {
      full.push(partial);
    }
    fetched++;
  }

  /* judge each profile and collect keepers */
  const picks = igfPick(full, IG_KEEP_MAX);
  const newPicks = picks.filter(p => !existing.has(p.handle));

  /* remember handles that were judged and rejected so we don't re-fetch them */
  const keptHandles = new Set(picks.map(p => p.handle));
  for (const u of full) {
    const h = String(u.username || '').toLowerCase();
    if (h && !keptHandles.has(h)) rejected[h] = now;
  }
  await igSaveRejected(rejected);

  /* upsert to ig_prospects */
  let added = 0;
  if (newPicks.length) {
    const rows = newPicks.map(p => ({
      handle: p.handle,
      full_name: (p.full_name || '').slice(0, 120),
      first_name: igFirstName(p.full_name || ''),
      company: (p.company || '').slice(0, 160),
      role: (p.role || '').slice(0, 120),
      state: (p.state || '').slice(0, 60),
      source_url: p.source_url || ('https://www.instagram.com/' + p.handle + '/'),
      note: (p.note || '').slice(0, 500),
      fit: p.fit || 0,
      why: (p.why || '').slice(0, 200),
      status: 'new'
    }));
    for (let i = 0; i < rows.length; i += 20) {
      const batch = rows.slice(i, i + 20);
      const r = await spApi('/rest/v1/ig_prospects', {
        method: 'POST', body: batch,
        headers: {'Prefer': 'resolution=ignore-duplicates,return=representation'}
      });
      if (r.ok && Array.isArray(r.data)) added += r.data.length;
    }
  }

  /* tell the owner */
  if (added > 0) {
    await spApi('/rest/v1/rpc/notify_owner', {method: 'POST', body: {
      p_kind: 'ig_queue', p_text: 'Found ' + added + ' new Instagram prospect' + (added === 1 ? '' : 's') + ' to message.',
      p_link: '#instagram', p_dedupe: 'ig_scan:' + new Date().toISOString().slice(0, 10), p_count: false
    }});
  }

  const skippedNote = [skippedRejected && skippedRejected + ' rejected before', skippedExisting && skippedExisting + ' already in hub'].filter(Boolean).join(', ');
  const note = 'ok' + (skippedNote ? ' (' + skippedNote + ')' : '');
  const result = {at: now, queries: queryNotes.join(' | '), found: candidates.size, profiles: fetched, kept: picks.length, added, skippedRejected, skippedExisting, note};
  await stSet({igLastScan: result, igRunCount: runCount + 1});
  return {ok: true, found: candidates.size, kept: picks.length, added, skippedRejected, skippedExisting};
}

/* Extract first name from a full name. */
function igFirstName(fullName){
  const parts = String(fullName || '').trim().split(/\s+/);
  if (parts.length < 1 || !parts[0]) return '';
  return parts[0].slice(0, 60);
}

/* Schedule the IG alarm: every 30 minutes, same cadence as Facebook. */
async function igSchedule(){
  const alarm = await chrome.alarms.get(ALARM_IG);
  if (alarm) return;
  /* fire two minutes after the extension loads, then every 30 min */
  await chrome.alarms.create(ALARM_IG, {delayInMinutes: 2, periodInMinutes: 30});
}

/* ---- JOB 4: check Facebook notifications for lead replies --------------- */

const ALARM_REPLIES = 'spot-replies';
const REPLY_CHECK_MS = 30 * 60 * 1000;    /* every 30 minutes */
const FB_NOTIF_URL = 'https://www.facebook.com/notifications' + SP_AWAKE;

async function replySchedule(){
  const alarm = await chrome.alarms.get(ALARM_REPLIES);
  if (alarm) return;
  await chrome.alarms.create(ALARM_REPLIES, {delayInMinutes: 5, periodInMinutes: 30});
}

async function replyCheck(){
  if (!(await stGet('auth', null))) return {ok: false, why: 'signed-out'};
  const now = Date.now();
  const last = await stGet('replyCheckAt', 0);
  if (now - Number(last) < REPLY_CHECK_MS - 60000) return {ok: true, why: 'recent'};

  /* get lead names from the hub to match against notifications */
  const r = await spApi('/rest/v1/fb_leads?status=eq.replied&select=author_name');
  if (!r.ok || !Array.isArray(r.data)) return {ok: false, why: 'could not load leads'};
  const names = r.data.map(x => String(x.author_name || '').trim()).filter(x => x.length >= 2);
  if (!names.length) { await stSet({replyCheckAt: now}); return {ok: true, why: 'no replied leads to check'}; }

  /* open the notifications page in a background tab */
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({url: FB_NOTIF_URL, active: false});
    tabId = tab.id;
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('page load timeout')), 25000);
      const listener = (id, info) => {
        if (id === tabId && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timeout);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
    await igSleep(3000);

    /* send message to scan.js to read notifications */
    const token = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('content script timeout')), 20000);

      /* listen for the report back */
      const handler = (msg, sender) => {
        if (!msg || msg.type !== 'aviance-scan-report' || msg.token !== token || msg.mode !== 'replies') return;
        chrome.runtime.onMessage.removeListener(handler);
        clearTimeout(timeout);
        resolve(msg);
      };
      chrome.runtime.onMessage.addListener(handler);

      /* kick the content script */
      chrome.tabs.sendMessage(tabId, {type: 'aviance-scan-start', token, mode: 'replies', leadNames: names}).catch(() => {
        /* content script may not be ready, retry */
        setTimeout(() => {
          chrome.tabs.sendMessage(tabId, {type: 'aviance-scan-start', token, mode: 'replies', leadNames: names}).catch(() => {});
        }, 2000);
      });
    });

    /* process any replies found */
    const replies = Array.isArray(result.replies) ? result.replies : [];
    let updated = 0;
    for (const reply of replies) {
      const name = String(reply.name || '').trim();
      if (!name) continue;
      /* update fb_leads status to 'interested' for this person */
      const up = await spApi('/rest/v1/fb_leads?author_name=eq.' + encodeURIComponent(name) + '&status=eq.replied', {
        method: 'PATCH',
        body: {status: 'interested'},
        headers: {'Prefer': 'return=representation'}
      });
      if (up.ok) updated++;

      /* alert the owner */
      await spApi('/rest/v1/rpc/notify_owner', {method: 'POST', body: {
        p_kind: 'fb_reply', p_text: name + ' replied to your comment on Facebook!',
        p_link: '#facebook', p_dedupe: 'fb_reply:' + name, p_count: false
      }});
    }

    await stSet({replyCheckAt: now, lastReplyCheck: {at: now, names: names.length, found: replies.length, updated}});
    return {ok: true, found: replies.length, updated};

  } catch (e) {
    await stSet({replyCheckAt: now});
    return {ok: false, error: String(e && e.message || e).slice(0, 120)};
  } finally {
    if (tabId != null) try { await chrome.tabs.remove(tabId); } catch (_) {}
  }
}

/* ---- wiring ------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(() => { spEnsureAlarms(false); igSchedule(); replySchedule(); });
chrome.runtime.onStartup.addListener(() => { spEnsureAlarms(true); spSweep(); igSchedule(); replySchedule(); });

chrome.alarms.onAlarm.addListener(alarm => {
  if (!alarm) return;
  if (alarm.name === ALARM_SCAN) {
    spScanStart('alarm').catch(() => {}).then(() => spScheduleNext()).catch(() => {});
  } else if (alarm.name === ALARM_STEP) {
    spOnStep().catch(() => {});
  } else if (alarm.name === ALARM_IG) {
    igRunScan().catch(() => {});
  } else if (alarm.name === ALARM_REPLIES) {
    replyCheck().catch(() => {});
  } else if (alarm.name === ALARM_TICK) {
    spAlertsTick().catch(() => {});
    spSweep().catch(() => {});
    spEnsureAlarms(false).catch(() => {});
  }
});

/* Our scan page finished loading: start the reader in it (and only in it). */
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info || info.status !== 'complete') return;
  stGet('scan', null).then(scan => {
    if (scan && scan.phase === 'page' && scan.tabId === tabId) spKick(tabId, scan.token, 0);
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || typeof msg.type !== 'string' || !sender || sender.id !== chrome.runtime.id) return;
  if (msg.type === 'aviance-scan-report') {              /* from scan.js, in a Facebook page */
    spOnReport(msg, sender).then(reply, () => reply({ok: false}));
    return true;
  }
  if (String(sender.url || '').indexOf(chrome.runtime.getURL('')) !== 0) return;   /* everything below is for the popup only, never a web page */
  let job = null;
  if (msg.type === 'sp-status') job = spStatus(msg.fresh !== false);
  else if (msg.type === 'sp-signin') job = spSignIn(msg.email, msg.password).then(async r => Object.assign({}, r, {status: await spStatus(true)}));
  else if (msg.type === 'sp-signout') job = spSignOut().then(async r => Object.assign({}, r, {status: await spStatus(false)}));
  else if (msg.type === 'sp-scan-now') job = spScanStart('manual').then(async r => Object.assign({}, r, {status: await spStatus(false)}));
  if (!job) return;
  job.then(reply, e => reply({ok: false, error: 'Something went wrong: ' + String(e && e.message || e).slice(0, 120)}));
  return true;
});

chrome.notifications.onClicked.addListener(noteId => {
  const id = String(noteId || '');
  try { chrome.notifications.clear(id); } catch (e) { /* gone already */ }
  if (id.indexOf('al:') === 0) spOpenHub(spAlertTarget(spNoteLink(id))).catch(() => {});
});

spEnsureAlarms(false).catch(() => {});
