/* Round 9, the breaking pass: the employee's page (team-page.js + team.html) under a
   connection that hangs, a login that runs out while she is on the page, and a file
   whose message did not go. Each test was written to fail first, against the page as it
   was, and passes with the fix in the same patch. Same set-up as tests/team-page.test.mjs:
   team-page.js in a vm with a fake Supabase, the page's own inline script on top of it,
   a small fake document. No browser, no network.
   Run with: npm test */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(root, 'team-page.js'), 'utf8');
const HTML = fs.readFileSync(path.join(root, 'team.html'), 'utf8');
const INLINE = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});

const ME = (extra) => ({
  staff: { id: 's1', name: 'Dilini' }, owner: { id: 'o1', name: 'Limethsith' }, channel: { id: 'ch1' },
  messages: [{ id: 1, author_user: 'o1', body: 'welcome', created_at: '2026-11-24T09:00:00Z' }].concat(extra || []),
});

function world() {
  const calls = [];
  const w = {
    calls,
    session: { data: { session: { user: { email: 'dilini@example.com' } } }, error: null },
    me: () => ({ data: ME(), error: null }),
    send: (a) => ({ data: { id: 99, author_user: 's1', body: a.p_body, created_at: new Date().toISOString() }, error: null }),
    upload: () => ({ data: {}, error: null }),
    winOn: {},
  };
  const sb = {
    from() { throw new Error('the team page must never touch a table directly'); },
    async rpc(name, args) {
      calls.push({ rpc: name, args });
      if (name === 'staff_me') return w.me();
      if (name === 'staff_send') return w.send(args);
      return { data: null, error: null };
    },
    auth: {
      async signInWithPassword(p) { calls.push({ signIn: p }); return { data: { session: {} }, error: null }; },
      async signOut(x) { calls.push({ signOut: x }); return {}; },
      async getSession() { return w.session; },
      async verifyOtp() { return { data: { session: null }, error: { message: 'no' } }; },
      onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
    },
    storage: { from: () => ({
      createSignedUrl: async (p) => ({ data: { signedUrl: 'https://files.test/' + p }, error: null }),
      upload: (p) => { calls.push({ upload: p }); return w.upload(p); },
    }) },
  };
  const els = {};
  const mk = (id) => els[id] || (els[id] = {
    id, value: '', textContent: '', innerHTML: '', disabled: false, style: {}, on: {},
    scrollHeight: 0, scrollTop: 0, clientHeight: 0,
    focus() {}, click() {}, setAttribute() {}, getAttribute: () => null, hasAttribute: () => false,
    querySelector(sel) { return mk(sel.charAt(0) === '#' ? sel.slice(1) : sel); },
    addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); },
  });
  const sandbox = {
    console, Date, Number, Math, Promise, Array, String, Boolean, Object, JSON, RegExp, Error, isFinite,
    setTimeout, clearTimeout, crypto,
    setInterval: () => 1, clearInterval: () => {},
    document: { hidden: false, title: '', getElementById: mk, addEventListener() {} },
    addEventListener(type, fn) { (w.winOn[type] = w.winOn[type] || []).push(fn); },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });
  vm.runInContext(SRC + ';globalThis.api={tmcUseClient,tmcSay,tmcRpc,TMC_NOT_READY,TMC_OFFLINE,' +
    'tmcLimits:typeof tmcLimits==="undefined"?null:tmcLimits};', sandbox, { filename: 'team-page.js' });
  sandbox.api.tmcUseClient(sb);
  /* short limits, so a hang is seen in milliseconds rather than in seconds */
  if (sandbox.api.tmcLimits) { sandbox.api.tmcLimits.read = 30; sandbox.api.tmcLimits.write = 30; sandbox.api.tmcLimits.signIn = 30; }
  w.A = sandbox.api; w.el = mk;
  w.boot = async () => { vm.runInContext(INLINE, sandbox, { filename: 'team.html (inline script)' }); await tick(); await tick(); };
  w.fire = (type, target) => (mk('tmcRoot').on[type] || []).forEach((fn) => fn({ target, preventDefault() {} }));
  w.online = () => (w.winOn.online || []).forEach((fn) => fn({}));
  return w;
}

/* ═════ a login that runs out while she is on the page ═════ */

