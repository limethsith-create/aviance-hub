/* Laptop notifications: every owner alert pops up while the hub is open. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../notify.js', import.meta.url), 'utf8');

function load(opts = {}){
  const shown = [], toasts = [], store = {};
  class FakeNote {
    constructor(title, o){ this.title = title; this.o = o; shown.push(this); }
    close(){}
  }
  FakeNote.permission = opts.permission || 'granted';
  FakeNote.requestPermission = async () => { FakeNote.permission = opts.answer || FakeNote.permission; return FakeNote.permission; };
  const channels = [];
  const sb = {
    channel(name){ const ch = {name, handlers: [], on(ev, f, h){ this.handlers.push(h); return this; }, subscribe(){ return this; }}; channels.push(ch); return ch; },
    removeChannel(ch){ ch.removed = true; },
  };
  const ctx = {
    Notification: opts.noApi ? undefined : FakeNote,
    localStorage: {getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; }},
    sb, authUser: opts.authUser === undefined ? {uid: 'o', role: 'admin'} : opts.authUser,
    toast: m => toasts.push(m), location: {hash: ''}, window: {focus(){}}, document: {getElementById: () => null},
    lvKindLabel: k => ({booking_done: 'Call booked', pilot_won: 'Pilot sold'}[k] || k),
    Date, Set, String, Number, Math, JSON, console,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC + '\n;this.nt=nt;', ctx);
  return {ctx, shown, toasts, channels, store};
}
const now = () => new Date().toISOString();

test('a new alert becomes a laptop notification, once, with the kind and the first line', () => {
  const {ctx, shown} = load();
  const row = {id: 7, kind: 'booking_done', text: 'Dana at Acme booked a call\nThu 10:00 ET', link: '#calendar', created_at: now()};
  assert.equal(ctx.ntShow(row).data, true);
  assert.equal(ctx.ntShow(row).data, false, 'the same row is never shown twice');
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, 'Aviance · Call booked');
  assert.equal(shown[0].o.body, 'Dana at Acme booked a call …');
  shown[0].onclick();
  assert.equal(ctx.location.hash, '#calendar');
});

test('digests, stale replays, empty rows and a bad link are not shown or followed', () => {
  const {ctx, shown} = load();
  assert.equal(ctx.ntShow({id: 1, kind: 'digest', text: 'x', created_at: now()}).data, false);
  assert.equal(ctx.ntShow({id: 2, kind: 'test', text: 'old', created_at: '2020-01-01T00:00:00Z'}).data, false);
  assert.equal(ctx.ntShow({id: 3, kind: 'test', text: '  ', created_at: now()}).data, false);
  assert.equal(ctx.ntShape({id: 4, kind: 'x', text: 'y', link: 'javascript:alert(1)'}).link, '');
  assert.equal(shown.length, 0);
});

test('only the owner listens, and a sign-out stops it', () => {
  const owner = load();
  assert.equal(owner.ctx.ntOnRender(), true);
  assert.equal(owner.channels.length, 1);
  owner.ctx.authUser = null;
  assert.equal(owner.ctx.ntOnRender(), false);
  assert.equal(owner.channels[0].removed, true);
  const staff = load({authUser: {uid: 's', role: 'employee'}});
  assert.equal(staff.ctx.ntOnRender(), false);
  assert.equal(staff.channels.length, 0);
});

test('turning on asks the browser; a no is explained; turning off is remembered on this laptop', async () => {
  const asked = load({permission: 'default', answer: 'denied'});
  const r = await asked.ctx.ntTurnOn();
  assert.equal(r.ok, false);
  assert.match(r.error, /padlock/);
  const yes = load({permission: 'default', answer: 'granted'});
  assert.equal((await yes.ctx.ntTurnOn()).ok, true);
  assert.equal(yes.shown.length, 1, 'a test notification proves it works');
  yes.ctx.ntTurnOff();
  assert.equal(yes.ctx.ntShow({id: 9, kind: 'test', text: 'x', created_at: now()}).data, false, 'off means off');
  assert.match(yes.ctx.ntPanel(), /Turn on laptop notifications/);
  const none = load({noApi: true});
  assert.match(none.ctx.ntPanel(), /cannot show notifications/);
});

test('the hub wires it in: the script, the render hook, and the Live screen card', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<script src="notify.js"></script>'));
  assert.match(html, /RENDER_HOOKS=\[[^\]]*'ntOnRender'/);
  assert.ok(fs.readFileSync(new URL('../live.js', import.meta.url), 'utf8').includes('ntPanel()'));
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261213_pilot.sql', import.meta.url), 'utf8');
  assert.match(sql, /alter publication supabase_realtime add table public\.owner_alerts/);
});
