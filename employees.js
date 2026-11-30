/* ===================== AVIANCE OS — Employees (the owner's staff screen) =====================
   Who works here, how she gets in, and the 1-to-1 chat with each person.
   Left: a slim strip of names — her name, a presence dot and an unread count, nothing else.
   Right: the chat with whoever is open — a header (her name, her email, when she was last here and a "⋯"
   menu), the thread (newest at the bottom, text + one file at a time) and the send box. Nothing else.
   The "⋯" menu holds her access code, her one-click invite link, her welcome page, "Clear this chat", her
   access, and "Add an employee".
   Deleting is always soft (deleted_at + an empty body) and always filtered by the open channel.

   Data (database functions in 20261125_staff.sql, owner only):
     staff_list()                        -> [{id,name,email,status,last_seen_at,channel_id,unread,code_set,created_at}]
     staff_add(p_name,p_email)           -> {staff_id, channel_id}
     staff_set_status(p_staff,p_status)   staff_mark_read(p_channel)   staff_doc_token(p_staff) -> token
   plus plain channel_messages / channel_members reads and writes (the owner is team, so normal RLS applies)
   and the `chat-files` bucket for attachments.
   The access code comes from the `staff-code` edge function, never from the database: it is returned once,
   held in emp.code only while that panel is open, never written to storage and never logged.
   The invite link comes from staff_link_new(p_staff,p_days) -> {token}: shown once the same way (emp.link).

   If a database function or the bucket is missing, every data function says "not set up yet" in plain English
   instead of throwing.

   House rules: data functions (emp*) resolve to {ok, data, error} and never throw; render functions are pure
   (data in, HTML string out) so the tests can call them; every string goes through esc(); ids reach handlers
   through empA(); nothing runs at load. */

/* ===================== 0. STATE ===================== */
const EMP_LIST_MS = 60000;                 // background refresh of the list + the sidebar badge
const EMP_CHAT_MS = 10000;                 // the open chat, while the tab is in front
/* What may be attached, and how big: one copy, in core.js, shared with her page. */
const EMP_MAX_FILE = CORE_FILE_MAX;
const EMP_OK_EXT = CORE_FILE_EXTS;
const EMP_BUCKET = 'chat-files';
const EMP_BODY_MAX = 4000;
const EMP_ON_MS = 2 * 60 * 1000;           // green: she was here in the last two minutes
const EMP_RECENT_MS = 60 * 60 * 1000;      // amber: within the hour
const EMP_DAY_MS = 24 * 60 * 60 * 1000;    // past a day a clock time alone would mislead
const EMP_NOT_READY = "The Employees area isn't switched on yet. Once the database update is applied, your staff will show here.";
const EMP_CODE_NOT_READY = "The access-code function isn't deployed yet, so there is no code to show. Try again once it is.";
const EMP_LINK_BASE = 'https://aviance.store/go?k=';   // rewritten to the caller-link function, which sends her on to /team
const EMP_LINK_DAYS = 14;
const EMP_LINK_FAIL = 'Aviance could not make a link. Try again in a moment.';
const EMP_FILES_NOT_READY = "File uploads aren't switched on yet. Send the message as text for now.";

const emp = {
  list: [], loaded: false, loading: false, err: null, missing: false, count: 0,
  open: null,                      // the staff id whose panel is open
  msgs: [], msgsLoaded: false, msgsErr: null, herReadAt: null,
  draft: '', sending: false, file: null, fileErr: null,
  adding: false, addErr: null, addBusy: false, addName: '', addEmail: '',
  code: null,                      // {staffId, code} — lives only while the panel is open
  link: null,                      // {staffId, url} — the one-click invite link, same rule
  codeErr: null,
  ask: '',                         // inline "are you sure": 'reset:<id>' 'revoke:<id>' 'clear:<id>' 'del:<msgId>'
  menu: '',                        // the staff id whose "⋯" menu is open
  delBusy: '', clearBusy: false,   // the message being deleted / the chat being cleared
  busy: {}, timer: null, chatTimer: null, seq: 0, mseq: 0,
  shown: null, shownLive: null,    // the HTML last painted (whole screen / thread only), so an unchanged tick paints nothing
};

/* ===================== 1. DATA ===================== */
function empSb() { try { if (typeof sb !== 'undefined' && sb) return sb; } catch (e) { } return (typeof window !== 'undefined' && window.sb) || null; }
function empUrl() { try { if (typeof SUPA_URL === 'string' && SUPA_URL) return SUPA_URL; } catch (e) { } return 'https://zjbxnkpktbghhudjbxhk.supabase.co'; }
function empKey() { try { if (typeof SUPA_KEY === 'string' && SUPA_KEY) return SUPA_KEY; } catch (e) { } return ''; }
function empOwnerId() { try { return (typeof authUser !== 'undefined' && authUser && authUser.uid) || null; } catch (e) { return null; } }

/* Is this "the database update has not been applied yet" rather than a real failure? */
function empMissing(err) {
  if (!err) return false;
  const msg = String(err.message || err), code = String(err.code || '');
  return code === 'PGRST202' || code === '42883' || code === '42P01' ||
    /could not find the function|does not exist|schema cache|bucket not found/i.test(msg);
}
function empPlain(err, fallback) {
  if (!err) return fallback;
  const msg = String(err.message || err), code = String(err.code || '');
  if (empMissing(err)) return EMP_NOT_READY;
  if (/failed to fetch|networkerror|network request|load failed|fetch failed/i.test(msg)) return "Can't reach Aviance right now. Check your connection and try again.";
  if (code === 'PGRST301' || /jwt|not authenticated|session/i.test(msg)) return 'Your sign-in has run out. Please sign in again.';
  if (code === '42501' || /permission denied|not authorized|row-level security/i.test(msg)) return "You don't have access to do that.";
  if (code === 'P0001' && msg) return msg;
  return fallback;
}
async function empRpc(name, args, fallback) {
  const s = empSb();
  if (!s) return { ok: false, data: null, error: 'Aviance is not ready yet. Please reload the page.', missing: false };
  try {
    const r = await s.rpc(name, args || {});
    if (r && r.error) return { ok: false, data: null, error: empPlain(r.error, fallback), missing: empMissing(r.error) };
    return { ok: true, data: r ? r.data : null, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, fallback), missing: empMissing(e) }; }
}

function empRow(r) {
  return {
    id: r.id, name: r.name || '', email: r.email || '', status: r.status || 'invited',
    lastSeenAt: r.last_seen_at || null, channelId: r.channel_id || null,
    unread: Math.max(0, Number(r.unread) || 0), codeSet: !!r.code_set, createdAt: r.created_at || null,
  };
}
function empMsgRow(r) {
  return {
    id: r.id, authorUser: r.author_user || null, authorPerson: r.author_person || null,
    body: r.body || '', attachment: r.attachment_url || null,
    createdAt: r.created_at || null, kind: r.msg_kind || 'chat',
  };
}

async function empFetchList() {
  const r = await empRpc('staff_list', {}, "The staff list didn't load. Try again.");
  if (!r.ok) return r;
  const rows = (Array.isArray(r.data) ? r.data : []).filter(x => x && x.id).map(empRow);
  rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  return { ok: true, data: rows, error: null, missing: false };
}

