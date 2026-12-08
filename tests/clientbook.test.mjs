/* Tests for clientbook.js — the clients and the journey.
   A fake `sb` stands in for Supabase: a chainable query builder over a table of
   canned answers (the set-up in tests/channels-api.test.mjs). No network, no DOM
   beyond the few things the screens touch.
   Run with:  node --test tests/clientbook.test.mjs   (or npm test) */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = globalThis;

/* ───────────── fake Supabase ───────────── */
let calls, tables;
function builder(table){
  const call = {table, op:'select', filters:[], order:null, limit:null, payload:null, single:false, maybe:false, cols:null, opts:null};
  calls.push(call);
  const b = {
    select(c){ call.cols = c; return b },
    insert(p){ call.op='insert'; call.payload=p; return b },
    update(p){ call.op='update'; call.payload=p; return b },
    upsert(p,o){ call.op='upsert'; call.payload=p; call.opts=o; return b },
    delete(){ call.op='delete'; return b },
    eq(k,v){ call.filters.push(['eq',k,v]); return b },
    in(k,v){ call.filters.push(['in',k,v]); return b },
    is(k,v){ call.filters.push(['is',k,v]); return b },
    order(k,o){ call.order=[k,o]; return b },
    limit(n){ call.limit=n; return b },
    single(){ call.single=true; return b },
    maybeSingle(){ call.maybe=true; return b },
    then(res,rej){
      const h = tables[table + '.' + call.op];
      let out = typeof h === 'function' ? h(call) : (h || {data:[], error:null});
      if ((call.single || call.maybe) && out && Array.isArray(out.data)) {
        out = out.data.length ? {data:out.data[0], error:null}
            : call.maybe ? {data:null, error:null}
            : {data:null, error:{message:'no rows'}};
      }
      return Promise.resolve(out).then(res, rej);
    },
  };
  return b;
}
/* rpc: recorded, and answered by tables['rpc.<name>'] when a test sets one. */
let rpcs = [];
const fakeSb = {from: builder, rpc: async (name, args) => {
  rpcs.push({name, args});
  const h = tables['rpc.' + name];
  return typeof h === 'function' ? h(args) : (h || {data:null, error:null});
}};
globalThis.sb = fakeSb;

/* the few shell globals the screens reach for */
const fields = {};
const toasts = [];
globalThis.esc = (s) => String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
globalThis.val = (id) => String(fields[id] == null ? '' : fields[id]).trim();
globalThis.errEl = (id,msg) => { fields['err:'+id] = msg; return false };
globalThis.emptyState = (icon,title,sub,btn,action) =>
  `<div class="card"><div class="empty"><h3>${title}</h3><p>${sub}</p>${btn?`<button class="btn" onclick="${action}">${btn}</button>`:''}</div></div>`;
globalThis.toast = (m) => { toasts.push(m) };
globalThis.openModal = (h) => { fields.modal = h };
globalThis.closeModal = () => { fields.modal = null };

/* finance.js first, as in index.html: Paid on a client's page goes through fnMarkInvoicePaid. */
vm.runInThisContext(fs.readFileSync(path.join(root, 'core.js'), 'utf8'), { filename: 'core.js' });
vm.runInThisContext(fs.readFileSync(path.join(root, 'finance.js'), 'utf8'), {filename:'finance.js'});
vm.runInThisContext(fs.readFileSync(path.join(root, 'clientbook.js'), 'utf8'), {filename:'clientbook.js'});

/* ───────────── fixtures ───────────── */
const PLANS = [
  {plan:'starter', label:'Core',       calls_promised:10, monthly_fee:3500,  three_month_fee:3150, is_recurring:true, extra_call_fee:400},
  {plan:'growth',  label:'Growth',     calls_promised:20, monthly_fee:6000,  three_month_fee:5400, is_recurring:true, extra_call_fee:350},
  {plan:'scale',   label:'Enterprise', calls_promised:40, monthly_fee:11000, three_month_fee:9900, is_recurring:true, extra_call_fee:325},
];
const client = (o={}) => ({
  id:'c1', company:'Stone Roofing', contact_name:'Sam Stone', contact_email:'sam@stone.test',
  website:'stone.test', plan:'growth', term:'monthly', calls_promised:10, monthly_fee:3000,
  stage:'live', owner_id:'u1',
  created_at:'2026-09-01T10:00:00Z', updated_at:'2026-11-01T10:00:00Z', ...o,
});
const month = (o={}) => ({
  client_id:'c1', month_id:'m1', month_no:2, starts_on:'2026-11-01', ends_on:'2026-11-30',
  calls_promised:10, calls_delivered:4, days_left:6, verdict:'open', refund_due:0, ...o,
});
const shape = (r) => { assert.deepEqual(Object.keys(r).sort(), ['data','error','ok']); return r };
const seen = (table, op) => calls.filter(c => c.table === table && c.op === op);
const writes = () => calls.filter(c => c.op !== 'select');
const text = (h) => String(h).replace(/<[^>]*>/g,' ').replace(/&amp;/g,'&').replace(/&#?[a-z0-9]+;/gi,' ').replace(/\s+/g,' ').trim();

beforeEach(() => {
  calls = []; tables = {}; toasts.length = 0; rpcs = [];
  Object.keys(fields).forEach(k => delete fields[k]);
  globalThis.sb = fakeSb;
  globalThis.authUser = {uid:'u1', name:'Owner', role:'admin'};
  cbForget();
  cbOpenId = null;
});

/* ═════════════ 1. the stages, in order, one at a time ═════════════ */

test('the stages are the journey, in order', () => {
  assert.deepEqual(CB_STAGE_KEYS, ['enquiry','booked','won','onboarding','live','at_risk','ended']);
  assert.equal(cbStageIndex('enquiry'), 0);
  assert.equal(cbStageIndex('ended'), 6);
  assert.equal(cbStageIndex('sending'), -1, 'a stage the hub does not know');
  /* every stage has a label and a plain meaning */
  CB_STAGES.forEach(([k,label,meaning]) => {
    assert.ok(label && /^[A-Z]/.test(label), k + ' has a label');
    assert.ok(meaning && /\.$/.test(meaning), k + ' says what it means');
  });
  /* one step either way, and nowhere past the ends */
  assert.equal(cbStageAfter('won'), 'onboarding');
  assert.equal(cbStageBefore('won'), 'booked');
  assert.equal(cbStageAfter('ended'), null);
  assert.equal(cbStageBefore('enquiry'), null);
});

test('cbMoveStage moves one stage and writes all three rows', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['clients.update'] = (c) => ({data:[{...client({stage:'onboarding'}), ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[{id:7, ...c.payload}], error:null});
  tables['client_events.insert'] = (c) => ({data:[{id:11, ...c.payload}], error:null});

  const r = shape(await cbMoveStage('c1', 'onboarding', 'Inputs agreed on the call'));
  assert.equal(r.ok, true);
  assert.equal(r.error, '');
  assert.equal(r.data.warning, '', 'the whole trail saved');

  /* the clients row */
  const up = seen('clients','update');
  assert.equal(up.length, 1);
  assert.equal(up[0].payload.stage, 'onboarding');
  assert.deepEqual(up[0].filters, [['eq','id','c1']]);

  /* the stage history, with where it came from */
  const hist = seen('client_stage_history','insert');
  assert.equal(hist.length, 1);
  assert.equal(hist[0].payload.client_id, 'c1');
  assert.equal(hist[0].payload.from_stage, 'won');
  assert.equal(hist[0].payload.to_stage, 'onboarding');
  assert.equal(hist[0].payload.by_profile, 'u1');
  assert.equal(hist[0].payload.note, 'Inputs agreed on the call');

  /* and the line in their history */
  const ev = seen('client_events','insert');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payload.area, 'stage');
  assert.equal(ev[0].payload.event, 'moved');
  assert.deepEqual(ev[0].payload.detail, {from:'won', to:'onboarding', note:'Inputs agreed on the call'});
});

test('a move that skips a stage is refused, in a plain sentence, and writes nothing', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});

  const r = shape(await cbMoveStage('c1', 'live', 'they are ready'));
  assert.equal(r.ok, false);
  assert.equal(r.data, null);
  assert.equal(r.error, 'Stone Roofing is at Won. Moving them to Live would skip Onboarding. Move them one stage at a time.');
  /* a plain sentence: no codes, no jargon, no stage keys */
  assert.ok(!/at_risk|[{}]|PGRST|undefined/.test(r.error));
  assert.deepEqual(writes(), [], 'nothing was written');

  /* two stages at once, and the far end */
  tables['clients.select'] = () => ({data:[client({stage:'enquiry'})], error:null});
  const far = await cbMoveStage('c1','onboarding');
  assert.equal(far.ok, false);
  assert.match(far.error, /would skip Call booked and Won\. Move them one stage at a time\.$/);
  assert.deepEqual(writes(), []);
});

test('going back one stage is fine; skipping backwards is not', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'live'})], error:null});
  tables['clients.update'] = (c) => ({data:[{...client(), ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});

  assert.equal((await cbMoveStage('c1','onboarding','inputs were wrong')).ok, true, 'one step back');

  calls = [];
  const back = await cbMoveStage('c1','booked');
  assert.equal(back.ok, false);
  assert.match(back.error, /back to Call booked would skip Won and Onboarding/);
  assert.deepEqual(writes(), []);
});

test('cbMoveStage refuses a stage that does not exist, a stage they are already at, and no client', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'live'})], error:null});

  const bad = await cbMoveStage('c1','sending');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^There is no stage called "sending"\./);
  assert.match(bad.error, /Enquiry, Call booked, Won, Onboarding, Live, At risk and Ended/);

  const same = await cbMoveStage('c1','live');
  assert.equal(same.ok, false);
  assert.equal(same.error, 'Stone Roofing is already at Live.');

  assert.match((await cbMoveStage('', 'live')).error, /Which client/);
  assert.deepEqual(writes(), []);

  tables['clients.select'] = () => ({data:[], error:null});
  assert.equal((await cbMoveStage('c1','live')).error, 'That client is not in the book.');
});

