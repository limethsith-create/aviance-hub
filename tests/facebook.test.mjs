// The Facebook leads, as the owner's screen works them.
//
// The rules worth not breaking:
//   * nothing here posts, comments or messages: the hub hands over a reply, a person pastes it
//   * a post is shown once, and the owner is told once
//   * the only place the screen ever links to is www.facebook.com
//   * whatever somebody wrote on Facebook is shown as text, never run as a page
//   * only the owner can read or change any of it
//   * no key and no password in any file
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const sql = read('supabase/migrations/20261225_facebook_leads.sql');
const code = read('facebook.js');
const css = read('facebook.css');

const NOW = Date.parse('2026-12-14T15:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();

function shell(answer) {
  const timers = [];
  const calls = [];
  const els = {};
  const clip = [];
  const builder = (table, rpc, args) => {
    const q = { table, rpc: rpc || '', args: args || null, op: rpc ? 'rpc' : 'select', filters: [], patch: null, rows: null, opts: null };
    const api = {
      select: (c, o) => { if (q.op === 'select') q.opts = o || null; return api; },
      eq: (c, v) => { q.filters.push(['eq', c, v]); return api; },
      in: (c, v) => { q.filters.push(['in', c, v]); return api; },
      gte: (c, v) => { q.filters.push(['gte', c, v]); return api; },
      order: () => api, limit: () => api, maybeSingle: () => api,
      update: (p) => { q.op = 'update'; q.patch = p; return api; },
      insert: (r) => { q.op = 'insert'; q.rows = r; return api; },
      upsert: (r, o) => { q.op = 'upsert'; q.rows = r; q.opts = o; return api; },
      delete: () => { q.op = 'delete'; return api; },
      then: (res, rej) => { calls.push(q); return Promise.resolve(answer ? answer(q) : { data: [], error: null }).then(res, rej); },
    };
    return api;
  };
  const ctx = {
    console, Intl, Math, Promise, JSON,
    /* a clock that stands still, so "12 min ago" can be checked */
    Date: class extends Date { constructor(...a) { if (a.length) super(...a); else super(NOW); } static now() { return NOW; } },
    document: {
      visibilityState: 'visible', activeElement: null,
      getElementById: (id) => els[id] || null,
    },
    navigator: { clipboard: { writeText: (t) => { clip.push(t); return Promise.resolve(); } } },
    setInterval: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].live = false; },
    sb: { from: (t) => builder(t), rpc: (name, args) => builder('', name, args) },
    authUser: { role: 'admin' },
    renderNav: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('facebook-spotter.js'), ctx);
  vm.runInContext(code, ctx);
  const run = (src) => vm.runInContext(src, ctx);
  const field = (id, value) => { els[id] = { value, textContent: '', focus() {} }; return els[id]; };
  return { ctx, run, calls, timers, field, clip, els };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

const LEAD = {
  id: 7, post_key: 'fbabc123', kind: 'pay', why: 'Asks who they can pay or hire to get clients.',
  text: 'Is there someone I can pay to get healthcare staffing contracts for me ? Update: I am looking for clients.',
  reply: 'Hi Summer, saved by the add-on.', group_id: '123', group_name: 'Staffing Agency Owners', author_id: '456', author_name: 'Summer Jones',
  group_url: 'https://www.facebook.com/groups/123/', author_url: 'https://www.facebook.com/groups/123/user/456/', post_url: '',
  status: 'new', found_at: ago(12), replied_at: null,
};
const SETTINGS = { id: 1, enabled: true, interval_minutes: 30, extra_groups: 2, replies: {}, last_scan_at: ago(14), last_scan_note: '' };

function loaded(over) {
  const o = Object.assign({ settings: SETTINGS, leads: [LEAD], done: [], scans: [{ id: 9, at: ago(14), seen: 31, matched: 1, added: 1, note: '' }], count: 1 }, over || {});
  return shell((q) => {
    if (q.rpc) return { data: true, error: null };
    if (q.op === 'update') return { data: null, error: null };
    if (q.table === 'fb_settings') return { data: o.settings, error: null };
    if (q.table === 'fb_groups') return o.groups === undefined ? { data: null, error: { message: 'relation "public.fb_groups" does not exist' } } : { data: o.groups, error: null };
    if (q.table === 'fb_scans') return { data: o.scans, error: null };
    if (q.opts && q.opts.head) return { data: null, error: null, count: o.count };
    if (q.filters.some((f) => f[0] === 'eq' && f[2] === 'new')) return { data: o.leads, error: null };
    return { data: o.done, error: null };
  });
}

test('how long ago: short on a card, spelled out in a sentence', () => {
  const { run } = shell();
  const say = (min, long) => run(`fbAgo(${JSON.stringify(ago(min))}, ${NOW}, ${long ? 'true' : 'false'})`);
  assert.equal(say(0), 'just now');
  assert.equal(say(0.5), 'just now');
  assert.equal(say(1), '1 min ago');
  assert.equal(say(12), '12 min ago');
  assert.equal(say(59), '59 min ago');
  assert.equal(say(60), '1 hour ago');
  assert.equal(say(150), '2 hours ago');
  assert.equal(say(23 * 60 + 59), '23 hours ago');
  assert.equal(say(24 * 60), 'yesterday');
  assert.equal(say(4 * 24 * 60), '4 days ago');
  assert.equal(say(14, true), '14 minutes ago');
  assert.equal(say(1, true), '1 minute ago');
  assert.equal(say(-5), 'just now', 'a clock a little ahead is not "-5 min ago"');
  assert.equal(run(`fbAgo('not a date', ${NOW})`), '');
  assert.equal(run(`fbAgo(null, ${NOW})`), '');
});

