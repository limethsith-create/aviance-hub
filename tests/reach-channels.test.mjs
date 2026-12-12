// Outreach is one place with a row of channels on top: Email, Instagram,
// Facebook and Alerts. reach-channels.js draws the row and adds up the badge.
//
// The rules worth not breaking:
//   * each channel's own screen is drawn under the row, untouched
//   * the sidebar badge is the sum of what waits in the three channels
//   * the channel used last is remembered on this device; Alerts is never "last"
//   * a channel whose file did not load says so instead of throwing
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(import.meta.dirname, '..');
function load(extra = {}) {
  const store = new Map();
  const ctx = vm.createContext({
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    ...extra,
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'reach-channels.js'), 'utf8'), ctx, { filename: 'reach-channels.js' });
  return { ctx, store, run: (code) => vm.runInContext(code, ctx) };
}

test('the row has four buttons, lights the one showing, and each opens its own screen', () => {
  const { run } = load();
  const html = run("ocSwitchHtml('instagram')");
  assert.equal(html.split('<button').length - 1, 4);
  for (const v of ['sender', 'instagram', 'facebook', 'outreachAlerts']) assert.ok(html.includes(`onclick="render('${v}')"`), v);
  assert.match(html, /class="oc-btn on" role="tab" aria-selected="true" onclick="render\('instagram'\)">Instagram/);
  assert.equal(html.split('aria-selected="true"').length - 1, 1);
  for (const l of ['Email', 'Instagram', 'Facebook', 'Alerts']) assert.ok(html.includes('>' + l), l);
});

test("a channel's own screen is drawn under the row, as it is", () => {
  const { ctx, run } = load();
  ctx.viewFacebook = () => '<div class="fb">LEADS</div>';
  const html = run("ocView('facebook')");
  assert.ok(html.startsWith('<div class="oc-switch"'));
  assert.ok(html.endsWith('<div class="fb">LEADS</div>'));
});

test('a channel whose file did not load, or that throws, says so instead of breaking the screen', () => {
  const { ctx, run } = load();
  assert.match(run("ocView('facebook')"), /has not loaded/);
  ctx.viewInstagram = () => { throw new Error('boom'); };
  assert.match(run("ocView('instagram')"), /has not loaded/);
});

test('the sidebar badge adds up the three channels and says what it counts', () => {
  const { ctx, run } = load();
  assert.equal(run('ocNavCount()'), '');
  assert.equal(run('ocNavTitle()'), '');
  ctx.snNavCount = () => 1; ctx.igNavCount = () => 20; ctx.fbNavCount = () => 3;
  assert.equal(run('ocNavCount()'), 24);
  assert.equal(run('ocNavTitle()'), '1 inbox needs you, 20 messages to send, 3 new leads');
  assert.equal(run('ocNavTone()'), 'red', 'an inbox that needs him is red');
  ctx.snNavCount = () => '';
  assert.equal(run('ocNavTone()'), 'amber', 'work waiting is amber');
  ctx.fbNavCount = () => { throw new Error('x'); };
  assert.equal(run('ocNavCount()'), 20, 'a badge that throws counts as nothing');
  assert.match(run("ocSwitchHtml('sender')"), /Instagram <span class="oc-count">20<\/span>/);
});

test('the channel used last is remembered; Alerts and nonsense never are', () => {
  const { ctx, store, run } = load();
  assert.equal(run('ocLast()'), 'sender');
  ctx.viewInstagram = () => 'x';
  run("ocView('instagram')");
  assert.equal(run('ocLast()'), 'instagram');
  run("ocView('outreachAlerts')");
  assert.equal(run('ocLast()'), 'instagram');
  store.set('aviance.outreach.channel', "');alert(1);('");
  assert.equal(run('ocLast()'), 'sender');
});

test('the shell knows the channels: routes, hooks, one sidebar place, scripts in order', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const v of ['sender', 'instagram', 'facebook', 'outreachAlerts']) assert.ok(html.includes(`${v}:{fn:()=>V('ocView','${v}')`), v);
  assert.ok(html.includes("'fbOnRender','ocOnRender'"));
  assert.ok(html.includes("'fbForget','amForget'"));
  assert.ok(!html.includes("label:'Instagram'"), 'Instagram has no sidebar place of its own');
  const order = ['sender.js', 'instagram.js', 'facebook-spotter.js', 'facebook.js', 'alertmail.js', 'reach-channels.js'].map((f) => html.indexOf(`<script src="${f}"></script>`));
  assert.ok(order.every((i) => i > 0) && order.every((i, k) => k === 0 || i > order[k - 1]), 'each file loads after what it leans on');
  for (const f of ['facebook.css', 'alertmail.css', 'phone.css']) assert.ok(html.includes(`<link rel="stylesheet" href="${f}">`), f);
  assert.ok(html.lastIndexOf('<link rel="stylesheet"') === html.indexOf('<link rel="stylesheet" href="phone.css">'), 'phone.css is last');
});