test('moving to Ended dates it and keeps the reason; moving back off Ended clears both', async () => {
  tables['clients.update'] = (c) => ({data:[{...client(), ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});

  tables['clients.select'] = () => ({data:[client({stage:'at_risk'})], error:null});
  assert.equal((await cbMoveStage('c1','ended','They sold the business')).ok, true);
  let p = seen('clients','update')[0].payload;
  assert.match(p.ended_on, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(p.end_reason, 'They sold the business');

  calls = [];
  tables['clients.select'] = () => ({data:[client({stage:'ended', ended_on:'2026-11-01'})], error:null});
  assert.equal((await cbMoveStage('c1','at_risk','they came back')).ok, true);
  p = seen('clients','update')[0].payload;
  assert.equal(p.ended_on, null);
  assert.equal(p.end_reason, null);
});

test('a move still counts when the trail cannot be written, and says so', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['clients.update'] = (c) => ({data:[{...client(), ...c.payload}], error:null});
  tables['client_stage_history.insert'] = () => ({data:null, error:{message:'history is full'}});
  tables['client_events.insert'] = () => ({data:null, error:{message:'nope'}});

  const r = await cbMoveStage('c1','onboarding');
  assert.equal(r.ok, true);
  assert.equal(r.data.history, null);
  assert.equal(r.data.warning, 'Moved to Onboarding, but the stage history and their history could not be written down.');
});

test('a database error on the move comes back as its own words, and nothing else is written', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['clients.update'] = () => ({data:null, error:{message:'Only approved staff can change a client.'}});
  const r = await cbMoveStage('c1','onboarding');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Only approved staff can change a client.');
  assert.equal(seen('client_stage_history','insert').length, 0);
});

/* ═════════════ 2. cbAddClient takes its price from plan_prices ═════════════ */

test('cbAddClient takes the fee and the promise from plan_prices — never from the form', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  tables['clients.insert'] = (c) => ({data:[{id:'new1', ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});

  const r = shape(await cbAddClient({
    company:'Harbor Co', contactName:'Pat Lee', contactEmail:'pat@harbor.test',
    plan:'growth', term:'monthly',
    /* a price pushed in by hand must be ignored */
    monthly_fee: 99999, monthlyFee: 99999, calls_promised: 1,
  }));
  assert.equal(r.ok, true);
  const p = seen('clients','insert')[0].payload;
  assert.equal(p.monthly_fee, 6000, 'Growth monthly, straight from plan_prices');
  assert.equal(p.calls_promised, 20);
  assert.equal(p.plan, 'growth');
  assert.equal(p.term, 'monthly');
  assert.equal(p.stage, 'won', 'a new client starts at Won');
  /* nothing from the form leaked into the money */
  assert.ok(!JSON.stringify(p).includes('99999'));

  /* the 3-month term takes the 3-month price from the same row */
  calls = [];
  await cbAddClient({company:'Harbor Co', contactName:'Pat Lee', contactEmail:'pat@harbor.test', plan:'growth', term:'3month'});
  assert.equal(seen('clients','insert')[0].payload.monthly_fee, 5400);
  assert.equal(seen('clients','insert')[0].payload.term, '3month');

  /* a plan with no 3-month price falls back to its monthly one */
  calls = [];
  tables['plan_prices.select'] = () => ({data:[{plan:'starter', label:'Starter', calls_promised:5, monthly_fee:1500, three_month_fee:null, is_recurring:true}], error:null});
  await cbAddClient({company:'Solo', contactName:'A B', contactEmail:'a@b.test', plan:'starter', term:'3month'});
  assert.equal(seen('clients','insert')[0].payload.monthly_fee, 1500);
  assert.equal(seen('clients','insert')[0].payload.calls_promised, 5);
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});

  calls = [];
  /* a plan nobody has heard of is told what the plans are */
  const unknown = await cbAddClient({company:'Old Co', contactName:'A B', contactEmail:'a@b.test', plan:'platinum', term:'monthly'});
  assert.equal(unknown.error, 'Pick a plan: Core, Growth and Enterprise.');
  assert.equal(seen('clients','insert').length, 0);
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});

  /* every plan on offer prices itself, on both terms, straight from the offer */
  const OFFER = {starter:[10,3500,3150], growth:[20,6000,5400], scale:[40,11000,9900]};
  assert.deepEqual(PLANS.map(x => x.plan), Object.keys(OFFER));
  for (const plan of PLANS) {
    for (const term of ['monthly','3month']) {
      calls = [];
      await cbAddClient({company:'X', contactName:'A B', contactEmail:'a@b.test', plan:plan.plan, term});
      const pay = seen('clients','insert')[0].payload;
      assert.deepEqual([pay.calls_promised, pay.monthly_fee], [OFFER[plan.plan][0], OFFER[plan.plan][term === 'monthly' ? 1 : 2]], plan.plan + ' ' + term);
      assert.ok(!Object.keys(pay).some(k => /credit/i.test(k)), 'no credit of any kind is written');
    }
  }
});

test('cbAddClient writes the first stage line and a line in their history', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  tables['clients.insert'] = (c) => ({data:[{id:'new1', ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});

  await cbAddClient({company:'Harbor Co', contactName:'Pat Lee', contactEmail:'pat@harbor.test', plan:'starter'});
  const h = seen('client_stage_history','insert')[0].payload;
  assert.equal(h.client_id, 'new1');
  assert.equal(h.from_stage, null);
  assert.equal(h.to_stage, 'won');
  const ev = seen('client_events','insert')[0].payload;
  assert.equal(ev.area, 'client');
  assert.equal(ev.event, 'added');
  assert.equal(ev.detail.monthly_fee, 3500);
  assert.equal(ev.detail.from_booking, null);
});

test('cbAddClient can start from a discovery_bookings row and fill the gaps', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  tables['discovery_bookings.select'] = () => ({data:[{id:'b9', company:'Ridgeline IT', name:'Dana Whitfield', email:'dana@ridgeline.test', website:'ridgeline.test'}], error:null});
  tables['clients.insert'] = (c) => ({data:[{id:'new2', ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});

  const r = await cbAddClient({bookingId:'b9', plan:'scale'});
  assert.equal(r.ok, true);
  const p = seen('clients','insert')[0].payload;
  assert.equal(p.company, 'Ridgeline IT');
  assert.equal(p.contact_name, 'Dana Whitfield');
  assert.equal(p.contact_email, 'dana@ridgeline.test');
  assert.equal(p.website, 'ridgeline.test');
  assert.equal(p.booking_id, 'b9');
  assert.equal(p.monthly_fee, 11000, 'still priced from plan_prices');
  assert.equal(seen('client_stage_history','insert')[0].payload.note, 'Added from their discovery call.');

  /* a booking that is gone */
  tables['discovery_bookings.select'] = () => ({data:[], error:null});
  assert.equal((await cbAddClient({bookingId:'gone', plan:'scale'})).error, 'That booking is not there any more.');
});

test('cbAddClient asks plainly for what is missing, and never guesses a price', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  assert.equal((await cbAddClient({})).error, 'A client needs a company name.');
  assert.equal((await cbAddClient({company:'X'})).error, 'A client needs someone to talk to — add their name.');
  assert.equal((await cbAddClient({company:'X', contactName:'A B'})).error, 'That email address does not look right.');
  assert.equal((await cbAddClient({company:'X', contactName:'A B', contactEmail:'nope@'})).error, 'That email address does not look right.');

  const noPlan = await cbAddClient({company:'X', contactName:'A B', contactEmail:'a@b.test'});
  assert.equal(noPlan.ok, false);
  assert.equal(noPlan.error, 'Pick a plan: Core, Growth and Enterprise.');
  assert.equal(seen('clients','insert').length, 0, 'no client without a price');

  /* no plans at all: say so rather than invent a number */
  tables['plan_prices.select'] = () => ({data:[], error:null});
  const none = await cbAddClient({company:'X', contactName:'A B', contactEmail:'a@b.test', plan:'growth'});
  assert.equal(none.error, 'There are no plans set up yet, so there is no price to put on this client.');
  assert.equal(seen('clients','insert').length, 0);

  /* and if plan_prices itself will not read, nothing is written */
  tables['plan_prices.select'] = () => ({data:null, error:{message:'plan_prices is unreachable.'}});
  assert.equal((await cbAddClient({company:'X', contactName:'A B', contactEmail:'a@b.test', plan:'growth'})).error, 'plan_prices is unreachable.');
  assert.equal(seen('clients','insert').length, 0);
});

/* ═════════════ 3. cbEvent writes one row ═════════════ */

test('cbEvent writes exactly one client_events row', async () => {
  tables['client_events.insert'] = (c) => ({data:[{id:1, at:'2026-11-22T10:00:00Z', ...c.payload}], error:null});

  const r = shape(await cbEvent('c1', 'meeting', 'held', {meetingId:'m7', minutes:30}));
  assert.equal(r.ok, true);
  const ins = seen('client_events','insert');
  assert.equal(ins.length, 1, 'one row, once');
  assert.deepEqual(ins[0].payload, {client_id:'c1', area:'meeting', event:'held', detail:{meetingId:'m7', minutes:30}});
  assert.equal(calls.length, 1, 'and it reads nothing first');
});

test('cbEvent never leaves detail null, whatever it is given', async () => {
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});
  const detail = async (d) => { calls = []; await cbEvent('c1','x','y',d); return seen('client_events','insert')[0].payload.detail };
  assert.deepEqual(await detail(undefined), {});
  assert.deepEqual(await detail(null), {});
  assert.deepEqual(await detail(''), {});
  assert.deepEqual(await detail('a note'), {note:'a note'});
  assert.deepEqual(await detail(['a']), {note:'a'});
  assert.deepEqual(await detail({a:1}), {a:1});
});