/* The two checks the Add form runs before anything reaches the database. Pure. */
function empNameProblem(name) {
  const n = String(name == null ? '' : name).trim();
  if (!n) return 'Type her name.';
  if (n.length < 2) return 'That name looks too short.';
  if (n.length > 80) return 'Keep the name under 80 characters.';
  return '';
}
function empEmailProblem(email) {
  const e = String(email == null ? '' : email).trim();
  if (!e) return 'Type her email address.';
  if (e.length > 160) return 'That email address is too long.';
  if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(e)) return "That doesn't look like an email address.";
  return '';
}
function empFileProblem(file) {
  if (!file) return '';
  const name = String((file && file.name) || '');
  const size = Number((file && file.size) || 0);
  const ext = empExt(name);
  if (!name) return 'Pick a file first.';
  if (!ext || EMP_OK_EXT.indexOf(ext) < 0) return 'You can send an image, a PDF, a Word file or a CSV.';
  if (size > EMP_MAX_FILE) return 'That file is bigger than 10 MB. Send a smaller one.';
  return '';
}
function empExt(name) {
  const m = String(name == null ? '' : name).toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : '';
}

async function empAdd(name, email) {
  const n = String(name == null ? '' : name).trim(), e = String(email == null ? '' : email).trim();
  const bad = empNameProblem(n) || empEmailProblem(e);
  if (bad) return { ok: false, data: null, error: bad, missing: false };
  return empRpc('staff_add', { p_name: n, p_email: e.toLowerCase() }, "She wasn't added. Try again.");
}
async function empSetStatus(staffId, status) {
  if (!staffId) return { ok: false, data: null, error: 'Pick a person first.', missing: false };
  if (['active', 'invited', 'revoked'].indexOf(String(status)) < 0) return { ok: false, data: null, error: 'That is not a status.', missing: false };
  return empRpc('staff_set_status', { p_staff: staffId, p_status: String(status) }, "That didn't change. Try again.");
}
async function empMarkRead(channelId) {
  if (!channelId) return { ok: false, data: null, error: 'There is no channel to mark read.', missing: false };
  return empRpc('staff_mark_read', { p_channel: channelId }, '');
}
/* The welcome one-pager: a signed token, opened in a new tab as doc.html#<token>. */
async function empDocLink(staffId) {
  if (!staffId) return { ok: false, data: null, error: 'Pick a person first.', missing: false };
  const r = await empRpc('staff_doc_token', { p_staff: staffId }, "The welcome page link didn't come back. Try again.");
  if (!r.ok) return r;
  const url = empDocUrl(r.data);
  if (!url) return { ok: false, data: null, error: "The welcome page isn't ready yet.", missing: true };
  return { ok: true, data: url, error: null, missing: false };
}
function empDocUrl(token) {
  const t = String(token == null ? '' : token).trim();
  return /^[A-Za-z0-9._~-]{8,512}$/.test(t) ? ('doc.html#' + t) : '';
}

/* There used to be a second list here without msg_kind, tried when the first
   read failed on that column ("an older database"). The live database has the
   column (checked 2026-11-27), and the send below has always written msg_kind
   unconditionally — so on a database without it the chat could be read but
   never written to. The fallback protected half of a screen. */
const empMsgCols = 'id,channel_id,author_user,author_person,body,attachment_url,created_at,msg_kind';
async function empMessages(channelId) {
  const s = empSb();
  if (!s) return { ok: false, data: null, error: 'Aviance is not ready yet. Please reload the page.', missing: false };
  if (!channelId) return { ok: false, data: null, error: 'There is no channel to open yet.', missing: false };
  try {
    const ask = () => s.from('channel_messages').select(empMsgCols).eq('channel_id', channelId)
      .is('deleted_at', null).order('created_at', { ascending: true }).limit(300);
    const r = await ask();
    if (!r) return { ok: false, data: null, error: 'No answer from Aviance.', missing: false };
    if (r.error) return { ok: false, data: null, error: empPlain(r.error, "The messages didn't load. Try again."), missing: empMissing(r.error) };
    return { ok: true, data: (r.data || []).map(empMsgRow), error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "The messages didn't load. Try again."), missing: empMissing(e) }; }
}
/* Her last_read_at on the channel: that is what "Seen" means. */
async function empHerReadAt(channelId) {
  const s = empSb();
  if (!s || !channelId) return { ok: true, data: null, error: null, missing: false };
  try {
    const r = await s.from('channel_members').select('user_id,last_read_at').eq('channel_id', channelId);
    if (r && r.error) return { ok: false, data: null, error: empPlain(r.error, ''), missing: empMissing(r.error) };
    const me = empOwnerId();
    const hers = (r && r.data || []).filter(x => x && x.user_id && x.user_id !== me);
    let best = null;
    hers.forEach(x => { const t = Date.parse(x.last_read_at || ''); if (t && (!best || t > Date.parse(best))) best = x.last_read_at; });
    return { ok: true, data: best, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, ''), missing: empMissing(e) }; }
}
async function empSendMessage(channelId, body, attachment) {
  const s = empSb();
  if (!s) return { ok: false, data: null, error: 'Aviance is not ready yet. Please reload the page.', missing: false };
  if (!channelId) return { ok: false, data: null, error: 'There is no channel to write to yet.', missing: false };
  const text = String(body == null ? '' : body).trim().slice(0, EMP_BODY_MAX);
  const file = attachment ? String(attachment) : null;
  if (!text && !file) return { ok: false, data: null, error: 'Write a message first.', missing: false };
  const me = empOwnerId();
  if (!me) return { ok: false, data: null, error: 'Your sign-in has run out. Please sign in again.', missing: false };
  try {
    const row = { channel_id: channelId, author_user: me, body: text, msg_kind: 'chat' };
    if (file) row.attachment_url = file;
    const r = await s.from('channel_messages').insert(row).select(empMsgCols).single();
    if (!r) return { ok: false, data: null, error: 'No answer from Aviance.', missing: false };
    if (r.error) return { ok: false, data: null, error: empPlain(r.error, "That didn't send. Try again."), missing: empMissing(r.error) };
    return { ok: true, data: r.data ? empMsgRow(r.data) : null, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "That didn't send. Try again."), missing: empMissing(e) }; }
}
function empUuid() {
  try { if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { }
  return 'f' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
}
/* Paths are <channel_id>/<uuid>.<ext>, as the bucket's policies expect. */
function empFilePath(channelId, name) {
  const ext = empExt(name);
  return String(channelId || '') + '/' + empUuid() + (ext ? '.' + ext : '');
}
async function empUpload(channelId, file) {
  const s = empSb();
  if (!s || !s.storage) return { ok: false, data: null, error: EMP_FILES_NOT_READY, missing: true };
  const bad = empFileProblem(file);
  if (bad) return { ok: false, data: null, error: bad, missing: false };
  if (!channelId) return { ok: false, data: null, error: 'There is no channel to send a file to yet.', missing: false };
  const path = empFilePath(channelId, file.name);
  try {
    const r = await s.storage.from(EMP_BUCKET).upload(path, file, { upsert: false, contentType: (file && file.type) || undefined });
    if (r && r.error) {
      const m = String(r.error.message || '');
      if (/bucket not found|not found/i.test(m)) return { ok: false, data: null, error: EMP_FILES_NOT_READY, missing: true };
      return { ok: false, data: null, error: empPlain(r.error, "That file didn't upload. Try again."), missing: false };
    }
    return { ok: true, data: path, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "That file didn't upload. Try again."), missing: empMissing(e) }; }
}
async function empFileUrl(pathOrLink) {
  const p = String(pathOrLink == null ? '' : pathOrLink).trim();
  if (!p) return { ok: false, data: null, error: 'There is no file here.', missing: false };
  if (/^https?:\/\//i.test(p)) return { ok: true, data: p, error: null, missing: false };
  const s = empSb();
  if (!s || !s.storage) return { ok: false, data: null, error: EMP_FILES_NOT_READY, missing: true };
  try {
    const r = await s.storage.from(EMP_BUCKET).createSignedUrl(p, 120);
    if (r && r.error) return { ok: false, data: null, error: empPlain(r.error, "That file didn't open. Try again."), missing: empMissing(r.error) };
    const url = (r && r.data && (r.data.signedUrl || r.data.signedURL)) || '';
    if (!url) return { ok: false, data: null, error: "That file didn't open. Try again.", missing: false };
    return { ok: true, data: url, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "That file didn't open. Try again."), missing: empMissing(e) }; }
}

