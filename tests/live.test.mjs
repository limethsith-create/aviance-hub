// Who is on aviance.online, as the Live screen reads it.
//
// The beacon and the alerting live in a Deno edge function, which node cannot
// run, so those properties are pinned by reading the function's source the way
// tests/server-fixes.test.mjs pins SQL. Everything node CAN run — the words,
// the badge, the rows, the timer — is exercised properly.
//
// The rules worth not breaking:
//   * nothing on this screen names anybody
//   * the badge is red only when somebody is actually booking
//   * the timer stops when the screen is left
//   * a missing table reads as a sentence, not a stack trace
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

let rows = [];
let failWith = null;
let alerts = [];
let alertsFail = null;
const asked = [];

function shell() {
  const timers = [];
  const ctx = {
    console,
    document: {
      visibilityState: 'visible',
      getElementById: () => null,
    },
    setInterval: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].live = false },
    sb: {
      from(table) {
        const q = { table, gte: null };
        const answer = () => table === 'owner_alerts'
          ? (alertsFail ? { data: null, error: alertsFail } : { data: alerts, error: null })
          : (failWith ? { data: null, error: failWith } : { data: rows, error: null });
        const api = {
          select: () => api,
          limit: () => api,
          order: () => api,
          gte: (c, v) => { q.gte = [c, v]; return api },
          then: (res, rej) => { asked.push(q); return Promise.resolve(answer()).then(res, rej) },
        };
        return api;
      },
    },
    URL,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('live.js'), ctx);
  return { ctx, timers, run: (src) => vm.runInContext(src, ctx) };
}

const visitor = (over = {}) => ({
  id: 'v1', session_key: 'abc12345', path: '/', first_path: '/', referrer: '',
  country: 'US', city: 'Denver', device: 'desktop', stage: 'browsing',
  page_views: 1, seconds_here: 42, seconds_quiet: 3, ...over,
});

test('live.js uses core.js by identity, like every other screen', () => {
  const { run } = shell();
  for (const [ours, theirs] of [['lvOk', 'coreOk'], ['lvErr', 'coreErr'],
    ['lvEsc', 'coreEsc']]) {
    assert.equal(run(ours + ' === ' + theirs), true, ours + ' is ' + theirs);
  }
});

test('nobody on the site reads as nobody, not as a failure', async () => {
  rows = []; failWith = null;
  const { run } = shell();
  await run('lvLoad()');
  assert.equal(run('lvNavCount()'), '', 'no badge for an empty site');
  const html = run('lvBody()');
  assert.match(html, /Nobody is on the site right now/);
  assert.doesNotMatch(html, /error|failed/i);
});

test('the badge counts heads and turns red only for somebody booking', async () => {
  failWith = null;
  rows = [visitor(), visitor({ id: 'v2', session_key: 'def45678' })];
  const a = shell();
  await a.run('lvLoad()');
  assert.equal(a.run('lvNavCount()'), '2');
  assert.equal(a.run('lvNavTone()'), 'amber', 'two people reading is not an emergency');

  rows = [visitor(), visitor({ id: 'v2', session_key: 'def45678', stage: 'booking' })];
  const b = shell();
  await b.run('lvLoad()');
  assert.equal(b.run('lvNavTone()'), 'red', 'somebody booking is worth looking up for');
});

test('a row says where, what and how long — and never who', async () => {
  failWith = null;
  rows = [visitor({ referrer: 'https://chatgpt.com/', path: '/book', stage: 'booking' })];
  const { run } = shell();
  await run('lvLoad()');
  const html = run('lvBody()');
  assert.match(html, /Denver, US/);
  assert.match(html, /the booking page/);
  assert.match(html, /from ChatGPT/);
  assert.match(html, /Booking a call/);
  // the session key is the only identifier there is, and it is not for showing
  assert.doesNotMatch(html, /abc12345/, 'the session key never reaches the screen');
});

