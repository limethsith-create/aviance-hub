/* ===================== AVIANCE OS — Team & Work =====================
   The people who work here, and the work queue. Supabase only: `profiles`
   and `tasks` through the shell's `sb` client. Nothing here calls another
   server.

   Two halves, one file because they are one question: who is here, and what
   are they carrying.

   1. People (`profiles`): who has access, who is still waiting for it, what
      each person may do. Nobody unapproved can see anything, so the pending
      list sits at the top of the Team screen — on day one it is the only
      thing that matters.
   2. Work (`tasks`): a shared queue, one of eight departments per task, a
      person, a status, a priority and a due date.

   Conventions (SCHEMA.md): every function returns {ok, data, error} and never
   throws; `error` is a plain sentence, safe to show a person; every screen
   renders correctly with zero rows.

   Priority is 1..5 and 5 is the most urgent.

   Note on tmSetStatus(id, status): a person has a status (a line they write
   about what they are working on) and a task has a status (one of five fixed
   words). One name, two tables, so this one dispatches: a value that is one of
   the five task words sets a task's status, anything else sets a person's
   line. tmSetTaskStatus() and tmSetPersonStatus() are the unambiguous ones.
   ===================================================================== */

/* The eight departments, fixed in the database constraint on tasks.department.
   Deliverability stays a department even though an outside tool does the
   sending, because someone still has to watch it. */
const TM_DEPARTMENTS = ['marketing','sales','onboarding','operations','deliverability','finance','client_success','admin'];
const TM_DEPT_LABEL = {
  marketing:'Marketing', sales:'Sales', onboarding:'Onboarding', operations:'Operations',
  deliverability:'Deliverability', finance:'Finance', client_success:'Client success', admin:'Admin'
};
/* The roles the Team screen may HAND OUT. This list has to agree with the
   database's own `is_approved()`, which is `role in ('admin','employee') and
   approved` — the same two the shell lets into the hub (index.html, routeUser).
   It used to offer 'staff', which the live trigger `staff_never_approved()`
   turns into `approved := false`: clicking "Staff" quietly took the person's
   access away and nothing on the screen said so. 'viewer' is approved but still
   fails `is_approved()`, so the shell sent them to the client portal, which has
   nothing in it for a team member.
   'staff' stays in the LABEL map, and only there: an existing contractor still
   reads as something, and nobody can be put into that role from this screen. */
const TM_ROLES = ['admin','employee'];
const TM_ROLE_LABEL = {admin:'Admin', employee:'Team member', staff:'Contractor (no hub)', viewer:'Viewer (no hub)'};
const TM_TASK_STATUSES = ['todo','doing','blocked','done','cancelled'];
const TM_OPEN_STATUSES = ['todo','doing','blocked'];
const TM_BOARD_STATUSES = ['todo','doing','blocked','done'];
const TM_STATUS_LABEL = {todo:'To do', doing:'Doing', blocked:'Blocked', done:'Done', cancelled:'Cancelled'};
const TM_PRIORITY_LABEL = {1:'Lowest', 2:'Low', 3:'Normal', 4:'High', 5:'Urgent'};

/* What each screen is holding right now. null means "not loaded yet". */
const tmS = {
  people:null, tasks:null, clients:null, clientsErr:'',
  removed:null, ask:'', removing:'',
  grants:null, grantErr:'', grantBusy:false,
  err:'', dept:'', who:'', busy:false, workSeq:0
};

/* ---- plumbing (same shape as finance.js) -------------------------- */

/* The {ok,data,error} result, from core.js: one implementation, aliased to this
   file's own name for it. See core.js for why. */
const tmErr = coreErr;
const tmWrap = coreWrap;
async function tmRun(fn, whenEmpty){
  try { return tmWrap(await fn(), whenEmpty); }
  catch (e) { return tmErr(e); }
}

/* ---- small helpers ------------------------------------------------ */