/* The access code. The edge function makes it, sets it as her password and hands it back once.
   It is never logged and never kept anywhere but emp.code, which is dropped when the panel closes. */
async function empCode(staffId) {
  if (!staffId) return { ok: false, data: null, error: 'Pick a person first.', missing: false };
  const s = empSb();
  if (!s || !s.auth || typeof fetch !== 'function') return { ok: false, data: null, error: 'Aviance is not ready yet. Please reload the page.', missing: false };
  let token = '';
  try { const g = await s.auth.getSession(); token = (g && g.data && g.data.session && g.data.session.access_token) || ''; } catch (e) { token = ''; }
  if (!token) return { ok: false, data: null, error: 'Your sign-in has run out. Please sign in again.', missing: false };
  try {
    const res = await fetch(empUrl() + '/functions/v1/staff-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, apikey: empKey() },
      body: JSON.stringify({ staff_id: staffId }),
    });
    let j = null;
    try { j = await res.json(); } catch (e) { j = null; }
    if (res && res.ok && j && j.ok && typeof j.code === 'string' && j.code) return { ok: true, data: j.code, error: null, missing: false };
    if (res && (res.status === 404 || res.status === 501)) return { ok: false, data: null, error: EMP_CODE_NOT_READY, missing: true };
    if (res && res.status === 401) return { ok: false, data: null, error: 'Your sign-in has run out. Please sign in again.', missing: false };
    if (res && res.status === 403) return { ok: false, data: null, error: "You don't have access to do that.", missing: false };
    const said = j && typeof j.error === 'string' && j.error ? j.error : '';
    return { ok: false, data: null, error: said || "The code didn't come back. Try again.", missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "The code didn't come back. Try again."), missing: false }; }
}

/* The one-click invite link. staff_link_new stores only a hash of the token and hands the token back
   once, so this is the only moment the real URL exists. Making a new one switches the old one off. */
async function empLinkNew(staffId) {
  if (!staffId) return { ok: false, data: null, error: 'Pick a person first.', missing: false };
  const r = await empRpc('staff_link_new', { p_staff: staffId, p_days: EMP_LINK_DAYS }, EMP_LINK_FAIL);
  if (!r.ok) return r;
  const token = r.data && r.data.token ? String(r.data.token) : '';
  if (!token) return { ok: false, data: null, error: EMP_LINK_FAIL, missing: false };
  return { ok: true, data: { url: EMP_LINK_BASE + encodeURIComponent(token), expires: (r.data && r.data.expires_at) || null }, error: null, missing: false };
}

/* ---- deleting: always soft, always inside the open channel ----
   The row stays so her page can hide it (she filters on deleted_at); the words go for good.
   Both of these filter by channel_id as well as the id, so a slip can never reach another chat. */
function empStamp() { return new Date().toISOString(); }
function empDelPatch() { return { deleted_at: empStamp(), body: '' }; }
function empUpdater() {
  const s = empSb();
  if (!s) return null;
  try {
    const q = s.from('channel_messages');
    return q && typeof q.update === 'function' ? q : null;
  } catch (e) { return null; }
}
async function empDeleteMessage(channelId, msgId) {
  if (!channelId || !msgId) return { ok: false, data: null, error: 'There is nothing to delete.', missing: false };
  const q = empUpdater();
  if (!q) return { ok: false, data: null, error: EMP_NOT_READY, missing: true };
  try {
    const r = await q.update(empDelPatch()).eq('channel_id', channelId).eq('id', msgId);
    if (r && r.error) return { ok: false, data: null, error: empPlain(r.error, "That message wasn't deleted. Try again."), missing: empMissing(r.error) };
    return { ok: true, data: null, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "That message wasn't deleted. Try again."), missing: empMissing(e) }; }
}
async function empClearChannel(channelId) {
  if (!channelId) return { ok: false, data: null, error: 'There is no chat to clear yet.', missing: false };
  const q = empUpdater();
  if (!q) return { ok: false, data: null, error: EMP_NOT_READY, missing: true };
  try {
    /* Only this channel, and only what is still there: already-deleted rows keep their first stamp. */
    const r = await q.update(empDelPatch()).eq('channel_id', channelId).is('deleted_at', null);
    if (r && r.error) return { ok: false, data: null, error: empPlain(r.error, "The chat wasn't cleared. Try again."), missing: empMissing(r.error) };
    return { ok: true, data: null, error: null, missing: false };
  } catch (e) { return { ok: false, data: null, error: empPlain(e, "The chat wasn't cleared. Try again."), missing: empMissing(e) }; }
}

/* ===================== 2. NAV BADGE ===================== */
function empIsOwner() { try { return !!(typeof authUser !== 'undefined' && authUser && authUser.role === 'admin'); } catch (e) { return false; } }
function empUnreadTotal(list) {
  return (Array.isArray(list) ? list : []).reduce((n, s) => n + (Math.max(0, Number(s && s.unread) || 0)), 0);
}
function empCount() {
  if (!empIsOwner()) { empStop(); return 0; }
  empStart();
  const n = Number(emp.count) || 0;
  return n > 99 ? '99+' : n;
}
function empStart() {
  if (emp.timer || emp.missing || typeof setInterval !== 'function') return;
  emp.timer = setInterval(empTick, EMP_LIST_MS);
  if (emp.timer && emp.timer.unref) emp.timer.unref();
  setTimeout(empTick, 0);
}
function empStop() { if (emp.timer) { clearInterval(emp.timer); emp.timer = null; } }
async function empTick() {
  if (!empIsOwner() || emp.missing) { empStop(); return; }
  if (typeof document !== 'undefined' && document.hidden) return;
  await empLoad(true);
}
function empSetCount(n) {
  const changed = n !== emp.count; emp.count = n;
  if (changed) { try { if (typeof renderNav === 'function') renderNav(); } catch (e) { } }
}
/* Sign-out: drop the list, the messages and — above all — any code still on screen. */
function employeesForget() {
  empStop(); empChatStop();
  Object.assign(emp, {
    list: [], loaded: false, loading: false, err: null, missing: false, count: 0,
    open: null, msgs: [], msgsLoaded: false, msgsErr: null, herReadAt: null,
    draft: '', sending: false, file: null, fileErr: null,
    adding: false, addErr: null, addBusy: false, addName: '', addEmail: '', code: null, link: null, codeErr: null,
    ask: '', menu: '', delBusy: '', clearBusy: false, busy: {}, seq: emp.seq + 1, mseq: emp.mseq + 1,
    shown: null, shownLive: null,
  });
}

