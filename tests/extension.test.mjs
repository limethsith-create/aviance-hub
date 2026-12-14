/* Aviance Spotter (extension/aviance-spotter): the Chrome extension that reads
   the owner's Facebook group feeds and shows hub alerts on his laptop.
   Static checks on the files, and unit tests through node:vm with a fake
   chrome.* and a fake fetch. Nothing here touches the network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const DIR = new URL('../extension/aviance-spotter/', import.meta.url);
const read = name => fs.readFileSync(new URL(name, DIR), 'utf8');
const MANIFEST = JSON.parse(read('manifest.json'));
const BG = read('background.js');
const SCAN = read('scan.js');
const POPUP_JS = read('popup.js');
const POPUP_HTML = read('popup.html');
const INDEX = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const HUB_SUPA_URL = /const SUPA_URL='([^']+)'/.exec(INDEX)[1];
const HUB_SUPA_KEY = /const SUPA_KEY='([^']+)'/.exec(INDEX)[1];
const tick = (n = 8) => new Promise(r => setTimeout(r, n));
const plain = v => JSON.parse(JSON.stringify(v));   /* objects made inside node:vm have another realm's prototypes */

/* ---- fakes ------------------------------------------------------------ */

function fakeChrome(opts = {}){
  const store = Object.assign({}, opts.store || {});
  const log = {alarms: {}, notes: [], cleared: [], windows: [], closedWindows: [], closedTabs: [], sent: [], tabsCreated: [], tabsUpdated: [], winFocus: [], storageSets: [], opened: [], closed: []};
  const ev = () => { const fns = []; return {addListener: f => fns.push(f), fns}; };
  let nextId = 100;
  const chrome = {
    runtime: {id: 'ext-id', lastError: null, getURL: p => 'chrome-extension://ext-id/' + p, onInstalled: ev(), onStartup: ev(), onMessage: ev(),
      sendMessage: async m => { log.sent.push({to: 'background', m}); return {ok: true}; }},
    storage: {local: {
      get: async k => {
        if (k == null) return JSON.parse(JSON.stringify(store));
        const keys = Array.isArray(k) ? k : [k], out = {};
        for (const key of keys) if (store[key] !== undefined) out[key] = JSON.parse(JSON.stringify(store[key]));
        return out;
      },
      set: async o => { log.storageSets.push(JSON.stringify(o)); for (const k of Object.keys(o)) store[k] = JSON.parse(JSON.stringify(o[k])); },
      remove: async k => { for (const key of Array.isArray(k) ? k : [k]) delete store[key]; },
    }},
    alarms: {
      create: async (name, info) => { log.alarms[name] = info; },
      get: async name => log.alarms[name] ? Object.assign({name}, log.alarms[name]) : undefined,
      clear: async name => { delete log.alarms[name]; return true; },
      onAlarm: ev(),
    },
    notifications: {create: async (id, o) => { log.notes.push({id, o}); return id; }, clear: id => { log.cleared.push(id); }, onClicked: ev()},
    tabs: {
      query: async q => (opts.tabs || []).filter(t => !q.url || t.url.startsWith(q.url.replace(/\*$/, ''))),
      sendMessage: async (tabId, m) => { log.sent.push({to: tabId, m}); return {ok: true}; },
      create: async o => { const t = {id: nextId++, url: o.url}; log.tabsCreated.push(o); log.opened.push(Object.assign({tabId: t.id}, o)); return t; },
      update: async (id, o) => { log.tabsUpdated.push({id, o}); },
      remove: async id => { log.closedTabs.push(id); log.closed.push(id); },
      onUpdated: ev(),
    },
    windows: {
      create: async o => { const w = {id: nextId++, tabs: [{id: nextId++}]}; const rec = Object.assign({windowId: w.id, tabId: w.tabs[0].id}, o); log.windows.push(rec); log.opened.push(rec); return w; },
      remove: async id => { log.closedWindows.push(id); log.closed.push(id); },
      update: async (id, o) => { log.winFocus.push({id, o}); },
    },
  };
  return {chrome, store, log};
}

/* A stand-in for the generated spotter-brain.js (never written to the extension folder). */
const STUB_BRAIN = `
  function fbsClean(t){ return String(t == null ? '' : t).replace(/\\s+/g, ' ').trim(); }
  function fbsKey(p){ return 'k:' + p.group_id + ':' + p.author_id + ':' + fbsClean(p.text).slice(0, 60); }
  function fbsJudge(p){ const ok = /need(s)? (more )?clients/i.test(p.text); return {ok, kind: ok ? 'ask' : '', why: ok ? 'asks for clients' : ''}; }
  function fbsReply(kind, name, templates, seed){ return String((templates && templates[kind]) || 'Hi {name}, happy to help.').replace('{name}', name || 'there'); }
  function fbsPick(posts, seenKeys){
    const seen = new Set(seenKeys || []), out = [];
    for (const p of posts) { const key = fbsKey(p); const j = fbsJudge(p); if (!j.ok || seen.has(key)) continue; seen.add(key);
      out.push(Object.assign({key, kind: j.kind, why: j.why, reply: fbsReply(j.kind, p.author_name, null, 1)}, p)); }
    return out;
  }
  function fbsSelfTest(){ return {ok: true, failed: []}; }
  function igfJudge(row){ return {ok: false, why: 'stub', fit: 0, prospect: null}; }
  function igfPick(rows, max){ return []; }
  function igfTerms(){ return ['staffing agency owner']; }
  function igfTermsFor(n, count){ return ['staffing agency owner']; }
  function igfSelfTest(){ return 'stub'; }
`;

function loadBg(opts = {}){
  const f = fakeChrome(opts);
  const calls = [];
  const routes = opts.routes || {};
  const fetch = async (url, init = {}) => {
    const call = {url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined};
    calls.push(call);
    for (const key of Object.keys(routes)) {
      if (call.url.includes(key)) {
        const r = typeof routes[key] === 'function' ? routes[key](call) : routes[key];
        if (r === 'offline') throw new TypeError('Failed to fetch');
        const status = r && r.status || 200;
        return {ok: status >= 200 && status < 300, status, json: async () => (r && 'json' in r ? r.json : r)};
      }
    }
    return {ok: false, status: 404, json: async () => ({})};
  };
  const ctx = {
    chrome: f.chrome, fetch, console, setTimeout, clearTimeout, AbortController, URL, crypto: globalThis.crypto,
    Date, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Uint8Array, TypeError, Error,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  ctx.importScripts = name => {
    assert.equal(name, 'spotter-brain.js');
    if (opts.brain === 'missing') throw new Error('NetworkError: script failed to load');
    vm.runInContext(typeof opts.brain === 'string' ? opts.brain : STUB_BRAIN, ctx);
  };
  vm.runInContext(BG, ctx, {filename: 'background.js'});
  const k = name => vm.runInContext(name, ctx);
  return Object.assign(f, {ctx, calls, k});
}

const AUTH = (leftS = 3600) => ({access_token: 'tok-1', refresh_token: 'ref-1', expires_at: Math.floor(Date.now() / 1000) + leftS, email: 'owner@example.com'});
const SETTINGS_ROW = {enabled: true, interval_minutes: 30, extra_groups: 0, replies: {}};   /* tests that want single groups ask for them */

/* ---- manifest --------------------------------------------------------- */

test('manifest: MV3, named, and only the allowed permissions and sites', () => {
  assert.equal(MANIFEST.manifest_version, 3);
  assert.equal(MANIFEST.name, 'Aviance Spotter');
  assert.deepEqual([...MANIFEST.permissions].sort(), ['alarms', 'notifications', 'storage']);
  assert.deepEqual([...MANIFEST.host_permissions].sort(), [
    'https://aviance.store/*', 'https://www.facebook.com/*', 'https://www.google.com/*', 'https://www.instagram.com/*', 'https://zjbxnkpktbghhudjbxhk.supabase.co/*']);
  assert.equal(MANIFEST.optional_permissions, undefined);
  assert.equal(MANIFEST.optional_host_permissions, undefined);
  assert.equal(MANIFEST.externally_connectable, undefined);
  assert.equal(MANIFEST.web_accessible_resources, undefined);
  const all = JSON.stringify(MANIFEST);
  for (const bad of ['<all_urls>', '"cookies"', '"webRequest"', '"debugger"', '"history"', '"tabs"', '"scripting"', '"activeTab"', '*://*/*'])
    assert.ok(!all.includes(bad), bad + ' must not be in the manifest');
  assert.ok(HUB_SUPA_URL + '/*' === 'https://zjbxnkpktbghhudjbxhk.supabase.co/*', 'the database host is the hub\'s');
});

test('manifest: classic service worker, content scripts on facebook.com, strict CSP', () => {
  assert.equal(MANIFEST.background.service_worker, 'background.js');
  assert.equal(MANIFEST.background.type, undefined, 'classic worker so importScripts works');
  assert.equal(MANIFEST.content_scripts.length, 4);
  const fbScripts = MANIFEST.content_scripts.filter(c => c.matches[0] === 'https://www.facebook.com/*');
  const igScripts = MANIFEST.content_scripts.filter(c => c.matches[0] === 'https://www.instagram.com/*');
  const googleScripts = MANIFEST.content_scripts.filter(c => c.matches[0] === 'https://www.google.com/*');
  assert.equal(fbScripts.length, 2, 'two content scripts for facebook.com');
  assert.equal(igScripts.length, 1, 'one content script for instagram.com');
  assert.equal(googleScripts.length, 1, 'one content script for google.com');
  for (const cs of MANIFEST.content_scripts) {
    assert.notEqual(cs.all_frames, true);
  }
  const awake = MANIFEST.content_scripts.find(c => c.js[0] === 'awake.js');
  assert.equal(awake.world, 'MAIN', 'only the page\'s own world can see it');
  assert.equal(awake.run_at, 'document_start', 'before Facebook reads its visibility');
  assert.deepEqual(MANIFEST.content_scripts.find(c => c.js[0] === 'scan.js').js, ['scan.js']);
  const csp = MANIFEST.content_security_policy.extension_pages;
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /connect-src https:\/\/zjbxnkpktbghhudjbxhk\.supabase\.co/);
  assert.match(csp, /https:\/\/www\.instagram\.com/, 'CSP allows Instagram fetch');
  assert.ok(!/unsafe-eval|unsafe-inline|wasm-unsafe-eval/.test(csp), 'nothing loose in the CSP');
});