test('where they came from, in words', () => {
  const { run } = shell();
  assert.equal(run('lvSource('+JSON.stringify('')+')'), 'came straight here');
  assert.equal(run('lvSource('+JSON.stringify('https://www.google.com/search?q=x')+')'), 'from Google');
  assert.equal(run('lvSource('+JSON.stringify('https://www.perplexity.ai/')+')'), 'from Perplexity');
  assert.equal(run('lvSource('+JSON.stringify('https://claude.ai/')+')'), 'from Claude');
  assert.equal(run('lvSource('+JSON.stringify('https://www.aviance.online/compare')+')'), '', 'our own pages are not a source');
  assert.equal(run('lvSource('+JSON.stringify('not a url')+')'), 'came straight here');
});

test('the pages read as pages, not as paths', () => {
  const { run } = shell();
  assert.equal(run('lvPage('+JSON.stringify('/')+')'), 'the home page');
  assert.equal(run('lvPage('+JSON.stringify('/book')+')'), 'the booking page');
  assert.equal(run('lvPage('+JSON.stringify('/compare')+')'), 'the comparisons');
  assert.equal(run('lvPage('+JSON.stringify('/compare/in-house-sdr')+')'), 'in house sdr');
});

test('how long they have been here, in the shortest true form', () => {
  const { run } = shell();
  assert.equal(run('lvFor('+JSON.stringify(9)+')'), '9s');
  assert.equal(run('lvFor('+JSON.stringify(130)+')'), '2m');
  assert.equal(run('lvFor('+JSON.stringify(7200)+')'), '2h');
  assert.equal(run('lvFor('+JSON.stringify(null)+')'), '0s');
  assert.equal(run('lvFor('+JSON.stringify(-5)+')'), '0s', 'a clock skew is not negative time');
});

test('a missing table says what to run, not what threw', async () => {
  rows = [];
  failWith = { message: 'relation "public.v_site_live" does not exist' };
  const { run } = shell();
  await run('lvLoad()');
  const html = run('lvBody()');
  assert.match(html, /20261128_site_presence\.sql/);
  assert.doesNotMatch(html, /relation|public\./, 'no database words on a screen');
  assert.equal(run('lvNavCount()'), '', 'a failure does not badge the sidebar with a number');
});

test('the timer runs only while the screen is open', () => {
  rows = []; failWith = null;
  const { timers, run } = shell();
  run("lvOnRender('live')");
  assert.equal(timers.filter((t) => t.live).length, 1, 'one timer while Live is open');
  run("lvOnRender('home')");
  assert.equal(timers.filter((t) => t.live).length, 0, 'and none once it is left');
  // opening it twice does not leave two behind
  run("lvOnRender('live')"); run("lvOnRender('live')");
  assert.equal(timers.filter((t) => t.live).length, 1);
});

test('the beacon keeps nothing that identifies anybody', () => {
  const fn = read('supabase/functions/site-beacon/index.ts');
  for (const bad of ['x-forwarded-for', 'cf-connecting-ip', 'x-real-ip']) {
    assert.ok(!fn.includes(bad), 'no IP address is read: ' + bad);
  }
  assert.ok(/user-agent/.test(fn) && /phone' : 'desktop'/.test(fn),
    'the user agent is reduced to one word and not stored');
  // the owner's own browsing never raises an alert
  assert.match(fn, /if \(!row \|\| row\.is_owner\) return/);
  // and nobody is told twice about the same session
  assert.match(fn, /if \(!row\.alerted_at\)/);
  assert.match(fn, /stage === 'booking' && !row\.booking_alerted_at/);
});