/* ===================== 3. RENDER (pure: data in, HTML string out) ===================== */
const empA = coreAttr;
function empEl(id) { return typeof document !== 'undefined' ? document.getElementById(id) : null; }

/* 'HH:MM' in the reader's own zone, from core.js. */
const empTime = coreHm;
/* coreAgo, and under a team member's name a time we do not have reads 'never'. */
function empAgo(iso) { return coreAgo(iso, 'never') }
/* The presence dot. Her page writes last_seen_at every few seconds while she has it open,
   so a fresh stamp really does mean "she is there now". */
function empPresence(iso) {
  const t = Date.parse(iso || '');
  if (!t) return { tone: 'never', text: 'Not signed in yet' };
  const age = Date.now() - t;
  if (age <= EMP_ON_MS) return { tone: 'on', text: 'Online now' };
  if (age <= EMP_RECENT_MS) return { tone: 'recent', text: 'Last seen ' + empTime(iso) };
  /* Older than an hour: a clock time alone would mislead once a day has passed. */
  return { tone: 'off', text: age <= EMP_DAY_MS ? 'Last seen ' + empTime(iso) : 'Last seen ' + empAgo(iso) };
}
/* The dot carries its own words, because a colour on its own says nothing to a screen reader. */
function empDotHTML(iso) {
  const p = empPresence(iso);
  return `<span class="emp-dot ${p.tone}" role="img" title="${esc(p.text)}" aria-label="${esc(p.text)}"></span>`;
}
function empAttachName(url) {
  let s = String(url == null ? '' : url).split('?')[0].split('#')[0];
  s = s.slice(s.lastIndexOf('/') + 1);
  try { s = decodeURIComponent(s); } catch (e) { /* keep it as it came */ }
  return s || 'Attachment';
}
/* "Seen 14:32" under the last message the owner sent, or "Sent" when she has not read it yet. */
function empSeenText(msgs, ctx) {
  const c = ctx || {};
  const mine = (Array.isArray(msgs) ? msgs : []).filter(m => m && c.ownerId && m.authorUser === c.ownerId);
  const last = mine[mine.length - 1];
  if (!last) return '';
  const read = Date.parse(c.herReadAt || '');
  const sent = Date.parse(last.createdAt || '');
  if (read && sent && read >= sent) return 'Seen ' + empTime(c.herReadAt);
  return 'Sent';
}

function empEmptyHTML(list) {
  const any = (Array.isArray(list) ? list : []).length;
  return `<div class="card emp-blank">
    <h3>${any ? 'Pick someone' : 'No one works here yet'}</h3>
    <p>${any ? 'Click a name on the left to open your chat with her.'
      : 'Add someone and she gets her own private channel with you — and nothing else in Aviance.'}</p>
    <button type="button" class="btn" onclick="empAddOpen()">Add an employee</button>
  </div>`;
}
function empAddFormHTML(ctx) {
  const c = ctx || {};
  return `<form class="card emp-add" onsubmit="empAddSave(event);return false;" aria-label="Add an employee">
    <h3>Add an employee</h3>
    <label class="emp-lab" for="empAddName">Her name</label>
    <input id="empAddName" type="text" autocomplete="off" maxlength="80" value="${esc(c.addName || '')}" placeholder="Jane Perera">
    <label class="emp-lab" for="empAddEmail">Her email (the Gmail she will sign in with)</label>
    <input id="empAddEmail" type="email" autocomplete="off" maxlength="160" value="${esc(c.addEmail || '')}" placeholder="jane@gmail.com">
    ${c.addErr ? `<p class="emp-bad" role="alert">${esc(c.addErr)}</p>` : ''}
    <p class="emp-note">This makes her channel. She still needs an access code — you generate that next, and send it to her yourself.</p>
    <div class="emp-acts">
      <button type="submit" class="btn"${c.addBusy ? ' disabled' : ''}>${c.addBusy ? 'Adding…' : 'Add her'}</button>
      <button type="button" class="btn ghost" onclick="empAddCancel()"${c.addBusy ? ' disabled' : ''}>Cancel</button>
    </div>
  </form>`;
}
/* One row in the strip: her name, her dot, and an unread count if there is one. Nothing else —
   the email and the "last seen" live in the chat header on the right. */
function empRowHTML(s, ctx) {
  const c = ctx || {}, on = c.openId && s && s.id === c.openId;
  const unread = Math.max(0, Number(s && s.unread) || 0);
  const p = empPresence(s && s.lastSeenAt);
  return `<button type="button" role="listitem" class="emp-row${on ? ' on' : ''}" onclick="empOpen(${empA(s.id)})"${on ? ' aria-current="true"' : ''}
      aria-label="${esc((s.name || 'Employee') + ' — ' + p.text + (unread ? ', ' + unread + ' unread' : ''))}">
    ${empDotHTML(s && s.lastSeenAt)}<span class="emp-rname">${esc(s.name || 'No name')}</span>
    ${unread ? `<span class="badge red" aria-hidden="true">${esc(unread > 99 ? '99+' : unread)}</span>` : ''}
  </button>`;
}
function empListHTML(list, ctx) {
  const rows = Array.isArray(list) ? list : [];
  if (!rows.length) return `<div class="card emp-none">Nobody is set up yet.</div>`;
  return `<div class="emp-list" role="list">${rows.map(s => empRowHTML(s, ctx)).join('')}</div>`;
}
/* The code, shown once. No copy of it is kept once this panel closes. */
function empCodeHTML(code, staff) {
  const c = String(code == null ? '' : code);
  const who = (staff && staff.name) || 'her';
  if (!c) return '';
  return `<div class="card emp-code" role="alert" aria-live="assertive">
    <h3>${esc(who)}’s access code</h3>
    <p class="emp-code-val" id="empCodeVal">${esc(c)}</p>
    <div class="emp-acts">
      <button type="button" class="btn" onclick="empCopyCode()">Copy code</button>
      <button type="button" class="btn ghost" onclick="empCodeHide()">Done — I’ve copied it</button>
    </div>
    <p class="emp-code-warn"><b>This code is shown once and will not be shown again.</b> Send it to ${esc(who)} yourself —
      she signs in at aviance.store/team with her email address and this code. If it gets lost, press “Reset code” and send her the new one.</p>
  </div>`;
}
/* The one-click invite link, shown once. Sending it is all she needs: it signs her in and lands her
   on her own page, with no email to type and no code to copy. It runs out on its own. */