test('cbEvent says what is missing and writes nothing', async () => {
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});
  assert.match((await cbEvent('', 'a', 'b')).error, /Which client/);
  assert.equal((await cbEvent('c1','','b')).error, 'An event needs to say which part of Aviance OS it came from.');
  assert.equal((await cbEvent('c1','a','')).error, 'An event needs a name.');
  assert.deepEqual(writes(), []);
  /* a database error comes back whole, and never throws */
  tables['client_events.insert'] = () => { throw new Error('the table is gone') };
  const r = await cbEvent('c1','a','b');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'the table is gone');
});

/* ═════════════ 4. the screens, with zero rows ═════════════ */

test('viewClients renders with zero rows and offers the one thing to do', async () => {
  tables['clients.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  const h = viewClients();
  assert.ok(h && typeof h === 'string');
  assert.match(text(h), /No clients yet/);
  assert.match(text(h), /the journey starts at Won/);
  assert.match(h, /onclick="cbOpenAdd\(\)"/);
  /* nothing broken, no stray undefined / NaN anywhere */
  assert.ok(!/undefined|NaN|\[object/.test(h), h.slice(0,400));
});

test('viewClient renders with zero rows: no months, no inputs, no history', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_events.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  await cbLoadOne('c1', true);
  cbOpenId = 'c1';
  const h = viewClient();
  assert.ok(!/undefined|NaN|\[object/.test(h), 'nothing missing shows as a hole');
  const t = text(h);
  assert.match(t, /Stone Roofing/);
  assert.match(t, /No month has opened yet/);
  assert.match(t, /Nothing has happened yet/);
  assert.match(t, /Nothing yet\./, 'their ICP and inputs');
  assert.match(t, /Where are they\?/, 'the stage mover is there');
  /* one stage either way from Live, and no way to skip */
  assert.match(h, /onclick="cbDoMove\(&quot;c1&quot;,&quot;at_risk&quot;\)"/);
  assert.match(h, /onclick="cbDoMove\(&quot;c1&quot;,&quot;onboarding&quot;\)"/);
  assert.ok(!/cbDoMove\(&quot;c1&quot;,&quot;ended&quot;\)/.test(h), 'Ended is two stages away');

  /* the anchors other screens will hang off, and nothing written for them */
  for (const id of ['cbMeetings','cbOutreach','cbHandover']) {
    assert.ok(h.includes('id="' + id + '"'), id + ' anchor');
    assert.ok(h.includes('<section class="card cb-slot" id="' + id + '" data-cb-client="c1"></section>'), id + ' is left empty');
  }
  /* cbPeople and cbCalendar are this file's own now: who holds a portal login,
     and their connected calendar. With no rows they say so rather than sitting
     empty, and neither invents a seat number. */
  assert.ok(h.includes('id="cbPeople"'), 'cbPeople anchor');
  assert.ok(h.includes('id="cbCalendar"'), 'cbCalendar anchor');
  assert.match(t, /Who can sign in/);
  assert.match(t, /Their calendar/);
  /* the invoices block is drawn for the owner, and says so when there are none */
  assert.ok(h.includes('id="cbInvoices"'), 'cbInvoices anchor');
  assert.match(t, /No invoice yet/);
});

test('viewClient on a client that is not there says so instead of breaking', async () => {
  tables['clients.select'] = () => ({data:[], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_events.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadOne('ghost', true);
  cbOpenId = 'ghost';
  assert.match(text(viewClient()), /That client is not here/);
  cbOpenId = null;
  assert.match(text(viewClient()), /No client chosen/);
});

test('viewNeedsYou renders with zero rows', async () => {
  tables['clients.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  assert.match(text(viewNeedsYou()), /Nothing to do/);
});

test('every screen escapes what a client typed', async () => {
  const nasty = '<img src=x onerror=alert(1)>';
  tables['clients.select'] = () => ({data:[client({company:nasty, contact_name:nasty, notes:nasty})], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[month({calls_delivered:0})], error:null});
  tables['client_events.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  await cbLoadOne('c1', true);
  cbOpenId = 'c1';
  for (const h of [viewClients(), viewNeedsYou(), viewClient()]) {
    assert.ok(!h.includes('<img'), 'no raw tag got through');
    assert.ok(h.includes('&lt;img'), 'it is shown as words');
  }
});

test('the screens are pure view functions: given an id they draw, and never navigate', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_events.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadOne('c1', true);

  /* the shell calls viewClient(currentClientId) as a view fn. It must draw that
     client and call nothing back, or the view would draw itself for ever. */
  const rendered = [];
  globalThis.render = (v) => { rendered.push(v) };
  globalThis.views = {clients:{}, client:{}, needsYou:{}};
  try {
    cbOpenId = null;
    const h = viewClient('c1');
    assert.match(text(h), /Stone Roofing/, 'it drew the client it was handed');
    assert.deepEqual(rendered, [], 'and navigated nowhere');
    /* the shell may also hand it nothing but currentClientId */
    cbOpenId = null;
    globalThis.currentClientId = 'c1';
    assert.match(text(viewClient()), /Stone Roofing/);
    assert.deepEqual(rendered, []);
    /* and the lists do not navigate when they are merely drawn */
    await cbLoadAll(true);
    viewClients(); viewNeedsYou();
    assert.deepEqual(rendered, []);
  } finally {
    delete globalThis.render; delete globalThis.views; delete globalThis.currentClientId;
  }
});

test('a row opens its client through the shell, not by drawing a view', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);

  const h = viewClients();
  assert.match(h, /onclick="cbGo\(&quot;c1&quot;\)"/, 'rows go through cbGo');
  assert.ok(!/onclick="viewClient\(/.test(h), 'a row never calls a view function');

  /* cbGo hands the id to the shell when the shell is there */
  const opened = [];
  globalThis.openClient = (id) => { opened.push(id) };
  try { cbGo('c1'); assert.deepEqual(opened, ['c1']); assert.equal(cbOpenId, 'c1'); }
  finally { delete globalThis.openClient }

  /* and on its own it remembers the id and asks for the page */
  const rendered = [];
  globalThis.render = (v) => { rendered.push(v) };
  try { cbGo('c2'); assert.equal(cbOpenId, 'c2'); assert.deepEqual(rendered, ['client']); }
  finally { delete globalThis.render }
});

/* ═════════════ 5. viewNeedsYou picks up a short month ═════════════ */

test('viewNeedsYou picks up a month running short, with the shortfall and the money', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:[month()], error:null});  // 4 of 10, 6 days left
  tables['client_profiles.select'] = () => ({data:[{client_id:'c1', signed_off_at:'2026-10-01T00:00:00Z'}], error:null});
  tables['client_stage_history.select'] = () => ({data:[{client_id:'c1', to_stage:'live', at:'2026-11-01T10:00:00Z'}], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[{id:'u1', name:'Nimal Perera'}], error:null});

  await cbLoadAll(true);
  const t = text(viewNeedsYou());
  assert.match(t, /1 thing needs a person, across 1 client/);
  assert.match(t, /Stone Roofing/);
  assert.match(t, /Month 2 is 6 calls short with 6 days left/);
  assert.match(t, /\$3,000 at stake/, 'month two is one month of the fee');

  /* the same client shows up on the main screen, marked and sorted to the front */
  const h = viewClients();
  assert.match(h, /class="cb-row urgent"/);
  assert.match(text(h), /Need a person 1/);
  assert.match(text(h), /At stake \$3,000/);
  assert.match(text(h), /4 of 10/);
  assert.match(text(h), /6 calls short/);
  assert.match(text(h), /6 days left/);
  assert.match(text(h), /Nimal Perera/, 'who looks after them');
});

test('month one at stake is double the fee; a month on track is nothing at stake', () => {
  const c = client();
  assert.equal(cbStake(c, month({month_no:1, calls_delivered:4})), 6000, 'month one: double');
  assert.equal(cbStake(c, month({month_no:2, calls_delivered:4})), 3000, 'later: that month');
  assert.equal(cbStake(c, month({calls_delivered:10})), 0, 'promise met');
  assert.equal(cbStake(c, month({calls_delivered:12})), 0, 'over the promise');
  assert.equal(cbStake(c, null), 0, 'no month open');
  /* a settled month carries its own refund, and the view's own number always wins */
  assert.equal(cbStake(c, month({verdict:'missed', refund_due:6000})), 6000);
  assert.equal(cbStake(c, month({verdict:'hit', calls_delivered:10, refund_due:0})), 0);
  assert.equal(cbStake(c, month({at_risk:1234})), 1234);
});

test('a month only shouts when it is both short and nearly over', () => {
  assert.equal(cbMonthWarns(month({days_left:6, calls_delivered:4})), true);
  assert.equal(cbMonthWarns(month({days_left:25, calls_delivered:4})), false, 'plenty of time');
  assert.equal(cbMonthWarns(month({days_left:2, calls_delivered:10})), false, 'promise already met');
  assert.equal(cbMonthWarns(month({days_left:2, verdict:'missed'})), false, 'settled, finance owns it');
  assert.equal(cbMonthWarns(month({days_left:25, calls_delivered:4, warn_now:true})), true, 'the view may say so itself');
  assert.equal(cbMonthWarns(null), false);
});

test('viewNeedsYou picks up inputs not signed off, a stage sitting too long and an unanswered request', async () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  tables['clients.select'] = () => ({data:[
    client({id:'a', company:'A Co', stage:'onboarding'}),
    client({id:'b', company:'B Co', stage:'live'}),
  ], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_profiles.select'] = () => ({data:[{client_id:'b', signed_off_at:'2026-01-01T00:00:00Z'}], error:null});
  /* A Co moved into Onboarding 40 days ago — 14 is the usual */
  tables['client_stage_history.select'] = () => ({data:[
    {client_id:'a', to_stage:'onboarding', at:'2026-10-13T10:00:00Z'},
    {client_id:'b', to_stage:'live', at:'2026-11-20T10:00:00Z'},
  ], error:null});
  tables['client_requests.select'] = () => ({data:[{id:'r1', client_id:'b', subject:'Can we change the ICP?', status:'open'}], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  await cbLoadAll(true);
  const rows = cbRows(cb.clients, {standing:cb.standing, owners:cb.owners, history:cb.history, requests:cb.requests, profiles:cb.profiles, now});
  const a = rows.find(r => r.id === 'a'), b = rows.find(r => r.id === 'b');

  assert.deepEqual(a.flags.map(f => f.code), ['inputs','stuck']);
  assert.match(a.flags[0].text, /no ICP or inputs yet/);
  assert.match(a.flags[1].text, /Sitting at Onboarding for 40 days — 14 days is the usual\./);
  assert.deepEqual(b.flags.map(f => f.code), ['request']);
  assert.match(b.flags[0].text, /An unanswered request: Can we change the ICP\?\./);

  /* the one request filter the portal cares about */
  const req = seen('client_requests','select')[0];
  assert.deepEqual(req.filters, [['in','status',['open','in_progress']]]);

  const t = text(cbRenderNeeds(rows));
  assert.match(t, /3 things need a person, across 2 clients/);
  /* Live has no sitting limit — nobody is ever "stuck" at Live */
  assert.equal(cbStageLimit('live'), 0);
});

test('a client with nothing wrong is not on the needs list, and says so on their page', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:[month({calls_delivered:10})], error:null});
  tables['client_profiles.select'] = () => ({data:[{client_id:'c1', signed_off_at:'2026-10-01T00:00:00Z'}], error:null});
  tables['client_stage_history.select'] = () => ({data:[{client_id:'c1', to_stage:'live', at:new Date().toISOString()}], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  await cbLoadAll(true);
  const rows = cbRows(cb.clients, {standing:cb.standing, owners:cb.owners, history:cb.history, requests:cb.requests, profiles:cb.profiles});
  assert.equal(rows[0].needs, 0);
  assert.match(text(cbRenderNeeds(rows)), /Nothing is behind/);
  assert.match(text(cbRenderFlags(rows[0])), /Nothing here needs you today/);
});

test('a load that lands redraws whichever of the three screens is open — and nothing else', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  assert.deepEqual(CB_VIEWS, ['clients','client','needsYou'], 'the shell names these three');
  const rendered = [];
  globalThis.render = (v) => { rendered.push(v) };
  try {
    for (const v of CB_VIEWS) {
      rendered.length = 0;
      globalThis.currentView = v;
      cbPaint();
      assert.deepEqual(rendered, [v], v + ' is redrawn');
    }
    /* somebody else's screen is left alone */
    rendered.length = 0;
    globalThis.currentView = 'outreach';
    cbPaint();
    assert.deepEqual(rendered, []);
  } finally { delete globalThis.render; delete globalThis.currentView }
});

/* ═════════════ 6. the list, grouped by stage ═════════════ */

test('the main screen groups by stage in journey order, trouble first inside each group', async () => {
  tables['clients.select'] = () => ({data:[
    client({id:'1', company:'Zed Live Fine',  stage:'live'}),
    client({id:'2', company:'Acme Live Short', stage:'live'}),
    client({id:'3', company:'Won Co',          stage:'won'}),
    client({id:'4', company:'Old Co',          stage:'ended'}),
    client({id:'5', company:'Legacy Co',       stage:'sending'}),
  ], error:null});
  tables['v_month_standing.select'] = () => ({data:[month({client_id:'2'})], error:null});
  tables['client_profiles.select'] = () => ({data:[
    {client_id:'1', signed_off_at:'2026-01-01T00:00:00Z'}, {client_id:'2', signed_off_at:'2026-01-01T00:00:00Z'},
  ], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  const rows = cbRows(cb.clients, {standing:cb.standing, owners:cb.owners, history:cb.history, requests:cb.requests, profiles:cb.profiles});

  const g = cbGroups(rows);
  assert.deepEqual(g.map(x => x.label), ['Won','Live','Ended','Stage not set'], 'journey order, empty stages left out');
  assert.deepEqual(g.find(x => x.key === 'live').rows.map(r => r.company), ['Acme Live Short','Zed Live Fine'], 'the short month first');

  const h = viewClients();
  assert.ok(text(h).indexOf('Won Co') < text(h).indexOf('Zed Live Fine'), 'Won before Live');
  assert.match(text(h), /Clients 5/);
  assert.match(text(h), /Stage not set 1/, 'an unknown stage is still shown');
});

test('the main screen says when only part of it could be read, and still draws', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:null, error:{message:'the view is gone'}});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:null, error:{message:'nope'}});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  const t = text(viewClients());
  assert.match(t, /Showing the clients, but their months and their requests could not be read just now\./);
  assert.match(t, /Stone Roofing/, 'the list is still there');
});