test('the only address ever linked is a page on www.facebook.com', () => {
  const { run } = shell();
  const safe = (u) => run(`fbSafeUrl(${JSON.stringify(u)})`);
  assert.equal(safe('https://www.facebook.com/groups/123/user/456/'), 'https://www.facebook.com/groups/123/user/456/');
  assert.equal(safe('https://www.facebook.com/groups/123/posts/789/?comment_id=1'), 'https://www.facebook.com/groups/123/posts/789/?comment_id=1');
  for (const bad of [
    'javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>alert(1)</script>',
    'http://www.facebook.com/groups/1/', 'https://facebook.com/groups/1/', 'https://m.facebook.com/groups/1/',
    'https://www.facebook.com.evil.example/groups/1/', 'https://www.facebook.com@evil.example/', 'https://evil.example/https://www.facebook.com/',
    'https://www.facebook.com', '//www.facebook.com/groups/1/', 'https://www.facebook.com/a b', 'https://www.facebook.com/"onmouseover="x',
    'https://www.facebook.com/\'><script>', 'https://www.facebook.com/\\evil', 'https://www.facebook.com/a\nb', 'https://www.facebook.com/' + 'a'.repeat(600),
    '', null, undefined, 42, {},
  ]) assert.equal(safe(bad), '', String(bad).slice(0, 60));
  // where "Open on Facebook" goes: the post, else the person's posts in the group, else the group
  const open = (l) => run(`fbOpenUrl(${JSON.stringify(l)})`);
  assert.equal(open({ post_url: 'https://www.facebook.com/groups/1/posts/2/', author_url: 'https://www.facebook.com/groups/1/user/3/', group_url: 'https://www.facebook.com/groups/1/' }), 'https://www.facebook.com/groups/1/posts/2/');
  assert.equal(open({ post_url: '', author_url: 'https://www.facebook.com/groups/1/user/3/', group_url: 'https://www.facebook.com/groups/1/' }), 'https://www.facebook.com/groups/1/user/3/');
  assert.equal(open({ post_url: 'javascript:alert(1)', author_url: 'https://evil.example/', group_url: 'https://www.facebook.com/groups/1/' }), 'https://www.facebook.com/groups/1/');
  assert.equal(open({ post_url: 'javascript:alert(1)', author_url: '', group_url: '' }), '');
  assert.equal(open(null), '');
});

test('a lead card: who, where, when, the kind in plain words, the reply, and the four buttons', async () => {
  const { run } = loaded();
  await run('fbLoad()');
  const html = run(`fbLeadsHtml(${NOW})`);
  assert.match(html, /<b>Summer Jones<\/b> <span class="fb-sub">in Staffing Agency Owners · 12 min ago<\/span>/);
  assert.match(html, /<span class="pill">Wants to pay someone<\/span>/);
  assert.match(html, /Is there someone I can pay to get healthcare staffing contracts/);
  assert.match(html, /<textarea id="fbReply-7"[^>]*>Hi Summer, saved by the add-on\.<\/textarea>/);
  assert.match(html, /<label for="fbReply-7">/);
  assert.match(html, /onclick="fbCopy\(7\)">Copy reply</);
  assert.match(html, /<a class="btn ghost" href="https:\/\/www\.facebook\.com\/groups\/123\/user\/456\/" target="_blank" rel="noopener noreferrer">Open on Facebook<\/a>/);
  assert.match(html, /onclick="fbMark\(7, 'replied'\)"[^>]*>Replied</);
  assert.match(html, /onclick="fbMark\(7, 'skipped'\)"[^>]*>Skip</);
  assert.equal(run("fbKindWords('struggling')"), 'Can’t find clients');
  assert.equal(run("fbKindWords('howto')"), 'Asking how');
  // newest first is asked of the database, and only what is still new
  const { run: r2, calls } = loaded();
  await r2('fbLoad()');
  const q = calls.find((c) => c.table === 'fb_leads' && c.filters.some((f) => f[2] === 'new'));
  assert.ok(q, 'the new leads are read');
  assert.ok(calls.some((c) => c.table === 'fb_leads' && c.filters.some((f) => f[0] === 'in' && String(f[2]) === 'replied,skipped')));
  assert.match(code, /\.eq\('status', 'new'\)\.order\('found_at', \{ascending: false\}\)/);
  assert.match(code, /\.in\('status', \['replied', 'skipped'\]\)\.order\('found_at', \{ascending: false\}\)\.limit\(100\)/);
});

