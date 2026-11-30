/* Round 9, the breaking pass: the hub's own sign-in gate (index.html doLogin / routeUser) on a bad
   connection, and a sign-in that ends while the hub is open. The client portal and the team page
   already got these right; the owner's own door did not. Each test failed first against the shell
   as it was. Same set-up as tests/login-gate.test.mjs: the shell's inline script in a tiny fake DOM
   with a fake `sb`. No network.
   Run with: npm test */
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const elements = {};
function fakeEl(id) {
  const el = { id, tagName: 'DIV', value: '', innerHTML: '', textContent: '', style: {}, _classes: new Set(),
    querySelectorAll() { return []; }, querySelector() { return null; }, appendChild() {}, remove() {}, insertAdjacentHTML() {}, contains() { return false; }, focus() {}, select() {}, addEventListener() {}, scrollIntoView() {}, closest() { return null; }, getAttribute() { return null; }, setAttribute() {} };
  el.classList = { add: (c) => el._classes.add(c), remove: (c) => el._classes.delete(c), contains: (c) => el._classes.has(c), toggle(c, f) { const on = f === undefined ? !el._classes.has(c) : !!f; on ? el._classes.add(c) : el._classes.delete(c); return on; } };
  return el;
}
const el = (id) => (elements[id] ||= fakeEl(id));
globalThis.window = globalThis;
globalThis.document = { hidden: false, activeElement: null, body: fakeEl('body'), getElementById: el, createElement: () => fakeEl(''), querySelectorAll: () => [], addEventListener() {} };
globalThis.localStorage = { _s: {}, getItem(k) { return k in this._s ? this._s[k] : null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
globalThis.sessionStorage = { _s: {}, getItem(k) { return k in this._s ? this._s[k] : null; }, setItem(k, v) { this._s[k] = String(v); }, removeItem(k) { delete this._s[k]; } };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
globalThis.location = { hash: '', origin: 'https://aviance.store', pathname: '/', search: '', replace() {} };
globalThis.history = { replaceState() {} };
globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
globalThis.addEventListener = () => {};

const s = { user: null, profile: null, profileError: null, signInError: null, signIns: 0, signInWait: 0, signedOut: 0, rpcs: [], authListeners: [] };
const fakeSb = {
  auth: {
    getSession: async () => ({ data: { session: s.user ? { access_token: 't' } : null } }),
    getUser: async () => ({ data: { user: s.user } }),
    signInWithPassword: async () => { s.signIns++; if (s.signInWait) await new Promise((r) => setTimeout(r, s.signInWait)); return { error: s.signInError }; },
    signOut: async () => { s.signedOut++; s.user = null; },
    onAuthStateChange: (fn) => { s.authListeners.push(fn); return { data: { subscription: { unsubscribe() {} } } }; },
  },
  from: () => { const b = { select: () => b, eq: () => b, order: () => b, limit: () => b, in: () => b,
    maybeSingle: async () => (s.profileError ? { data: null, error: s.profileError } : { data: s.profile, error: null }),
    then: (r) => Promise.resolve({ data: [], error: null }).then(r) }; return b; },
  rpc: async (name) => { s.rpcs.push(name); return { data: null, error: null }; },
};
globalThis.supabase = { createClient: () => fakeSb };

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const shell = html.slice(html.indexOf('<script>\n') + 9, html.indexOf('</script>\n<script src="finance.js">'));
vm.runInThisContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), { filename: 'core.js' });
vm.runInThisContext(shell, { filename: 'index.html (inline script)' });
after(() => { clearTimeout(window._tt); });

const OWNER = { id: 'u1', name: 'Limethsith', role: 'admin', approved: true, email: 'o@aviance.test' };
const inApp = () => el('app').style.display === 'grid';
beforeEach(() => {
  Object.assign(s, { user: { id: 'u1', email: 'o@aviance.test' }, profile: OWNER, profileError: null, signInError: null, signIns: 0, signInWait: 0, signedOut: 0, rpcs: [] });
  authUser = null; el('app').style.display = 'none'; el('login').style.display = 'flex'; el('loginErr').textContent = '';
  el('loginEmail').value = 'o@aviance.test'; el('loginPass').value = 'right-password';
  globalThis.render = () => {};
});

test('hub: a dropped connection while his profile is read does not sign the owner out or call him a stranger', async () => {
  s.profileError = { message: 'TypeError: Failed to fetch' };
  await routeUser('loginErr');
  assert.equal(s.signedOut, 0, 'he was signed out because the network blinked');
  assert.doesNotMatch(el('loginErr').textContent, /for the Aviance team|waiting for the owner/);
  assert.equal(el('loginErr').textContent, CORE_OFFLINE);
  assert.equal(authUser, null); assert.ok(!inApp());
  /* the connection comes back: the same session goes straight in */
  s.profileError = null;
  await routeUser('loginErr');
  assert.equal(authUser.role, 'admin'); assert.ok(inApp());
});

test('hub: a profile read the database refused is said in words, and still does not sign him out', async () => {
  s.profileError = { message: 'relation "profiles" does not exist', code: '42P01' };
  await routeUser('loginErr');
  assert.equal(s.signedOut, 0);
  assert.equal(el('loginErr').textContent, CORE_NOT_READY);
});

test('hub: no connection at sign-in is not "Incorrect email or password"', async () => {
  s.signInError = { name: 'AuthRetryableFetchError', message: 'Failed to fetch', status: 0 };
  await doLogin();
  assert.equal(el('loginErr').textContent, CORE_OFFLINE);
  /* a wrong password still says so */
  s.signInError = { message: 'Invalid login credentials', status: 400 };
  await doLogin();
  assert.equal(el('loginErr').textContent, 'Incorrect email or password.');
});

test('hub: Enter and a click on Sign in are one sign-in, not two', async () => {
  s.signInWait = 20;
  await Promise.all([doLogin(), doLogin()]);
  assert.equal(s.signIns, 1);
  assert.ok(inApp());
});

test('hub: signed out in another tab, this tab goes back to the sign-in instead of failing at every button', async () => {
  await routeUser('loginErr');
  assert.ok(inApp());
  assert.ok(s.authListeners.length >= 1, 'the hub listens for the sign-in ending');
  s.authListeners.forEach((fn) => fn('SIGNED_OUT', null));
  assert.equal(authUser, null);
  assert.ok(!inApp(), 'the hub is no longer on screen');
  assert.equal(el('login').style.display, 'flex');
  assert.match(el('loginErr').textContent, /signed out/i);
  /* any other event is not a sign-out */
  await routeUser('loginErr');
  s.authListeners.forEach((fn) => fn('TOKEN_REFRESHED', {}));
  assert.ok(inApp());
});