test('manifest: every file it names exists, icons are real PNGs', () => {
  for (const n of [16, 48, 128]) {
    const buf = fs.readFileSync(new URL(MANIFEST.icons[String(n)], DIR));
    assert.equal(buf.subarray(1, 4).toString(), 'PNG');
    assert.equal(buf.readUInt32BE(16), n, 'icon ' + n + ' is ' + n + 'px wide');
    assert.equal(MANIFEST.action.default_icon[String(n)], MANIFEST.icons[String(n)]);
  }
  for (const f of ['background.js', 'scan.js', 'popup.html', 'popup.js', 'popup.css', 'README.md']) assert.ok(fs.existsSync(new URL(f, DIR)), f);
  assert.equal(MANIFEST.action.default_popup, 'popup.html');
});

/* ---- no remote code, no secrets --------------------------------------- */

test('no eval, no remote scripts, no inline script in the popup', () => {
  for (const [name, src] of [['background.js', BG], ['scan.js', SCAN], ['popup.js', POPUP_JS]]) {
    assert.ok(!/\beval\s*\(|new Function\s*\(|\bimport\s*\(/.test(src), name + ' has no eval / dynamic import');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), name + ' never writes HTML');
  }
  assert.deepEqual(BG.match(/importScripts\(([^)]*)\)/g), ["importScripts('spotter-brain.js')"]);
  const scripts = POPUP_HTML.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) || [];
  assert.deepEqual(scripts, ['<script src="popup.js"></script>']);
  assert.ok(!/\son[a-z]+\s*=|style\s*=|https?:\/\//i.test(POPUP_HTML), 'no inline handlers, inline styles or outside addresses');
  assert.ok(!/@import|url\(/.test(read('popup.css')), 'the stylesheet loads nothing');
});

test('no secret key anywhere: only the hub\'s publishable key, only in background.js', () => {
  const names = fs.readdirSync(DIR).filter(n => /\.(js|json|html|css|md)$/.test(n));
  assert.ok(names.length >= 7);
  for (const n of names) {
    const src = read(n);
    assert.ok(!/sb_secret_/.test(src), n + ': no secret key');
    assert.ok(!/service_role/.test(src), n + ': no service role');
    assert.ok(!/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/.test(src), n + ': no JWT');
    const pubs = src.match(/sb_publishable_[A-Za-z0-9_-]+/g) || [];
    if (n === 'background.js') assert.deepEqual(pubs, [HUB_SUPA_KEY]);
    else assert.deepEqual(pubs, [], n + ' holds no key');
  }
  const b = loadBg();
  assert.equal(b.k('SUPA_URL'), HUB_SUPA_URL);
  assert.equal(b.k('SUPA_KEY'), HUB_SUPA_KEY);
});

/* ---- scan.js: it reads, it never writes ------------------------------- */

test('scan.js has no code path that types, submits or talks to the network', () => {
  for (const [re, what] of [
    [/\.value\s*=[^=]/, '.value ='], [/dispatchEvent/, 'dispatchEvent'], [/KeyboardEvent|InputEvent|MouseEvent|PointerEvent/, 'synthetic events'],
    [/submit\s*\(/, 'submit('], [/execCommand/, 'execCommand'], [/\bfetch\b/, 'fetch'], [/XMLHttpRequest/, 'XMLHttpRequest'],
    [/WebSocket|sendBeacon|EventSource/, 'other network'], [/\.focus\s*\(|\.select\s*\(|setRangeText|textContent\s*=[^=]|innerText\s*=[^=]/, 'editing'],
    [/createElement|appendChild|\.append\(|\.remove\(|setAttribute/, 'changing the page'], [/document\.cookie|localStorage|sessionStorage/, 'cookies or storage'],
    [/chrome\.(storage|tabs|scripting)/, 'chrome APIs beyond messaging'], [/location\.(href|assign|replace)\s*(=[^=]|\()/, 'navigating'],
  ]) assert.ok(!re.test(SCAN), 'scan.js must not use ' + what);
});

test('scan.js: the only click is inside the See-more helper', () => {
  assert.equal((SCAN.match(/\.click\s*\(/g) || []).length, 1);
  assert.equal((SCAN.replace(/\/\*[\s\S]*?\*\//g, '').match(/click/gi) || []).length, 1, 'no other mention of click in code');
  const start = SCAN.indexOf('function fbxSeeMore(');
  const end = SCAN.indexOf('\nfunction ', start + 10);
  const body = SCAN.slice(start, end);
  assert.ok(start > 0 && body.includes('.click()'));
  assert.match(body, /\.trim\(\) !== FBX_SEE_MORE\) continue;/);
  assert.match(body, /feed\.contains\(el\)/);
  assert.match(SCAN, /var FBX_SEE_MORE = 'See more';/);
});

function loadScan(){
  const listeners = [], sent = [];
  const ctx = {
    chrome: {runtime: {id: 'ext-id', onMessage: {addListener: f => listeners.push(f)}, sendMessage: async m => { sent.push(m); }}},
    setTimeout, URL, Map, Array, RegExp, String, Math, Promise, console,
  };
  vm.createContext(ctx);
  vm.runInContext(SCAN, ctx, {filename: 'scan.js'});
  return {ctx, listeners, sent};
}

/* Fake DOM pieces, modelled on the live feed. */
const a = (href, innerText = '') => ({href, innerText});
const card = (innerText, links = []) => ({innerText, children: [], querySelectorAll: () => links});
const LONG = 'Hi all, we are a small healthcare staffing agency in Ohio and we need clients badly. Does anyone know a good way to get facilities to answer?';

test('parser: a card on the combined feed gives group, author and text', () => {
  const {ctx} = loadScan();
  const c = card('Staffing Agency Owners USA\nMaria Lopez\n ·\n2h\n ·\n' + LONG + '\nLike\nComment', [
    a('https://www.facebook.com/groups/1234567890/?__cft__[0]=AZx&__tn__=%2CP-R', ''),                    /* the avatar */
    a('https://www.facebook.com/groups/1234567890/?__cft__[0]=AZx', 'Staffing Agency Owners USA'),
    a('/groups/1234567890/user/100001112223/?__cft__[0]=AZx', ''),
    a('/groups/1234567890/user/100001112223/?__cft__[0]=AZx', 'Maria Lopez'),
    a('https://www.facebook.com/groups/1234567890/user/100009998887/', 'Someone Commenting'),
    a('https://www.facebook.com/photo/?fbid=1', ''),
  ]);
  const p = ctx.fbxParseCard(c, ctx.fbxPageInfo('https://www.facebook.com/groups/feed/', 'Facebook'));
  assert.equal(p.group_id, '1234567890');
  assert.equal(p.group_name, 'Staffing Agency Owners USA');
  assert.equal(p.author_id, '100001112223');
  assert.equal(p.author_name, 'Maria Lopez');
  assert.ok(p.text.includes('we need clients badly'));
  assert.equal(p.text, LONG, 'only the post is left: names, the time, the buttons under it all taken off');
  assert.equal(p.post_url, '', 'no permalink is invented');
});

test('parser: placeholders and non-group cards are skipped', () => {
  const {ctx} = loadScan();
  const feed = ctx.fbxPageInfo('https://www.facebook.com/groups/feed/', 'Facebook');
  assert.equal(ctx.fbxParseCard(card('Facebook\nFacebook\nFacebook\nFacebook\nFacebook\nFacebook', []), feed), null);
  assert.equal(ctx.fbxParseCard(card('   \n \n   ', []), feed), null);
  assert.equal(ctx.fbxParseCard(card('x'.repeat(79), [a('/groups/55/', 'G')]), feed), null, 'under 80 characters');
  assert.equal(ctx.fbxParseCard(card(LONG, [a('https://www.facebook.com/somepage', 'A page'), a('/groups/feed/', 'Groups')]), feed), null, 'no group link');
  assert.equal(ctx.fbxParseCard(card(LONG, [a('https://evil.example/groups/999/', 'Fake')]), feed), null, 'another site\'s link is not a group');
  assert.equal(ctx.fbxParseCard(null, feed), null);
  assert.equal(ctx.fbxParseCard({innerText: LONG, querySelectorAll(){ throw new Error('boom'); }}, feed), null);
});

test('parser: a single-group page takes the group from the address and the title', () => {
  const {ctx} = loadScan();
  const page = ctx.fbxPageInfo('https://www.facebook.com/groups/staffingowners/?sorting_setting=CHRONOLOGICAL', '(3) Staffing Owners Network | Facebook');
  assert.deepEqual({...page}, {group_id: 'staffingowners', group_name: 'Staffing Owners Network'});
  const p = ctx.fbxParseCard(card('Dev Patel\n5m\n' + LONG, [
    a('/groups/staffingowners/user/61550001/?__cft__[0]=A', 'Dev Patel'),
    a('/groups/othergroup/user/777/', 'Wrong Group'),
  ]), page);
  assert.equal(p.group_id, 'staffingowners');
  assert.equal(p.group_name, 'Staffing Owners Network');
  assert.equal(p.author_id, '61550001');
  assert.equal(p.author_name, 'Dev Patel');
  const anon = ctx.fbxParseCard(card('Anonymous member\n1h\n' + LONG, []), page);
  assert.equal(anon.author_id, ''); assert.equal(anon.author_name, ''); assert.equal(anon.group_id, 'staffingowners');
  assert.deepEqual({...ctx.fbxPageInfo('https://www.facebook.com/groups/feed/', 'Facebook')}, {group_id: '', group_name: ''});
  assert.deepEqual({...ctx.fbxPageInfo('https://www.facebook.com/groups/42/', 'Facebook')}, {group_id: '42', group_name: ''});
});

test('parser: the same post reads the same on the combined feed and on the group\'s own page', () => {
  const {ctx} = loadScan();
  const feedCard = card('Staffing Owners Network\nDev Patel\n ·\n' + LONG + '\nLike\nComment', [
    a('/groups/staffingowners/', 'Staffing Owners Network'), a('/groups/staffingowners/user/61550001/', 'Dev Patel')]);
  const groupCard = card('Dev Patel\n ·\n' + LONG + '\nLike\nComment', [a('/groups/staffingowners/user/61550001/', 'Dev Patel')]);
  const one = ctx.fbxParseCard(feedCard, {group_id: '', group_name: ''});
  const two = ctx.fbxParseCard(groupCard, ctx.fbxPageInfo('https://www.facebook.com/groups/staffingowners/', 'Staffing Owners Network | Facebook'));
  assert.equal(one.text, two.text);
  assert.ok(one.text.startsWith('Hi all, we are a small healthcare staffing agency'));
  assert.equal(ctx.fbxBody('Ann Lee\nAnn Leeson wrote this', '', 'Ann Lee'), 'Ann Leeson wrote this', 'only the name line goes, once');
  assert.equal(ctx.fbxBody('Annabel says hi', '', 'Ann'), 'Annabel says hi', 'a name is not cut out of a longer word');
  assert.equal(ctx.fbxBody('Ann Lee ▸ Group One\nbody text', 'Group One', 'Ann Lee'), '▸ Group One\nbody text');
  assert.equal(ctx.fbxBody('just a body', '', ''), 'just a body');
  // the real wrapping, as read off the live feed: filler, names, scrambled time, then the post, then comments
  const live = 'Facebook\nFacebook\nFacebook\nLeads for Entrepreneurs\nSummer Allen\n \n·\no͏\ne͏\nn͏\n9͏\n1͏\n \n·\nI have had my staffing agency a year and no luck finding clients.\nWho can help?\nShared post\n5\n17\nView more comments\nPushy Seller\n \n·\n2m\nI can get you leads, DM me';
  assert.equal(ctx.fbxBody(live, 'Leads for Entrepreneurs', 'Summer Allen'), 'I have had my staffing agency a year and no luck finding clients.\nWho can help?', 'only the post: no filler, no time, no counts, no comments');
  const own = 'Facebook\nFacebook\nSummer Allen\nAdmin\nTop Voice\n \n·\n \n·\nI have had my staffing agency a year and no luck finding clients.\nWho can help?\nSee less\nShared post\n5';
  assert.equal(ctx.fbxBody(own, '', 'Summer Allen'), ctx.fbxBody(live, 'Leads for Entrepreneurs', 'Summer Allen'), 'the same post reads the same on the group page, badges and all');
  assert.equal(ctx.fbxBody('Facebook\nGroup\nAnn Lee\n \n·\nTuesday 4 February 2025 at 22:21\n1y\n \n·\nMy goal today will be to get more clients\nReply\nShare', 'Group', 'Ann Lee'), 'My goal today will be to get more clients');
  assert.equal(ctx.fbxBody('Facebook\nGroup\nAnn Lee\n \n·\n \n·\nMay be an image of text\nShared post\n8', 'Group', 'Ann Lee'), '', 'a picture with no words is no post');
});

test('parser: a permalink is kept only when it belongs to the same group', () => {
  const {ctx} = loadScan();
  const feed = {group_id: '', group_name: ''};
  const links = [a('/groups/111/', 'Group One'), a('/groups/111/user/5/', 'Ann Lee')];
  const own = ctx.fbxParseCard(card(LONG, links.concat([a('https://www.facebook.com/groups/111/posts/987654321/?comment_id=5&__cft__=x', '2h')])), feed);
  assert.equal(own.post_url, 'https://www.facebook.com/groups/111/posts/987654321/');
  const perma = ctx.fbxParseCard(card(LONG, links.concat([a('/groups/111/permalink/4242/', '')])), feed);
  assert.equal(perma.post_url, 'https://www.facebook.com/groups/111/permalink/4242/');
  const other = ctx.fbxParseCard(card(LONG, links.concat([a('/groups/222/posts/987654321/', '2h'), a('https://evil.example/groups/111/posts/1/', 'x')])), feed);
  assert.equal(other.post_url, '');
});

test('collect: recycled cards are de-duplicated and the longest reading wins', () => {
  const {ctx} = loadScan();
  const page = {group_id: '', group_name: ''};
  const links = [a('/groups/111/', 'Group One'), a('/groups/111/user/5/', 'Ann Lee')];
  const head = 'Group One\nAnn Lee\n2h\n' + LONG;
  const bag = new Map();
  ctx.fbxCollect({children: [card(head + '… See more', links), card('Facebook Facebook', [])]}, page, bag);
  assert.equal(bag.size, 1);
  ctx.fbxCollect({children: [card(head + ' And here is the rest of the post that was hidden before.', links),
    card('Group One\nBob Roe\n1h\n' + LONG, [a('/groups/111/', 'Group One'), a('/groups/111/user/6/', 'Bob Roe')])]}, page, bag);
  assert.equal(bag.size, 2);
  assert.ok([...bag.values()][0].text.includes('rest of the post'));
  assert.equal(ctx.fbxCollect({children: []}, page, bag), 2);
  assert.equal(ctx.fbxCollect(null, page, bag), 2);
});

test('see-more helper presses only exact "See more" buttons inside the feed', () => {
  const {ctx} = loadScan();
  const clicked = [];
  const btn = (text, o = {}) => ({innerText: text, inside: o.inside !== false, closest: () => o.wrapped ? {} : null, click(){ clicked.push(text); }});
  const buttons = [btn('See more'), btn('  See more \n'), btn('Like'), btn('Comment'), btn('See more comments'), btn('Join group'),
    btn('See more', {wrapped: true}), btn('See more', {inside: false}), btn('Send message'), btn('see more'), btn('Follow')];
  const feed = {
    querySelectorAll: sel => { assert.equal(sel, '[role="button"]'); return buttons; },
    contains: el => el.inside,
  };
  assert.equal(ctx.fbxSeeMore(feed), 2);
  assert.deepEqual(clicked, ['See more', '  See more \n']);
  assert.equal(ctx.fbxSeeMore(null), 0);
});

test('signed-out page is recognised by address or by a password box with no feed', () => {
  const {ctx} = loadScan();
  const doc = (feed, pass) => ({querySelector: sel => sel === 'div[role="feed"]' ? (feed ? {} : null) : sel === 'input[type="password"]' ? (pass ? {} : null) : null});
  assert.equal(ctx.fbxSignedOut(doc(false, false), 'https://www.facebook.com/login/?next=https%3A%2F%2Fwww.facebook.com%2Fgroups%2Ffeed%2F'), true);
  assert.equal(ctx.fbxSignedOut(doc(false, false), 'https://www.facebook.com/checkpoint/1501092823525282/'), true);
  assert.equal(ctx.fbxSignedOut(doc(false, true), 'https://www.facebook.com/groups/feed/'), true);
  assert.equal(ctx.fbxSignedOut(doc(true, true), 'https://www.facebook.com/groups/feed/'), false);
  assert.equal(ctx.fbxSignedOut(doc(false, false), 'https://www.facebook.com/groups/feed/'), false);
});

test('scan.js is inert: loading it only registers one listener, and only the background can start it', () => {
  const {ctx, listeners, sent} = loadScan();
  assert.equal(listeners.length, 1);
  assert.equal(sent.length, 0);
  const replies = [];
  const go = (msg, sender) => listeners[0](msg, sender, r => replies.push(r));
  go({type: 'aviance-scan-start', token: 't'}, {id: 'another-extension'});
  go({type: 'aviance-scan-start', token: 't'}, {id: 'ext-id', tab: {id: 5}});       /* from a page, not the background */
  go({type: 'aviance-scan-start'}, {id: 'ext-id'});                                 /* no token */
  go({type: 'something-else', token: 't'}, {id: 'ext-id'});
  go(null, {id: 'ext-id'});
  assert.deepEqual(replies, []);
  assert.equal(vm.runInContext('fbxStarted', ctx), false);
});

/* ---- background: scheduling ------------------------------------------- */

test('interval is clamped to at least 20 minutes and the next scan lands inside the jitter window', () => {
  const b = loadBg();
  const {spClampInterval, spNextScanAt, spGapMs, spClampExtra} = b.ctx;
  assert.equal(spClampInterval(5), 20);
  assert.equal(spClampInterval(19.4), 20);
  assert.equal(spClampInterval(20), 20);
  assert.equal(spClampInterval(45), 45);
  assert.equal(spClampInterval('60'), 60);
  assert.equal(spClampInterval(null), 30);
  assert.equal(spClampInterval('soon'), 30);
  assert.equal(spClampInterval(-3), 30);
  assert.equal(spClampInterval(99999), 1440);
  const now = 1_800_000_000_000;
  assert.equal(spNextScanAt(now, 30, 0), now + 30 * 60000);
  assert.ok(spNextScanAt(now, 30, 0.999999) < now + 34 * 60000);
  assert.equal(spNextScanAt(now, 1, 0), now + 20 * 60000, 'never under 20 minutes');
  const seen = new Set();
  for (let i = 0; i < 400; i++) {
    const at = spNextScanAt(now, 30);
    assert.ok(at >= now + 30 * 60000 && at < now + 34 * 60000);
    seen.add(at);
    const gap = spGapMs();
    assert.ok(gap >= 12000 && gap < 25000);
  }
  assert.ok(seen.size > 50, 'not clockwork');
  assert.equal(spClampExtra(undefined), 200);
  assert.equal(spClampExtra(0), 0);
  assert.equal(spClampExtra(50), 50);
  assert.equal(spClampExtra(300), 200);
  assert.equal(spClampExtra(-1), 0);
});

test('settings row is read defensively', () => {
  const {spSettingsFrom} = loadBg().ctx;
  assert.deepEqual(plain(spSettingsFrom(undefined)), {enabled: true, interval_minutes: 30, extra_groups: 200, replies: {}});
  const s = spSettingsFrom({enabled: false, interval_minutes: 3, extra_groups: 1, replies: {ask: 'Hi {name}', n: 5}});
  assert.equal(s.enabled, false); assert.equal(s.interval_minutes, 20); assert.equal(s.extra_groups, 1);
  assert.deepEqual(plain(s.replies), {ask: 'Hi {name}'});
});

test('seen keys keep the newest 3,000 with no repeats', () => {
  const b = loadBg();
  const {spCapKeys} = b.ctx;
  assert.equal(b.k('SP_SEEN_CAP'), 3000);
  const keys = Array.from({length: 3500}, (_, i) => 'k' + i);
  const out = spCapKeys(keys);
  assert.equal(out.length, 3000);
  assert.equal(out[0], 'k500'); assert.equal(out[2999], 'k3499');
  assert.deepEqual([...spCapKeys(['a', 'b', 'a', '', null, 'c'])], ['b', 'a', 'c']);
  assert.deepEqual([...spCapKeys(['a', 'b', 'c'], 2)], ['b', 'c']);
  assert.deepEqual([...spCapKeys(undefined)], []);
});

test('group rotation: least recently visited first, and addresses are built only from safe ids', () => {
  const {spPickGroups, spGroupUrl, spNoteGroups} = loadBg().ctx;
  const groups = {'111': {name: 'A', seenAt: 9, lastDirect: 500}, '222': {name: 'B', seenAt: 9, lastDirect: 0}, 'cc.d-e': {name: 'C', seenAt: 9, lastDirect: 100}, 'bad id/': {name: 'x', lastDirect: 0}};
  assert.deepEqual([...spPickGroups(groups, 2)], ['222', 'cc.d-e', '111'], 'all valid groups, least-recently-visited first');
  assert.deepEqual([...spPickGroups(groups, 0)], []);
  assert.deepEqual([...spPickGroups({}, 2)], []);
  assert.equal(spGroupUrl('111'), 'https://www.facebook.com/groups/111/?sorting_setting=CHRONOLOGICAL#avsawake');
  assert.equal(spGroupUrl('../../messages'), '');
  assert.equal(spGroupUrl('a?b=c'), '');
  const now = 40 * 86400000;
  const g = spNoteGroups({'111': {name: 'A', seenAt: now - 86400000, lastDirect: 77}, old: {name: 'Gone', seenAt: 1, lastDirect: 0}},
    [{group_id: '111', group_name: 'A renamed'}, {group_id: '333', group_name: 'New'}, {group_id: 'no/pe'}], now);
  assert.deepEqual(Object.keys(g).sort(), ['111', '333']);
  assert.equal(g['111'].lastDirect, 77); assert.equal(g['111'].name, 'A renamed'); assert.equal(g['333'].lastDirect, 0);
});

test('scan note says plainly what happened', () => {
  const {spScanNote} = loadBg().ctx;
  assert.equal(spScanNote([{count: 12, visibility: 'visible'}, {count: 3, visibility: 'visible'}]), 'ok');
  assert.equal(spScanNote([{count: 0, signed_out: true}]), 'signed out of Facebook');
  assert.equal(spScanNote([{count: 0, visibility: 'hidden'}]), 'feed did not load (tab hidden) (0 of 1 pages read)');
  assert.equal(spScanNote([{count: 9, visibility: 'visible'}, {count: 0, timed_out: true}]), 'page did not answer in time (1 of 2 pages read)');
  assert.equal(spScanNote([{count: 0, visibility: 'visible', feed_found: false}]), 'feed did not load (0 of 1 pages read)');
  assert.equal(spScanNote([]), 'no page was opened');
});

/* ---- background: alerts ----------------------------------------------- */

test('alert shaping: readable titles, first line as the message, second as context', () => {
  const {spAlertShape, spKindLabel} = loadBg().ctx;
  assert.equal(spKindLabel('fb_lead'), 'Facebook lead');
  assert.equal(spKindLabel('ig_queue'), 'Instagram list ready');
  assert.equal(spKindLabel('sender_reply'), 'Email reply');
  assert.equal(spKindLabel('booking_done'), 'Booking done');
  assert.equal(spKindLabel(''), 'Alert');
  const s = spAlertShape({id: 7, kind: 'fb_lead', text: '\n  Maria Lopez is asking for clients  \n\nStaffing Agency Owners USA\nthird line', link: '#outreach/fb'});
  assert.deepEqual({...s}, {title: 'Aviance · Facebook lead', message: 'Maria Lopez is asking for clients', contextMessage: 'Staffing Agency Owners USA', link: '#outreach/fb'});
  assert.equal(spAlertShape({kind: 'pilot_won', text: 'x'.repeat(500)}).message.length, 240);
  assert.equal(spAlertShape({kind: 'pilot_won', text: 'one line'}).contextMessage, '');
  assert.equal(spAlertShape(null).title, 'Aviance · Alert');
});

test('alert links: only a plain hub # link is followed', () => {
  const b = loadBg();
  const {spAlertTarget, spAlertShape, spNoteId, spNoteLink, spIsHubMain} = b.ctx;
  assert.equal(spAlertTarget('#live'), 'https://aviance.store/#live');
  assert.equal(spAlertTarget('#client/abc-123:notes'), 'https://aviance.store/#client/abc-123:notes');
  for (const bad of ['javascript:alert(1)', '//evil.example', 'https://evil.example/', '#a b', '#' + 'a'.repeat(161), '#x?y=1', '#<script>', '', null, undefined, '/portal.html', '#', '@evil.example', '#a\n#b'])
    assert.equal(spAlertTarget(bad), 'https://aviance.store/', JSON.stringify(bad) + ' falls back to the hub front page');
  assert.equal(spAlertShape({kind: 'x', text: 't', link: 'javascript:alert(1)'}).link, '');
  assert.equal(spAlertShape({kind: 'x', text: 't', link: '//evil.example'}).link, '');
  const id = spNoteId({id: 31, kind: 'fb_lead', text: 't', link: '#client/a:b'});
  assert.equal(id, 'al:31:#client/a:b');
  assert.equal(spNoteLink(id), '#client/a:b');
  assert.equal(spAlertTarget(spNoteLink('al:9:javascript:alert(1)')), 'https://aviance.store/');
  assert.equal(spNoteLink('signed-out'), '');
  assert.equal(spIsHubMain('https://aviance.store/#live'), true);
  assert.equal(spIsHubMain('https://aviance.store/portal.html'), false);
  assert.equal(spIsHubMain('https://aviance.store.evil.example/'), false);
});

test('the 10-minute rule: old rows are never shown', () => {
  const {spAlertFresh} = loadBg().ctx;
  const now = Date.parse('2026-12-12T12:00:00Z');
  const row = at => ({id: 1, text: 'hello', created_at: at});
  assert.equal(spAlertFresh(row('2026-12-12T11:59:30Z'), now), true);
  assert.equal(spAlertFresh(row('2026-12-12T11:50:00Z'), now), true);
  assert.equal(spAlertFresh(row('2026-12-12T11:49:59Z'), now), false);
  assert.equal(spAlertFresh(row('2026-12-12T03:00:00Z'), now), false);
  assert.equal(spAlertFresh(row('not a date'), now), false);
  assert.equal(spAlertFresh({id: 1, text: '  ', created_at: '2026-12-12T11:59:30Z'}, now), false);
  assert.equal(spAlertFresh({text: 'x', created_at: '2026-12-12T11:59:30Z'}, now), false);
});

test('alerts: the first run only marks the place; nothing is shown', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: {'/rest/v1/owner_alerts': [{id: 412}]}});
  await b.ctx.spAlertsTick();
  assert.equal(b.store.alertsLastId, 412);
  assert.equal(b.log.notes.length, 0);
  const c = b.calls.find(x => x.url.includes('owner_alerts'));
  assert.match(c.url, /select=id&order=id\.desc&limit=1$/);
  assert.equal(c.headers.apikey, HUB_SUPA_KEY);
  assert.equal(c.headers.Authorization, 'Bearer tok-1');
});

test('alerts: fresh rows pop up, stale rows only move the marker', async () => {
  const fresh = new Date(Date.now() - 30000).toISOString(), stale = new Date(Date.now() - 11 * 60000).toISOString();
  const rows = [
    {id: 5, kind: 'sender_reply', text: 'Old one', link: '#sender', created_at: stale},
    {id: 6, kind: 'fb_lead', text: 'Maria Lopez is asking for clients\nStaffing Agency Owners USA', link: '#outreach', created_at: fresh},
    {id: 7, kind: 'pilot_won', text: 'Pilot sold', link: 'javascript:alert(1)', created_at: fresh},
  ];
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), alertsLastId: 4}, routes: {'/rest/v1/owner_alerts': c => c.url.includes('id=gt.4&') ? rows : []}});
  const r = await b.ctx.spAlertsTick();
  assert.equal(r.shown, 2);
  assert.equal(b.store.alertsLastId, 7);
  assert.match(b.calls[0].url, /\/rest\/v1\/owner_alerts\?id=gt\.4&order=id\.asc&limit=20&select=id,kind,text,link,created_at$/);
  assert.deepEqual(b.log.notes.map(n => n.id), ['al:6:#outreach', 'al:7:']);
  const o = b.log.notes[0].o;
  assert.equal(o.title, 'Aviance · Facebook lead');
  assert.equal(o.message, 'Maria Lopez is asking for clients');
  assert.equal(o.contextMessage, 'Staffing Agency Owners USA');
  assert.equal(o.requireInteraction, false); assert.equal(o.priority, 2); assert.equal(o.type, 'basic');
  assert.equal('contextMessage' in b.log.notes[1].o, false);
});

test('alerts: with the hub open in a tab nothing pops up, the marker still moves', async () => {
  const fresh = new Date(Date.now() - 5000).toISOString();
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), alertsLastId: 1}, tabs: [{id: 3, windowId: 1, url: 'https://aviance.store/#live'}],
    routes: {'/rest/v1/owner_alerts': [{id: 2, kind: 'fb_lead', text: 'x', link: '#a', created_at: fresh}]}});
  await b.ctx.spAlertsTick();
  assert.equal(b.log.notes.length, 0);
  assert.equal(b.store.alertsLastId, 2);
});