test('when the clients themselves will not read, the screen says so in plain words', async () => {
  tables['clients.select'] = () => ({data:null, error:{message:'You are not approved yet.'}});
  const r = await cbLoadAll(true);
  assert.equal(r.ok, false);
  assert.match(text(viewClients()), /You are not approved yet\./);
});

/* ═════════════ 7. the buttons ═════════════ */

test('cbDoMove shows the refusal where the person is looking and leaves the page alone', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'booked'})], error:null});
  fields.cbMoveNote = 'they are ready';
  const r = await cbDoMove('c1','onboarding');
  assert.equal(r.ok, false);
  assert.match(fields['err:cbMoveErr'], /would skip Won/);
  assert.deepEqual(toasts, [], 'nothing is announced that did not happen');
  assert.deepEqual(writes(), []);
});

test('Live is never reached from the stage mover: the journey opens month one, this would not', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'onboarding'})], error:null});
  const r = await cbDoMove('c1','live');
  assert.equal(r.ok, false);
  assert.match(fields['err:cbMoveErr'], /Mark the Live step done there/);
  assert.deepEqual(writes(), [], 'no stage written, so no client sits Live with no month one');
});

test('Ending asks once, and a no leaves the client exactly as they were', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'live'})], error:null});
  const asked = [];
  globalThis.confirm = (q) => { asked.push(q); return false; };
  try {
    const r = await cbDoMove('c1','ended');
    assert.equal(r.ok, false);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /This cannot be undone/);
    assert.match(asked[0], /refund/);
    assert.deepEqual(writes(), [], 'a declined ending locks nothing and raises nothing');
  } finally { delete globalThis.confirm; }
});

test('cbDoMove passes the note along and toasts the move', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['clients.update'] = (c) => ({data:[{...client(), ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_events.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  fields.cbMoveNote = 'Inputs agreed on the call';
  const r = await cbDoMove('c1','onboarding');
  assert.equal(r.ok, true);
  assert.equal(seen('client_stage_history','insert')[0].payload.note, 'Inputs agreed on the call');
  assert.deepEqual(toasts, ['Moved to Onboarding']);
});

test('the add form offers the real plans and their real prices, and saves what was typed', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  tables['clients.insert'] = (c) => ({data:[{id:'new3', ...c.payload}], error:null});
  tables['client_stage_history.insert'] = (c) => ({data:[c.payload], error:null});
  tables['client_events.insert'] = (c) => ({data:[c.payload], error:null});
  tables['clients.select'] = () => ({data:[], error:null});
  tables['v_month_standing.select'] = () => ({data:[], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});

  const form = await cbOpenAdd();
  assert.match(text(form), /Core — 10 calls a month, \$3,500 a month Growth — 20 calls a month, \$6,000 a month Enterprise — 40 calls a month, \$11,000 a month/);
  /* the Launch Month is offered, priced once, with no call target */
  tables['plan_prices.select'] = () => ({data:[{plan:'pilot', label:'Launch Month', calls_promised:0, monthly_fee:1000, three_month_fee:0}].concat(PLANS), error:null});
  const withPilot = await cbOpenAdd();
  assert.equal((withPilot.match(/<option value="(pilot|starter|growth|scale)"/g) || []).length, 4);
  assert.match(text(withPilot), /Launch Month — 30 days to find the copy, \$1,000 once \(live by day 14 or twice the fee back\)/);
  /* an old label in the database never reaches the screen: the name is the code's */
  tables['plan_prices.select'] = () => ({data:[{plan:'pilot', label:'The $500 Pilot', calls_promised:2, monthly_fee:500, three_month_fee:0}].concat(PLANS), error:null});
  assert.doesNotMatch(text(await cbOpenAdd()), /Pilot|Starter|Scale/);
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  assert.ok(!/99|hard/.test(form.replace(/\$[\d,]+/g,'')), 'no price typed into the markup');
  /* and there is ONE filter, not two: cbPlans is finance.js's fnPlans, so the
     only place a plan code is checked against what is on offer is finance.js.
     Two copies of this filter is how a withdrawn plan comes back on one screen. */
  tables['plan_prices.select'] = () => ({data:PLANS.concat([{plan:'platinum', label:'Made up', calls_promised:2, monthly_fee:300}]), error:null});
  const only = await cbPlans();
  assert.deepEqual(only.data.map(p => p.plan), ['starter','growth','scale'], 'cbPlans hands on the offered plans only');
  assert.equal(cbPlans.toString().replace(/\s+/g,' '), 'async function cbPlans(){ return fnPlans() }');
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});

  Object.assign(fields, {cbAddCo:'Harbor Co', cbAddName:'Pat Lee', cbAddEmail:'pat@harbor.test', cbAddSite:'harbor.test', cbAddPlan:'growth', cbAddTerm:'3month'});
  const r = await cbSaveAdd();
  assert.equal(r.ok, true);
  const p = seen('clients','insert')[0].payload;
  assert.equal(p.company, 'Harbor Co');
  assert.equal(p.monthly_fee, 5400);
  assert.equal(fields.modal, null, 'the form closed');
  assert.deepEqual(toasts, ['Harbor Co is in the book']);

  /* a refusal stays on the form */
  toasts.length = 0; fields.cbAddEmail = 'nope';
  assert.equal((await cbSaveAdd()).ok, false);
  assert.match(fields['err:cbAddErr'], /email address does not look right/);
  assert.deepEqual(toasts, []);
});