function empLinkHTML(url, staff) {
  const v = String(url == null ? '' : url);
  const who = (staff && staff.name) || 'her';
  if (!v) return '';
  return `<div class="card emp-code" role="alert" aria-live="assertive">
    <h3>${esc(who)}’s one-click link</h3>
    <p class="emp-code-val emp-code-url" id="empLinkVal">${esc(v)}</p>
    <div class="emp-acts">
      <button type="button" class="btn" onclick="empCopyLink()">Copy link</button>
      <button type="button" class="btn ghost" onclick="empLinkHide()">Done — I’ve copied it</button>
    </div>
    <p class="emp-code-warn"><b>This link is shown once and will not be shown again.</b> Send it to ${esc(who)} on
      WhatsApp or by email. She taps it and lands on her own page, already signed in.</p>
    <p class="emp-code-warn">It works for ${EMP_LINK_DAYS} days and anyone holding it can open her chat with you, so send it to her and
      nobody else. Choose “Invite link” again to make a new one, which switches the old one off.</p>
  </div>`;
}
/* Every destructive step asks here first, inline. confirm() is never used. */
function empAskHTML(what, s) {
  const w = String(what || '');
  if (w === 'clear') {
    return `<div class="emp-ask" role="alert">
      <p>Clear your whole chat with ${esc((s && s.name) || 'her')}? Every message goes from both sides. This cannot be undone.</p>
      <div class="emp-acts">
        <button type="button" class="btn" onclick="empClearGo(${empA(s && s.id)})">Yes, clear it</button>
        <button type="button" class="btn ghost" onclick="empAskNo()">No, keep it</button>
      </div>
    </div>`;
  }
  const reset = w === 'reset';
  return `<div class="emp-ask" role="alert">
    <p>${reset ? `Make a new code for ${esc((s && s.name) || 'her')}? Her old code stops working straight away and any invite link she has is switched off. Every device she is signed in on is signed out; a page she already has open stops working within the hour.`
      : `Take away ${esc((s && s.name) || 'her')}’s access? She won’t be able to sign in, she can read nothing from the moment you press it, and her invite link stops working. Every device she is signed in on is signed out; a page she already has open stops working within the hour. Nothing is deleted — you can let her back in later.`}</p>
    <div class="emp-acts">
      <button type="button" class="btn" onclick="${reset ? `empCodeGo(${empA(s && s.id)})` : `empRevokeGo(${empA(s && s.id)})`}">${reset ? 'Yes, new code' : 'Yes, take it away'}</button>
      <button type="button" class="btn ghost" onclick="empAskNo()">No, leave it</button>
    </div>
  </div>`;
}
/* The one menu on the screen: what to do about the person who is open, plus adding someone new. */
function empMenuHTML(s, ctx) {
  const c = ctx || {}, busy = (c.busy && c.busy[s.id]) || '';
  const revoked = s.status === 'revoked';
  return `<div class="emp-menu" role="menu" aria-label="${esc('More for ' + (s.name || 'her'))}">
    <button type="button" role="menuitem" class="emp-mi" onclick="${s.codeSet ? `empAskYes('reset',${empA(s.id)})` : `empCodeGo(${empA(s.id)})`}"${busy ? ' disabled' : ''}>
      ${busy === 'code' ? 'Making a code…' : (s.codeSet ? 'Reset code' : 'Generate access code')}</button>
    <button type="button" role="menuitem" class="emp-mi" onclick="empLinkGo(${empA(s.id)})"${busy || revoked ? ' disabled' : ''}>${busy === 'link' ? 'Making a link…' : 'Invite link'}</button>
    <button type="button" role="menuitem" class="emp-mi" onclick="empWelcome(${empA(s.id)})"${busy ? ' disabled' : ''}>${busy === 'doc' ? 'Opening…' : 'Welcome page'}</button>
    <button type="button" role="menuitem" class="emp-mi" onclick="empAskYes('clear',${empA(s.id)})"${c.clearBusy ? ' disabled' : ''}>${c.clearBusy ? 'Clearing…' : 'Clear this chat'}</button>
    <button type="button" role="menuitem" class="emp-mi" onclick="${revoked ? `empRevokeGo(${empA(s.id)},'active')` : `empAskYes('revoke',${empA(s.id)})`}"${busy ? ' disabled' : ''}>
      ${busy === 'status' ? 'Changing…' : (revoked ? 'Let her back in' : 'Revoke access')}</button>
    <button type="button" role="menuitem" class="emp-mi" onclick="empAddOpen()">Add an employee</button>
  </div>`;
}
/* The chat header: who she is, how to reach her, when she was last here, and the ⋯ menu. */
function empHeadHTML(s, ctx) {
  const c = ctx || {}, on = !!(c.menuOpen && c.menuOpen === s.id);
  const p = empPresence(s.lastSeenAt);
  return `<header class="emp-head">
    <div class="emp-hwho">
      <h2 class="emp-hname">${empDotHTML(s.lastSeenAt)}<span>${esc(s.name || 'No name')}</span></h2>
      <p class="emp-hsub"><span class="emp-hmail">${esc(s.email || '')}</span><span class="emp-hseen">${esc(p.text)}</span></p>
    </div>
    <div class="emp-hmore">
      <button type="button" class="emp-more" id="empMoreBtn" aria-haspopup="menu" aria-expanded="${on ? 'true' : 'false'}"
        aria-label="${esc('More for ' + (s.name || 'her'))}" onclick="empMenuToggle(${empA(s.id)})">⋯</button>
      ${on ? empMenuHTML(s, c) : ''}
    </div>
  </header>`;
}
function empMsgHTML(m, ctx) {
  const c = ctx || {};
  const mine = !!(c.ownerId && m && m.authorUser === c.ownerId);
  const sys = m && m.kind && m.kind !== 'chat';
  const asking = c.ask === 'del:' + (m && m.id);
  const busy = c.delBusy === (m && m.id);
  return `<div class="emp-msg${mine ? ' mine' : ''}${sys ? ' sys' : ''}">
    <div class="emp-bub">
      ${m.body ? `<p class="emp-btext">${esc(m.body)}</p>` : ''}
      ${m.attachment ? `<button type="button" class="emp-file" onclick="empOpenFile(${empA(m.attachment)})">${esc(empAttachName(m.attachment))}</button>` : ''}
      ${!m.body && !m.attachment ? `<p class="emp-btext emp-muted">(empty message)</p>` : ''}
    </div>
    ${asking ? `<span class="emp-dask" role="alert">Delete it?
      <button type="button" class="emp-link" onclick="empDelGo(${empA(m.id)})"${busy ? ' disabled' : ''}>${busy ? 'Deleting…' : 'Yes'}</button>
      <button type="button" class="emp-link" onclick="empAskNo()">No</button></span>`
      : `<button type="button" class="emp-del" onclick="empAskYes('del',${empA(m.id)})"
        aria-label="Delete this message">Delete</button>`}
    <time class="emp-mtime">${esc(empTime(m.createdAt))}</time>
  </div>`;
}
function empChatHTML(msgs, ctx) {
  const c = ctx || {}, rows = Array.isArray(msgs) ? msgs : [];
  if (!c.msgsLoaded && c.msgsErr) return `<div class="emp-thread"><p class="emp-bad" role="alert">${esc(c.msgsErr)}</p>
    <button type="button" class="btn ghost" onclick="empLoadMessages(true)">Try again</button></div>`;
  if (!c.msgsLoaded) return `<div class="emp-thread"><p class="emp-muted" role="status">Loading the messages…</p></div>`;
  if (!rows.length) return `<div class="emp-thread"><p class="emp-muted">No messages yet. Say hello — she sees this the moment she signs in.</p></div>`;
  const seen = empSeenText(rows, c);
  return `<div class="emp-thread" id="empThread">${rows.map(m => empMsgHTML(m, c)).join('')}
    ${seen ? `<p class="emp-seen" aria-live="polite">${esc(seen)}</p>` : ''}</div>`;
}
function empComposerHTML(ctx) {
  const c = ctx || {};
  return `<div class="emp-comp">
    ${c.msgsErr && c.msgsLoaded ? `<p class="emp-bad" role="alert">${esc(c.msgsErr)}</p>` : ''}
    ${c.fileErr ? `<p class="emp-bad" role="alert">${esc(c.fileErr)}</p>` : ''}
    ${c.fileName ? `<p class="emp-pick">Attaching <b>${esc(c.fileName)}</b> <button type="button" class="emp-x" onclick="empDropFile()">Remove</button></p>` : ''}
    <textarea id="empDraft" class="emp-box" rows="2" maxlength="${EMP_BODY_MAX}" placeholder="Write to her…"
      oninput="empDraftIn(this.value)" onkeydown="empKey(event)"${c.sending ? ' disabled' : ''}>${esc(c.draft || '')}</textarea>
    <div class="emp-acts">
      <button type="button" class="btn" onclick="empSendClick()"${c.sending ? ' disabled' : ''}>${c.sending ? 'Sending…' : 'Send'}</button>
      <button type="button" class="btn ghost" onclick="empPick()"${c.sending ? ' disabled' : ''}>Attach a file</button>
      <input type="file" id="empFile" hidden onchange="empFileIn(this)">
      <span class="emp-muted emp-tip">Ctrl+Enter sends</span>
    </div>
  </div>`;
}
function empPanelHTML(s, ctx) {
  const c = ctx || {};
  const codeOn = !!(c.code && c.code.staffId === s.id && c.code.code);
  const linkOn = !!(c.link && c.link.staffId === s.id && c.link.url);
  return `<div class="emp-panel">
    <section class="card emp-chat" aria-label="${esc('Chat with ' + (s.name || 'her'))}">
      ${empHeadHTML(s, c)}
      ${c.ask === 'reset:' + s.id ? empAskHTML('reset', s) : ''}
      ${c.ask === 'revoke:' + s.id ? empAskHTML('revoke', s) : ''}
      ${c.ask === 'clear:' + s.id ? empAskHTML('clear', s) : ''}
      ${c.codeErr ? `<p class="emp-bad" role="alert">${esc(c.codeErr)}</p>` : ''}
      ${codeOn ? empCodeHTML(c.code.code, s) : ''}
      ${linkOn ? empLinkHTML(c.link.url, s) : ''}
      <div class="emp-live" id="empLive">${empChatHTML(c.msgs, c)}</div>
      ${empComposerHTML(c)}
    </section>
  </div>`;
}
function empScreenHTML(list, ctx) {
  const c = ctx || {}, rows = Array.isArray(list) ? list : [];
  const open = rows.find(s => s && s.id === c.openId) || null;
  return `${c.err ? `<div class="emp-bad emp-top" role="alert">${esc(c.err)}</div>` : ''}
    <div class="emp-grid">
      <nav class="emp-strip" aria-label="Your staff">${empListHTML(rows, c)}</nav>
      <section class="emp-main">
        ${c.adding ? empAddFormHTML(c) : ''}
        ${open ? empPanelHTML(open, c) : (c.adding ? '' : empEmptyHTML(rows))}
      </section>
    </div>`;
}