test('alerts: a long backlog is walked through in one go, and nothing happens signed out', async () => {
  const stale = new Date(Date.now() - 3600000).toISOString();
  const all = Array.from({length: 45}, (_, i) => ({id: i + 1, kind: 'k', text: 't', link: '', created_at: stale}));
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), alertsLastId: 0}, routes: {'/rest/v1/owner_alerts': c => {
    const gt = Number(/id=gt\.(\d+)/.exec(c.url)[1]); return all.filter(r => r.id > gt).slice(0, 20); }}});
  await b.ctx.spAlertsTick();
  assert.equal(b.store.alertsLastId, 45);
  assert.equal(b.log.notes.length, 0);
  const out = loadBg({store: {alertsLastId: 0}});
  await out.ctx.spAlertsTick();
  assert.equal(out.calls.length, 0);
});

test('clicking an alert focuses the open hub tab, or opens one', async () => {
  const b = loadBg({tabs: [{id: 9, windowId: 4, url: 'https://aviance.store/portal.html'}, {id: 3, windowId: 2, url: 'https://aviance.store/#live'}]});
  b.chrome.notifications.onClicked.fns[0]('al:6:#outreach');
  await tick();
  assert.deepEqual(plain(b.log.tabsUpdated), [{id: 3, o: {active: true, url: 'https://aviance.store/#outreach'}}]);
  assert.deepEqual(plain(b.log.winFocus), [{id: 2, o: {focused: true}}]);
  assert.equal(b.log.tabsCreated.length, 0);
  assert.deepEqual(b.log.cleared, ['al:6:#outreach']);
  const none = loadBg();
  none.chrome.notifications.onClicked.fns[0]('al:7:javascript:alert(1)');
  none.chrome.notifications.onClicked.fns[0]('signed-out');
  await tick();
  assert.deepEqual(plain(none.log.tabsCreated), [{url: 'https://aviance.store/'}]);
});

