// The calendar feed: one private address, read by a phone and a laptop.
//
// The formatter is a Deno edge function, so its properties are pinned by
// reading its source the way tests/server-fixes.test.mjs pins SQL. Everything
// node can run — the panel, the address, the copy, the replace — is run.
//
// The rules worth not breaking:
//   * the address is a secret: never drawn until it is asked for
//   * a bad or revoked token is indistinguishable from outside
//   * iCalendar escaping, or one comma in a company name corrupts the feed
//   * a missing migration reads as a sentence, not a stack trace
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

const TOKEN = 'a'.repeat(48);
let rpcAnswer = TOKEN;
let rpcError = null;
let confirmSays = true;

function shell() {
  const rpcs = [];
  const toasts = [];
  const ctx = {
    console,
    SUPA_URL: 'https://zjbxnkpktbghhudjbxhk.supabase.co',
    document: { getElementById: () => null },
    confirm: () => confirmSays,
    toast: (m) => toasts.push(m),
    navigator: {},
    sb: {
      async rpc(name, args) {
        rpcs.push({ name, args });
        if (rpcError) return { data: null, error: rpcError };
        return { data: rpcAnswer, error: null };
      },
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('core.js'), ctx);
  vm.runInContext(read('calfeed.js'), ctx);
  return { ctx, rpcs, toasts, run: (s) => vm.runInContext(s, ctx) };
}

function reset() { rpcAnswer = TOKEN; rpcError = null; confirmSays = true; }

test('calfeed.js uses core.js by identity', () => {
  reset();
  const { run } = shell();
  for (const [ours, theirs] of [['cfOk', 'coreOk'], ['cfErr', 'coreErr'],
    ['cfEsc', 'coreEsc'], ['cfAgo', 'coreAgo']]) {
    assert.equal(run(ours + ' === ' + theirs), true, ours + ' is ' + theirs);
  }
});

test('the address is not drawn until it is asked for', () => {
  reset();
  const { run } = shell();
  const first = run('cfPanel()');
  assert.doesNotMatch(first, /calendar-feed\?t=/, 'no address on a screen nobody asked');
  assert.match(first, /Show me the address/);
});

test('asking for it builds the functions URL, not the database one', async () => {
  reset();
  const { run, rpcs } = shell();
  const r = await run('cfGetUrl(false)');
  assert.equal(r.ok, true);
  assert.equal(rpcs[0].name, 'calendar_feed_token');
  assert.equal(r.data,
    'https://zjbxnkpktbghhudjbxhk.functions.supabase.co/calendar-feed?t=' + TOKEN);
  const html = run('cfPanel()');
  assert.match(html, /iPhone/);
  assert.match(html, /Mac/);
  assert.match(html, /Google Calendar/);
  assert.match(html, /treat it like a password/);
});

test('Hide puts the secret away again', async () => {
  reset();
  const { run } = shell();
  await run('cfGetUrl(false)');
  run('cfHide()');
  assert.doesNotMatch(run('cfPanel()'), /calendar-feed\?t=/);
});

test('Replace asks first, and does nothing if the answer is no', async () => {
  reset();
  confirmSays = false;
  const { run, rpcs } = shell();
  await run('cfReplace()');
  assert.equal(rpcs.length, 0, 'a declined confirm revokes nothing');

  confirmSays = true;
  const b = shell();
  await b.run('cfReplace()');
  assert.equal(b.rpcs[0].name, 'calendar_feed_replace');
});

test('the open-in-calendar link uses webcal, so a phone subscribes instead of downloading', async () => {
  reset();
  const { run } = shell();
  await run('cfGetUrl(false)');
  assert.match(run('cfPanel()'), /href="webcal:\/\/[^"]*calendar-feed/);
});

test('a database that hands back nonsense is caught before it reaches a device', async () => {
  reset();
  rpcAnswer = 'not-a-token';
  const { run } = shell();
  const r = await run('cfGetUrl(false)');
  assert.equal(r.ok, false);
  assert.match(run('cfPanel()'), /20261129_calendar_feed\.sql/);
});

test('a missing migration says what to run, not what threw', async () => {
  reset();
  rpcError = { message: 'Could not find the function public.calendar_feed_token in the schema cache' };
  const { run } = shell();
  await run('cfGetUrl(false)');
  const html = run('cfPanel()');
  assert.match(html, /20261129_calendar_feed\.sql/);
  assert.doesNotMatch(html, /schema cache|public\./, 'no database words on a screen');
});

test('the feed escapes the characters that would corrupt a calendar', () => {
  const fn = read('supabase/functions/calendar-feed/index.ts');
  // a company called "Acme, Inc" must not become two fields
  assert.ok(fn.includes(String.raw`.replace(/,/g, '\\,')`), 'commas are escaped');
  assert.ok(fn.includes(String.raw`.replace(/;/g, '\\;')`), 'semicolons are escaped');
  assert.ok(fn.includes(String.raw`.replace(/\r?\n/g, '\\n')`), 'newlines are escaped');
  // and the backslash itself, first
  const order = fn.indexOf(String.raw`replace(/\\/g`);
  assert.ok(order > 0 && order < fn.indexOf('replace(/;/g'),
    'backslashes are escaped before anything that introduces one');
});

test('a wrong token and a revoked one look the same from outside', () => {
  const fn = read('supabase/functions/calendar-feed/index.ts');
  const notFounds = fn.match(/return new Response\('Not found\.', \{ status: 404 \}\)/g) || [];
  assert.ok(notFounds.length >= 2, 'both paths answer 404 with the same body');
  assert.match(fn, /\^\[a-f0-9\]\{32,96\}\$/, 'the shape is checked before the database is');
});

test('the feed is read-only and asks to be re-read often', () => {
  const fn = read('supabase/functions/calendar-feed/index.ts');
  assert.match(fn, /REFRESH-INTERVAL;VALUE=DURATION:PT15M/);
  assert.match(fn, /X-PUBLISHED-TTL:PT15M/);
  assert.match(fn, /text\/calendar/);
  assert.match(fn, /x-robots-tag/, 'a private calendar is not for indexing');
  // nothing in it writes to anything a calendar app could reach
  assert.ok(!/\.insert\(|\.delete\(/.test(fn), 'the feed never writes');
  // only the read marker, and it must not block serving
  assert.match(fn, /\.update\(\{ last_read_at/);
});

test('the migration mints the secret in the database and keeps it owner-only', () => {
  const sql = read('supabase/migrations/20261129_calendar_feed.sql');
  assert.match(sql, /gen_random_bytes\(24\)/, 'Postgres makes the token');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /using \(public\.is_admin\(\)\)/);
  assert.match(sql, /update public\.calendar_feeds set revoked_at = now\(\)/,
    'replacing revokes every older address');
  // everything a morning glance needs
  for (const kind of ["'call'", "'block'", "'month'", "'invoice'", "'task'"]) {
    assert.ok(sql.includes(kind), 'the feed carries ' + kind);
  }
});