/* ═════════════ 8. the plumbing, and the history in words ═════════════ */

test('every data function answers {ok,data,error} and never throws', async () => {
  const boom = () => { throw new Error('the database fell over') };
  ['clients.select','client_events.insert','client_events.select','plan_prices.select','v_month_standing.select','client_profiles.select','client_stage_history.select','profiles.select','client_requests.select']
    .forEach(k => { tables[k] = boom });
  for (const fn of [
    () => cbClients(), () => cbClient('c1'), () => cbProfile('c1'), () => cbStageHistory('c1'),
    () => cbEvents('c1'), () => cbStanding({}), () => cbPlans(),
    () => cbOwners(), () => cbOpenRequests('c1'), () => cbEvent('c1','a','b'),
    () => cbMoveStage('c1','live'), () => cbAddClient({company:'X', contactName:'A B', contactEmail:'a@b.test', plan:'growth'}),
  ]) {
    const r = shape(await fn());
    assert.equal(r.ok, false);
    assert.ok(r.error && !/\[object|undefined/.test(r.error), r.error);
  }
  /* and an empty read is empty, not an error */
  tables['clients.select'] = () => ({data:null, error:null});
  const empty = await cbClients();
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.data, []);
});

test('the history reads as dated sentences, whoever wrote the line', () => {
  assert.equal(cbEventWords({area:'stage', event:'moved', detail:{from:'won', to:'onboarding', note:'Inputs agreed'}}),
    'Moved from Won to Onboarding — Inputs agreed');
  assert.equal(cbEventWords({area:'stage', event:'moved', detail:{to:'won'}}), 'Moved to Won');
  assert.equal(cbEventWords({area:'client', event:'added', detail:{plan:'growth'}}), 'Added as a client on the Growth plan.');
  assert.equal(cbEventWords({area:'client', event:'added', detail:{plan:'pilot'}}), 'Added as a client on the Launch Month.');
  assert.equal(cbEventWords({area:'client', event:'added', detail:{}}), 'Added as a client.', 'no plan on the line: no "the  plan"');
  /* another module's line: its own words when it gave any */
  assert.equal(cbEventWords({area:'invoice', event:'sent', detail:{words:'Invoice AV-2026-11 sent for $3,000.'}}), 'Invoice AV-2026-11 sent for $3,000.');
  assert.equal(cbEventWords({area:'meeting', event:'no_show', detail:{note:'Sam did not join'}}), 'no show — Sam did not join');
  assert.equal(cbEventWords({area:'outreach', event:'campaign_started', detail:{}}), 'campaign started');
  const h = cbRenderHistory([{at:'2026-11-20T10:00:00Z', area:'stage', event:'moved', detail:{to:'live'}}]);
  assert.match(text(h), /20 Nov( 2026)? stage Moved to Live/, 'the year shows once it is not this year');
});

test('the small words a person reads', () => {
  assert.equal(cbUsd(3000), '$3,000');
  assert.equal(cbUsd(null), '$0');
  assert.equal(cbDays(1), '1 day');
  assert.equal(cbDays(6), '6 days');
  assert.equal(cbDays(0), 'today');
  assert.equal(cbList(['Won']), 'Won');
  assert.equal(cbList(['Won','Onboarding']), 'Won and Onboarding');
  assert.equal(cbList(['A','B','C']), 'A, B and C');
  assert.match(cbDate('2026-11-20'), /^20 Nov( 2026)?$/);
  assert.equal(cbDate(null), '—');
  assert.equal(cbDate('not a date'), '—');
  assert.equal(cbStageLabel('at_risk'), 'At risk');
  assert.equal(cbStageLabel('sending'), 'sending', 'an unknown stage still reads as something');
  assert.equal(cbPossessive('Stone Roofing'), "Stone Roofing's");
  assert.equal(cbPossessive('Jones'), "Jones'");
});

/* ═════════════ invoices on the client's own page, and Paid ═════════════ */

const INVOICES = [
  {id:'i-1', client_id:'c1', number:'AV-2026-0007', amount:2700, status:'sent',    due_on:'2026-11-30', issued_on:'2026-11-23'},
  {id:'i-2', client_id:'c1', number:'AV-2026-0003', amount:300,  status:'paid',    due_on:'2026-10-10', issued_on:'2026-10-03', paid_at:'2026-10-05T10:00:00Z'},
  {id:'i-3', client_id:'c1', number:'AV-2026-0005', amount:3000, status:'overdue', due_on:'2026-11-01', issued_on:'2026-10-25'},
  {id:'i-4', client_id:'c1', number:'AV-2026-0009', amount:3000, status:'draft',   due_on:'2026-12-30', issued_on:'2026-12-23'},
];

test('cbRenderInvoices: number, amount, status, and Paid only on the ones we are waiting for', () => {
  const h = cbRenderInvoices({id:'c1'}, INVOICES, {admin:true});
  const t = text(h);
  for (const w of ['Invoices', 'AV-2026-0007', '$2,700', 'Sent', 'AV-2026-0003', '$300', 'Paid', 'Overdue', 'Draft']) assert.ok(t.includes(w), 'missing: ' + w);
  assert.ok(h.includes('onclick="cbAskPaid(&quot;c1&quot;,&quot;i-1&quot;)"'), 'a sent invoice has Paid, which asks first');
  assert.ok(h.includes('cbAskPaid(&quot;c1&quot;,&quot;i-3&quot;)'), 'an overdue invoice has Paid');
  assert.ok(!h.includes('cbAskPaid(&quot;c1&quot;,&quot;i-2&quot;)') && !h.includes('cbAskPaid(&quot;c1&quot;,&quot;i-4&quot;)'), 'a paid or draft one has no Paid');
  assert.ok(h.includes('cbViewInvoice(&quot;i-2&quot;)') && h.includes('cbViewInvoice(&quot;i-4&quot;)'), 'every invoice can be viewed');
  assert.equal(h.split('>Resend</button>').length - 1, 2, 'Resend on the two still owed');
  assert.match(t, /Click Paid when their money has arrived/);
  /* nothing owed: no hint about Paid; a paid first invoice says when the welcome went */
  const settled = cbRenderInvoices({id:'c1'}, [{...INVOICES[1], is_first:true}], {admin:true});
  assert.ok(!/Click Paid/.test(text(settled)), text(settled));
  assert.match(text(settled), /Welcome email sent 5 Oct/);
  assert.equal(h.split('>Paid</button>').length - 1, 2);
  assert.ok(!/undefined|NaN|\[object/.test(h));

  /* not the owner: an empty slot, nothing about money */
  const staff = cbRenderInvoices({id:'c1'}, INVOICES, {admin:false});
  assert.equal(staff, '<section class="card cb-slot" id="cbInvoices" data-cb-client="c1"></section>');
  /* zero rows, an error, and a nasty number */
  assert.match(text(cbRenderInvoices({id:'c1'}, [], {admin:true})), /No invoice yet/);
  assert.match(text(cbRenderInvoices({id:'c1'}, [], {admin:true, error:'nope'})), /could not be read/);
  assert.ok(!cbRenderInvoices({id:'c1'}, [{id:'x', number:'<img src=x>', amount:1, status:'sent'}], {admin:true}).includes('<img'));
});

test('only an admin reads invoices; an employee never asks the database for them', async () => {
  tables['invoices.select'] = () => ({data:INVOICES, error:null});
  assert.equal((await cbInvoices('c1')).data.length, 4);
  assert.deepEqual(calls.find(c => c.table === 'invoices').filters, [['eq','client_id','c1']]);
  calls.length = 0;
  globalThis.authUser = {uid:'u2', name:'Staff', role:'employee'};
  const r = await cbInvoices('c1');
  assert.deepEqual(r, {ok:true, data:[], error:''});
  assert.equal(calls.filter(c => c.table === 'invoices').length, 0);
  assert.equal((await cbInvoices('')).ok, false);
});

test('Paid on the client page calls the mark_paid rule, never a table update, and says what happened', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['invoices.select'] = () => ({data:[INVOICES[0]], error:null});
  await cbLoadOne('c1', true);
  cbOpenId = 'c1';
  assert.ok(viewClient().includes('cbAskPaid(&quot;c1&quot;,&quot;i-1&quot;)'), 'a just-won client shows its first invoice with Paid');

  tables['rpc.mark_paid'] = () => ({data:{invoice_id:'i-1', client_id:'c1', welcome_sent:true}, error:null});
  let r = await cbMarkPaid('c1', 'i-1');
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'mark_paid'), [{name:'mark_paid', args:{p_invoice:'i-1', p_via:null}}]);
  assert.equal(calls.filter(c => c.table === 'invoices' && c.op !== 'select').length, 0, 'no direct write to invoices');
  assert.equal(toasts.at(-1), 'Paid. The welcome email and their way in are on their way.');

  tables['rpc.mark_paid'] = () => ({data:{invoice_id:'i-1', client_id:'c1', welcome_sent:false}, error:null});
  await cbMarkPaid('c1', 'i-1');
  assert.equal(toasts.at(-1), 'Marked paid.');

  /* the database's own words are shown as they are */
  tables['rpc.mark_paid'] = () => ({data:null, error:{message:'That invoice is already paid.'}});
  r = await cbMarkPaid('c1', 'i-1');
  assert.deepEqual(r, {ok:false, data:null, error:'That invoice is already paid.'});
  assert.equal(toasts.at(-1), 'That invoice is already paid.');
});