/* ---- background: sign-in ---------------------------------------------- */

test('sign-in keeps the tokens and never the password', async () => {
  const PASS = 'correct horse battery staple 9!';
  const b = loadBg({routes: {
    '/auth/v1/token?grant_type=password': {access_token: 'acc', refresh_token: 'ref', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: {email: 'owner@example.com'}},
    '/rest/v1/owner_alerts': [{id: 3}],
  }});
  const r = await b.ctx.spSignIn(' owner@example.com ', PASS);
  await tick();
  assert.equal(r.ok, true);
  const c = b.calls[0];
  assert.equal(c.url, HUB_SUPA_URL + '/auth/v1/token?grant_type=password');
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.apikey, HUB_SUPA_KEY);
  assert.deepEqual(c.body, {email: 'owner@example.com', password: PASS});
  assert.deepEqual(Object.keys(b.store.auth).sort(), ['access_token', 'email', 'expires_at', 'refresh_token']);
  assert.ok(!JSON.stringify(b.store).includes(PASS), 'the password is nowhere in storage');
  assert.ok(b.log.storageSets.every(s => !s.includes(PASS) && !/passw/i.test(s)), 'no storage write ever carried it');
  assert.ok(b.log.alarms['spot-alerts'] && b.log.alarms['spot-scan'], 'both timers are set');
});