/* Who is signed in. The shell sets `authUser`; profiles.id is the auth user. */
function tmMeId(){
  if (typeof authUser === 'undefined' || !authUser) return '';
  return String(authUser.id || authUser.uid || '');
}
function tmMeIsAdmin(){
  return !!(typeof authUser !== 'undefined' && authUser && authUser.role === 'admin');
}
/* Today, as the database writes a date — from core.js. */
const tmToday = coreTodayKey;
function tmDay(v){ return v ? String(v).slice(0,10) : '' }
function tmDeptLabel(d){ return TM_DEPT_LABEL[d] || (d ? String(d) : 'No department') }
function tmStatusLabel(s){ return TM_STATUS_LABEL[s] || String(s || '') }
function tmRoleLabel(r){ return TM_ROLE_LABEL[r] || (r ? String(r) : 'No role yet') }
function tmPersonName(p){ return (p && (p.name || p.email)) || 'Somebody' }
function tmInitials(p){
  if (p && p.init) return String(p.init).slice(0,2).toUpperCase();
  const n = String((p && (p.name || p.email)) || '?').trim();
  return (n.split(/\s+/).map(w => w[0]).join('').slice(0,2).toUpperCase()) || '?';
}
/* Is this open task past its due date? */
function tmIsOverdue(t, today){
  if (!t || TM_OPEN_STATUSES.indexOf(t.status) < 0) return false;
  const d = tmDay(t.due_on);
  return !!d && d < (today || tmToday());
}
/* The one escape, from core.js: strict, five characters, the single quote among them. */
const tmX = coreEsc;
function tmIc(name){ return (typeof I !== 'undefined' && I && I[name]) || '' }
function tmEmpty(icon, title, sub, btn, action){
  if (typeof emptyState === 'function') return emptyState(icon, title, sub, btn, action);
  return `<div class="card"><div class="empty"><h3>${tmX(title)}</h3><p>${tmX(sub)}</p></div></div>`;
}

/* ================= PEOPLE ========================================= */

/* Everyone with a profile, approved or not. */
async function tmPeople(){
  return tmRun(() => sb.from('profiles').select('*').order('name'), []);
}

/* Let somebody in. They keep whatever role the database gave them. Someone
   who was removed from the team comes back the same way, and the note that
   they were removed goes (team_removals, 20261210_care.sql). */
async function tmApprove(id){
  if (!id) return tmErr('Pick the person to approve first.');
  const r = await tmRun(() => sb.from('profiles').update({approved:true})
    .eq('id', id).select().single(), null);
  if (r.ok) { try { await sb.from('team_removals').delete().eq('user_id', id); } catch (e) { /* only a label */ } }
  return r;
}

/* Who has been taken off the team: user_id -> removed_at. A table that is not
   there yet (the SQL not run) reads as nobody removed, never as an error on
   the Team screen. */
async function tmRemovals(){
  const r = await tmRun(() => sb.from('team_removals').select('user_id,removed_at'), []);
  const out = {};
  if (r.ok) (r.data || []).forEach(x => { if (x && x.user_id) out[String(x.user_id)] = x.removed_at || '' });
  return out;
}

/* "Remove from team" (06 B6). One database call does all of it, so it can
   never half-happen: no hub, no client's prospects, no channel seat, no
   employee login under the same account, and every live session ended.
   Nothing they wrote is deleted, and approving them again lets them back in.
   -> {name, signed_out, grants, channels, staff, open_tasks}
   signed_out -1 means Supabase refused to end the sessions (see tmRemovedWords). */
async function tmRemove(id){
  if (!id) return tmErr('Pick the person first.');
  if (!tmMeIsAdmin()) return tmErr('Only the owner can remove someone from the team.');
  if (String(id) === tmMeId()) return tmErr('You cannot remove yourself. Ask another admin to do it for you.');
  const r = await tmRun(() => sb.rpc('team_member_remove', {p_user: String(id)}), null);
  if (!r.ok && coreFamily(r.error) === 'not-ready') {
    return tmErr('Removing someone needs 20261210_care.sql to be run in Supabase first. Until then nobody is removed.');
  }
  return r;
}

/* What happened, in a sentence the owner can act on. */
function tmRemovedWords(d, email){
  const x = d || {};
  const who = x.name || 'They';
  const n = Number(x.signed_out);
  const parts = [who + ' is off the team and can see nothing from now on.'];
  if (n > 0) parts.push('Signed out on ' + n + (n === 1 ? ' device' : ' devices') + '; a page already open stops working within the hour.');
  else if (n === 0) parts.push('They were not signed in anywhere.');
  else parts.push('Supabase did not let us sign them out, so do it by hand: Supabase, Authentication, Users, ' + (email || 'their email') + ', Sign out.');
  const t = Number(x.open_tasks) || 0;
  if (t) parts.push(t === 1 ? 'One open task still names them: give it to someone else.' : t + ' open tasks still name them: give them to someone else.');
  return parts.join(' ');
}

/* admin or team member. An admin cannot take away their own admin role:
   one wrong tap would lock the whole team out with nobody left to fix it. */
async function tmSetRole(id, role){
  if (!id) return tmErr('Pick the person first.');
  if (TM_ROLES.indexOf(String(role)) < 0) return tmErr('A role is admin or team member.');
  const me = tmMeId();
  if (role !== 'admin' && me && String(id) === me && tmMeIsAdmin()) {
    return tmErr('You cannot take away your own admin role. Ask another admin to do it for you.');
  }
  return tmRun(() => sb.from('profiles').update({role})
    .eq('id', id).select().single(), null);
}