test('the beacon only raises an alert in the hub; it sends nothing anywhere', () => {
  const beacon = read('supabase/functions/site-beacon/index.ts');
  assert.match(beacon, /sb\.rpc\('notify_owner'/, 'the beacon writes the alert row');
  assert.equal(/api\.callmebot\.com|graph\.facebook\.com|api\.telegram\.org|owner-alerts/.test(beacon), false,
    'no provider, and no poke of a sender');
  assert.equal(existsSync(join(root, 'supabase/functions/owner-alerts')), false, 'the phone sender is gone');
});

test('the migration keeps the owner out and sweeps old rows', () => {
  const sql = read('supabase/migrations/20261128_site_presence.sql');
  assert.match(sql, /where is_owner = false/, 'the owner is not a visitor');
  assert.match(sql, /last_seen_at > now\(\) - interval '2 minutes'/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /using \(public\.is_admin\(\)\)/, 'only the owner reads it');
  assert.match(sql, /interval '14 days'/, 'rows do not pile up for ever');
});


// ─────────────── alerts today ───────────────

/* 2026-11-30 at a Sri Lanka wall-clock time, as a UTC instant */
const lk = (hh, mm = 0, day = 30) => Date.UTC(2026, 10, day, hh, mm) - 330 * 60000;
const alert = (over = {}) => ({
  id: 10, kind: 'booking_done', text: 'Discovery call booked: Ann Lee at Zed Co. Mon 30 Nov 12:47.',
  link: '#inquiry/abc', hits: 1, created_at: new Date(lk(9, 0)).toISOString(),
  ...over,
});

test("today means the owner's day in Sri Lanka", async () => {
  alerts = [alert()]; alertsFail = null; asked.length = 0;
  const { run } = shell();
  assert.equal(run('lvDayStart(' + lk(0, 30) + ')'), '2026-11-29T18:30:00.000Z', '00:30 in Colombo is still the 30th there');
  assert.equal(run('lvDayStart(' + lk(23, 50) + ')'), '2026-11-29T18:30:00.000Z');
  await run('lvAlertsLoad(' + lk(10, 0) + ')');
  const q = asked.find((x) => x.table === 'owner_alerts');
  assert.ok(q, 'the list reads owner_alerts');
  assert.deepEqual(Array.from(q.gte), ['created_at', '2026-11-29T18:30:00.000Z'], 'raised today');
});

test('each alert shows its words, its time and a way to open it', async () => {
  alerts = [
    alert(),
    alert({ id: 11, kind: 'site_visit', text: 'Someone is on aviance.online — Denver, US\nPage: /book' }),
    alert({ id: 12, kind: 'client_message', text: 'Mia Chen (Acme) wrote in their channel.', hits: 3 }),
  ];
  alertsFail = null;
  const { run } = shell();
  await run('lvAlertsLoad(' + lk(10, 0) + ')');
  const html = run('lvAlertsBody()');
  assert.match(html, /Alerts today/);
  assert.match(html, /Discovery call booked: Ann Lee at Zed Co\./, 'the words, as raised');
  assert.match(html, />09:00</, 'raised at 09:00 on his clock');
  assert.match(html, /Page: \/book/, 'a second line is kept, not lost');
  assert.match(html, /wrote in their channel\. \(x3\)/, 'repeats are counted');
  assert.match(html, /href="#inquiry\/abc"/, 'a hub link opens the thing');
  assert.doesNotMatch(html, /phone|digest|quiet hours|Waiting to send/i, 'nothing about a phone');
});

test('alert words are escaped, and only a hub link is ever a link', async () => {
  alerts = [alert({ text: 'Mia <img src=x onerror=alert(1)> wrote', link: 'javascript:alert(1)' })]; alertsFail = null;
  const { run } = shell();
  await run('lvAlertsLoad(' + lk(9, 0) + ')');
  const html = run('lvAlertsBody()');
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /javascript:/);
});

test('an empty day and a missing table read as sentences', async () => {
  alerts = []; alertsFail = null;
  const a = shell();
  await a.run('lvAlertsLoad()');
  assert.match(a.run('lvAlertsBody()'), /Nothing yet today\./);
  alertsFail = { message: 'relation "public.owner_alerts" does not exist' };
  const b = shell();
  await b.run('lvAlertsLoad()');
  const html = b.run('lvAlertsBody()');
  assert.match(html, /20261210_care\.sql/);
  assert.doesNotMatch(html, /relation|public\./);
  alertsFail = null;
});

test('the Live screen draws the alert list under the visitors', () => {
  rows = []; failWith = null; alerts = [];
  const { run } = shell();
  const html = run('viewLive()');
  assert.match(html, /id="lvHost"/);
  assert.match(html, /id="lvAlertHost"/);
  assert.match(read('live.css'), /\.lv-arow\{/);
});