test('storage writes in the source never mention a password', () => {
  const writes = BG.match(/(stSet|storage\.local\.set)\s*\(\s*\{[^;]*;/g) || [];
  assert.ok(writes.length >= 8);
  for (const w of writes) assert.ok(!/pass/i.test(w), w);
  assert.ok(!/chrome\.storage|localStorage|sessionStorage|indexedDB|document\.cookie/.test(POPUP_JS), 'the popup stores nothing');
  assert.match(POPUP_JS, /\$\('password'\)\.value = '';/);
  assert.ok(!/storage\.(sync|session)/.test(BG));
});

test('a wrong password or no internet says so plainly and stores nothing', async () => {
  const bad = loadBg({routes: {'/auth/v1/token': {status: 400, json: {error_code: 'invalid_credentials'}}}});
  const r = await bad.ctx.spSignIn('a@b.c', 'nope');
  assert.equal(r.ok, false); assert.match(r.error, /did not match/);
  assert.equal(bad.store.auth, undefined);
  const off = loadBg({routes: {'/auth/v1/token': 'offline'}});
  assert.match((await off.ctx.spSignIn('a@b.c', 'x')).error, /Could not reach the hub/);
  assert.equal((await off.ctx.spSignIn('', '')).ok, false);
  assert.equal(off.calls.length, 1);
});

test('token is refreshed when under 5 minutes remain', async () => {
  const b = loadBg({store: {auth: AUTH(120)}, routes: {
    'grant_type=refresh_token': {access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 3600},
    '/rest/v1/fb_settings': [SETTINGS_ROW],
  }});
  const s = await b.ctx.spLoadSettings();
  assert.equal(s.interval_minutes, 30);
  assert.deepEqual(b.calls[0].body, {refresh_token: 'ref-1'});
  assert.equal(b.calls[1].headers.Authorization, 'Bearer tok-2');
  assert.match(b.calls[1].url, /\/rest\/v1\/fb_settings\?id=eq\.1&select=enabled,interval_minutes,extra_groups,replies$/);
  assert.equal(b.store.auth.refresh_token, 'ref-2');
  assert.equal(b.store.auth.email, 'owner@example.com');
});

test('a 401 gets one refresh and one retry', async () => {
  let n = 0;
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: {
    'grant_type=refresh_token': {access_token: 'tok-2', refresh_token: 'ref-2', expires_in: 3600},
    '/rest/v1/fb_settings': c => c.headers.Authorization === 'Bearer tok-2' ? [SETTINGS_ROW] : (n++, {status: 401, json: {}}),
  }});
  const r = await b.ctx.spApi('/rest/v1/fb_settings?id=eq.1');
  assert.equal(r.ok, true); assert.equal(n, 1);
  assert.equal(b.calls.filter(c => c.url.includes('refresh_token')).length, 1);
  assert.equal(b.calls.length, 3);
});

test('when the refresh is refused: signed out, and told once', async () => {
  const b = loadBg({store: {auth: AUTH(60)}, routes: {'grant_type=refresh_token': {status: 400, json: {error_code: 'refresh_token_not_found'}}}});
  assert.equal(await b.ctx.spToken(false), '');
  assert.equal(b.store.auth, undefined);
  assert.equal(b.log.notes.length, 1);
  assert.equal(b.log.notes[0].o.message, 'Aviance Spotter is signed out. Click the icon to sign in.');
  b.store.auth = AUTH(60);
  await b.ctx.spToken(false);
  assert.equal(b.log.notes.length, 1, 'not told twice');
  const off = loadBg({store: {auth: AUTH(120)}, routes: {'grant_type=refresh_token': 'offline'}});
  assert.equal(await off.ctx.spToken(false), 'tok-1', 'no internet is not a sign-out');
  assert.ok(off.store.auth); assert.equal(off.log.notes.length, 0);
});

test('sign out clears the session and does not nag', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), alertsLastId: 9}, routes: {'/auth/v1/logout': {status: 204, json: null}}});
  await b.ctx.spSignOut();
  assert.equal(b.store.auth, undefined); assert.equal(b.store.alertsLastId, undefined);
  assert.equal(b.log.notes.length, 0);
});

/* ---- background: the scan --------------------------------------------- */

const POST = (gid, aid, name, text) => ({group_id: gid, group_name: 'Group ' + gid, author_id: aid, author_name: name, text, post_url: ''});
const ASK = 'Hello everyone, my agency is new and we need clients for our nurses. Any tips on how to reach hospitals and care homes would be great.';
const CHAT = 'Sharing a photo from our team lunch today, nothing to see here really, just a long enough message to be read by the scanner as a real post.';

function scanRoutes(extra = {}){
  return Object.assign({'/rest/v1/fb_settings': [SETTINGS_ROW], '/rest/v1/rpc/fb_report': c => ({added: c.body.p_posts.length, known: 0})}, extra);
}
const reportFrom = (b, posts, more = {}) => {
  const scan = b.store.scan;
  return b.chrome.runtime.onMessage.fns[0](Object.assign({type: 'aviance-scan-report', token: scan.token, url: scan.queue[scan.idx].url,
    visibility: 'visible', signed_out: false, feed_found: true, posts}, more), {id: 'ext-id', tab: {id: scan.tabId}}, () => {});
};

test('a scan: quiet background tab, read, close, wait, next group, then one report to the hub', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), groups: {'777': {name: 'Group 777', seenAt: Date.now(), lastDirect: 0}, '111': {name: 'Group 111', seenAt: Date.now(), lastDirect: 5}}},
    routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, extra_groups: 1}]})});
  const r = await b.ctx.spScanStart('manual');
  assert.equal(r.ok, true);
  assert.equal(b.log.opened.length, 1);
  const w = b.log.opened[0];
  assert.equal(w.url, 'https://www.facebook.com/groups/feed/#avsawake', 'the marker awake.js looks for');
  assert.equal(w.active, false, 'it never comes in front of what he is doing');
  assert.equal(b.k('SCAN_SURFACE'), 'tab');
  assert.ok(b.log.alarms['spot-step'].when - Date.now() > 90000 && b.log.alarms['spot-step'].when - Date.now() <= 95000, '95 s timeout');
  await tick();
  const start = b.log.sent.find(s => s.to === w.tabId);
  assert.equal(start.m.type, 'aviance-scan-start');
  assert.equal(start.m.token, b.store.scan.token);
  assert.ok(b.log.sent.every(s => s.to === w.tabId), 'only the page it opened is ever messaged');

  assert.equal(reportFrom(b, [POST('111', '5', 'Ann Lee', ASK), POST('111', '6', 'Bob Roe', CHAT)]), true);
  await tick();
  assert.deepEqual(b.log.closed, [w.tabId], 'the tab it opened is closed again');
  assert.equal(b.store.scan.phase, 'gap');
  const gap = b.log.alarms['spot-step'].when - Date.now();
  assert.ok(gap > 11000 && gap <= 25000, 'waits 12–25 s between pages');
  assert.ok(b.store.groups['111'].seenAt > 0, 'groups met in the feed are remembered');
  assert.equal(b.store.scan.queue.length, 3, 'both groups are visited (extra_groups > 0 means all), picked after the feed was read');
  assert.equal(b.calls.filter(c => c.url.includes('fb_report')).length, 0, 'not reported until the scan is over');

  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'});
  await tick();
  assert.equal(b.log.opened.length, 2);
  assert.equal(b.log.opened[1].url, 'https://www.facebook.com/groups/777/?sorting_setting=CHRONOLOGICAL#avsawake');
  reportFrom(b, [POST('777', '8', 'Cy Poe', ASK + ' Thanks!'), POST('111', '5', 'Ann Lee', ASK)]);
  await tick();
  assert.equal(b.calls.filter(c => c.url.includes('fb_report')).length, 0, 'not reported: group 111 still pending');
  /* second single group (111) */
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'});
  await tick();
  assert.equal(b.log.opened.length, 3);
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK)]);
  await tick();

  const rep = b.calls.filter(c => c.url.includes('fb_report'));
  assert.equal(rep.length, 1);
  assert.equal(rep[0].url, HUB_SUPA_URL + '/rest/v1/rpc/fb_report');
  assert.equal(rep[0].method, 'POST');
  assert.equal(rep[0].headers.apikey, HUB_SUPA_KEY);
  assert.equal(rep[0].headers.Authorization, 'Bearer tok-1');
  assert.equal(rep[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(Object.keys(rep[0].body).sort(), ['p_posts', 'p_scan']);
  const {groups: cover, ...scanLine} = rep[0].body.p_scan;
  assert.deepEqual(scanLine, {seen: 3, matched: 2, note: 'ok'});
  /* both groups are visited directly now; posts from all three pages
     (feed + 777 + 111) are merged by key, so the 111 posts from the
     feed, 777 and 111-direct are all counted under group 111.
     The post counts in coverage are from scan.posts (before dedup). */
  assert.deepEqual(cover.map(g => [g.id, g.posts, g.direct]).sort(), [['111', 2, true], ['777', 1, true]]);
  assert.equal(cover.find(g => g.id === '777').name, 'Group 777');
  assert.equal(rep[0].body.p_posts.length, 2);
  assert.deepEqual(Object.keys(rep[0].body.p_posts[0]).sort(),
    ['author_id', 'author_name', 'group_id', 'group_name', 'kind', 'post_key', 'post_url', 'reply', 'text', 'why']);
  assert.equal(rep[0].body.p_posts[0].author_name, 'Ann Lee');
  assert.equal(rep[0].body.p_posts[0].post_url, '');
  assert.equal(b.store.scan, undefined);
  assert.equal(b.store.seenKeys.length, 2);
  assert.equal(b.log.closed.length, 3);
  assert.equal(b.log.alarms['spot-step'], undefined);
  assert.deepEqual({...b.store.lastScan, at: 0}, {at: 0, note: 'ok', seen: 3, matched: 2, added: 2, known: 0, reported: true, pages: 3, groups: 2});
  assert.ok(b.store.groups['777'].lastDirect > 0);
});