test('team page: an expired login is called an expired login, not "your channel is not ready yet"', async () => {
  const w = world();
  for (const e of [{ message: 'JWT expired', code: 'PGRST301' }, { message: 'invalid JWT: unable to parse or verify signature' },
    { message: 'Auth session missing!' }]) {
    const said = w.A.tmcSay(e, '');
    assert.notEqual(said, w.A.TMC_NOT_READY, 'she was told to wait for Limethsith for: ' + e.message);
    assert.match(said, /sign in again/i, e.message);
  }
  /* a real refusal is still the "not ready" sentence */
  assert.equal(w.A.tmcSay({ message: 'permission denied for function staff_me' }), w.A.TMC_NOT_READY);
  /* and on the page: a send after the login ran out says what to do */
  await w.boot();
  w.send = () => ({ data: null, error: { message: 'JWT expired', code: 'PGRST301' } });
  w.el('tmcText').value = 'hello';
  w.fire('submit', { id: 'tmcCompose' });
  await tick(20);
  assert.match(w.el('tmcSendErr').textContent, /^That message did not go\. Your sign-in has run out\. Please sign in again\.$/);
  assert.equal(w.el('tmcText').value, 'hello', 'what she wrote is still in the box');
});

test('team page: a poll that finds the login gone puts the sign-in in front of her', async () => {
  const w = world();
  await w.boot();
  assert.match(w.el('tmcRoot').innerHTML, /id="tmcCompose"/);
  w.me = () => ({ data: null, error: { message: 'JWT expired', code: 'PGRST301' } });
  w.online(); await tick(20);
  const h = w.el('tmcRoot').innerHTML;
  assert.match(h, /id="tmcInForm"/, 'the sign-in is shown');
  assert.match(h, /Your sign-in has run out/);
});

/* ═════ a connection that hangs instead of failing ═════ */

test('team page: one poll that never answers does not stop her chat for good', async () => {
  const w = world();
  await w.boot();
  w.me = never;
  w.online(); await tick(60);                      // hangs, past the limit
  w.me = () => ({ data: ME([{ id: 2, author_user: 'o1', body: 'are you there', created_at: '2026-11-24T09:05:00Z' }]), error: null });
  w.online(); await tick(20);
  assert.match(w.el('tmcThread').innerHTML, /are you there/, 'the next poll is still asked, and what arrived is drawn');
});

test('team page: a send that never answers gives the button back and says it may have gone', async () => {
  const w = world();
  await w.boot();
  w.send = never;
  w.el('tmcText').value = 'the report is attached';
  w.fire('submit', { id: 'tmcCompose' });
  await tick(80);
  assert.equal(w.el('tmcSendBtn').disabled, false, 'the button is back');
  assert.equal(w.el('tmcSendBtn').textContent, 'Send');
  assert.match(w.el('tmcSendErr').textContent, /did not hear back/);
  assert.equal(w.el('tmcText').value, 'the report is attached', 'nothing she wrote is thrown away');
});

test('team page: a sign-in that never answers does not leave "Signing in…" for ever', async () => {
  const w = world();
  w.session = { data: { session: null }, error: null };
  await w.boot();
  const sb = { rpc: async () => ({}), auth: { signInWithPassword: never, getSession: async () => w.session, onAuthStateChange() {} } };
  w.A.tmcUseClient(sb);
  const form = w.el('tmcInForm');
  w.el('tmcInEmail').value = 'dilini@example.com'; w.el('tmcInCode').value = 'ABCD-EFGH';
  w.fire('submit', form);
  await tick(80);
  assert.equal(w.el('tmcInBtn').disabled, false, 'the button is back');
  assert.equal(w.el('tmcInBtn').textContent, 'Sign in');
  assert.equal(w.el('tmcInErr').textContent, w.A.TMC_OFFLINE);
});

/* ═════ a file whose message did not go ═════ */

test('team page: sending again after the message failed does not put the same file in the bucket twice', async () => {
  const w = world();
  await w.boot();
  w.fire('input', { id: 'tmcFile', files: [{ name: 'invoice.pdf', size: 2048, type: 'application/pdf' }] });
  let first = true;
  w.send = (a) => {
    if (first) { first = false; return { data: null, error: { message: 'Failed to fetch' } }; }
    return { data: { id: 7, author_user: 's1', body: a.p_body, attachment_url: a.p_attachment, created_at: new Date().toISOString() }, error: null };
  };
  w.fire('submit', { id: 'tmcCompose' }); await tick(20);
  assert.match(w.el('tmcSendErr').textContent, /could not reach Aviance/i);
  w.fire('submit', { id: 'tmcCompose' }); await tick(20);
  const ups = w.calls.filter((c) => c.upload);
  assert.equal(ups.length, 1, 'uploaded ' + ups.length + ' times');
  const sends = w.calls.filter((c) => c.rpc === 'staff_send');
  assert.equal(sends.length, 2);
  assert.equal(sends[1].args.p_attachment, ups[0].upload, 'the second send carries the file already up');
});