/* The line a person writes about what they are working on. */
async function tmSetPersonStatus(id, status){
  if (!id) return tmErr('Pick the person first.');
  const text = String(status == null ? '' : status).trim().slice(0,140);
  return tmRun(() => sb.from('profiles').update({status: text || null})
    .eq('id', id).select().single(), null);
}


/* ================= PROSPECT ACCESS ================================
   The owner can appoint a named person to one client's prospect window, and to
   nothing else: no money, no invoice, no agreement, no setting, no other
   client. The grant is the whole appointment — one row in `prospect_grants`
   naming the person and the client. Nothing about the person's role changes,
   because is_approved() (every other table's policy) does not look at this
   table; it is read-only, additive, and only the owner may write it.

   It is enforced in the database, not here: reading any outreach row asks
   can_see_prospects(client_id), so a person with no grant gets an empty list
   out of the same query the owner runs. This screen only shows what has been
   given, and gives or takes one away.
   =================================================================== */

/* Every live grant, newest first. The database returns the owner all of them
   and anybody else only their own. */
async function tmGrants(){
  return tmRun(() => sb.from('prospect_grants')
    .select('id,user_id,client_id,granted_by,note,created_at')
    .is('revoked_at', null)
    .order('created_at', {ascending:false}), []);
}

/* Appoint somebody. The person must already have an account here (a profiles
   row) — this hands out a view of one client, it does not create a login. */
async function tmGrantAdd(userId, clientId, note){
  if (!userId) return tmErr('Choose who this is for.');
  if (!clientId) return tmErr('Choose which client they may see.');
  if (!tmMeIsAdmin()) return tmErr('Only the owner can give somebody a client\u2019s prospects.');
  const row = {user_id:String(userId), client_id:String(clientId), granted_by:tmMeId() || null};
  const text = String(note == null ? '' : note).trim().slice(0,200);
  if (text) row.note = text;
  const r = await tmRun(() => sb.from('prospect_grants').insert(row).select().single(), null);
  /* "already there" is a kind of failure coreFamily names, so this still finds
     it after the database's wording has been turned into plain words — and this
     sentence is the better one, because it says what is already true. */
  if (!r.ok && coreFamily(r.error) === 'already') return tmErr('They already have that client.');
  return r;
}

/* Take it away. The row stays, marked revoked, so there is a record of what was
   given and when it was taken back. */
async function tmGrantRevoke(id){
  if (!id) return tmErr('Pick the access to take away first.');
  if (!tmMeIsAdmin()) return tmErr('Only the owner can take a client\u2019s prospects back.');
  return tmRun(() => sb.from('prospect_grants')
    .update({revoked_at:new Date().toISOString()})
    .eq('id', id).is('revoked_at', null).select().single(), null);
}

/* Who holds what, as the screen reads it: one entry per person, with the
   clients they have been given. */
function tmGrantsByPerson(){
  const people = tmS.people || [];
  const byId = {};
  people.forEach(p => { byId[String(p.id)] = p });
  const out = [];
  (tmS.grants || []).forEach(g => {
    const key = String(g.user_id);
    let row = out.filter(x => x.key === key)[0];
    if (!row) { row = {key, person:byId[key] || null, clients:[]}; out.push(row) }
    row.clients.push({id:g.id, client_id:g.client_id, name:tmClientName(g.client_id) || 'A client', created_at:g.created_at});
  });
  out.sort((a,b) => tmPersonName(a.person).localeCompare(tmPersonName(b.person)));
  return out;
}