test('the same post is never sent twice, and an empty scan still reports', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK)]);
  await tick();
  b.store.groups = {};
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK), POST('111', '6', 'Bob Roe', CHAT)]);
  await tick();
  const rep = b.calls.filter(c => c.url.includes('fb_report'));
  assert.equal(rep.length, 2);
  assert.equal(rep[0].body.p_posts.length, 1);
  assert.equal(rep[1].body.p_posts.length, 0);
  assert.deepEqual([rep[1].body.p_scan.seen, rep[1].body.p_scan.matched, rep[1].body.p_scan.note], [2, 0, 'ok']);
});

test('never two scans at once; a report from any other tab or with a wrong token is ignored', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  const [r1, r2] = await Promise.all([b.ctx.spScanStart('alarm'), b.ctx.spScanStart('manual')]);
  assert.equal(r1.ok, true); assert.equal(r2.ok, false); assert.equal(r2.why, 'busy');
  assert.equal(b.log.opened.length, 1);
  const scan = b.store.scan;
  const send = (msg, sender) => b.chrome.runtime.onMessage.fns[0](msg, sender, () => {});
  send({type: 'aviance-scan-report', token: scan.token, posts: [POST('1', '2', 'X', ASK)]}, {id: 'ext-id', tab: {id: 99999}});
  send({type: 'aviance-scan-report', token: 'wrong', posts: [POST('1', '2', 'X', ASK)]}, {id: 'ext-id', tab: {id: scan.tabId}});
  send({type: 'aviance-scan-report', token: scan.token, posts: []}, {id: 'someone-else', tab: {id: scan.tabId}});
  await tick();
  assert.equal(b.store.scan.pages.length, 0);
  assert.equal(b.log.closed.length, 0);
});

test('a Facebook page can never drive the popup-only commands', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  const fromPage = {id: 'ext-id', tab: {id: 5}, url: 'https://www.facebook.com/groups/feed/', origin: 'https://www.facebook.com'};
  for (const type of ['sp-signout', 'sp-scan-now', 'sp-status', 'sp-signin'])
    assert.equal(b.chrome.runtime.onMessage.fns[0]({type, email: 'a', password: 'b'}, fromPage, () => { throw new Error('answered a page'); }), undefined);
  assert.equal(b.chrome.runtime.onMessage.fns[0]({type: 'sp-signout'}, {id: 'ext-id', tab: {id: 5}}, () => {}), undefined, 'no address, no service');
  assert.equal(b.chrome.runtime.onMessage.fns[0]({type: 'sp-signout'}, {id: 'other', url: 'chrome-extension://ext-id/popup.html'}, () => {}), undefined);
  await tick();
  assert.ok(b.store.auth); assert.equal(b.log.opened.length, 0); assert.equal(b.calls.length, 0);
  let status = null;
  assert.equal(b.chrome.runtime.onMessage.fns[0]({type: 'sp-status', fresh: false}, {id: 'ext-id', url: 'chrome-extension://ext-id/popup.html'}, s => { status = s; }), true);
  await tick();
  assert.equal(status.signedIn, true); assert.equal(status.email, 'owner@example.com');
  assert.ok(!JSON.stringify(status).includes('tok-1') && !JSON.stringify(status).includes('ref-1'), 'the popup is never handed the tokens');
});

test('turned off in the hub: no Facebook page is opened', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, enabled: false}]})});
  const r = await b.ctx.spScanStart('alarm');
  assert.equal(r.why, 'off');
  assert.equal(b.log.opened.length, 0);
  assert.equal(b.calls.filter(c => c.url.includes('fb_report')).length, 0);
  const out = loadBg({routes: scanRoutes()});
  assert.equal((await out.ctx.spScanStart('alarm')).why, 'signed-out');
  assert.equal(out.log.opened.length, 0);
});

test('settings: last known values are used when the hub cannot be reached', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), settings: {enabled: true, interval_minutes: 45, extra_groups: 0, replies: {}}}, routes: {'/rest/v1/fb_settings': 'offline'}});
  const s = await b.ctx.spLoadSettings();
  assert.equal(s.interval_minutes, 45);
  const never = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: {'/rest/v1/fb_settings': 'offline'}});
  const r = await never.ctx.spScanStart('alarm');
  assert.equal(r.why, 'offline'); assert.equal(never.log.opened.length, 0);
});

test('self-check failing or the brain missing: nothing is scanned and the popup is told', async () => {
  for (const brain of ['missing', STUB_BRAIN.replace('return {ok: true, failed: []}', "return {ok: false, failed: ['case 3']}")]) {
    const b = loadBg({brain, store: {auth: AUTH()}, routes: scanRoutes()});
    const r = await b.ctx.spScanStart('alarm');
    assert.equal(r.ok, false); assert.equal(r.why, 'self-check');
    assert.equal(b.log.opened.length, 0);
    const st = await b.ctx.spStatus(false);
    assert.equal(st.brain.ok, false); assert.ok(st.brain.failed.length >= 1);
    const rep = b.calls.filter(c => c.url.includes('fb_report'));
    assert.deepEqual(rep[0].body, {p_posts: [], p_scan: {seen: 0, matched: 0, note: 'self-check failed; not scanning'}});
  }
  assert.match(POPUP_JS, /self-check failed/);
});

test('signed out of Facebook: said in the note, no further pages opened', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now(), groups: {'777': {name: 'G', seenAt: Date.now(), lastDirect: 0}}}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, extra_groups: 2}]})});
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [], {signed_out: true, feed_found: false, url: 'https://www.facebook.com/login/?next=x'});
  await tick();
  assert.equal(b.log.opened.length, 1);
  const rep = b.calls.find(c => c.url.includes('fb_report'));
  assert.deepEqual(rep.body, {p_posts: [], p_scan: {seen: 0, matched: 0, note: 'signed out of Facebook', groups: []}});
});

test('a hidden page that read nothing is named in the note; a silent page is closed at the timeout', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [], {visibility: 'hidden', feed_found: false});
  await tick();
  assert.equal(b.calls.find(c => c.url.includes('fb_report')).body.p_scan.note, 'feed did not load (tab hidden) (0 of 1 pages read)');

  const t = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  await t.ctx.spScanStart('alarm');
  t.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'});          /* too early: nothing happens */
  await tick();
  assert.equal(t.log.closed.length, 0);
  t.store.scan.pageOpenedAt = Date.now() - 96000;
  t.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'});
  await tick();
  assert.equal(t.log.closed.length, 1);
  assert.equal(t.calls.find(c => c.url.includes('fb_report')).body.p_scan.note, 'page did not answer in time (0 of 1 pages read)');
  assert.equal(t.store.scan, undefined);
});

test('a scan cut short by a restart is wrapped up from storage', async () => {
  const b = loadBg({routes: scanRoutes(), store: {auth: AUTH(), scan: {token: 't', startedAt: Date.now() - 26 * 60000, idx: 1, phase: 'gap', windowId: null, tabId: null,
    queue: [{url: 'https://www.facebook.com/groups/feed/'}, {url: 'https://www.facebook.com/groups/777/?sorting_setting=CHRONOLOGICAL'}],
    pages: [{count: 1, visibility: 'visible'}], posts: [POST('111', '5', 'Ann Lee', ASK)]}}});
  await b.ctx.spSweep();
  const rep = b.calls.find(c => c.url.includes('fb_report'));
  assert.equal(rep.body.p_posts.length, 1);
  assert.equal(rep.body.p_scan.note, 'scan was interrupted');
  assert.equal(b.store.scan, undefined);
});

test('at most 50 posts per report; unsent ones are not marked as sent; a failed report marks nothing', async () => {
  const many = Array.from({length: 60}, (_, i) => POST('111', String(1000 + i), 'Person ' + i, 'Number ' + i + ': ' + ASK));
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes()});
  await b.ctx.spScanStart('alarm');
  reportFrom(b, many);
  await tick();
  const rep = b.calls.find(c => c.url.includes('fb_report'));
  assert.equal(rep.body.p_posts.length, 50);
  assert.deepEqual([rep.body.p_scan.seen, rep.body.p_scan.matched, rep.body.p_scan.note], [60, 60, 'ok']);
  assert.equal(b.store.seenKeys.length, 50);

  const f = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes({'/rest/v1/rpc/fb_report': {status: 500, json: {message: 'boom'}}})});
  await f.ctx.spScanStart('alarm');
  reportFrom(f, [POST('111', '5', 'Ann Lee', ASK)]);
  await tick();
  assert.equal(f.store.seenKeys, undefined);
  assert.equal(f.store.lastScan.reported, false);
  assert.equal(f.store.scan, undefined);
});