/* ===================== 4. THE SCREEN ===================== */
function empCtx() {
  return {
    openId: emp.open, ownerId: empOwnerId(), err: emp.err,
    adding: emp.adding, addErr: emp.addErr, addBusy: emp.addBusy,
    addName: emp.addName, addEmail: emp.addEmail,
    busy: emp.busy, code: emp.code, link: emp.link, codeErr: emp.codeErr, ask: emp.ask,
    menuOpen: emp.menu, delBusy: emp.delBusy, clearBusy: emp.clearBusy,
    msgs: emp.msgs, msgsLoaded: emp.msgsLoaded, msgsErr: emp.msgsErr, herReadAt: emp.herReadAt,
    draft: emp.draft, sending: emp.sending, fileName: emp.file ? emp.file.name : '', fileErr: emp.fileErr,
  };
}
function viewEmployees() {
  empLoad(false);
  const html = empBodyHTML();
  emp.shown = html; emp.shownLive = null;
  return `<div class="emp" id="empRoot">${html}</div>`;
}
function empBodyHTML() {
  if (!emp.loaded && emp.err) {
    return `<div class="card emp-blank" role="alert"><h3>${esc(emp.missing ? 'Not switched on yet' : "The staff list didn't load")}</h3>
      <p>${esc(emp.err)}</p>${emp.missing ? '' : `<button type="button" class="btn" onclick="empLoad(true)">Try again</button>`}</div>`;
  }
  if (!emp.loaded) return `<div class="card emp-blank" role="status">Loading your staff…</div>`;
  return empScreenHTML(emp.list, empCtx());
}
function empPaint() {
  const r = empEl('empRoot');
  if (!r) return;
  /* Don't wipe what he is typing: a repaint while a box has focus would lose the caret. */
  const a = typeof document !== 'undefined' ? document.activeElement : null;
  if (a && a.id && (a.id === 'empAddName' || a.id === 'empAddEmail')) return;
  const stay = empReadingUp();
  if (a && a.id === 'empDraft') {
    /* He is typing a reply: leave the box alone, but her new messages still have to appear above it. */
    const live = empEl('empLive'), open = empOpenRow();
    if (!live || !open) return;
    const html = empChatHTML(emp.msgs, empCtx());
    if (html === emp.shownLive) return;
    live.innerHTML = html; emp.shownLive = html;
    emp.shown = null;                        // the page no longer matches the last full paint
    if (!stay) empScrollChat();
    return;
  }
  const html = empBodyHTML();
  if (html === emp.shown) return;            // nothing changed: a tick must not disturb the page
  r.innerHTML = html; emp.shown = html; emp.shownLive = null;
  if (!stay) empScrollChat();
}
function empScrollChat() {
  const t = empEl('empThread');
  if (t && typeof t.scrollHeight === 'number') t.scrollTop = t.scrollHeight;
}
/* True when he has scrolled up to read older messages, so a background refresh must not drag him down. */
function empReadingUp() {
  const t = empEl('empThread');
  if (!t || typeof t.scrollHeight !== 'number' || typeof t.clientHeight !== 'number') return false;
  return t.scrollHeight - t.scrollTop - t.clientHeight > 120;
}
async function empLoad(force) {
  if (emp.loading && !force) return;
  emp.loading = true;
  const seq = ++emp.seq;
  let r;
  /* emp.loading left true makes empLoad() refuse every later call, so the list
     and the unread badge freeze with no sign that anything is wrong. */
  try { r = await empFetchList(); }
  catch (e) { emp.loading = false; emp.err = empPlain(e, "Your team didn't load. Try again."); empPaint(); return; }
  if (seq !== emp.seq) { emp.loading = false; return; }
  emp.loading = false;
  if (r.ok) {
    emp.list = r.data; emp.loaded = true; emp.err = null; emp.missing = false;
    if (emp.open && !emp.list.some(s => s.id === emp.open)) empCloseOpen();
    empSetCount(empUnreadTotal(emp.list));
  } else {
    emp.err = r.error; emp.missing = !!r.missing;
    if (emp.missing) { emp.loaded = false; empStop(); empSetCount(0); }
  }
  empPaint();
}