function tmRenderGrants(){
  if (!tmMeIsAdmin()) return '';
  if (tmS.grants === null) return tmLoading('who can see which prospects');
  const held = tmGrantsByPerson();
  const people = (tmS.people || []).filter(p => String(p.id) !== tmMeId());
  const clients = Object.keys(tmS.clients || {}).map(id => ({id, company:tmS.clients[id] || 'A client'}))
    .sort((a,b) => String(a.company).localeCompare(String(b.company)));
  /* Two different failures, said apart: the grants did not load, or the client
     list did not. Either one leaves this card with less than the truth, so it
     says which, rather than drawing an empty box. */
  const err = (tmS.grantErr ? tmErrorCard(tmS.grantErr, 'tmLoadGrants()') : '')
    + (tmS.clientsErr ? tmErrorCard('Your clients did not load, so this list may be short of names. ' + tmS.clientsErr, 'tmLoadGrants()') : '');

  const rows = held.length ? held.map(h => `<div class="tm-prow tm-grow">
      <span class="tm-av">${tmX(tmInitials(h.person))}</span>
      <span class="tm-who"><b>${tmX(tmPersonName(h.person))}</b><small>${tmX((h.person && h.person.email) || '')}</small></span>
      <span class="tm-grants">${h.clients.map(c => `<span class="tm-grant">${tmX(c.name)}
        <button class="tm-grant-x" type="button" title="Take this back"
          aria-label="Take ${tmX(c.name)} back from ${tmX(tmPersonName(h.person))}"
          onclick="tmDoRevoke('${tmX(c.id)}')">\u00d7</button></span>`).join('')}</span>
    </div>`).join('')
    : '<p class="tm-muted tm-small">Nobody has been given a client\u2019s prospects yet.</p>';

  const form = (people.length && clients.length) ? `<div class="tm-grant-add">
      <label class="tm-small"><span>Person</span>
        <select id="tmGrantWho">${people.map(p => `<option value="${tmX(p.id)}">${tmX(tmPersonName(p))}</option>`).join('')}</select></label>
      <label class="tm-small"><span>Client</span>
        <select id="tmGrantClient">${clients.map(c => `<option value="${tmX(c.id)}">${tmX(c.company)}</option>`).join('')}</select></label>
      <button class="btn" type="button" onclick="tmDoGrant()"${tmS.grantBusy ? ' disabled' : ''}>Give them this client</button>
    </div>`
    : `<p class="tm-muted tm-small">${
        tmS.clientsErr ? 'Your clients did not load, so there is nothing to choose from here.'
          : clients.length ? 'Nobody else has an account here yet.'
          : 'There are no clients to give out yet.'
      }</p>`;

  return `<div class="tm-head"><h3>Who can see which prospects</h3><span class="tm-count">${held.length}</span></div>
    <div class="card tm-pad tm-grantcard">
      <p class="tm-muted tm-small">A person here sees that client\u2019s prospect window \u2014 the businesses, the mails, the replies \u2014 and nothing else in Aviance OS: no money, no invoices, no agreements, no settings and no other client.</p>
      ${rows}
      ${form}
    </div>` + err;
}

async function tmLoadGrants(){
  if (!tmMeIsAdmin()) { tmS.grants = []; return }
  /* The clients, the people and the grants do not depend on one another, so
     they are asked for together: this card used to cost three round trips end
     to end and now costs one. */
  const [, people, r] = await Promise.all([
    tmS.clients === null ? tmLoadClients() : null,
    tmS.people  === null ? tmPeople()      : null,
    tmGrants()
  ]);
  if (people) tmS.people = people.ok ? people.data : [];
  tmS.grantErr = r.ok ? '' : r.error;
  tmS.grants = r.ok ? r.data : [];
  tmPaint('tmGrantHost', tmRenderGrants());
}

function tmDoGrant(){ return coreOnce('tm:grant', async () => {
  const pick = (id) => { const el = typeof document !== 'undefined' && document.getElementById ? document.getElementById(id) : null; return el ? el.value : '' };
  tmS.grantBusy = true;
  let r;
  /* Granting access is a write: not retried. The flag always clears, or the
     form is dead until the app is reloaded. */
  try { r = await tmGrantAdd(pick('tmGrantWho'), pick('tmGrantClient')); }
  catch (e) { r = tmErr(e); }
  finally { tmS.grantBusy = false }
  if (typeof toast === 'function') toast(r.ok ? 'They can see that client\u2019s prospects now.' : r.error);
  if (r.ok) { tmS.grants = null; await tmLoadGrants() }
  return r;
}, typeof document !== 'undefined' ? document.activeElement : null) }
function tmDoRevoke(id){ return coreOnce('tm:revoke:'+id, async () => {
  const r = await tmGrantRevoke(id);
  if (typeof toast === 'function') toast(r.ok ? 'Taken back.' : r.error);
  if (r.ok) { tmS.grants = null; await tmLoadGrants() }
  return r;
}, typeof document !== 'undefined' ? document.activeElement : null) }

/* ================= WORK QUEUE ===================================== */

/* The queue, narrowed by department, by person, or by status. `status` takes
   one word or a list of them. */
async function tmTasks(filter){
  const f = filter || {};
  return tmRun(() => {
    let q = sb.from('tasks').select('*');
    if (f.department) q = q.eq('department', f.department);
    if (f.assignee)   q = q.eq('assignee', f.assignee);
    if (f.client_id)  q = q.eq('client_id', f.client_id);
    if (f.status) q = Array.isArray(f.status) ? q.in('status', f.status) : q.eq('status', f.status);
    return q.order('due_on', {ascending:true, nullsFirst:false}).order('priority', {ascending:false});
  }, []);
}