test('the hub\'s own reply wording replaces the built-in one, only for kinds that have it', async () => {
  const b = loadBg();
  const picks = [{key: 'k1', kind: 'ask', why: 'w', text: 't', reply: 'built-in', group_id: '1', group_name: 'G', author_id: '2', author_name: 'Ann'},
    {key: 'k2', kind: 'other', why: 'w', text: 't', reply: 'built-in 2', group_id: '1', group_name: 'G', author_id: '3', author_name: 'Bob'},
    {key: 'k1', kind: 'ask', text: 'dup'}, {key: 'old', kind: 'ask', text: 'seen'}, {kind: 'ask'}, null];
  const rows = b.ctx.spReportRows(picks, {k1: 'https://www.facebook.com/groups/1/posts/9/'}, {ask: 'Hey {name}, from the hub', other: '   '}, ['old']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].reply, 'Hey Ann, from the hub');
  assert.equal(rows[0].post_url, 'https://www.facebook.com/groups/1/posts/9/');
  assert.equal(rows[1].reply, 'built-in 2');
  assert.equal(b.ctx.spReportRows(picks, {}, null, [])[0].reply, 'built-in');
});

test('a first scan already visits single groups met in the feed, and a post read twice keeps its fuller text', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, extra_groups: 2}]})});
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK), POST('222', '6', 'Bob Roe', CHAT), POST('333', '7', 'Cy Poe', CHAT + ' More.')]);
  await tick();
  assert.deepEqual(b.store.scan.queue.map(q => q.url), ['https://www.facebook.com/groups/feed/#avsawake',
    'https://www.facebook.com/groups/111/?sorting_setting=CHRONOLOGICAL#avsawake', 'https://www.facebook.com/groups/222/?sorting_setting=CHRONOLOGICAL#avsawake',
    'https://www.facebook.com/groups/333/?sorting_setting=CHRONOLOGICAL#avsawake'], 'all groups from the feed are visited');
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'}); await tick();
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK + ' And this is the rest of it, opened with See more.')]); await tick();
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'}); await tick();
  reportFrom(b, []); await tick();
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'}); await tick();
  reportFrom(b, []); await tick();
  const rep = b.calls.find(c => c.url.includes('fb_report'));
  assert.equal(rep.body.p_posts.length, 1);
  assert.ok(rep.body.p_posts[0].text.includes('the rest of it'));
  assert.equal(rep.body.p_scan.seen, 3);
  assert.equal(b.log.opened.length, 4, 'feed + all 3 groups');
  /* next scan: the group looked at longest ago goes first */
  await b.ctx.spScanStart('alarm');
  reportFrom(b, [POST('111', '5', 'Ann Lee', ASK)]); await tick();
  assert.equal(b.store.scan.queue[1].group_id, '111', 'visited first in the previous scan, so its lastDirect is the oldest');
});

test('what a Facebook page sends is cleaned before it is used', () => {
  const {spCleanPost} = loadBg().ctx;
  assert.equal(spCleanPost(null), null);
  assert.equal(spCleanPost({group_id: 'a b', text: ASK}), null);
  assert.equal(spCleanPost({group_id: '1', text: '  '}), null);
  const p = spCleanPost({group_id: '1', author_id: '<x>', author_name: 5, text: 'x'.repeat(20000), post_url: 'javascript:alert(1)', extra: 'dropped'});
  assert.deepEqual(Object.keys(p).sort(), ['author_id', 'author_name', 'group_id', 'group_name', 'post_url', 'text']);
  assert.equal(p.author_id, ''); assert.equal(p.author_name, '5'); assert.equal(p.text.length, 8000); assert.equal(p.post_url, '');
  assert.equal(spCleanPost({group_id: '1', text: ASK, post_url: 'https://www.facebook.com/groups/1/posts/55/'}).post_url, 'https://www.facebook.com/groups/1/posts/55/');
  assert.equal(spCleanPost({group_id: '1', text: ASK, post_url: 'https://evil.example/groups/1/posts/55/'}).post_url, '');
});

test('timers: scan alarm reschedules itself with the hub\'s interval; anything long uses chrome.alarms', async () => {
  const b = loadBg({store: {auth: AUTH(), joinsAt: Date.now()}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, interval_minutes: 40, enabled: false}]})});
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-scan'});
  await tick(20);
  const due = b.log.alarms['spot-scan'].when - Date.now();
  assert.ok(due > 39.9 * 60000 && due < 44.1 * 60000);
  assert.equal(b.store.nextScanAt, b.log.alarms['spot-scan'].when);
  assert.equal(b.log.alarms['spot-alerts'].periodInMinutes, 1);
  const waits = [...BG.matchAll(/setTimeout\([^,]+(?:\([^)]*\))?[^,]*,\s*([0-9]+)\)/g)].map(m => Number(m[1]));
  assert.ok(waits.length >= 2);
  assert.ok(waits.every(ms => ms <= 95000), 'no setTimeout over 95 s in the service worker');
  assert.equal((BG.match(/setInterval/g) || []).length, 0);
});

test('background never writes to Facebook: it only opens and closes its own pages', () => {
  assert.ok(!/chrome\.scripting|executeScript|chrome\.cookies|chrome\.webRequest|chrome\.debugger/.test(BG));
  const fbCalls = BG.match(/fetch\([^)]*facebook/g) || [];
  assert.equal(fbCalls.length, 0, 'no request is ever made to Facebook from the background');
  /* Every fetch goes to either the hub (SUPA_URL) or to Instagram for read-only profile reads.
     IG search uses Google via ig-google.js content script; Google tabs are opened with chrome.tabs.create. */
  assert.ok([...BG.matchAll(/fetch\(([^,]+),/g)].every(m => {
    const target = m[1].trim();
    return /^SUPA_URL \+ /.test(target) || /instagram\.com/.test(target) || /encodeURIComponent/.test(target);
  }), 'every fetch request goes to the hub database or Instagram (read-only)');
  assert.match(BG, /const SCAN_SURFACE = 'tab';/);
});

test('with the real spotter-brain.js (when it is there) the self-check passes inside the worker', {skip: !fs.existsSync(new URL('spotter-brain.js', DIR))}, () => {
  const b = loadBg({brain: read('spotter-brain.js')});
  assert.deepEqual({...b.k('SP_BRAIN')}.ok, true, JSON.stringify(b.k('SP_BRAIN')));
});

/* ---- the groups list: every group is known, not only the loud ones ------ */

test('a fresh install reads the groups list first, and a quiet group still gets its turn', async () => {
  const b = loadBg({store: {auth: AUTH()}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, extra_groups: 2}]})});
  const r = await b.ctx.spScanStart('manual');
  assert.equal(r.ok, true);
  /* joinsAt has never been set, so the list comes before the feed */
  assert.equal(b.log.opened[0].url, 'https://www.facebook.com/groups/joins/#avsawake');
  await tick();
  assert.equal(b.log.sent.find(s => s.to === b.log.opened[0].tabId).m.mode, 'joins', 'the page is told to read a list, not posts');

  /* three groups, none of which has ever posted into the feed */
  reportFrom(b, [], {mode: 'joins', groups: [{id: 'quiet1', name: 'Start A Staffing Biz'}, {id: 'quiet2', name: 'Us staffing'}, {id: 'quiet3', name: 'Healthcare Staffing'}]});
  await tick();
  assert.deepEqual(Object.keys(b.store.groups).sort(), ['quiet1', 'quiet2', 'quiet3']);
  assert.equal(b.store.groups.quiet1.name, 'Start A Staffing Biz');
  assert.ok(b.store.joinsAt > 0, 'the list is not read again for six hours');
  assert.equal(b.k('SP_JOINS_EVERY_MS'), 6 * 3600 * 1000);

  /* the feed is next in the queue */
  assert.equal(b.store.scan.queue[b.store.scan.idx].url, 'https://www.facebook.com/groups/feed/#avsawake');
  assert.equal(b.store.scan.queue[b.store.scan.idx].mode, 'feed');
});

test('the groups list is merged, never losing when a group was last visited', () => {
  const {spNoteList} = loadBg().ctx;
  const had = {a: {name: 'A', seenAt: 10, lastDirect: 99}};
  const out = spNoteList(had, [{id: 'a', name: 'A renamed'}, {id: 'b', name: 'B'}, {id: 'bad id!', name: 'x'}, null], 500);
  assert.equal(out.a.lastDirect, 99, 'a known group keeps its turn in the rotation');
  assert.equal(out.a.name, 'A renamed');
  assert.equal(out.a.seenAt, 500);
  assert.equal(out.b.lastDirect, 0);
  assert.equal(Object.keys(out).length, 2, 'an unusable id is dropped');
  assert.deepEqual(Object.keys(spNoteList(undefined, undefined, 1)), []);
});

test('all groups visited when extra_groups is set (default 200)', () => {
  const b = loadBg();
  assert.equal(b.k('SP_DEFAULT_EXTRA'), 200);
  assert.equal(b.k('SP_MAX_EXTRA'), 200);
  const groups = {};
  for (let i = 0; i < 40; i++) groups['g' + i] = {name: 'G' + i, seenAt: 1, lastDirect: i};
  const pick = b.ctx.spPickGroups(groups, 200);
  assert.equal(pick.length, 40, 'all 40 groups are visited');
  assert.deepEqual(pick.slice(0, 3), ['g0', 'g1', 'g2'], 'ordered by least-recently-visited first');
  assert.equal(b.ctx.spPickGroups(groups, 0).length, 0, 'zero means skip single groups');
});

/* ---- awake.js: the one page we open believes it is on screen ----------- */

const AWAKE = read('awake.js');

function loadAwake(hash){
  const listeners = {doc: [], win: []};
  const doc = {
    visibilityState: 'hidden', hidden: true,
    hasFocus: () => false,
    addEventListener: (n, f, c) => listeners.doc.push({n, f, capture: c === true}),
  };
  const win = {
    requestAnimationFrame: fn => { win.rafQueued = fn; return 7; },
    addEventListener: (n, f, c) => listeners.win.push({n, f, capture: c === true}),
  };
  const ctx = {document: doc, window: win, location: {hash}, setTimeout, Date, Object, String, Array};
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(AWAKE, ctx, {filename: 'awake.js'});
  return {ctx, doc, win, listeners};
}

