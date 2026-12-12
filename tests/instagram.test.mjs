// The Instagram list, as the owner's screen works it.
//
// The rules worth not breaking:
//   * nothing here sends a message: the hub writes the list, a person sends
//   * nobody is offered outside daytime on their own clock
//   * the same person always gets the same wording, and no two templates leak braces
//   * a first message carries no link, and the daily number stops at 40
//   * the queue is topped up by the database, never past one day's worth
//   * only the owner can read or change any of it
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const sql = read('supabase/migrations/20261223_instagram_queue.sql');
const code = read('instagram.js');

/* The message the database starts with, read out of the migration. */
const TEMPLATE = /E'(Hey [\s\S]*?)'\)\s*\non conflict/.exec(sql)[1].replace(/''/g, "'").replace(/\\n/g, '\n');

function shell(answer) {
  const timers = [];
  const calls = [];
  const els = {};
  const builder = (table, rpc) => {
    const q = { table, rpc: rpc || '', op: 'select', filters: [], patch: null, rows: null, opts: null, cols: '', sort: [] };
    const api = {
      select: (c, o) => { if (q.op === 'select') { q.opts = o || null; q.cols = String(c || ''); } return api; },
      eq: (c, v) => { q.filters.push(['eq', c, v]); return api; },
      in: (c, v) => { q.filters.push(['in', c, v]); return api; },
      gte: (c, v) => { q.filters.push(['gte', c, v]); return api; },
      order: (c, o) => { q.sort.push([c, !(o && o.ascending === false)]); return api; }, limit: () => api, maybeSingle: () => api,
      update: (p) => { q.op = 'update'; q.patch = p; return api; },
      insert: (r) => { q.op = 'insert'; q.rows = r; return api; },
      upsert: (r, o) => { q.op = 'upsert'; q.rows = r; q.opts = o; return api; },
      delete: () => { q.op = 'delete'; return api; },
      then: (res, rej) => { calls.push(q); return Promise.resolve(answer ? answer(q) : { data: [], error: null }).then(res, rej); },
    };
    return api;
  };
  const ctx = {
    console, Intl, Date, Math, Promise, JSON,
    document: {
      visibilityState: 'visible', activeElement: null,
      getElementById: (id) => els[id] || null,
    },
    setInterval: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearInterval: (id) => { if (timers[id - 1]) timers[id - 1].live = false; },
    sb: { from: (t) => builder(t), rpc: (name) => builder('', name) },
    authUser: { role: 'admin' },
    renderNav: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('sender-brain.js'), ctx);
  vm.runInContext(code, ctx);
  const run = (src) => vm.runInContext(src, ctx);
  const field = (id, value) => { els[id] = { value, focus() {} }; };
  return { ctx, run, calls, timers, field };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

test('an Instagram name is stored the way Instagram spells it, whatever was pasted', () => {
  const { run } = shell();
  const clean = (s) => run(`igCleanHandle(${JSON.stringify(s)})`);
  assert.equal(clean('@Jane.Doe'), 'jane.doe');
  assert.equal(clean('https://www.instagram.com/Jane_Doe/?hl=en'), 'jane_doe');
  assert.equal(clean('instagram.com/janedoe'), 'janedoe');
  assert.equal(clean('https://ig.me/m/janedoe'), 'janedoe');
  assert.equal(clean('jane doe'), '', 'a name with a space is not an Instagram name');
  assert.equal(clean(''), '');
  assert.equal(clean('x'.repeat(31)), '', 'Instagram stops at 30 characters');
});

test('a pasted list: one person a line, a header and repeats dropped, bad lines reported', () => {
  const { run } = shell();
  const out = plain(run(`igParseLines(${JSON.stringify([
    'handle, name, company, state',
    '@janedoe, Jane Doe, Apex Staffing, TX',
    'https://instagram.com/bob.smith/\tBob Smith\tSmith Talent\tCalifornia',
    'janedoe, Jane Again, X, NY',
    'not a handle!, Nobody',
    '',
  ].join('\n'))})`));
  assert.deepEqual(out.rows, [
    { handle: 'janedoe', full_name: 'Jane Doe', company: 'Apex Staffing', state: 'TX' },
    { handle: 'bob.smith', full_name: 'Bob Smith', company: 'Smith Talent', state: 'California' },
  ]);
  assert.deepEqual(out.bad, ['not a handle!, Nobody']);
});

test('the message: the offer is in it, the name is filled, and nothing in braces is left behind', () => {
  const { run } = shell();
  const msg = (p, shift) => run(`igMessage(${JSON.stringify(p)}, ${JSON.stringify(TEMPLATE)}, ${shift || 0})`);
  const seen = new Set();
  for (let id = 1; id <= 60; id++) {
    const m = msg({ id, first_name: 'Sarah', company: 'Apex Staffing' });
    seen.add(m);
    assert.ok(m.startsWith('Hey Sarah, '), m);
    assert.match(m, /10 qualified sales meetings a month/);
    assert.match(m, /we pay you \$7,000/);
    assert.ok(!/[{}|]/.test(m), 'no braces or bars reach the person: ' + m);
    assert.ok(!/https?:|www\./.test(m), 'a first message carries no link');
    assert.ok(m.length < 320, 'short enough to read in one glance');
  }
  assert.ok(seen.size >= 6, 'the wording varies from person to person');
  assert.ok(msg({ id: 5, first_name: '' }).startsWith('Hey there, '), 'no name on file reads naturally');
  assert.equal(msg({ id: 9, first_name: 'Ann' }), msg({ id: 9, first_name: 'Ann' }), 'one person always gets the same wording');
});

test('the company line is said only to somebody whose company is known', () => {
  const { run } = shell();
  const tpl = /E'(Hey \{\{first_name\|there\}\}\[\[[\s\S]*?)'\s*\nwhere id = 1/.exec(read('supabase/migrations/20261224_instagram_finder.sql'))[1].replace(/''/g, "'").replace(/\\n/g, '\n');
  const msg = (p) => run(`igMessage(${JSON.stringify(p)}, ${JSON.stringify(tpl)})`);
  for (let id = 1; id <= 40; id++) {
    const withCo = msg({ id, first_name: 'Jane', company: 'Apex Staffing Group' });
    assert.ok(withCo.startsWith('Hey Jane, saw you run Apex Staffing Group. '), withCo);
    const without = msg({ id, first_name: 'Jane', company: '' });
    assert.ok(without.startsWith('Hey Jane. '), without);
    const nobody = msg({ id, first_name: '', company: '' });
    assert.ok(nobody.startsWith('Hey there. '), nobody);
    for (const m of [withCo, without, nobody]) {
      assert.ok(!/[{}|\[\]]/.test(m), 'no braces or brackets reach the person: ' + m);
      assert.match(m, /: we book staffing agencies 10 qualified sales meetings a month\. If we [a-z' 0-9]+, we pay you \$7,000\./);
    }
  }
});

test('the finder card: what it did, what it costs, and where the key goes', async () => {
  const settings = { id: 1, enabled: true, daily_target: 20, window_start: '07:00:00', window_end: '22:00:00', message: TEMPLATE, finder_enabled: true, finder_results_per_day: 100, finder_min_pool: 60 };
  let runs = [];
  const { run, calls, field } = shell((q) => {
    if (q.table === 'ig_settings') return { data: settings, error: null };
    if (q.table === 'ig_finder_runs') return { data: runs, error: null };
    if (q.opts && q.opts.head) return { data: null, error: null, count: 0 };
    return { data: [], error: null };
  });
  await run('igLoad()');
  let html = run('igFinderHtml()');
  assert.match(html, /It has not searched yet/);
  assert.match(html, /secret|Secrets/); assert.match(html, /APIFY_TOKEN/);
  assert.match(html, /about \$8 a month at 100 a day/);
  assert.ok(!/<input[^>]*type="password"/.test(html), 'the key is never typed into the hub');
  runs = [{ id: 2, day: '2026-12-14', status: 'done', found: 87, kept: 9, added: 7, note: '' }];
  await run('igLoad()');
  html = run('igFinderHtml()');
  assert.match(html, /On 12-14 it read 87 profiles and added 7 owners\./);
  assert.ok(!/APIFY_TOKEN/.test(html), 'no key reminder once a search has worked');
  runs = [{ id: 3, day: '2026-12-15', status: 'failed', found: 0, kept: 0, added: 0, note: 'Apify did not accept the key. Check the APIFY_TOKEN secret in Supabase.' }];
  await run('igLoad()');
  assert.match(run('igFinderHtml()'), /The search on 12-15 did not work\. Apify did not accept the key/);
  assert.equal(run('igFinderCost(250)'), 20); assert.equal(run('igFinderCost(20)'), 2);
  // the daily number has a floor and a ceiling
  calls.length = 0; field('igFinderN', '500');
  assert.equal(plain(await run('igSaveFinder()')).ok, false);
  assert.ok(!calls.some((c) => c.op === 'update'));
  field('igFinderN', '150');
  assert.equal(plain(await run('igSaveFinder()')).ok, true);
  assert.equal(calls.find((c) => c.op === 'update').patch.finder_results_per_day, 150);
});

test('nobody is offered outside daytime on their own clock', () => {
  const { run } = shell();
  const when = (tz, iso) => plain(run(`igWhen({tz:${JSON.stringify(tz)}}, {window_start:'07:00:00', window_end:'22:00:00'}, ${Date.parse(iso)})`));
  // 15:00 UTC in December is 10am in New York and 7am in Los Angeles
  assert.deepEqual(when('America/New_York', '2026-12-14T15:00:00Z'), { ok: true, their: '10:00am', wait: 0, opens: '' });
  assert.equal(when('America/Los_Angeles', '2026-12-14T15:00:00Z').ok, true, '7:00am is the first minute');
  // 11:30 UTC is 6:30am in New York: half an hour to wait, which is 5:30pm in Sri Lanka
  assert.deepEqual(when('America/New_York', '2026-12-14T11:30:00Z'), { ok: false, their: '6:30am', wait: 30, opens: '5:30pm' });
  // 03:00 UTC is 10pm in New York: closed, and it opens nine hours later
  const late = when('America/New_York', '2026-12-14T03:00:00Z');
  assert.equal(late.ok, false); assert.equal(late.their, '10:00pm'); assert.equal(late.wait, 540);
  // 5am is never a good time
  assert.equal(when('America/Chicago', '2026-12-14T11:00:00Z').ok, false);
  // a time zone nobody recognises is read as the east coast, not as a crash
  assert.equal(when('Nowhere/Nothing', '2026-12-14T15:00:00Z').their, '10:00am');
});

test('the list is worked in order: who can be messaged now, then whoever wakes soonest', () => {
  const { run } = shell();
  const order = plain(run(`igSorted([
    {id:1, tz:'America/Los_Angeles'}, {id:2, tz:'America/New_York'}, {id:3, tz:'America/Chicago'}, {id:4, tz:'America/New_York'}
  ], {window_start:'07:00', window_end:'22:00'}, ${Date.parse('2026-12-14T12:30:00Z')}).map(x => [x.p.id, x.w.ok])`));
  // 12:30 UTC: 7:30am New York (open), 6:30am Chicago, 4:30am Los Angeles
  assert.deepEqual(order, [[2, true], [4, true], [3, false], [1, false]]);
});

test('the pace: five in an hour and the screen says wait, and until when', () => {
  const { run } = shell();
  const now = Date.parse('2026-12-14T15:00:00Z');
  const at = (min) => ({ sent_at: new Date(now - min * 60000).toISOString() });
  const pace = (rows) => plain(run(`igPace(${JSON.stringify(rows)}, ${now})`));
  assert.deepEqual(pace([at(5), at(20), at(40), at(59)]), { lastHour: 4, hold: false, until: '' });
  const five = pace([at(5), at(20), at(40), at(50), at(59), at(90)]);
  assert.equal(five.lastHour, 5); assert.equal(five.hold, true);
  assert.equal(five.until, '8:31pm', 'an hour after the oldest of the five, on the owner\'s clock');
  assert.equal(run(`igSentToday(${JSON.stringify([at(5), at(60 * 20)])}, ${now})`), 1, 'yesterday in New York does not count toward today');
});

test('nothing on this screen sends a message or signs in to Instagram', () => {
  const live = code.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/fetch\(|XMLHttpRequest|graph\.(facebook|instagram)|i\.instagram\.com|password/i.test(live), 'no network call and no credential');
  const hosts = [...live.matchAll(/https:\/\/([a-z.]+)\//g)].map((m) => m[1]);
  assert.deepEqual([...new Set(hosts)].sort(), ['ig.me', 'www.instagram.com'], 'the only places it links to are the chat and the profile');
  assert.ok(/target="_blank" rel="noopener noreferrer"/.test(live));
});

test('marking someone sent writes it down once, with the time', async () => {
  const { run, calls } = shell(() => ({ data: [], error: null }));
  await run('igSent(42)');
  const w = calls.find((c) => c.op === 'update');
  assert.equal(w.table, 'ig_prospects');
  assert.equal(w.patch.status, 'sent');
  assert.ok(!Number.isNaN(Date.parse(w.patch.sent_at)));
  assert.deepEqual(plain(w.filters), [['eq', 'id', 42]]);
  calls.length = 0;
  await run('igReplied(42, true)');
  assert.equal(calls.find((c) => c.op === 'update').patch.status, 'replied');
  calls.length = 0;
  await run('igRemove(7)');
  assert.deepEqual(plain(calls.find((c) => c.op === 'delete').filters), [['eq', 'id', 7], ['eq', 'status', 'new']], 'only somebody still in the pool can be removed');
});

test('the message cannot be saved with a link in it, and the daily number stops at 40', async () => {
  const { run, calls, field } = shell(() => ({ data: [], error: null }));
  const save = async (text, n) => { calls.length = 0; field('igMsgText', text); field('igTarget', String(n)); const r = await run('igSaveMessage()'); return { r: plain(r), wrote: calls.some((c) => c.op === 'update') }; };
  let out = await save('Hey, see https://aviance.online', 20);
  assert.equal(out.r.ok, false); assert.match(out.r.error, /links out/); assert.equal(out.wrote, false);
  out = await save('Hey {{first_name|there}}', 41);
  assert.equal(out.r.ok, false); assert.match(out.r.error, /between 1 and 40/); assert.equal(out.wrote, false);
  out = await save('', 20);
  assert.equal(out.r.ok, false); assert.equal(out.wrote, false);
  out = await save('Hey {{first_name|there}}, quick one.', 20);
  assert.equal(out.r.ok, true); assert.equal(out.wrote, true);
  assert.deepEqual(plain(calls.find((c) => c.op === 'update').patch).daily_target, 20);
});

test('the screen: three tabs, every field labelled, and a missing table read as a sentence', async () => {
  const people = [{ id: 1, handle: 'janedoe', full_name: 'Jane Doe', first_name: 'Jane', company: 'Apex Staffing', state: 'TX', tz: 'America/Chicago', status: 'queued' }];
  const { run } = shell((q) => {
    if (q.table === 'ig_settings') return { data: { id: 1, enabled: true, daily_target: 20, window_start: '07:00:00', window_end: '22:00:00', message: TEMPLATE }, error: null };
    if (q.opts && q.opts.head) return { data: null, error: null, count: 3 };
    if (q.filters.some((f) => f[0] === 'eq' && f[2] === 'queued')) return { data: people, error: null };
    return { data: [], error: null };
  });
  await run('igLoad()');
  const html = run('viewInstagram()');
  assert.equal((html.match(/role="tab"/g) || []).length, 3);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 3);
  assert.match(html, /On: 20 a day, sent by you, between 7:00am and 10:00pm/);
  assert.match(html, /Hey Jane, /);
  // 16:00 UTC in December is 10am in Texas: the chat can be opened and the message marked sent
  const day = run(`igTodayHtml(${Date.parse('2026-12-14T16:00:00Z')})`);
  assert.match(day, /Good time: 10:00am for them/);
  assert.match(day, /href="https:\/\/ig\.me\/m\/janedoe"[^>]*onclick="igCopy\(1\)">Copy and open chat</);
  assert.match(day, /onclick="igSent\(1\)"/);
  // 11:00 UTC is 5am there: the person is shown, but there is nothing to send with
  const night = run(`igTodayHtml(${Date.parse('2026-12-14T11:00:00Z')})`);
  assert.match(night, /Not yet: it is 5:00am for them\. Opens at 6:30pm your time/);
  assert.ok(!/igCopy\(|igSent\(|ig\.me/.test(night), 'no way to message somebody at 5am');
  assert.match(night, /onclick="igSkip\(1\)"/);
  for (const m of html.matchAll(/<(input|textarea)[^>]*\sid="([^"]+)"/g)) {
    assert.ok(html.includes(`<label for="${m[2]}">`), m[2] + ' has a label');
  }
  for (const m of html.matchAll(/<button(?![^>]*type=)/g)) assert.fail('a button with no type: ' + html.slice(m.index, m.index + 80));
  assert.equal(run('igNavCount()'), '1', 'the sidebar counts what is waiting to be sent');

  const broken = shell(() => ({ data: null, error: { message: 'relation "public.ig_prospects" does not exist' } }));
  await broken.run('igLoad()');
  assert.match(broken.run('viewInstagram()'), /not set up yet\. Run 20261223_instagram_queue\.sql/);
});

test('each card says why the finder picked the person, in their words made safe, and says nothing when there is no reason', async () => {
  const people = [
    { id: 1, handle: 'dana.w', full_name: 'Dana Whitfield', first_name: 'Dana', company: 'BrightCare Staffing', state: 'NC', tz: 'America/New_York', status: 'queued', note: 'Founder & CEO of BrightCare Staffing', fit: 96, why: 'founder · healthcare staffing agency · has a website' },
    { id: 2, handle: 'byhand', full_name: 'Added By Hand', first_name: 'Added', company: '', state: 'TX', tz: 'America/Chicago', status: 'queued', fit: 0, why: '' },
    { id: 3, handle: 'spaces', full_name: 'Only Spaces', first_name: 'Only', state: 'TX', tz: 'America/Chicago', status: 'queued', fit: 0, why: '   ' },
    { id: 4, handle: 'oldrow', full_name: 'No Column', first_name: 'No', state: 'TX', tz: 'America/Chicago', status: 'queued' },
    { id: 5, handle: 'nasty', full_name: 'Nasty One', first_name: 'Nasty', state: 'TX', tz: 'America/Chicago', status: 'queued', fit: 50, why: 'owner · <img src=x onerror=alert(1)> & "more"' },
  ];
  const { run, calls } = shell((q) => {
    if (q.table === 'ig_settings') return { data: { id: 1, enabled: true, daily_target: 20, window_start: '07:00:00', window_end: '22:00:00', message: TEMPLATE, finder_enabled: true, finder_results_per_day: 100 }, error: null };
    if (q.opts && q.opts.head) return { data: null, error: null, count: 3 };
    if (q.filters.some((f) => f[0] === 'eq' && f[2] === 'queued')) return { data: people, error: null };
    return { data: [], error: null };
  });
  await run('igLoad()');
  const day = run(`igTodayHtml(${Date.parse('2026-12-14T16:00:00Z')})`);
  assert.match(day, /<span class="ig-sub ig-why">Why: founder · healthcare staffing agency · has a website<\/span>/);
  assert.equal((day.match(/Why: /g) || []).length, 2, 'only the two people who have a reason get the line');
  assert.match(day, /Why: owner · &lt;img src=x onerror=alert\(1\)&gt; &amp; &quot;more&quot;</, 'the reason is escaped');
  assert.ok(!/<img/.test(day), 'nothing from the database becomes a tag');
  // the reasons are read with the people, and the pool is shown in the order the database offers it: best fit first
  const asked = calls.filter((q) => q.table === 'ig_prospects' && q.op === 'select' && !(q.opts && q.opts.head));
  assert.equal(asked.length, 3);
  for (const q of asked) assert.match(q.cols, /,fit,why$/);
  const pool = asked.find((q) => q.filters.some((f) => f[2] === 'new'));
  assert.deepEqual(plain(pool.sort), [['fit', false], ['id', true]]);
  // and the finder says plainly what the ranking is and is not
  assert.match(run('igFinderHtml()'), /The finder ranks people by how clearly they look like an agency owner\. It cannot know who will buy\./);
});

test('a database that has no fit column yet: the list still works, without the why line', async () => {
  const people = [{ id: 1, handle: 'janedoe', full_name: 'Jane Doe', first_name: 'Jane', company: 'Apex Staffing', state: 'TX', tz: 'America/Chicago', status: 'queued' }];
  const { run, calls } = shell((q) => {
    if (q.table === 'ig_settings') return { data: { id: 1, enabled: true, daily_target: 20, window_start: '07:00:00', window_end: '22:00:00', message: TEMPLATE }, error: null };
    if (q.opts && q.opts.head) return { data: null, error: null, count: 3 };
    if (q.table === 'ig_prospects' && (/\bwhy\b/.test(q.cols) || q.sort.some((x) => x[0] === 'fit'))) return { data: null, error: { message: 'column ig_prospects.fit does not exist' } };
    if (q.filters.some((f) => f[0] === 'eq' && f[2] === 'queued')) return { data: people, error: null };
    return { data: [], error: null };
  });
  const r = await run('igLoad()');
  assert.equal(r.ok, true);
  const day = run(`igTodayHtml(${Date.parse('2026-12-14T16:00:00Z')})`);
  assert.match(day, /Hey Jane, /);
  assert.ok(!/Why: /.test(day));
  assert.ok(!/20261227/.test(run('viewInstagram()')), 'the owner is not shown an error for it');
  calls.length = 0;
  await run('igLoad()');
  const asked = calls.filter((q) => q.table === 'ig_prospects' && q.op === 'select' && !(q.opts && q.opts.head));
  assert.equal(asked.length, 3, 'it does not ask twice again');
  for (const q of asked) { assert.ok(!/fit|why/.test(q.cols)); assert.ok(!q.sort.some((x) => x[0] === 'fit')); }
  // a missing TABLE is still read as the set-up sentence, not mistaken for a missing column
  assert.match(run(`igWords({message: 'relation "public.ig_prospects" does not exist'})`), /20261223_instagram_queue\.sql/);
});

test('the timer stops the moment the owner goes elsewhere, and sign-out forgets everything', async () => {
  const { run, timers } = shell(() => ({ data: [], error: null }));
  run("igOnRender('instagram')");
  assert.equal(timers.filter((t) => t.live).length, 1);
  assert.equal(timers[0].ms, 60000);
  run("igOnRender('home')");
  assert.equal(timers.filter((t) => t.live).length, 0);
  run("igOnRender('instagram')"); run('igForget()');
  assert.equal(timers.filter((t) => t.live).length, 0);
  assert.equal(run('ig.loaded'), false);
});

test('the database: owner-only, never more than a day queued, and filled only in US daytime', () => {
  assert.match(sql, /alter table public\.ig_prospects enable row level security/);
  assert.match(sql, /alter table public\.ig_settings enable row level security/);
  const policies = [...sql.matchAll(/create policy "[^"]+" on public\.ig_\w+ for \w+ ([^;]+);/g)].map((m) => m[1]);
  assert.equal(policies.length, 6);
  for (const p of policies) assert.ok(/public\.is_admin\(\)/.test(p), 'every policy asks is_admin(): ' + p);
  assert.match(sql, /daily_target integer not null default 20 check \(daily_target between 1 and 40\)/);
  assert.match(sql, /handle text not null unique check \(handle ~ '\^\[a-z0-9\._\]\{1,30\}\$'\)/);
  // both functions refuse a caller from the web who is not the owner
  assert.equal((sql.match(/if session_user = 'authenticator' and not public\.is_admin\(\) then/g) || []).length, 2);
  // waiting messages count toward the day, so the queue cannot pile up
  assert.match(sql, /where status = 'queued'\s+or \(status in \('sent','replied'\) and \(sent_at at time zone 'America\/New_York'\)::date = v_day\)/);
  assert.match(sql, /for update skip locked/);
  // the timer does nothing outside the window, and tells the owner once a day
  assert.match(sql, /if v_now::time < s\.window_start or v_now::time >= s\.window_end then return; end if;/);
  assert.match(sql, /'ig_queue:' \|\| v_day, false\)/);
  assert.match(sql, /cron\.schedule\('aviance-instagram-queue', '12 \* \* \* \*', 'select public\.ig_tick\(\);'\)/);
  // and nothing in it reaches out of the database
  assert.ok(!/net\.http_|http_post|http_get/.test(sql), 'the database never calls Instagram');
});