/* Put something in the queue. Title and department are the only things we
   insist on; everything else can be filled in later from the card. */
async function tmAddTask(fields){
  const f = fields || {};
  const title = String(f.title == null ? '' : f.title).trim();
  if (!title) return tmErr('Give the task a title first.');
  const dept = String(f.department || '');
  if (TM_DEPARTMENTS.indexOf(dept) < 0) return tmErr('Choose which department this belongs to.');
  const status = TM_TASK_STATUSES.indexOf(String(f.status)) >= 0 ? f.status : 'todo';
  let priority = Number(f.priority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) priority = 3;
  return tmRun(() => sb.from('tasks').insert({
    title:      title.slice(0,200),
    detail:     f.detail ? String(f.detail).slice(0,4000) : null,
    department: dept,
    client_id:  f.client_id || f.clientId || null,
    assignee:   f.assignee || null,
    status,
    priority,
    due_on:     tmDay(f.due_on || f.dueOn) || null,
    created_by: tmMeId() || null,
    done_at:    status === 'done' ? new Date().toISOString() : null
  }).select().single(), null);
}

/* Hand a task to somebody, or to nobody (pass null to put it back). */
async function tmAssign(id, userId){
  if (!id) return tmErr('Pick the task first.');
  return tmRun(() => sb.from('tasks').update({assignee: userId || null})
    .eq('id', id).select().single(), null);
}

/* Move a task. 'done' stamps done_at; anything else clears it, so a task
   reopened by mistake does not keep a finish time it never had. */
async function tmSetTaskStatus(id, status){
  if (!id) return tmErr('Pick the task first.');
  const s = String(status);
  if (TM_TASK_STATUSES.indexOf(s) < 0) return tmErr('A task is to do, doing, blocked, done or cancelled.');
  return tmRun(() => sb.from('tasks')
    .update({status: s, done_at: s === 'done' ? new Date().toISOString() : null})
    .eq('id', id).select().single(), null);
}

/* One name, two tables — see the note at the top of this file. */
async function tmSetStatus(id, status){
  return TM_TASK_STATUSES.indexOf(String(status)) >= 0
    ? tmSetTaskStatus(id, status)
    : tmSetPersonStatus(id, status);
}

/* When it is wanted. Pass nothing to take the date off. */
async function tmSetDue(id, date){
  if (!id) return tmErr('Pick the task first.');
  const d = tmDay(date);
  if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return tmErr('Write the date as year-month-day, like 2026-11-30.');
  return tmRun(() => sb.from('tasks').update({due_on: d || null})
    .eq('id', id).select().single(), null);
}

/* 1 is lowest, 5 is urgent. */
async function tmSetPriority(id, priority){
  if (!id) return tmErr('Pick the task first.');
  const p = Number(priority);
  if (!Number.isInteger(p) || p < 1 || p > 5) return tmErr('Priority goes from 1 to 5.');
  return tmRun(() => sb.from('tasks').update({priority: p})
    .eq('id', id).select().single(), null);
}

/* ---- my queue ----------------------------------------------------- */

/* Overdue first, then due today, then everything else by priority. */
function tmSortMine(rows, today){
  const t = today || tmToday();
  const bucket = r => {
    const d = tmDay(r && r.due_on);
    if (!d) return 2;
    if (d < t) return 0;
    if (d === t) return 1;
    return 2;
  };
  return (rows || []).slice().sort((a, b) =>
    bucket(a) - bucket(b)
    || (Number(b.priority) || 0) - (Number(a.priority) || 0)
    || String(tmDay(a.due_on) || '9999-12-31').localeCompare(String(tmDay(b.due_on) || '9999-12-31'))
    || String(a.created_at || '').localeCompare(String(b.created_at || ''))
  );
}

/* ================= SCREENS ======================================== */

/* Client names for the cards. A task without a client just shows nothing.
   A read that FAILED is remembered as a failure, not as an empty list: an empty
   map and a map we could not fill look identical from here, and the grant form
   used to tell the owner "There are no clients to give out yet" when the truth
   was that the list had not loaded. */