test('awake.js leaves the pages he opened himself completely alone', () => {
  for (const hash of ['', '#', '#groups', '#avs', undefined]) {
    const {doc, listeners} = loadAwake(hash);
    assert.equal(doc.visibilityState, 'hidden', String(hash));
    assert.equal(doc.hidden, true);
    assert.equal(doc.hasFocus(), false);
    assert.equal(listeners.doc.length + listeners.win.length, 0, 'not one listener is added');
  }
});

test('awake.js tells our own scan page it is on screen', () => {
  const {doc, win, listeners} = loadAwake('#avsawake');
  assert.equal(doc.visibilityState, 'visible');
  assert.equal(doc.hidden, false);
  assert.equal(doc.webkitVisibilityState, 'visible');
  assert.equal(doc.hasFocus(), true);
  /* the page's own listeners never hear "you are hidden" */
  const names = listeners.doc.map(l => l.n);
  assert.ok(names.includes('visibilitychange') && names.includes('webkitvisibilitychange'));
  assert.ok(listeners.doc.every(l => l.capture), 'caught before the page\'s own listeners');
  let stopped = false;
  listeners.doc[0].f({stopImmediatePropagation: () => { stopped = true; }});
  assert.equal(stopped, true);
  assert.ok(listeners.win.map(l => l.n).includes('blur'));
  /* a frame still arrives, which Chrome would not give a hidden tab */
  let frames = 0;
  win.requestAnimationFrame(() => { frames++; });
  assert.equal(frames, 0, 'not called twice over');
  return new Promise(done => setTimeout(() => { assert.equal(frames, 1, 'the fallback fires when no frame comes'); done(); }, 80));
});

test('awake.js reads nothing, sends nothing and asks for no permission', () => {
  for (const bad of ['fetch(', 'XMLHttpRequest', 'chrome.', 'sendMessage', 'innerText', 'querySelectorAll', 'cookie', 'localStorage', 'eval(']) {
    assert.ok(!AWAKE.includes(bad), 'awake.js must not contain ' + bad);
  }
  assert.ok(AWAKE.includes('avsawake'), 'it keys off the marker and nothing else');
});

/* ---- reading deep enough, and saying what each group gave --------------- */

test('a page is read until enough posts are in hand, not for a fixed few scrolls', () => {
  const {ctx} = loadScan();
  const k = n => vm.runInContext(n, ctx);
  assert.equal(k('FBX_WANT_GROUP'), 15, 'at least 10 from every group, with room to spare');
  assert.equal(k('FBX_WANT_FEED'), 30);
  assert.equal(k('FBX_MAX_STEPS'), 20);
  const {fbxEnough} = ctx;
  assert.equal(fbxEnough(3, 40, 15, 0), false, 'never fewer than four steps, however much the first screen holds');
  assert.equal(fbxEnough(4, 14, 15, 0), false, 'one short is not enough');
  assert.equal(fbxEnough(4, 15, 15, 0), true);
  assert.equal(fbxEnough(12, 3, 15, 2), false, 'a slow page is given time');
  assert.equal(fbxEnough(12, 3, 15, 3), true, 'a page that stopped growing is not scrolled for ever');
  /* the whole reading fits inside the time the background allows a page */
  const longest = 5000 + k('FBX_MAX_STEPS') * (1000 + 1500 + 600);
  assert.ok(longest < 95000 - 10000, 'even throttled to one timer a second it finishes before the timeout');
});

test('coverage: every group that gave a post or was opened is named once', () => {
  const {spCoverage} = loadBg().ctx;
  const posts = [POST('111', '5', 'Ann', ASK), POST('111', '6', 'Bob', CHAT), POST('222', '7', 'Cy', CHAT), {group_id: 'bad id', text: 'x'}];
  const queue = [{url: 'feed', group_id: ''}, {url: 'g333', group_id: '333'}, {url: 'g444', group_id: '444'}, {url: 'g555', group_id: '555'}];
  const pages = [{count: 3}, {count: 0, feed_found: true}, {count: 0, timed_out: true}, {count: 0, feed_found: false}];
  const out = plain(spCoverage(posts, queue, pages));
  assert.deepEqual(out.map(g => [g.id, g.posts, g.direct]), [['111', 2, false], ['222', 1, false], ['333', 0, true]],
    'a quiet group that was opened counts as read; one that timed out or never loaded does not');
  assert.equal(out[0].name, 'Group 111');
  assert.deepEqual(plain(spCoverage(undefined, undefined, undefined)), []);
});

test('the groups list read off Facebook is passed to the hub once, so it knows the groups not read yet', async () => {
  const b = loadBg({store: {auth: AUTH()}, routes: scanRoutes({'/rest/v1/fb_settings': [{...SETTINGS_ROW, extra_groups: 0}]})});
  await b.ctx.spScanStart('manual');
  reportFrom(b, [], {mode: 'joins', groups: [{id: 'quiet1', name: 'Start A Staffing Biz'}, {id: 'no/pe', name: 'x'}, {id: 'quiet2', name: 'Us staffing'}]});
  await tick();
  b.chrome.alarms.onAlarm.fns[0]({name: 'spot-step'}); await tick();
  reportFrom(b, [POST('quiet1', '5', 'Ann Lee', CHAT)]); await tick();
  const rep = b.calls.find(c => c.url.includes('fb_report'));
  assert.deepEqual(rep.body.p_scan.known, [{id: 'quiet1', name: 'Start A Staffing Biz'}, {id: 'quiet2', name: 'Us staffing'}]);
  assert.deepEqual(rep.body.p_scan.groups.map(g => [g.id, g.posts]), [['quiet1', 1]]);
});

/* ---- awake.js: the stand-in for IntersectionObserver ------------------- */

function loadWatcher(hash){
  const ticks = [];
  const doc = {visibilityState: 'hidden', hidden: true, hasFocus: () => false, addEventListener: () => {}};
  const win = {innerWidth: 1000, innerHeight: 800, requestAnimationFrame: () => 1, addEventListener: () => {}, IntersectionObserver: function Native(){}};
  const ctx = {document: doc, window: win, location: {hash}, setTimeout, Date, Object, String, Array, Math, Number, parseFloat,
    setInterval: (fn, ms) => { ticks.push({fn, ms}); return 1; }, performance: {now: () => 5}};
  vm.createContext(ctx);
  vm.runInContext(AWAKE, ctx, {filename: 'awake.js'});
  return {win, ticks, tick: () => ticks.forEach(t => t.fn())};
}
const el = rect => ({nodeType: 1, isConnected: true, rect, getBoundingClientRect(){ const r = this.rect; return {top: r.top, left: r.left || 0, bottom: r.top + r.height, right: (r.left || 0) + (r.width == null ? 100 : r.width), width: r.width == null ? 100 : r.width, height: r.height}; }});

test('the stand-in is only put in on our own page', () => {
  const mine = loadWatcher('#avsawake'), his = loadWatcher('#something');
  assert.notEqual(mine.win.IntersectionObserver.name, 'Native');
  assert.equal(his.win.IntersectionObserver.name, 'Native', 'his own pages keep Chrome\'s own');
  assert.equal(his.ticks.length, 0);
  assert.equal(mine.ticks.length, 1);
  assert.equal(mine.ticks[0].ms, 300);
});

test('the stand-in reports an element coming into view and leaving it, once each', () => {
  const w = loadWatcher('#avsawake');
  const seen = [];
  const io = new w.win.IntersectionObserver((entries, self) => { assert.equal(self, io); for (const e of entries) seen.push([e.target.id, e.isIntersecting, Math.round(e.intersectionRatio * 100)]); });
  const bottom = Object.assign(el({top: 5000, height: 10}), {id: 'bottom'});     /* the "load more" marker, far below the window */
  const top = Object.assign(el({top: 100, height: 50}), {id: 'top'});
  io.observe(bottom); io.observe(top); io.observe(top); io.observe(null); io.observe({nodeType: 3});
  w.tick();
  assert.deepEqual(seen, [['bottom', false, 0], ['top', true, 100]], 'the first look reports where everything stands, as the real one does');
  w.tick();
  assert.equal(seen.length, 2, 'nothing changed, nothing said');
  bottom.rect = {top: 700, height: 10};                                         /* scrolled: the marker is on screen now */
  w.tick();
  assert.deepEqual(seen[2], ['bottom', true, 100], 'this is the moment the feed loads its next batch');
  bottom.rect = {top: 900, height: 10};
  w.tick();
  assert.deepEqual(seen[3], ['bottom', false, 0]);
  io.unobserve(top);
  top.rect = {top: 9000, height: 50};
  w.tick();
  assert.equal(seen.length, 4, 'an element no longer watched is not reported');
  io.disconnect();
  bottom.rect = {top: 10, height: 10};
  w.tick();
  assert.equal(seen.length, 4);
  assert.deepEqual([...io.takeRecords()], []);
});

test('the stand-in honours the margin and the thresholds it is given, and survives a bad element', () => {
  const w = loadWatcher('#avsawake');
  const seen = [];
  /* Facebook asks to be told early: a margin below the window */
  const early = new w.win.IntersectionObserver(es => es.forEach(e => seen.push(['early', e.isIntersecting])), {rootMargin: '0px 0px 600px 0px'});
  const marker = el({top: 1300, height: 10});                                   /* 500px below an 800px window */
  early.observe(marker);
  const half = new w.win.IntersectionObserver(es => es.forEach(e => seen.push(['half', e.isIntersecting])), {threshold: 0.5});
  const card = el({top: 760, height: 100});                                     /* 40% on screen */
  half.observe(card);
  const gone = el({top: 0, height: 0, width: 0});                                /* display:none */
  const hidden = new w.win.IntersectionObserver(es => es.forEach(e => seen.push(['gone', e.isIntersecting])));
  hidden.observe(gone);
  const broken = new w.win.IntersectionObserver(() => { throw new Error('page bug'); });
  broken.observe(el({top: 10, height: 10}));
  w.tick();
  assert.deepEqual(seen, [['early', true], ['half', false], ['gone', false]]);
  assert.equal(early.rootMargin, '0px 0px 600px 0px');
  assert.deepEqual([...half.thresholds], [0.5]);
  card.rect = {top: 740, height: 100};                                          /* 60% on screen */
  w.tick();
  assert.deepEqual(seen[3], ['half', true]);
});