test('hostile text from Facebook is shown as text, and a hostile address is never linked', async () => {
  const evil = Object.assign({}, LEAD, {
    id: 8,
    author_name: '<img src=x onerror=alert(1)>',
    group_name: '"><script>alert(2)</script>',
    text: '</p><script>alert(3)</script> I need clients for my agency & "quotes" \'too\'',
    reply: '</textarea><script>alert(4)</script>',
    kind: '<b>pay</b>',
    post_url: 'javascript:alert(5)', author_url: 'https://evil.example/"onclick="alert(6)', group_url: 'data:text/html,x',
  });
  const { run } = loaded({ leads: [evil], done: [Object.assign({}, evil, { id: 9, status: 'skipped' })] });
  await run('fbLoad()');
  for (const html of [run(`fbLeadsHtml(${NOW})`), run(`fbDoneHtml(${NOW})`), run('viewFacebook()')]) {
    assert.ok(!/<script|<img/i.test(html), 'no tag of theirs reaches the page');
    /* their words may sit, escaped, inside a label; they may never become an attribute of their own */
    for (const tag of html.matchAll(/<[a-z][^>]*>/gi)) {
      for (const at of tag[0].matchAll(/\s([a-z-]+)="([^"]*)"/gi)) {
        if (/^on/i.test(at[1])) assert.match(at[2], /^(fb[A-Z]\w*\([^()]*\)(;return false)?|fb\.draft\.every = this\.value)$/, 'a handler that is not ours: ' + at[0]);
        if (/^(href|src|action)$/i.test(at[1])) assert.match(at[2], /^https:\/\/www\.facebook\.com\//, 'an address that is not Facebook: ' + at[0]);
      }
      assert.ok(!/\s(onerror|onload|onmouseover|src|style)=/i.test(tag[0].replace(/="[^"]*"/g, '=""').replace(/\s(onclick|oninput|onchange|onkeydown|onsubmit)=""/g, '')), 'an attribute that is not ours: ' + tag[0]);
    }
    assert.ok(!/<\/textarea><script/i.test(html));
    assert.ok(!/href=/.test(html.replace(/href="https:\/\/www\.facebook\.com\/[^"]*"/g, '')), 'no link to anywhere else');
  }
  const html = run(`fbLeadsHtml(${NOW})`);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;\/textarea&gt;&lt;script&gt;/);
  assert.ok(!/Open on Facebook/.test(html), 'with no safe address there is no button');
  assert.match(html, /Asking for help/, 'a kind nobody knows gets plain words, not its own text');
  // an id that is not a number never lands in an onclick
  const odd = loaded({ leads: [Object.assign({}, LEAD, { id: '1);alert(1' })] });
  await odd.run('fbLoad()');
  assert.ok(!/alert/.test(odd.run(`fbLeadsHtml(${NOW})`)));
});

test('a long post is cut with a "more" button, and opens', async () => {
  const long = Object.assign({}, LEAD, { text: 'I own a staffing agency and cannot find clients. ' + 'word '.repeat(200) + 'THE END' });
  const { run } = loaded({ leads: [long] });
  await run('fbLoad()');
  let html = run(`fbLeadsHtml(${NOW})`);
  assert.ok(!/THE END/.test(html));
  assert.match(html, /…\s*<button type="button" class="fb-more" onclick="fbMore\(7\)" aria-expanded="false">more<\/button>/);
  assert.equal(run('fbMore(7)'), true);
  html = run(`fbLeadsHtml(${NOW})`);
  assert.match(html, /THE END/);
  assert.match(html, /aria-expanded="true">less</);
  // a short one has no button
  const short = loaded();
  await short.run('fbLoad()');
  assert.ok(!/fb-more/.test(short.run(`fbLeadsHtml(${NOW})`)));
});

test('the reply: the owner’s own wording wins, then what was saved, then the built-in', async () => {
  let s = loaded();
  await s.run('fbLoad()');
  assert.equal(s.run(`fbReplyFor(${JSON.stringify(LEAD)})`), 'Hi Summer, saved by the add-on.');
  assert.match(s.run(`fbReplyFor(${JSON.stringify(Object.assign({}, LEAD, { reply: '' }))})`), /^Hi Summer, this is what we do: we book sales meetings/);
  s = loaded({ settings: Object.assign({}, SETTINGS, { replies: { pay: 'Hey {{first_name|there}}, {mine|mine}.', howto: '  ' } }) });
  await s.run('fbLoad()');
  assert.equal(s.run(`fbReplyFor(${JSON.stringify(LEAD)})`), 'Hey Summer, mine.');
  assert.equal(s.run(`fbReplyFor(${JSON.stringify(Object.assign({}, LEAD, { kind: 'howto', reply: 'Saved how.' }))})`), 'Saved how.', 'a blank one of his own does not count');
  // what he types in the box is what gets copied, and a re-read does not lose it
  s.run("fbEdit(7, 'My edited words.')");
  await s.run('fbLoad()');
  assert.match(s.run(`fbLeadsHtml(${NOW})`), />My edited words\.<\/textarea>/);
});

test('copy puts the reply on the clipboard, says so, and sends nothing anywhere', async () => {
  const { run, clip, calls, field } = loaded();
  await run('fbLoad()');
  calls.length = 0;
  assert.equal(run('fbCopy(7)'), true);
  assert.deepEqual(clip, ['Hi Summer, saved by the add-on.']);
  assert.match(run(`fbLeadsHtml(${NOW})`), /onclick="fbCopy\(7\)">Copied</);
  assert.match(run('fb.note.leads.text'), /Reply copied for Summer Jones/);
  assert.equal(calls.length, 0, 'copying talks to nobody');
  // the box on the page is what is copied, edits and all
  field('fbReply-7', 'Typed in the box.');
  run('fbCopy(7)');
  assert.equal(clip[1], 'Typed in the box.');
  assert.equal(run('fbCopy(999)'), false, 'a lead that is not there copies nothing');
  // no clipboard and no page: it says so instead of pretending
  const bare = loaded();
  delete bare.ctx.navigator;
  await bare.run('fbLoad()');
  assert.equal(bare.run('fbCopy(7)'), false);
  assert.match(bare.run('fb.note.leads.text'), /copy it by hand/);
  assert.match(code, /document\.execCommand\('copy'\)/, 'the old way is tried when the new one is missing');
});

test('Replied and Skip go through fb_mark, and nothing else is written', async () => {
  const { run, calls } = loaded();
  await run('fbLoad()');
  calls.length = 0;
  assert.equal(plain(await run("fbMark(7, 'replied')")).ok, true);
  const w = calls.find((c) => c.rpc);
  assert.equal(w.rpc, 'fb_mark');
  assert.deepEqual(plain(w.args), { p_id: 7, p_status: 'replied' });
  assert.ok(!calls.some((c) => ['update', 'insert', 'upsert', 'delete'].includes(c.op)), 'the table is never written directly');
  calls.length = 0;
  await run("fbMark(7, 'skipped')");
  assert.deepEqual(plain(calls.find((c) => c.rpc).args), { p_id: 7, p_status: 'skipped' });
  calls.length = 0;
  assert.equal(plain(await run("fbMark(7, 'deleted')")).ok, false);
  assert.equal(calls.length, 0, 'a status that is not one is never sent');
  // a refusal from the database is said in a sentence
  const no = shell((q) => (q.rpc ? { data: null, error: { message: 'Only the owner can do this.' } } : { data: [], error: null }));
  const r = plain(await no.run("fbMark(7, 'replied')"));
  assert.equal(r.ok, false);
  assert.match(r.error, /Only the owner/);
});

test('the tabs: four of them, Leads first, arrow keys move, and a name nobody knows is Leads', async () => {
  const { run } = loaded();
  await run('fbLoad()');
  assert.deepEqual(plain(run('FB_TABS.map(t => t[0])')), ['leads', 'done', 'groups', 'settings']);
  assert.deepEqual(plain(run('FB_TABS.map(t => t[1])')), ['Leads', 'Done', 'Groups', 'Settings']);
  assert.equal(run("fbTabOf('settings')"), 'settings');
  assert.equal(run("fbTabOf('nonsense')"), 'leads');
  assert.equal(run('fbTabOf()'), 'leads');
  const html = run('viewFacebook()');
  assert.equal((html.match(/role="tab"/g) || []).length, 4);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 4);
  assert.equal((html.match(/aria-selected="true"/g) || []).length, 1);
  assert.match(html, /id="fbTab-leads" aria-selected="true" aria-controls="fbPane-leads" tabindex="0"/);
  assert.match(html, /id="fbPane-done" role="tabpanel" aria-labelledby="fbTab-done" hidden/);
  assert.match(html, /Leads <span class="fb-tabcount">1<\/span>/);
  assert.equal(run("fbSetTab('done')"), 'done');
  const key = (k) => run(`fbTabKey({key: ${JSON.stringify(k)}, preventDefault(){}}); fb.tab`);
  assert.equal(key('ArrowRight'), 'groups');
  assert.equal(key('ArrowRight'), 'settings');
  assert.equal(key('ArrowRight'), 'leads', 'it wraps');
  assert.equal(key('ArrowLeft'), 'settings');
  assert.equal(key('Home'), 'leads');
  assert.equal(key('End'), 'settings');
  assert.equal(key('x'), 'settings', 'any other key does nothing');
  assert.match(run('viewFacebook()'), /id="fbPane-leads" role="tabpanel" aria-labelledby="fbTab-leads" hidden/);
});

test('the sidebar badge counts what is waiting: a number, and 0 before anything is known', async () => {
  const { run } = loaded({ leads: [LEAD, Object.assign({}, LEAD, { id: 8 })] });
  assert.strictEqual(run('fbNavCount()'), 0);
  await run('fbLoad()');
  assert.strictEqual(run('fbNavCount()'), 2);
  // on another screen it asks once, with a count and no rows
  const away = loaded({ count: 5 });
  away.run("fbOnRender('home')");
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(away.run('fbNavCount()'), 5);
  assert.equal(away.calls.length, 1);
  assert.equal(away.calls[0].table, 'fb_leads');
  assert.equal(away.calls[0].opts.head, true);
  away.run("fbOnRender('money')");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(away.calls.length, 1, 'it does not ask again on every screen');
  assert.equal(away.timers.length, 0, 'and no timer runs while the screen is closed');
  // somebody who is not the owner is not asked for at all
  const staff = loaded();
  staff.ctx.authUser = { role: 'staff' };
  staff.run("fbOnRender('home')"); staff.run("fbOnRender('facebook')");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(staff.calls.length, 0);
  assert.match(staff.run('viewFacebook()'), /Only the owner/);
});

test('the timer runs only while the screen is showing, and sign-out forgets everything', async () => {
  const { run, timers } = loaded();
  run("fbOnRender('facebook')");
  assert.equal(timers.filter((t) => t.live).length, 1);
  assert.equal(timers[0].ms, 60000);
  run("fbOnRender('facebook')");
  assert.equal(timers.filter((t) => t.live).length, 1, 'drawing twice does not start two');
  run("fbOnRender('home')");
  assert.equal(timers.filter((t) => t.live).length, 0);
  run("fbOnRender('facebook')");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(run('fb.loaded'), true);
  run("fbEdit(7, 'x')");
  run('fbForget()');
  assert.equal(timers.filter((t) => t.live).length, 0);
  assert.equal(run('fb.loaded'), false);
  assert.equal(run('fb.leads'), null);
  assert.deepEqual(plain(run('fb.edits')), {});
  assert.strictEqual(run('fbNavCount()'), 0);
});

test('the last scan, in a sentence, and a calm warning when the add-on has gone quiet', async () => {
  let s = loaded();
  await s.run('fbLoad()');
  assert.deepEqual(plain(s.run(`fbScanLine(${NOW})`)), { text: 'Last scan 14 minutes ago: looked at 31 posts, 1 new.', warn: '' });
  s = loaded({ scans: [{ id: 3, at: ago(190), seen: 1, matched: 0, added: 0, note: '' }] });
  await s.run('fbLoad()');
  const quiet = plain(s.run(`fbScanLine(${NOW})`));
  assert.equal(quiet.text, 'Last scan 3 hours ago: looked at 1 post, 0 new.');
  assert.match(quiet.warn, /does not seem to be running/);
  assert.match(quiet.warn, /asleep/); assert.match(quiet.warn, /Chrome may be closed/); assert.match(quiet.warn, /signed out/);
  assert.match(s.run(`fbSettingsHtml(${NOW})`), /class="fb-warn" role="status"/, 'said calmly: a status, not an alarm');
  // switched off, a quiet add-on is what was asked for
  s = loaded({ settings: Object.assign({}, SETTINGS, { enabled: false }), scans: [{ id: 3, at: ago(600), seen: 1, matched: 0, added: 0 }] });
  await s.run('fbLoad()');
  assert.equal(plain(s.run(`fbScanLine(${NOW})`)).warn, '');
  assert.match(s.run(`fbStatusHtml(${NOW})`), /Off\. No new posts are saved/);
  // never scanned: point at the steps instead of warning
  s = loaded({ settings: Object.assign({}, SETTINGS, { last_scan_at: null }), scans: [] });
  await s.run('fbLoad()');
  assert.deepEqual(plain(s.run(`fbScanLine(${NOW})`)), { text: 'The add-on has not scanned yet. Set it up with the steps below.', warn: '' });
});

test('settings: the switch, how often, three reply boxes with the built-in shown, a preview, and the steps', async () => {
  const { run, calls, field } = loaded();
  await run('fbLoad()');
  const html = run(`fbSettingsHtml(${NOW})`);
  assert.match(html, /onclick="fbSetEnabled\(false\)">Turn off</);
  for (const n of [20, 30, 45, 60]) assert.match(html, new RegExp(`<option value="${n}"${n === 30 ? ' selected' : ''}>${n} minutes</option>`));
  assert.equal((html.match(/<option /g) || []).length, 4);
  for (const k of ['pay', 'struggling', 'howto']) {
    assert.match(html, new RegExp(`<label for="fbText-${k}">`));
    assert.match(html, new RegExp(`<textarea id="fbText-${k}"[^>]*placeholder="Hi \\{\\{first_name\\|there\\}\\}, `), 'the built-in wording is the placeholder');
    assert.match(html, new RegExp(`<span id="fbPrev-${k}">Hi Summer, `), 'and the preview shows how it reads');
  }
  assert.match(html, /chrome:\/\/extensions<\/span> and turn on Developer mode\./);
  assert.match(html, /Click “Load unpacked” and choose the <span class="fig">aviance-spotter<\/span> folder\./);
  assert.match(html, /sign in with your hub email and password\./);
  assert.match(html, /Leave Chrome open; it checks your groups every 30 minutes\./);
  assert.equal((html.match(/<li>/g) || []).length, 4);
  assert.ok(!/<input[^>]*type="password"/.test(html), 'no password is ever typed into this screen');

  // the live preview
  field('fbText-pay', 'Hey {{first_name|there}}, {same|same} here.');
  const out = field('fbPrev-pay', '');
  assert.equal(run("fbPreview('pay')"), 'Hey Summer, same here.');
  assert.equal(out.textContent, 'Hey Summer, same here.');
  field('fbText-pay', '');
  assert.match(run("fbPreview('pay')"), /^Hi Summer, (this is what we do|we do exactly this)/, 'an empty box previews the built-in');

  // saving: a blank box is left out, so the built-in stays in force
  const save = async (every, texts) => {
    calls.length = 0; field('fbEvery', String(every));
    for (const k of ['pay', 'struggling', 'howto']) field('fbText-' + k, texts[k] || '');
    const r = plain(await run('fbSaveSettings()'));
    return { r, w: calls.find((c) => c.op === 'update') };
  };
  let o = await save(45, { pay: 'Hi {{first_name|there}}, mine.' });
  assert.equal(o.r.ok, true);
  assert.equal(o.w.table, 'fb_settings');
  assert.deepEqual(plain(o.w.filters), [['eq', 'id', 1]]);
  assert.equal(o.w.patch.interval_minutes, 45);
  assert.deepEqual(plain(o.w.patch.replies), { pay: 'Hi {{first_name|there}}, mine.' });
  o = await save(25, {});
  assert.equal(o.r.ok, false); assert.equal(o.w, undefined, 'only 20, 30, 45 or 60');
  o = await save(30, { howto: 'See https://example.com' });
  assert.equal(o.r.ok, false); assert.match(o.r.error, /links out/); assert.equal(o.w, undefined);
  o = await save(30, { struggling: 'x'.repeat(601) });
  assert.equal(o.r.ok, false); assert.match(o.r.error, /600/); assert.equal(o.w, undefined);

  // the switch writes one column
  calls.length = 0;
  await run('fbSetEnabled(false)');
  const sw = calls.find((c) => c.op === 'update');
  assert.equal(sw.table, 'fb_settings'); assert.equal(sw.patch.enabled, false);
  assert.ok(!('replies' in sw.patch));
});

test('the screen: every field labelled, every button typed, and the empty and not-set-up states say what to do', async () => {
  const { run } = loaded();
  await run('fbLoad()');
  const html = run('viewFacebook()');
  assert.match(html, /On: the Chrome add-on checks your Facebook groups every 30 minutes\. You answer by hand\./);
  for (const m of html.matchAll(/<(input|textarea|select)[^>]*\sid="([^"]+)"/g)) {
    assert.ok(html.includes(`<label for="${m[2]}">`), m[2] + ' has a label');
  }
  for (const m of html.matchAll(/<button(?![^>]*type=)/g)) assert.fail('a button with no type: ' + html.slice(m.index, m.index + 80));
  for (const m of html.matchAll(/<a [^>]*>/g)) assert.match(m[0], /target="_blank" rel="noopener noreferrer"/);

  const empty = loaded({ leads: [], count: 0 });
  await empty.run('fbLoad()');
  const none = empty.run(`fbLeadsHtml(${NOW})`);
  assert.match(none, /When somebody in one of your Facebook groups asks for help getting clients, their post appears here with a reply ready to copy\./);
  assert.match(none, /The Chrome add-on must be installed and signed in/);
  assert.match(empty.run(`fbDoneHtml(${NOW})`), /Nothing yet/);

  const done = loaded({ leads: [], done: [Object.assign({}, LEAD, { status: 'replied' }), Object.assign({}, LEAD, { id: 8, status: 'skipped' })] });
  await done.run('fbLoad()');
  const d = done.run(`fbDoneHtml(${NOW})`);
  assert.match(d, /<span class="pill green">Replied<\/span>/); assert.match(d, /<span class="pill">Skipped<\/span>/);
  assert.match(d, /onclick="fbMark\(8, 'new'\)"[^>]*>Put back</);

  const broken = shell(() => ({ data: null, error: { message: 'relation "public.fb_leads" does not exist' } }));
  await broken.run('fbLoad()');
  const b = broken.run('viewFacebook()');
  assert.match(b, /The Facebook lead spotter is not set up yet\. Run 20261225_facebook_leads\.sql in Supabase/);
  assert.equal((b.match(/not set up yet/g) || []).length, 1, 'said once, calmly');
  const cache = shell(() => ({ data: null, error: { message: "Could not find the table 'public.fb_settings' in the schema cache" } }));
  await cache.run('fbLoad()');
  assert.match(cache.run('viewFacebook()'), /not set up yet/);
  // a database that throws is a sentence too, never a crash
  const thrown = shell(() => { throw new Error('network down'); });
  assert.equal(plain(await thrown.run('fbLoad()')).ok, false);
});

test('nothing on this screen posts, comments, messages or signs in to Facebook', () => {
  const live = code.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|graph\.facebook|\.submit\(|window\.open/i.test(live), 'no network call of its own');
  const hosts = [...live.matchAll(/https?:\\?\/\\?\/([a-z0-9.\\-]+)/gi)].map((m) => m[1].replace(/\\/g, ''));
  assert.deepEqual([...new Set(hosts)].sort(), ['www.facebook.com'], 'the only place it knows is www.facebook.com');
  assert.ok(/target="_blank" rel="noopener noreferrer"/.test(live));
  // the only things it asks the database for
  assert.deepEqual([...new Set([...live.matchAll(/sb\.from\('(\w+)'\)/g)].map((m) => m[1]))].sort(), ['fb_groups', 'fb_leads', 'fb_scans', 'fb_settings']);
  assert.deepEqual([...new Set([...live.matchAll(/sb\.rpc\('(\w+)'/g)].map((m) => m[1]))], ['fb_mark']);
  assert.ok(!/\.insert\(|\.upsert\(|\.delete\(/.test(live), 'it adds and removes nothing');
  for (const m of live.matchAll(/sb\.from\('(\w+)'\)[^;\n]*\.update\(/g)) assert.equal(m[1], 'fb_settings', 'the only table it updates is its settings');
  // every global is its own
  for (const m of code.matchAll(/^(?:async )?function (\w+)/gm)) assert.match(m[1], /^(fb[A-Z]\w*|viewFacebook)$/, m[1]);
  for (const m of code.matchAll(/^const (\w+)/gm)) assert.match(m[1], /^(fb|fb[A-Z]\w*|FB_[A-Z_]+)$/, m[1]);
  for (const name of ['viewFacebook', 'fbOnRender', 'fbForget', 'fbNavCount']) assert.match(code, new RegExp('^function ' + name + '\\(', 'm'));
});

test('the stylesheet: its own prefix, the hub’s tokens, thumb-sized controls, and a phone layout', () => {
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of bare.matchAll(/(^|[\s,>+~{}])\.([a-zA-Z][\w-]*)/g)) {
    assert.ok(/^(fb|fb-[\w-]+|btn|pill|field|section-head|fig|dark|count)$/.test(m[2]), 'a class that is not fb-: .' + m[2]);
  }
  assert.match(bare, /\.fb-act \.btn\{min-height:44px/);
  assert.match(bare, /\.fb-tabbtn\{[^}]*min-height:44px/);
  assert.match(bare, /\.fb-reply\{[^}]*width:100%[^}]*box-sizing:border-box/);
  assert.match(bare, /@media\(max-width:760px\)/);
  assert.match(bare, /body\.dark /);
  assert.match(bare, /overflow-wrap:anywhere/);
  assert.ok(/var\(--muted\)/.test(bare) && /var\(--border\)/.test(bare) && /var\(--brand\)/.test(bare) && /var\(--fs-min\)/.test(bare));
  // colours come from the theme; a literal one is only ever a fallback inside var()
  const noVars = bare.replace(/var\([^()]*(\([^()]*\))?[^()]*\)/g, '');
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(noVars), 'no colour outside a token');
  assert.ok(!/min-width:\s*[4-9]\d\dpx|width:\s*[4-9]\d\dpx/.test(bare.replace(/@media\([^)]*\)/g, '')), 'nothing is wider than a phone');
  assert.ok(!/@import|url\(/.test(bare), 'it loads nothing from anywhere');
});

test('the database: owner-only tables, and one guarded way in', () => {
  for (const t of ['fb_settings', 'fb_leads', 'fb_scans']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${t} \\(`));
    assert.match(sql, new RegExp(`alter table public\\.${t} enable row level security`));
  }
  const policies = [...sql.matchAll(/create policy "[^"]+" on public\.(fb_\w+) for (\w+) ([^;]+);/g)].map((m) => ({ table: m[1], op: m[2], rule: m[3] }));
  assert.equal(policies.length, 5);
  for (const p of policies) assert.ok(/public\.is_admin\(\)/.test(p.rule), 'every policy asks is_admin(): ' + JSON.stringify(p));
  assert.ok(!policies.some((p) => p.op === 'insert' || p.op === 'delete' || p.op === 'all'), 'nobody inserts or deletes through the tables');
  assert.deepEqual(policies.map((p) => p.table + ':' + p.op).sort(),
    ['fb_leads:select', 'fb_leads:update', 'fb_scans:select', 'fb_settings:select', 'fb_settings:update']);
  assert.match(sql, /revoke all on public\.fb_settings, public\.fb_leads, public\.fb_scans from anon/);

  // the shapes the add-on and the screen rely on
  assert.match(sql, /id integer primary key default 1 check \(id = 1\)/);
  assert.match(sql, /interval_minutes integer not null default 30 check \(interval_minutes between 20 and 240\)/);
  assert.match(sql, /extra_groups integer not null default 2 check \(extra_groups between 0 and 5\)/);
  assert.match(sql, /post_key text not null unique check \(char_length\(post_key\) between 4 and 80\)/);
  assert.match(sql, /kind text not null check \(kind in \('pay','struggling','howto'\)\)/);
  assert.match(sql, /status text not null default 'new' check \(status in \('new','replied','skipped'\)\)/);
  assert.match(sql, /check \(char_length\(text\) <= 2000\)/);
  assert.match(sql, /check \(char_length\(reply\) <= 800\)/);
  assert.match(sql, /create index if not exists fb_leads_status_idx on public\.fb_leads\(status, found_at desc\)/);
  assert.match(sql, /insert into public\.fb_settings \(id\) values \(1\) on conflict \(id\) do nothing/);
  // every text column of fb_leads has a length check
  const leads = /create table if not exists public\.fb_leads \(([\s\S]*?)\n\);/.exec(sql)[1];
  for (const line of leads.split('\n').filter((l) => /^\s+\w+ text\b/.test(l))) assert.match(line, /char_length\(|check \(\w+ in \(/, line.trim());

  // fb_report: runs as the database, with its search path pinned, and asks who is calling first
  const report = /create or replace function public\.fb_report\(p_posts jsonb, p_scan jsonb default '\{\}'::jsonb\)\s+returns jsonb language plpgsql security definer set search_path to 'public' as \$fn\$([\s\S]*?)\$fn\$;/.exec(sql);
  assert.ok(report, 'fb_report is security definer with search_path set');
  const body = report[1];
  const gate = body.indexOf("if session_user = 'authenticator' and not public.is_admin() then");
  assert.ok(gate > 0 && gate < body.indexOf('insert into'), 'the owner check comes before anything is written');
  assert.match(body, /raise exception 'Only the owner can do this\.'/);
  assert.match(body, /limit 50 loop/, 'fifty posts at most');
  assert.match(body, /on conflict \(post_key\) do nothing/, 'a post already there is not written again');
  assert.match(body, /v_kind not in \('pay','struggling','howto'\)/);
  assert.match(body, /exception when others then\s+null;/, 'a malformed post is skipped, not raised');
  assert.match(body, /jsonb_build_object\('added', v_added, 'known', v_known\)/);
  // the alert: once per post, and it opens the Facebook screen
  assert.match(body, /perform public\.notify_owner\('fb_lead',[\s\S]*?'#facebook', 'fb_lead:' \|\| v_key, false\);/);
  assert.equal((sql.match(/notify_owner\(/g) || []).length, 1);
  assert.match(body, /\|\| ' in ' \|\|/); assert.match(body, /E'\\n' \|\| left\(v_text, 200\)/);
  // addresses are built here, from ids that are letters, digits and dots, and only when both are
  assert.equal((body.match(/!~ '\^\[A-Za-z0-9\.\]\{1,64\}\$'/g) || []).length, 2);
  assert.match(body, /case when v_gid <> '' and v_aid <> '' then 'https:\/\/www\.facebook\.com\/groups\/' \|\| v_gid \|\| '\/' else '' end/);
  assert.match(body, /case when v_gid <> '' and v_aid <> '' then 'https:\/\/www\.facebook\.com\/groups\/' \|\| v_gid \|\| '\/user\/' \|\| v_aid \|\| '\/' else '' end/);
  assert.match(body, /v_post !~ '\^https:\/\/www\\\.facebook\\\.com\//);
  // the diary: one row a scan, the newest 500 kept, and the last-scan stamp
  assert.match(body, /insert into public\.fb_scans \(seen, matched, added, note\)/);
  assert.match(body, /delete from public\.fb_scans where id not in \(select id from public\.fb_scans order by id desc limit 500\)/);
  assert.match(body, /update public\.fb_settings set last_scan_at = now\(\), last_scan_note = v_note where id = 1/);

  // fb_mark: the same gate, and replied_at only for a reply
  const mark = /create or replace function public\.fb_mark\(p_id bigint, p_status text\)\s+returns boolean language plpgsql security definer set search_path to 'public' as \$fn\$([\s\S]*?)\$fn\$;/.exec(sql);
  assert.ok(mark, 'fb_mark is security definer with search_path set');
  assert.match(mark[1], /if session_user = 'authenticator' and not public\.is_admin\(\) then/);
  assert.match(mark[1], /replied_at = case when p_status = 'replied' then now\(\) else null end/);
  for (const m of sql.matchAll(/create or replace function [^\n]+\n\s*returns [^\n]*/g)) assert.match(m[0], /set search_path to 'public'/, m[0].slice(0, 70));
  assert.match(sql, /revoke execute on function public\.fb_report\(jsonb, jsonb\) from public, anon/);
  assert.match(sql, /revoke execute on function public\.fb_mark\(bigint, text\) from public, anon/);

  // the alert kind, in the columns that table has today
  assert.match(sql, /insert into public\.owner_alert_kinds \(kind, label, mode, skip_own, source\)\s+values \('fb_lead', 'Facebook: someone is asking for clients', 'instant', false, 'fb_report'\)\s+on conflict \(kind\) do nothing/);
  assert.ok(!/\b(wake|hour_cap|fresh_minutes)\b/.test(sql), 'not the columns 20261216 dropped');

  // safe to run twice, and it reaches nowhere
  assert.ok(!/create table (?!if not exists)/.test(sql)); assert.ok(!/create function/.test(sql)); assert.ok(!/create index (?!if not exists)/.test(sql));
  assert.ok(!/net\.http_|http_post|http_get|cron\.schedule/.test(sql), 'the database never calls Facebook, and nothing runs by timer');
  assert.ok(!/drop table|drop function|truncate table/i.test(sql));
  assert.match(sql, /-- How to check it worked/);
});

test('no key and no password in any of these files', () => {
  const files = ['facebook-spotter.js', 'facebook.js', 'facebook.css', 'supabase/migrations/20261225_facebook_leads.sql',
    'tests/facebook-spotter.test.mjs', 'extension/aviance-spotter/spotter-brain.js'];
  for (const f of files) {
    if (!existsSync(join(root, f))) continue;
    const src = read(f);
    assert.ok(!/eyJ[A-Za-z0-9_-]{20,}/.test(src), f + ': something shaped like a signed token');
    assert.ok(!/sb_(secret|publishable)_[A-Za-z0-9_-]{8,}/.test(src), f + ': a Supabase key');
    assert.ok(!/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/.test(src), f + ': a payment key');
    assert.ok(!/(password|passwd|secret|token|api[_-]?key|apikey|authorization)\s*[:=]\s*['"][^'"\s]{6,}['"]/i.test(src), f + ': a credential written down');
    assert.ok(!/Bearer\s+[A-Za-z0-9._-]{16,}/.test(src), f + ': a bearer token');
    assert.ok(!/[a-z0-9]{20}\.supabase\.co/.test(src), f + ': a project address it has no need for');
  }
  // this test file too, without tripping over its own patterns
  const self = read('tests/facebook.test.mjs');
  assert.ok(!/eyJ[A-Za-z0-9_-]{20,}/.test(self.replace(/eyJ\[/g, '')));
});

/* ───────────── the Groups tab: which groups were read ───────────── */

test('the Groups tab says how many groups were read today, and names the ones still waiting', async () => {
  const groups = [
    { group_id: '111', name: 'Start A Staffing Biz', last_read_at: ago(30), last_direct_at: ago(30), last_posts: 15, posts_total: 240, reads: 16 },
    { group_id: '222', name: '<b>Us staffing</b>', last_read_at: ago(60 * 30), last_direct_at: null, last_posts: 1, posts_total: 9, reads: 3 },
    { group_id: '333', name: '', last_read_at: null, last_direct_at: null, last_posts: 0, posts_total: 0, reads: 0 },
    { group_id: 'bad id"onclick=', name: 'Odd one', last_read_at: null, last_direct_at: null, last_posts: 0, posts_total: 0, reads: 0 },
  ];
  const { run } = loaded({ groups, scans: [{ id: 9, at: ago(14), seen: 131, matched: 1, added: 1, note: '' }, { id: 8, at: ago(44), seen: 118, matched: 0, added: 0, note: '' }] });
  await run('fbLoad()');
  assert.deepEqual(plain(run('fbCoverage()')), { total: 4, read: 1, never: 2, posts: 249, scans: 2 });
  const html = run('fbGroupsHtml()');
  assert.match(html, /Groups read, last 24 hours<\/dt><dd>1 <span class="fb-of">of 4<\/span>/);
  assert.match(html, /Posts looked at, last 24 hours<\/dt><dd>249 /);
  assert.match(html, /2 groups are still waiting for a first turn/);
  assert.match(html, /Start A Staffing Biz<\/b> <span class="fb-sub">Read 30 min ago · 15 posts that time · 240 in all/);
  assert.match(html, /<span class="pill green">Read today<\/span>/);
  assert.match(html, /<span class="pill amber">Over a day ago<\/span>/);
  assert.match(html, /Not read yet/);
  assert.match(html, /A group \(333\)/, 'a group with no name yet is still listed');
  // hostile text is shown as text, and an id that is not one is never made into a link
  assert.ok(html.includes('&lt;b&gt;Us staffing&lt;/b&gt;') && !html.includes('<b>Us staffing</b>'));
  assert.equal((html.match(/href="https:\/\/www\.facebook\.com\/groups\//g) || []).length, 3);
  assert.ok(!html.includes('onclick='), 'the bad id is not in any attribute');
  assert.equal(run("fbGroupUrl('111')"), 'https://www.facebook.com/groups/111/');
  assert.equal(run("fbGroupUrl('../x')"), '');
});

test('an older database with no groups table costs the rest of the screen nothing', async () => {
  const { run } = loaded();                       // the fake answers "relation does not exist" for fb_groups
  await run('fbLoad()');
  assert.equal(run('fb.err'), '');
  assert.equal(run('fb.groups'), null);
  assert.match(run('fbGroupsHtml()'), /not in the database yet/);
  assert.match(run('fbLeadsHtml()'), /Summer|Waiting for an answer/, 'the leads still show');
  const none = loaded({ groups: [] });
  await none.run('fbLoad()');
  assert.match(none.run('fbGroupsHtml()'), /No group has been read yet/);
});