async function tmLoadClients(){
  const r = await tmRun(() => sb.from('clients').select('id,company'), []);
  const map = {};
  if (r.ok) (r.data || []).forEach(c => { map[String(c.id)] = c.company || '' });
  tmS.clients = map;
  tmS.clientsErr = r.ok ? '' : r.error;
  return map;
}
function tmClientName(id){
  if (!id) return '';
  return (tmS.clients && tmS.clients[String(id)]) || '';
}
function tmPaint(hostId, html){
  if (typeof document === 'undefined' || !document.getElementById) return;
  const el = document.getElementById(hostId);
  if (el) el.innerHTML = html;
}
function tmLoading(what){
  return `<div class="card tm-pad" role="status">Loading ${tmX(what)}…</div>`;
}
function tmErrorCard(msg, retry){
  return `<div class="card tm-pad tm-err" role="alert">${tmX(msg)} <button class="btn ghost" type="button" onclick="${retry}">Try again</button></div>`;
}

/* ---- Team ---------------------------------------------------------- */

async function tmLoadTeam(){
  if (tmS.busy) return;
  tmS.busy = true;
  try {
    const [people, tasks, removed] = await Promise.all([tmPeople(), tmTasks({status: TM_OPEN_STATUSES}), tmRemovals()]);
    tmS.err = people.ok ? (tasks.ok ? '' : tasks.error) : people.error;
    tmS.people = people.ok ? people.data : [];
    tmS.tasks  = tasks.ok  ? tasks.data  : [];
    tmS.removed = removed;
  } finally { tmS.busy = false }
  tmPaint('tmTeamHost', tmRenderTeam());
  tmLoadGrants();
}

/* Everyone: name, title, role, status, open tasks, with the approve action
   and the people still waiting at the top. */
function tmRenderTeam(today){
  if (tmS.people === null) return tmLoading('the team');
  const t = today || tmToday();
  const people = tmS.people || [];
  const open = tmS.tasks || [];
  const counts = {};
  open.forEach(x => { const k = String(x.assignee); counts[k] = (counts[k] || 0) + 1 });

  const gone = tmS.removed || {};
  const isGone = p => Object.prototype.hasOwnProperty.call(gone, String(p.id));
  const waiting = people.filter(p => !p.approved && !isGone(p));
  const removed = people.filter(p => !p.approved && isGone(p));
  const here = people.filter(p => p.approved);
  const err = tmS.err ? tmErrorCard(tmS.err, 'tmLoadTeam()') : '';
  const owner = tmMeIsAdmin();
  const me = tmMeId();
  const asking = here.find(p => String(p.id) === String(tmS.ask));

  const pending = waiting.length ? `
    <div class="tm-head"><h3>Waiting to be let in</h3><span class="tm-count">${waiting.length}</span></div>
    <div class="card tm-pad tm-pending">
      <p class="tm-muted tm-small">Until you approve them they can see nothing at all.</p>
      ${waiting.map(p => `<div class="tm-prow">
        <span class="tm-av">${tmX(tmInitials(p))}</span>
        <span class="tm-who"><b>${tmX(tmPersonName(p))}</b><small>${tmX(p.email || '')}</small></span>
        <button class="btn" type="button" onclick="tmDoApprove('${tmX(p.id)}')">Approve</button>
      </div>`).join('')}
    </div>` : '';

  const list = here.length ? `
    <div class="tm-head"><h3>The team</h3><span class="tm-count">${here.length}</span></div>
    <div class="card tm-tablecard"><div class="tm-scroll"><table class="tm-table">
      <thead><tr><th>Person</th><th>Title</th><th>Role</th><th>Working on</th><th>Open tasks</th>${owner ? '<th><span class="sr-only">Access</span></th>' : ''}</tr></thead>
      <tbody>${here.map(p => `<tr>
        <td><span class="tm-person"><span class="tm-av" ${p.color ? `style="background:${tmX(p.color)}"` : ''}>${tmX(tmInitials(p))}</span>
          <span class="tm-who"><b>${tmX(tmPersonName(p))}</b><small>${tmX(p.email || '')}</small></span></span></td>
        <td>${p.title ? tmX(p.title) : '<span class="tm-muted">—</span>'}</td>
        <td><span class="tm-role tm-role-${tmX(p.role || 'none')}">${tmX(tmRoleLabel(p.role))}</span></td>
        <td>${p.status ? tmX(p.status) : '<span class="tm-muted">Nothing written yet</span>'}</td>
        <td class="tm-num">${counts[String(p.id)] || 0}</td>
        ${owner ? `<td class="tm-act">${String(p.id) === me ? '<span class="tm-muted tm-small">You</span>'
          : `<button class="btn ghost tm-remove" type="button" onclick="tmAskRemove('${tmX(p.id)}')"${tmS.removing ? ' disabled' : ''}>${String(tmS.removing) === String(p.id) ? 'Removing…' : 'Remove from team'}</button>`}</td>` : ''}
      </tr>`).join('')}</tbody>
    </table></div></div>
    ${asking ? tmRemoveAskHtml(asking) : ''}` : '';

  const gonelist = removed.length && owner ? `
    <div class="tm-head"><h3>Removed from the team</h3><span class="tm-count">${removed.length}</span></div>
    <div class="card tm-pad tm-pending">
      <p class="tm-muted tm-small">They can see nothing. Letting one back in gives them the hub again, but not their old client channels or prospects: add those again if they need them.</p>
      ${removed.map(p => `<div class="tm-prow">
        <span class="tm-av">${tmX(tmInitials(p))}</span>
        <span class="tm-who"><b>${tmX(tmPersonName(p))}</b><small>${tmX((p.email || '') + (gone[String(p.id)] ? ' · removed ' + tmDay(gone[String(p.id)]) : ''))}</small></span>
        <button class="btn ghost" type="button" onclick="tmDoApprove('${tmX(p.id)}')">Let back in</button>
      </div>`).join('')}
    </div>` : '';

  const nobody = (!here.length && !waiting.length)
    ? tmEmpty(tmIc('people'), 'Nobody here yet',
        'When somebody makes an account on the sign-in page they appear here, waiting for you to approve them.')
    : '';
  const grants = tmMeIsAdmin() ? `<div id="tmGrantHost">${tmRenderGrants()}</div>` : '';
  return pending + err + list + gonelist + nobody + grants;
}