/* ═════════════ dress rehearsal: what a won client is waiting on, and the page's new links ═════════════ */
test('cbWaiting: an unsigned agreement and an unpaid first invoice read as "Waiting on", urgent only once overdue', () => {
  const now = Date.parse('2026-11-24T12:00:00Z');
  const ag = {client_id:'c1', status:'sent'}, inv = {client_id:'c1', status:'sent', due_on:'2026-12-01'};
  const w0 = cbWaiting(client({stage:'won'}), ag, inv, now);
  assert.deepEqual([w0.code, w0.urgent], ['waiting', false]);
  assert.match(w0.text, /^Waiting on: agreement signature · payment \(due 1 Dec( 2026)?\)$/);
  assert.match(cbWaiting(client({stage:'won'}), {status:'signed'}, inv, now).text, /^Waiting on: payment \(due 1 Dec( 2026)?\)$/);
  const late = cbWaiting(client({stage:'onboarding'}), {status:'signed'}, {status:'sent', due_on:'2026-11-20'}, now);
  assert.equal(late.urgent, true); assert.match(late.text, /overdue since 20 Nov/);
  assert.equal(cbWaiting(client({stage:'won'}), {status:'signed'}, {status:'paid'}, now), null);
  assert.equal(cbWaiting(client({stage:'ended'}), ag, inv, now), null, 'an ended client waits on nothing');
  /* and it counts in Need a person */
  const r = cbRow(client({stage:'won', updated_at:new Date(now).toISOString()}), {agreements:{c1:ag}, firstInvoices:{c1:inv}, now});
  assert.ok(r.needs >= 1 && r.flags.some(f => f.code === 'waiting'));
  const page = cbRenderClients([r], {});
  assert.match(text(page), /Need a person 0/, "waiting on the client (not late) needs nobody");
  assert.match(text(page), /Growth/, 'the plan is capitalised in the list');
});

test('a Launch Month client reads "Launch Month · one time", and only the owner sees Move to a plan once it has launched', async () => {
  assert.equal(cbPlanWord('pilot'), 'Launch Month');
  assert.deepEqual(['starter', 'growth', 'scale'].map(cbPlanWord), ['Core', 'Growth', 'Enterprise']);
  assert.equal(cbPlanLine('pilot', '3month'), 'Launch Month · one time');
  assert.equal(cbPlanLine('pilot', 'monthly', true), 'Launch Month');
  assert.deepEqual([cbPlanLine('growth', 'monthly'), cbPlanLine('growth', '3month'), cbPlanLine('growth', 'monthly', true), cbPlanLine('growth', '3month', true)],
    ['Growth · monthly', 'Growth · 3-month term', 'Growth', 'Growth · 3 months']);
  assert.equal(cbCanUpgrade({plan:'pilot', stage:'live', day1_on:'2026-12-01'}), true);
  assert.equal(cbCanUpgrade({plan:'pilot', stage:'won'}), false, 'not launched yet');
  assert.equal(cbCanUpgrade({plan:'growth', stage:'live', day1_on:'2026-12-01'}), false);
  assert.equal(cbCanUpgrade({plan:'pilot', stage:'ended', day1_on:'2026-12-01'}), false);
  const was = globalThis.authUser;
  globalThis.authUser = {uid:'u2', name:'Staff', role:'employee'};
  assert.equal(cbCanUpgrade({plan:'pilot', stage:'live', day1_on:'2026-12-01'}), false, 'staff never see it');
  globalThis.authUser = was;
  tables['clients.select'] = () => ({data:[client({plan:'pilot', stage:'live', day1_on:'2026-12-01', calls_promised:0, monthly_fee:1000})], error:null});
  await cbLoadOne('c1', true);
  cbOpenId = 'c1';
  const t = text(viewClient());
  assert.ok(t.includes('Plan Launch Month · one time'), t);
  assert.ok(t.includes('No call target: calls are a bonus'), t);
  assert.ok(t.includes('Move to a plan'));
  assert.ok(t.includes('Late launch: pay double back'));
  assert.ok(!/undefined|NaN/.test(t));
});

test('Move to a plan calls pilot_upgrade, monthly or on 3 months, and says what was sent', async () => {
  rpcs = [];
  fields.cbUpId = 'c1'; fields.cbUpPick = 'growth'; fields.cbUpTerm = 'monthly';
  tables['rpc.pilot_upgrade'] = () => ({data:null, error:{message:'Their pilot has not launched yet.'}});
  let r = await cbSaveUpgrade();
  assert.equal(r.ok, false);
  assert.match(fields['err:cbUpErr'], /not launched/);
  tables['rpc.pilot_upgrade'] = () => ({data:{client_id:'c1', invoice_number:'AV-2026-9', amount:5000, credit:1000}, error:null});
  tables['clients.select'] = () => ({data:[client()], error:null});
  r = await cbSaveUpgrade();
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'pilot_upgrade').at(-1).args, {p_client:'c1', p_plan:'growth', p_term:'monthly'});
  assert.ok(toasts.some(t => /Moved onto Growth\. Invoice AV-2026-9 for \$5,000 \(the Launch Month taken off\)/.test(t)), toasts.join(' | '));
  /* the $1,000 credit is not only for monthly plans: a 3-month term goes through the same rule */
  fields.cbUpTerm = '3month';
  tables['rpc.pilot_upgrade'] = () => ({data:{client_id:'c1', invoice_number:'AV-2026-10', amount:15200, credit:1000, term:'3month'}, error:null});
  r = await cbSaveUpgrade();
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'pilot_upgrade').at(-1).args, {p_client:'c1', p_plan:'growth', p_term:'3month'});
  assert.ok(toasts.some(t => /Invoice AV-2026-10 for \$15,200 \(the Launch Month taken off\)/.test(t)), toasts.join(' | '));
  /* anything else in the term box is month to month, never passed through */
  fields.cbUpTerm = '12month';
  await cbSaveUpgrade();
  assert.equal(rpcs.filter(x => x.name === 'pilot_upgrade').at(-1).args.p_term, 'monthly');
});

test('the modal says the Launch Month credit works on a 3-month plan too, and offers both terms', async () => {
  tables['plan_prices.select'] = () => ({data:[{plan:'pilot', label:'Launch Month', calls_promised:0, monthly_fee:1000, three_month_fee:0}].concat(PLANS), error:null});
  tables['clients.select'] = () => ({data:[client({plan:'pilot', stage:'live', day1_on:'2026-12-01', calls_promised:0, monthly_fee:1000})], error:null});
  await cbLoadOne('c1', true);
  const html = await cbOpenUpgrade('c1');
  assert.match(text(html), /\$1,000 comes off the first invoice, on a monthly or a 3-month plan/);
  assert.match(text(html), /twice the full plan price/);
  assert.match(html, /<option value="3month">/);
  assert.doesNotMatch(html, /<option value="pilot"/, 'the Launch Month is not a plan to move onto');
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
});

test('Late launch raises the double refund through launch_late_refund and says so', async () => {
  rpcs = [];
  fields.cbLateId = 'c1'; fields.cbLateNote = 'Domains were late';
  tables['rpc.launch_late_refund'] = () => ({data:null, error:{message:'Day 14 is 15 Dec. They are not late yet.'}});
  let r = await cbSaveLateLaunch();
  assert.equal(r.ok, false);
  assert.match(fields['err:cbLateErr'], /not late yet/);
  tables['rpc.launch_late_refund'] = () => ({data:{client_id:'c1', refund_id:'r9', amount:2000}, error:null});
  r = await cbSaveLateLaunch();
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'launch_late_refund').at(-1).args, {p_client:'c1', p_note:'Domains were late'});
  assert.ok(toasts.some(t => /Refund of \$2,000 raised/.test(t)), toasts.join(' | '));
  assert.equal(cbCanLateLaunch({plan:'growth', stage:'live'}), false, 'a plan earns a free month instead');
  assert.equal(cbCanLateLaunch({plan:'pilot', stage:'ended'}), false);
  assert.equal(cbCanLateLaunch({plan:'pilot', stage:'onboarding'}), true);
});

test('the client page: phone, role, agreement, the booking and the channel, Message them and the onboarding checklist', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won', booking_id:'b-7'})], error:null});
  tables['client_agreements.select'] = () => ({data:[{id:'a1', client_id:'c1', status:'signed', signed_name:'Sam Stone', signed_at:'2026-11-24T10:00:00Z'}], error:null});
  tables['client_people.select'] = () => ({data:[{id:'p1', client_id:'c1', phone:'+1 512 555 0100', role:'Owner', is_primary:true}], error:null});
  tables['channels.select'] = () => ({data:[{id:'ch-1', name:'Stone Roofing', client_id:'c1', kind:'client'}], error:null});
  await cbLoadOne('c1', true);
  cbOpenId = 'c1';
  const h = viewClient(), t = text(h);
  for (const w of ['Phone +1 512 555 0100', 'Their role Owner', 'Agreement Signed by Sam Stone on 24 Nov', 'Open the discovery call', 'Open Stone Roofing', 'Message them', 'Onboarding checklist', 'Growth · monthly'])
    assert.ok(t.includes(w), 'missing: ' + w + ' in ' + t);
  assert.ok(h.includes('cbOpenBooking(&quot;b-7&quot;)') && h.includes('cbOpenChannel(&quot;ch-1&quot;)'));
  let went = null;
  globalThis.render = (v) => { went = v; };
  globalThis.chv = {want:null};
  assert.equal(cbMessage('c1'), true);
  assert.equal(went, 'channels'); assert.equal(chv.want, 'ch-1', 'Channels opens on their channel');
  globalThis.openClientOnboarding = (id) => { went = 'onboarding:' + id; };
  cbOpenOnboarding('c1'); assert.equal(went, 'onboarding:c1');
  globalThis.openEnquiry = (id) => { went = 'booking:' + id; };
  cbOpenBooking('b-7'); assert.equal(went, 'booking:b-7');
  delete globalThis.render; delete globalThis.chv; delete globalThis.openClientOnboarding; delete globalThis.openEnquiry;
  assert.match(cbAgreementWords({status:'sent', created_at:'2026-11-23T10:00:00Z'}), /^Sent 23 Nov( 2026)?, not signed yet$/);
  assert.equal(cbAgreementWords(null), '');
});