/* ---- the Add form ---- */
function empAddOpen() { emp.adding = true; emp.menu = ''; emp.ask = ''; emp.addErr = null; emp.addName = ''; emp.addEmail = ''; empPaint(); setTimeout(() => { const e = empEl('empAddName'); if (e && e.focus) e.focus(); }, 0); }
function empAddCancel() { emp.adding = false; emp.addErr = null; emp.addName = ''; emp.addEmail = ''; empPaint(); }
async function empAddSave(ev) {
  if (ev && ev.preventDefault) ev.preventDefault();
  if (emp.addBusy) return;
  const name = (empEl('empAddName') || {}).value || '', email = (empEl('empAddEmail') || {}).value || '';
  emp.addName = name; emp.addEmail = email;
  const bad = empNameProblem(name) || empEmailProblem(email);
  if (bad) { emp.addErr = bad; emp.adding = true; emp.addBusy = false; empForcePaint(); return; }
  emp.addBusy = true; emp.addErr = null; empForcePaint();
  let r;
  /* Adding a person is a write: never retried here, or she is added twice. The
     button is always given back, or the form is dead until a reload. */
  try { r = await empAdd(name, email); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That did not save. Try again.') }; }
  finally { emp.addBusy = false; }
  if (!r.ok) { emp.addErr = r.error; empForcePaint(); return; }
  emp.adding = false; emp.addName = ''; emp.addEmail = '';
  const id = r.data && (r.data.staff_id || r.data.staffId) || null;
  if (typeof toast === 'function') toast(String(name).trim() + ' is added. Now generate her access code.');
  await empLoad(true);
  if (id) empOpen(id);
}
/* A repaint the focus guard must not skip (the form itself changed). */
function empForcePaint() { const r = empEl('empRoot'); if (r) { const html = empBodyHTML(); r.innerHTML = html; emp.shown = html; emp.shownLive = null; empScrollChat(); } }

/* ---- one person ---- */
function empOpen(id) {
  if (!id) return;
  if (emp.open !== id) empForgetCode();
  emp.open = id; emp.ask = ''; emp.menu = ''; emp.delBusy = ''; emp.clearBusy = false; emp.codeErr = null;
  emp.msgs = []; emp.msgsLoaded = false; emp.msgsErr = null; emp.herReadAt = null;
  emp.draft = ''; emp.file = null; emp.fileErr = null;
  empForcePaint();
  empChatStart();
  empLoadMessages(true);
}
function empCloseOpen() { emp.open = null; empForgetCode(); empChatStop(); }
/* The code never outlives its panel. */
function empForgetCode() { emp.code = null; emp.link = null; emp.codeErr = null; }
function empCodeHide() { empForgetCode(); empForcePaint(); }
function empFind(id) { return emp.list.find(s => s.id === id) || null; }
function empOpenRow() { return empFind(emp.open); }

function empAskYes(what, id) { emp.ask = what + ':' + id; emp.menu = ''; empForcePaint(); }
function empAskNo() { emp.ask = ''; empForcePaint(); }
/* The "⋯" menu: open for one person at a time, and never left open behind a question. */
function empMenuToggle(id) { emp.menu = emp.menu === id ? '' : String(id || ''); emp.ask = ''; empForcePaint(); }

/* Delete one message: soft, in this channel only, then repaint from the database. */
async function empDelGo(msgId) {
  const s = empOpenRow();
  if (!s || !msgId || emp.delBusy) return;
  emp.delBusy = String(msgId); empForcePaint();
  let r;
  try { r = await empDeleteMessage(s.channelId, msgId); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That did not delete. Try again.') }; }
  finally { emp.delBusy = ''; }
  if (!r.ok) { emp.msgsErr = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  emp.ask = ''; emp.msgsErr = null;
  empForcePaint();
  await empLoadMessages(true);        // what the database says, not what we guessed
}
/* Clear the whole chat with the person who is open — again, this channel only. */
async function empClearGo(id) {
  const s = empFind(id);
  if (!s || emp.clearBusy) return;
  emp.clearBusy = true; empForcePaint();
  let r;
  try { r = await empClearChannel(s.channelId); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That did not clear. Try again.') }; }
  finally { emp.clearBusy = false; }
  if (!r.ok) { emp.ask = ''; emp.msgsErr = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  emp.ask = ''; emp.msgsErr = null; emp.menu = '';
  if (typeof toast === 'function') toast('Your chat with ' + (s.name || 'her') + ' is cleared.');
  empForcePaint();
  await empLoadMessages(true);
  empLoad(true);                      // the unread count may have changed with it
}

async function empCodeGo(id) {
  const s = empFind(id); if (!s || emp.busy[id]) return;
  emp.ask = ''; emp.busy[id] = 'code'; emp.codeErr = null; empForcePaint();
  let r;
  try { r = await empCode(id); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That code was not made. Try again.') }; }
  finally { delete emp.busy[id]; }
  if (!r.ok) { emp.codeErr = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  emp.code = { staffId: id, code: r.data };          // on screen only, until empForgetCode()
  empForcePaint();
  const v = empEl('empCodeVal'); if (v && v.focus) { try { v.setAttribute('tabindex', '-1'); v.focus(); } catch (e) { } }
  empLoad(true);                                     // status is 'invited' now
}
async function empLinkGo(id) {
  const s = empFind(id); if (!s || emp.busy[id]) return;
  emp.ask = ''; emp.menu = ''; emp.busy[id] = 'link'; emp.codeErr = null; empForcePaint();
  let r;
  try { r = await empLinkNew(id); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That link was not made. Try again.') }; }
  finally { delete emp.busy[id]; }
  if (!r.ok) { emp.codeErr = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  if (emp.open !== id) { empForcePaint(); return; }   // he moved on while it was being made: never show it under another name
  emp.link = { staffId: id, url: r.data.url };       // on screen only, until empForgetCode()
  empForcePaint();
  const v = empEl('empLinkVal'); if (v && v.focus) { try { v.setAttribute('tabindex', '-1'); v.focus(); } catch (e) { } }
}
function empLinkHide() { emp.link = null; empForcePaint(); }
function empCopyLink() {
  const url = emp.link && emp.link.url;
  if (!url) return;
  const done = () => { if (typeof toast === 'function') toast('Link copied. Send it to her and nobody else.'); };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(url).then(done, () => empCopyFallback('empLinkVal')); return; }
  } catch (e) { }
  empCopyFallback('empLinkVal');
}
function empCopyCode() {
  const code = emp.code && emp.code.code;
  if (!code) return;
  const done = () => { if (typeof toast === 'function') toast('Code copied. Paste it into your message to her.'); };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(code).then(done, () => empCopyFallback()); return; }
  } catch (e) { }
  empCopyFallback();
}
function empCopyFallback(which) {
  const id = which === 'empLinkVal' ? 'empLinkVal' : 'empCodeVal';
  const what = id === 'empLinkVal' ? 'link' : 'code';
  const v = empEl(id);
  if (v && typeof document !== 'undefined' && document.createRange && typeof window !== 'undefined' && window.getSelection) {
    try {
      const r = document.createRange(); r.selectNodeContents(v);
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      if (typeof toast === 'function') toast('The ' + what + ' is selected — press Ctrl+C to copy it.');
      return;
    } catch (e) { }
  }
  if (typeof toast === 'function') toast('Copying did not work here. Select the ' + what + ' and copy it by hand.');
}
async function empRevokeGo(id, to) {
  const s = empFind(id); if (!s || emp.busy[id]) return;
  const next = to === 'active' ? 'active' : 'revoked';
  emp.ask = ''; emp.busy[id] = 'status'; empForcePaint();
  let r;
  try { r = await empSetStatus(id, next); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That did not change. Try again.') }; }
  finally { delete emp.busy[id]; }
  if (!r.ok) { emp.err = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  emp.err = null;
  if (typeof toast === 'function') toast(next === 'revoked' ? empRevokedWords(s, r.data) : (s.name || 'She') + ' can sign in again.');
  await empLoad(true);
}
/* What revoking did, from what staff_set_status (20261210_care.sql) answered. signed_out is how many
   sessions were ended; -1 means Supabase refused, and the owner is told the one place to do it by hand.
   An older database answers without it, and then nothing is claimed about devices at all. */
function empRevokedWords(s, d) {
  const name = (s && s.name) || 'She';
  const x = d || {};
  const n = Number(x.signed_out);
  const said = [name + ' can no longer sign in.'];
  if (x.link_cleared) said.push('Her invite link is switched off.');
  if (n > 0) said.push('Signed out on ' + n + (n === 1 ? ' device' : ' devices') + '.');
  else if (n < 0) said.push('Supabase would not sign her out, so do it by hand: Supabase, Authentication, Users, ' + ((s && s.email) || 'her email') + ', Sign out.');
  return said.join(' ');
}
async function empWelcome(id) {
  const s = empFind(id); if (!s || emp.busy[id]) return;
  emp.busy[id] = 'doc'; empForcePaint();
  let r;
  try { r = await empDocLink(id); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That link did not open. Try again.') }; }
  finally { delete emp.busy[id]; }
  empForcePaint();
  if (!r.ok) { if (typeof toast === 'function') toast(r.error); return; }
  try { if (typeof window !== 'undefined' && window.open) window.open(r.data, '_blank', 'noopener'); } catch (e) { }
}

/* ---- the chat ---- */
function empChatStart() {
  empChatStop();
  if (typeof setInterval !== 'function') return;
  emp.chatTimer = setInterval(empChatTick, EMP_CHAT_MS);
  if (emp.chatTimer && emp.chatTimer.unref) emp.chatTimer.unref();
}
function empChatStop() { if (emp.chatTimer) { clearInterval(emp.chatTimer); emp.chatTimer = null; } }
function empChatTick() {
  if (!emp.open || (typeof currentView !== 'undefined' && currentView !== 'employees')) { empChatStop(); return; }
  if (typeof document !== 'undefined' && document.hidden) return;
  empLoadMessages(true);
}
async function empLoadMessages(force) {
  const s = empOpenRow();
  if (!s) return;
  if (!s.channelId) { emp.msgsLoaded = true; emp.msgs = []; emp.msgsErr = 'Her channel is not ready yet.'; empPaint(); return; }
  const mseq = ++emp.mseq;
  /* the messages and her "Seen" time are asked for together, not one after the other */
  const both = await Promise.all([empMessages(s.channelId), empHerReadAt(s.channelId)]);
  const r = both[0], h = both[1];
  if (mseq !== emp.mseq || emp.open !== s.id) return;
  if (r.ok) {
    emp.msgs = r.data; emp.msgsLoaded = true; emp.msgsErr = null;
    if (h.ok) emp.herReadAt = h.data;
    /* show the messages now; marking them read only moves the badge, so it must not hold the paint up */
    /* Marking read only moves a badge, so it must not hold the paint up — and if
       it fails, the badge is wrong until the next refresh, which is not worth a
       message on screen. What it must not do is reject into nowhere. */
    if (s.unread) empMarkRead(s.channelId).then(() => empLoad(true), () => { emp.loading = false; });
  } else {
    emp.msgsErr = r.error;
    if (r.missing) emp.msgsLoaded = true;   // nothing to wait for: say so instead of spinning
  }
  empPaint();
}
function empDraftIn(v) { emp.draft = String(v == null ? '' : v); }
function empKey(e) {
  if (e && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { if (e.preventDefault) e.preventDefault(); empSendClick(); }
}
function empPick() { const f = empEl('empFile'); if (f && f.click) f.click(); }
function empFileIn(input) {
  const f = input && input.files && input.files[0];
  emp.fileErr = null;
  if (!f) { emp.file = null; empForcePaint(); return; }
  const bad = empFileProblem(f);
  if (bad) { emp.file = null; emp.fileErr = bad; empForcePaint(); return; }
  emp.file = f; empForcePaint();
}
function empDropFile() { emp.file = null; emp.fileErr = null; empForcePaint(); }
async function empSendClick() {
  const s = empOpenRow();
  if (!s || emp.sending) return;
  const box = empEl('empDraft');
  if (box && typeof box.value === 'string') emp.draft = box.value;
  const text = String(emp.draft || '').trim();
  const file = emp.file;
  if (!text && !file) { emp.msgsErr = 'Write a message first.'; empForcePaint(); return; }
  emp.sending = true; emp.msgsErr = null; empForcePaint();
  let path = null;
  if (file) {
    let up;
    try { up = await empUpload(s.channelId, file); }
    catch (e) { up = { ok: false, error: empPlain(e, 'That file did not go up. Try again.') }; }
    if (!up.ok) { emp.sending = false; emp.fileErr = up.error; empForcePaint(); if (typeof toast === 'function') toast(up.error); return; }
    path = up.data;
  }
  let r;
  /* A message is a write: never sent twice by us. But emp.sending left true
     disables the box for good, so she can never be written to again. */
  try { r = await empSendMessage(s.channelId, text, path); }
  catch (e) { r = { ok: false, error: empPlain(e, 'That message did not send. Try again.') }; }
  finally { emp.sending = false; }
  if (!r.ok) { emp.msgsErr = r.error; empForcePaint(); if (typeof toast === 'function') toast(r.error); return; }
  emp.draft = ''; emp.file = null; emp.fileErr = null;
  if (r.data) emp.msgs = emp.msgs.concat([r.data]);
  empForcePaint();
  empLoadMessages(true);
}
async function empOpenFile(path) {
  const r = await empFileUrl(path);
  if (!r.ok) { if (typeof toast === 'function') toast(r.error); return; }
  try { if (typeof window !== 'undefined' && window.open) window.open(r.data, '_blank', 'noopener'); } catch (e) { }
}
/* render() calls this after every screen change: leave the chat alone unless we are on it. */
function empOnRender(view) {
  if (view === 'employees') { if (emp.open) empChatStart(); empScrollChat(); return; }
  empChatStop(); empForgetCode(); emp.menu = ''; emp.ask = '';
}