/* The "are you sure", inline (confirm() is never used), saying exactly what
   happens and what does not. */
function tmRemoveAskHtml(p){
  return `<div class="card tm-pad tm-ask" role="alert">
    <p>Remove <b>${tmX(tmPersonName(p))}</b> from the team? From the moment you press it they can see nothing: no hub, no client's prospects, no client channels. Every device they are signed in on is signed out; a page they already have open stops working within the hour. Nothing they wrote is deleted, and you can let them back in later.</p>
    <div class="tm-acts" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
      <button class="btn" type="button" onclick="tmDoRemove('${tmX(p.id)}')">Yes, remove them</button>
      <button class="btn ghost" type="button" onclick="tmAskRemove('')">No, keep them</button>
    </div>
  </div>`;
}

function viewTeam(){
  tmLoadTeam();
  return `<div id="tmTeamHost">${tmRenderTeam()}</div>`;
}

function tmDoApprove(id){ return coreOnce('tm:approve:'+id, async () => {
  const r = await tmApprove(id);
  if (!r.ok) { if (typeof toast === 'function') toast(r.error); return r }
  if (typeof toast === 'function') toast('They can sign in now.');
  await tmLoadTeam();
  return r;
}, typeof document !== 'undefined' ? document.activeElement : null) }
function tmAskRemove(id){
  tmS.ask = id ? String(id) : '';
  tmPaint('tmTeamHost', tmRenderTeam());
}
function tmDoRemove(id){ return coreOnce('tm:remove:'+id, async () => {
  const p = (tmS.people || []).find(x => String(x.id) === String(id));
  tmS.ask = ''; tmS.removing = String(id); tmPaint('tmTeamHost', tmRenderTeam());
  let r;
  try { r = await tmRemove(id); } finally { tmS.removing = ''; }
  if (typeof toast === 'function') toast(r.ok ? tmRemovedWords(r.data, p && p.email) : r.error);
  await tmLoadTeam();
  return r;
}, typeof document !== 'undefined' ? document.activeElement : null) }
function tmDoSetRole(id, role){ return coreOnce('tm:role:'+id, async () => {
  const r = await tmSetRole(id, role);
  if (typeof toast === 'function') toast(r.ok ? 'Role saved.' : r.error);
  if (r.ok) await tmLoadTeam();
  return r;
}, typeof document !== 'undefined' ? document.activeElement : null) }

/* ---- The work queue ------------------------------------------------ */

/* Each filter click starts a fresh read. The one that answers last is not the one that
   wins: only the newest read paints, so a slow answer for the old filter cannot land
   under the chip he has just picked. */
async function tmLoadWork(){
  const seq = ++tmS.workSeq;
  if (tmS.clients === null) await tmLoadClients();
  const [tasks, people] = await Promise.all([
    tmTasks({department: tmS.dept || null, assignee: tmS.who || null, status: TM_BOARD_STATUSES}),
    tmPeople()
  ]);
  if (seq !== tmS.workSeq) return;
  tmS.err = tasks.ok ? (people.ok ? '' : people.error) : tasks.error;
  tmS.tasks  = tasks.ok  ? tasks.data  : [];
  tmS.people = people.ok ? people.data : [];
  tmPaint('tmWorkHost', tmRenderWork());
}