test('the mover: the "Why" hint fits the stage, and Move to Live waits for their inputs, saying why', () => {
  const r = cbRow(client({stage:'onboarding'}), {});
  const h = cbRenderMover(r);
  assert.match(h, /placeholder="Inputs signed off on the kickoff call"/);
  assert.match(h, /<button class="btn" disabled aria-describedby="cbMoveWhyNot">Move to Live<\/button>/);
  assert.match(text(h), /Live needs their ICP and inputs first/);
  assert.match(h, /cbDoMove\(&quot;c1&quot;,&quot;won&quot;\)/, 'going back is still allowed');
  const ready = cbRenderMover(cbRow(client({stage:'onboarding'}), {profiles:{c1:{client_id:'c1', signed_off_at:'2026-11-20'}}}));
  assert.match(ready, /cbDoMove\(&quot;c1&quot;,&quot;live&quot;\)/);
  assert.match(cbRenderMover(cbRow(client({stage:'won'}), {})), /placeholder="Agreement signed and first invoice paid"/);
});

test('Paid asks how the money came, then sends that to mark_paid; View and Resend go through their own rules', async () => {
  tables['clients.select'] = () => ({data:[client({stage:'won'})], error:null});
  tables['invoices.select'] = () => ({data:[{...INVOICES[0], amount:3000, is_first:true}], error:null});
  await cbLoadOne('c1', true);
  rpcs.length = 0;                 /* loading the page reads the seats and their calendar */
  const ask = cbAskPaid('c1', 'i-1');
  assert.match(text(ask), /Mark \$3,000 paid and send their welcome email/);
  for (const w of ['Wise', 'Payoneer', 'Bank transfer', 'Other']) assert.ok(ask.includes('>' + w + '<'), w);
  assert.equal(rpcs.length, 0, 'asking writes nothing');
  fields.cbPaidVia = 'Wise'; fields.cbPaidRef = 'TX-42';
  tables['rpc.mark_paid'] = () => ({data:{invoice_id:'i-1', client_id:'c1', welcome_sent:true}, error:null});
  const r = await cbConfirmPaid('c1', 'i-1');
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'mark_paid').at(-1),
    {name:'mark_paid', args:{p_invoice:'i-1', p_via:'Wise · TX-42'}});
  assert.equal(cbPaidVia('Other', ''), 'Other');

  tables['rpc.invoice_link'] = () => ({data:'https://aviance.store/doc.html#i.x.sig', error:null});
  const opened = {location:{href:''}, close(){}};
  globalThis.open = () => opened;
  const v = await cbViewInvoice('i-1');
  assert.equal(v.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'invoice_link').at(-1), {name:'invoice_link', args:{p_invoice:'i-1'}});
  assert.equal(opened.location.href, 'https://aviance.store/doc.html#i.x.sig');
  delete globalThis.open;
  tables['rpc.resend_pack'] = () => ({data:{email:'sam@stone.test', invoice_number:'AV-1'}, error:null});
  const s = await cbResend('c1');
  assert.equal(s.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'resend_pack').at(-1), {name:'resend_pack', args:{p_client:'c1'}});
  assert.equal(toasts.at(-1), 'Sent again to sam@stone.test.');
  tables['rpc.resend_pack'] = () => ({data:null, error:{message:'Only the owner can send the pack again.'}});
  assert.equal((await cbResend('c1')).error, 'Only the owner can send the pack again.');
});

test('the month sentence never shows a client "undefined" or a day count it does not have', () => {
  const line = cbMonthLine;
  assert.equal(line(null), '');
  assert.match(line({ month_no: 1, verdict: 'hit', calls_delivered: 10, calls_promised: 10 }), /Month 1: hit — 10 of 10 calls\./);
  // a view row with the day count missing must not claim it is the last day of the month
  assert.equal(line({ month_no: 2, verdict: 'open' }), 'Month 2: 0 of 0 calls, the month is still running.');
  for (const row of [{ verdict: 'hit' }, { verdict: 'missed' }, { month_no: 2, verdict: 'open', days_left: null }]) {
    assert.doesNotMatch(line(row), /undefined|null|NaN/);
  }
  // and it still reads word for word like the finance.js original
  assert.match(line({ month_no: 2, verdict: 'open', calls_delivered: 4, calls_promised: 20, days_left: 0 }), /last day\./);
  assert.match(line({ month_no: 2, verdict: 'open', calls_delivered: 4, calls_promised: 20, days_left: -3 }), /the month has ended\./);
});

/* ───────────── a screen that would wait for ever ─────────────
   Every screen here answers "Loading…" and asks for its rows, trusting the
   answer to come back and redraw it. These tests take the answer away and check
   that the screen stops waiting, says what happened, and offers a way on. */

test('a client page that will not load says so instead of spinning for ever', async () => {
  /* the client row cannot be read: the one failure cbLoadOne reports by itself */
  tables['clients.select'] = () => ({data:null, error:{message:'That client could not be read.'}});
  const r = await cbLoadOne('c1');
  assert.equal(r.ok, false);
  assert.ok(cb.oneErr.c1, 'the reason was kept');
  assert.equal(cb.one.c1, undefined);
  /* before: viewClient returned "Loading their page…" for ever, and asked the
     database again on every redraw. Now it is a sentence and a button. */
  const h = viewClient('c1');
  assert.doesNotMatch(text(h), /Loading their page/);
  assert.match(text(h), /did not load/i);
  assert.match(h, /role="alert"/);
  assert.match(h, /cbRetryClient/);
  /* and drawing it again does not fire another query */
  const before = seen('clients', 'select').length;
  viewClient('c1');
  assert.equal(seen('clients', 'select').length, before, 'a failed page does not query on every repaint');
});

test('Try again on a client page forgets the failure and really asks again', async () => {
  tables['clients.select'] = () => ({data:null, error:{message:'nope'}});
  await cbLoadOne('c1');
  const before = seen('clients', 'select').length;
  tables['clients.select'] = () => ({data:[client()], error:null});
  await cbRetryClient('c1');
  assert.ok(seen('clients', 'select').length > before, 'it asked again');
  assert.equal(cb.oneErr.c1, '');
  assert.match(text(viewClient('c1')), /Stone Roofing/);
});

test('a load that rejects is reported, not swallowed into a spinner for ever', async () => {
  /* the data functions are built never to throw. If one ever does, the promise
     rejects: without a failure path nothing redraws and cb.tried stays false,
     so the screen says "Loading the clients…" until the app is reloaded. */
  await cbThen(Promise.reject(new Error('boom')), 'the clients');
  assert.equal(cb.tried, true, 'the screen is marked as asked, so it stops saying Loading');
  assert.match(cb.err, /could not read the clients/i);
  const h = viewClients();
  assert.doesNotMatch(text(h), /Loading the clients/);
  assert.match(text(h), /could not read the clients/i);
  assert.match(text(h), /Try again/);
  /* and nothing of the machine room travels with it */
  assert.doesNotMatch(cb.err, /boom|Error|undefined/);
});

test('a rejected load of one client page lands on that page, not on the whole list', async () => {
  await cbThen(Promise.reject(new Error('boom')), 'their page', 'c9');
  assert.match(cb.oneErr.c9, /could not read their page/i);
  assert.equal(cb.err, '', 'the clients list is not blamed for one page');
  assert.match(text(viewClient('c9')), /did not load/i);
});

test('every screen in this file stops waiting when the database goes away', async () => {
  globalThis.sb = {from: () => { throw new Error('The database did not answer.') },
                   rpc: async () => { throw new Error('The database did not answer.') }};
  await cbLoadAll(true);
  assert.equal(cb.tried, true);
  for (const h of [viewClients(), viewNeedsYou()]) {
    assert.doesNotMatch(text(h), /Loading/, 'no screen is left on Loading');
    assert.match(text(h), /did not answer|could not be read|Try again/i);
  }
});

test('no failure state is a dead end: every one says why and offers a way on', async () => {
  globalThis.sb = {from: () => { throw new Error('The database did not answer.') },
                   rpc: async () => { throw new Error('The database did not answer.') }};
  await cbLoadAll(true);
  await cbLoadOne('c1');
  for (const [what, h] of [['the clients list', viewClients()],
                           ['what needs you', viewNeedsYou()],
                           ['one client\'s page', viewClient('c1')]]) {
    assert.match(h, /role="alert"/, what + ' says it is a failure, out loud');
    assert.match(text(h), /Try again/, what + ' has a way on, not just a red bar');
    assert.doesNotMatch(text(h), /Loading/, what + ' is not still pretending to load');
  }
});

/* ───────── "At stake" is every open month, the way the database adds it up ─────────
   v_exposure.at_risk_total sums at_risk over EVERY open month. The clients
   screen used to add up one month per client — the one ending soonest — so a
   client with two months open at once (the normal state on the day a month ends
   before anybody has locked it) was counted once, and the tile disagreed with
   the Today screen about the same business. Seen live: RH3 Later Month Co had
   months 1 and 3 open together. */

test('a client with two months open puts both at stake, and a settled month is not at stake', () => {
  const c = client();
  const open1 = month({month_id:'ma', month_no:2, at_risk:3000});
  const open2 = month({month_id:'mb', month_no:3, at_risk:1500});
  assert.equal(cbStakeAll(c, [open1]), 3000, 'one month open');
  assert.equal(cbStakeAll(c, [open1, open2]), 4500, 'both months, not just the nearest');
  assert.equal(cbStakeAll(c, []), 0, 'nothing open, nothing at stake');
  assert.equal(cbStakeAll(c, null), 0);
  /* a settled month is money already owed, not money at risk: it has its own line */
  assert.equal(cbStakeAll(c, [month({verdict:'missed', refund_due:6000, at_risk:6000})]), 0);
  /* another client's months never land on this row */
  assert.equal(cbStakeAll(c, [month({client_id:'c2', at_risk:9000})]), 0);
});

test('the row and the tile both show every open month', async () => {
  tables['clients.select'] = () => ({data:[client()], error:null});
  tables['v_month_standing.select'] = () => ({data:[
    month({month_id:'ma', month_no:2, at_risk:3000}),
    month({month_id:'mb', month_no:3, days_left:40, at_risk:1500}),
  ], error:null});
  tables['client_profiles.select'] = () => ({data:[], error:null});
  tables['client_stage_history.select'] = () => ({data:[], error:null});
  tables['client_requests.select'] = () => ({data:[], error:null});
  tables['profiles.select'] = () => ({data:[], error:null});
  await cbLoadAll(true);
  assert.match(text(viewClients()), /At stake \$4,500/, 'both open months, added up in the database’s own numbers');
});

/* ───────── a month that is over is never announced as having days left ───────── */

test('the flag on a month that has ended says it ended, not that there is time left', () => {
  assert.equal(cbWhenWords(6), 'with 6 days left');
  assert.equal(cbWhenWords(1), 'with 1 day left');
  assert.equal(cbWhenWords(0), 'on its last day');
  assert.equal(cbWhenWords(-48), 'and it ended 48 days ago');
  assert.equal(cbWhenWords(-1), 'and it ended 1 day ago');
  assert.equal(cbWhenWords(null), 'and the month is still running');
  assert.equal(cbWhenWords('x'), 'and the month is still running');

  /* seen live: RH3 Later Month Co, month one ended 9 October, read on 27 November */
  const r = cbRow(client(), {standing:[month({month_no:1, calls_delivered:0, days_left:-48, warn_now:true, at_risk:6000})]});
  const flag = r.flags.find(f => f.code === 'month');
  assert.ok(flag, 'a month that is short and over still needs a person');
  assert.match(flag.text, /10 calls short and it ended 48 days ago/);
  assert.ok(!/days left/.test(flag.text), 'it must never claim time that has gone');
});

test('a settled month says its refund once, not twice', () => {
  const r = cbRow(client(), {standing:[]});
  const h = cbRenderMonths(r, [month({month_no:2, verdict:'missed', calls_delivered:3, calls_promised:5, refund_due:1500})]);
  assert.equal((text(h).match(/\$1,500 refunded/g) || []).length, 1, 'the same money, said once');
  assert.match(text(h), /Month 2: missed — 3 of 5\. \$1,500 refunded\./);
});

/* The 'Who can sign in' card must lead to the one screen that can make a portal
   invite. Before this, nothing in the hub linked to it, so a client's second, third
   and fourth logins could only be made in the SQL editor. */
test('the seats card links to the screen that makes a portal invite', () => {
  const src = fs.readFileSync(path.join(root, 'clientbook.js'), 'utf8');
  const body = src.slice(src.indexOf('function cbRenderSeats'), src.indexOf('function cbRenderSeats') + 4000);
  assert.match(body, /onclick="openClientPeople\('/, 'the card calls openClientPeople');
  assert.match(body, /Give someone a login/);
  assert.match(body, /Manage their logins/, 'at the limit it still leads there, to free a login');
});

/* ═════════════ round 9, the breaking pass: "Add them" pressed twice ═════════════ */

test('two presses on "Add them" put the client in the book once, not twice', async () => {
  tables['plan_prices.select'] = () => ({data:PLANS, error:null});
  /* the insert takes a moment, as it does on a real line */
  tables['clients.insert'] = (c) => new Promise((r) => setTimeout(() => r({data:[Object.assign({id:'c-new'}, c.payload)], error:null}), 15));
  Object.assign(fields, {cbAddCo:'Harbor Co', cbAddName:'Pat Lee', cbAddEmail:'pat@harbor.test', cbAddSite:'', cbAddPlan:'growth', cbAddTerm:'monthly'});
  const [a, b] = await Promise.all([cbSaveAdd(), cbSaveAdd()]);
  assert.equal(seen('clients','insert').length, 1, 'two clients were made for one company');
  assert.equal(a.ok, true); assert.equal(b.ok, true, 'the second press is handed the first one\'s answer');
  assert.equal(toasts.filter((t) => /is in the book/.test(t)).length, 1);
  /* and once it has answered, the next press is a new client */
  Object.assign(fields, {cbAddCo:'Second Co', cbAddEmail:'x@second.test'});
  await cbSaveAdd();
  assert.equal(seen('clients','insert').length, 2);
});

/* ───────────── a typo in the client's email can be fixed ───────────── */
test('Fix their details sends the corrected address to the database, and refuses a bad one first', async () => {
  rpcs = [];
  fields.cbFixId = 'c1'; fields.cbFixCo = 'Acme'; fields.cbFixName = 'Sam'; fields.cbFixEmail = 'sam@acme.con.';
  // a clearly broken address never reaches the database
  fields.cbFixEmail = 'sam at acme';
  let r = await cbSaveFix();
  assert.equal(r.ok, false);
  assert.match(fields['err:cbFixErr'], /does not look right/);
  assert.equal(rpcs.length, 0);
  // a good one is sent, all three fields together
  fields.cbFixEmail = 'sam@acme.com';
  tables['rpc.client_fix_contact'] = () => ({data:{client_id:'c1', email:'sam@acme.com'}, error:null});
  tables['clients.select'] = () => ({data:[client()], error:null});
  r = await cbSaveFix();
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs[0], {name:'client_fix_contact', args:{p_client:'c1', p_company:'Acme', p_name:'Sam', p_email:'sam@acme.com'}});
  assert.ok(toasts.some(t => /sam@acme\.com/.test(t)), 'it says where email goes from now on');
});

test('the database half changes the client, their main contact and any pending invite together', () => {
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261211_integration.sql', import.meta.url), 'utf8');
  assert.match(sql, /if not public\.is_admin\(\) then/);
  assert.match(sql, /update public\.clients/);
  assert.match(sql, /update public\.client_people/);
  assert.match(sql, /update public\.portal_invites set email = v_em/);
  assert.match(sql, /'details_fixed'/, 'the old address is kept in their history');
  assert.match(sql, /create unique index if not exists clients_one_per_booking/);
});

/* ═════════════ round 10: undo a Won, change a plan ═════════════ */
test('Change plan and Undo Won show only to the owner, and only before they start', () => {
  assert.equal(cbCanRewind({stage:'won'}), true);
  assert.equal(cbCanRewind({stage:'onboarding'}), true);
  assert.equal(cbCanRewind({stage:'won', day1_on:'2026-12-01'}), false, 'started: not here');
  assert.equal(cbCanRewind({stage:'live'}), false);
  assert.equal(cbCanRewind({stage:'lost'}), false, 'already undone');
  const was = globalThis.authUser;
  globalThis.authUser = {uid:'u2', name:'Staff', role:'employee'};
  assert.equal(cbCanRewind({stage:'won'}), false, 'staff never see it');
  globalThis.authUser = was;
});

test('Change plan sends the plan and term, and shows the database\'s refusal in words', async () => {
  rpcs = [];
  fields.cbPlanId = 'c1'; fields.cbPlanPick = 'scale'; fields.cbPlanTerm = '3month';
  tables['rpc.change_plan'] = () => ({data:null, error:{message:'They have already paid, so the plan cannot be swapped here.'}});
  let r = await cbSavePlan();
  assert.equal(r.ok, false);
  assert.match(fields['err:cbPlanErr'], /already paid/);
  tables['rpc.change_plan'] = () => ({data:{client_id:'c1'}, error:null});
  tables['clients.select'] = () => ({data:[client()], error:null});
  r = await cbSavePlan();
  assert.equal(r.ok, true);
  assert.deepEqual(rpcs.filter(x => x.name === 'change_plan').at(-1), {name:'change_plan', args:{p_client:'c1', p_plan:'scale', p_term:'3month'}});
  assert.ok(toasts.some(t => /Plan changed/.test(t)));
});

test('Undo Won passes the reason and whether to tell them', async () => {
  rpcs = [];
  fields.cbUndoId = 'c1'; fields.cbUndoWhy = 'wrong booking';
  tables['rpc.undo_won'] = () => ({data:{client_id:'c1', told:true}, error:null});
  tables['clients.select'] = () => ({data:[client()], error:null});
  const r = await cbSaveUndo();
  assert.equal(r.ok, true);
  const u = rpcs.find(x => x.name === 'undo_won');
  assert.ok(u, 'undo_won was called');
  assert.equal(u.args.p_reason, 'wrong booking');
  assert.equal(u.args.p_tell, true);
  assert.ok(toasts.some(t => /told to ignore/.test(t)));
});

test('the database half refuses once anything is paid or started, and frees the booking', () => {
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261212_finish.sql', import.meta.url), 'utf8');
  for (const fn of ['change_plan', 'undo_won']) {
    const body = sql.slice(sql.indexOf('function public.' + fn), sql.indexOf('end $fn$', sql.indexOf('function public.' + fn)));
    assert.match(body, /is_admin\(\)/, fn + ' is owner only');
    assert.match(body, /day1_on is not null/, fn + ' refuses once started');
    assert.match(body, /amount_paid/, fn + ' refuses once paid');
    assert.match(body, /set status = 'void'/, fn + ' voids, never deletes');
    assert.doesNotMatch(body, /delete from/i);
  }
  assert.match(sql, /booking_id = null/, 'the booking can be won again');
  assert.match(sql, /set status = 'held', plan = null/);
  assert.doesNotMatch(sql.slice(sql.indexOf('function public.undo_won')), /ended_on\s*=/, 'leaving tasks must not fire');
});

test('moving a kickoff or launch call resets its reminders and tells the guest', () => {
  const sql = fs.readFileSync(new URL('../supabase/migrations/20261212_finish.sql', import.meta.url), 'utf8');
  const body = sql.slice(sql.indexOf('function public.trg_meeting_moved'));
  assert.match(body, /new\.reminded_24h_at := null/);
  assert.match(body, /kind in \('booking_confirmation', 'reminder_24h', 'reminder_1h', 'reminder_5min'\)/);
  assert.match(body, /= 'qualified' then return new/, 'client prospect calls are moved elsewhere');
  assert.match(body, /old time/, 'the guest is told the old invite is wrong');
  assert.match(body, /exception when others/, 'a mail problem never blocks the move');
  assert.match(sql, /before update of starts_at on public\.meetings/);
});