function tmTaskCard(task, today){
  const t = today || tmToday();
  const due = tmDay(task.due_on);
  const late = tmIsOverdue(task, t);
  const client = tmClientName(task.client_id);
  const whenWords = !due ? 'No date' : late ? 'Overdue · ' + due : due === t ? 'Due today' : 'Due ' + due;
  return `<article class="tm-card tm-p${tmX(task.priority || 3)}${late ? ' tm-late' : ''}">
    <h5>${tmX(task.title || 'Untitled')}</h5>
    <div class="tm-tags">
      <span class="tm-tag">${tmX(tmDeptLabel(task.department))}</span>
      ${client ? `<span class="tm-tag tm-tag-client">${tmX(client)}</span>` : ''}
      <span class="tm-tag tm-when${late ? ' tm-late-tag' : ''}">${tmX(whenWords)}</span>
    </div>
    <div class="tm-cardfoot"><span class="tm-muted tm-small">${tmX(TM_PRIORITY_LABEL[task.priority] || 'Normal')}</span>
      <span class="tm-muted tm-small">${tmX(tmWhoName(task.assignee))}</span></div>
  </article>`;
}
function tmWhoName(id){
  if (!id) return 'Nobody yet';
  const p = (tmS.people || []).find(x => String(x.id) === String(id));
  return p ? tmPersonName(p) : 'Somebody';
}

/* The queue: a column per status, filterable by department and by person,
   with a card per task carrying its department, client and due date. */
function tmRenderWork(today){
  if (tmS.tasks === null) return tmLoading('the work queue');
  const t = today || tmToday();
  const tasks = tmS.tasks || [];
  const people = (tmS.people || []).filter(p => p.approved);

  const filters = `<div class="card tm-pad tm-filters">
    <label class="tm-field"><span>Department</span>
      <select onchange="tmFilterDept(this.value)">
        <option value=""${tmS.dept ? '' : ' selected'}>All eight</option>
        ${TM_DEPARTMENTS.map(d => `<option value="${d}"${tmS.dept === d ? ' selected' : ''}>${tmX(tmDeptLabel(d))}</option>`).join('')}
      </select></label>
    <label class="tm-field"><span>Person</span>
      <select onchange="tmFilterWho(this.value)">
        <option value=""${tmS.who ? '' : ' selected'}>Everyone</option>
        ${people.map(p => `<option value="${tmX(p.id)}"${String(tmS.who) === String(p.id) ? ' selected' : ''}>${tmX(tmPersonName(p))}</option>`).join('')}
      </select></label>
    ${tmS.dept || tmS.who ? '<button class="btn ghost" type="button" onclick="tmClearFilters()">Show everything</button>' : ''}
  </div>`;

  const err = tmS.err ? tmErrorCard(tmS.err, 'tmLoadWork()') : '';
  const board = `<div class="tm-board">${TM_BOARD_STATUSES.map(s => {
    const col = tasks.filter(x => x.status === s);
    const sorted = s === 'done' ? col : tmSortMine(col, t);
    return `<section class="tm-col tm-col-${s}">
      <header><h4>${tmX(tmStatusLabel(s))}</h4><span class="tm-count">${col.length}</span></header>
      ${col.length ? sorted.map(x => tmTaskCard(x, t)).join('') : '<p class="tm-muted tm-small tm-colempty">Nothing here.</p>'}
    </section>`;
  }).join('')}</div>`;

  const none = !tasks.length && !tmS.dept && !tmS.who
    ? tmEmpty(tmIc('check'), 'The queue is empty',
        'Nothing is waiting on anybody. Add the first task when there is something to do.')
    : '';
  return filters + err + (none || board);
}

function viewWork(){
  tmLoadWork();
  return `<div id="tmWorkHost">${tmRenderWork()}</div>`;
}
function tmFilterDept(d){ tmS.dept = TM_DEPARTMENTS.indexOf(String(d)) >= 0 ? String(d) : ''; tmS.tasks = null; tmPaint('tmWorkHost', tmRenderWork()); return tmLoadWork() }
function tmFilterWho(id){ tmS.who = id ? String(id) : ''; tmS.tasks = null; tmPaint('tmWorkHost', tmRenderWork()); return tmLoadWork() }
function tmClearFilters(){ tmS.dept = ''; tmS.who = ''; tmS.tasks = null; tmPaint('tmWorkHost', tmRenderWork()); return tmLoadWork() }

/* Forget everything on sign-out. */
function tmForget(){
  Object.assign(tmS, {people:null, tasks:null, clients:null, clientsErr:'', grants:null, grantErr:'',
    grantBusy:false, err:'', dept:'', who:'', busy:false, workSeq:tmS.workSeq + 1});
}
