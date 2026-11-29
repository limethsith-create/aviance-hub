/* ================= AVIANCE OS — the calendar feed (calfeed.js) ============
   Your calendar, on your phone and your laptop.

   Both devices subscribe to one private web address. That is why they agree
   with each other: neither talks to the other, they both read the same thing.
   Nothing to install, nothing to stay signed in to, and it keeps working if
   this hub is closed.

   What is in it: every booked call, the time you have marked busy, the day
   each client's month ends and whether it is on track, invoices falling due,
   and anything on your list with a date. Sixty days back, everything forward.

   The address contains a secret the database makes up. Anyone holding it can
   read the calendar, so it is shown only when asked for, never logged, and
   Replace revokes the old one the moment it is pressed.

   Read-only in both directions that matter: a calendar app cannot change
   anything here, and this never reaches into a calendar you already keep.

   Every global is prefixed `cf`.
   ========================================================================= */

const cfOk = coreOk;
const cfErr = coreErr;
const cfEsc = coreEsc;
const cfAgo = coreAgo;

const cf = {url: '', shown: false, busy: false, err: '', last: null};

/* The address itself. Asked for on purpose, because it is a secret and a
   screen that prints it by default is a screen you cannot share. */
async function cfGetUrl(replace){
  if (cf.busy) return cfErr('One moment.');
  cf.busy = true; cf.err = '';
  const r = await cfRun(() => sb.rpc(replace ? 'calendar_feed_replace' : 'calendar_feed_token', {}));
  cf.busy = false;
  if (!r.ok) { cf.err = r.error; return r; }
  const token = String(r.data || '');
  if (!/^[a-f0-9]{32,96}$/.test(token)) {
    cf.err = 'The database did not hand back a usable address. Run 20261129_calendar_feed.sql and try again.';
    return cfErr(cf.err);
  }
  cf.url = SUPA_URL.replace('.supabase.co', '.functions.supabase.co') + '/calendar-feed?t=' + token;
  cf.shown = true;
  return cfOk(cf.url);
}

async function cfRun(fn){
  try {
    const {data, error} = await fn();
    if (error) return cfErr(cfWords(error));
    return cfOk(data);
  } catch (e) { return cfErr(cfWords(e)); }
}

function cfWords(e){
  const m = String((e && e.message) || e || '');
  if (/calendar_feed_token|calendar_feeds|does not exist|schema cache/i.test(m)) {
    return 'The calendar feed is not set up yet. Run 20261129_calendar_feed.sql in Supabase and this works straight away.';
  }
  if (/Only the owner/i.test(m)) return 'Only the owner has a calendar feed.';
  return m || 'Could not fetch the calendar address. Try again in a moment.';
}

/* webcal:// makes a phone or a Mac open its calendar app and offer to
   subscribe, instead of downloading a file that goes stale the same day. */
function cfWebcal(url){ return String(url || '').replace(/^https?:\/\//, 'webcal://'); }

/* ---- drawing (pure) ----------------------------------------------- */

function cfPanel(){
  if (!cf.shown) {
    return `<div class="cf-card">
      <div class="cf-head"><b>Put this calendar on your phone and your laptop</b></div>
      <p class="cf-p">Both devices read one private address, so they always match each other and match this screen. Calls, busy time, the day each client&rsquo;s month ends, invoices due and anything on your list with a date.</p>
      ${cf.err ? `<p class="cf-err" role="alert">${cfEsc(cf.err)}</p>` : ''}
      <button type="button" class="btn" onclick="cfShow()"${cf.busy ? ' disabled' : ''}>${cf.busy ? 'One moment…' : 'Show me the address'}</button>
    </div>`;
  }
  const u = cfEsc(cf.url);
  return `<div class="cf-card">
    <div class="cf-head"><b>Your private calendar address</b></div>
    <p class="cf-p">Anyone with this can read your calendar, so treat it like a password. If it gets out, press Replace and the old one stops working at once.</p>
    <div class="cf-url"><code id="cfUrl">${u}</code>
      <button type="button" class="btn ghost" onclick="cfCopy()">Copy</button></div>
    <div class="cf-ways">
      <div class="cf-way">
        <b>iPhone</b>
        <p>Settings &rarr; Apps &rarr; Calendar &rarr; Calendar Accounts &rarr; Add Account &rarr; Other &rarr; Add Subscribed Calendar. Paste it there.</p>
      </div>
      <div class="cf-way">
        <b>Mac</b>
        <p>Calendar &rarr; File &rarr; New Calendar Subscription. Paste it, then set Auto-refresh to every 5 minutes.</p>
      </div>
      <div class="cf-way">
        <b>Google Calendar</b>
        <p>Other calendars &rarr; <span class="cf-nw">+</span> &rarr; From URL. Works, but Google re-reads it only every few hours, so it is the slow way.</p>
      </div>
    </div>
    <p class="cf-note">Subscribe on the device itself rather than through Google and new calls show up within minutes. ${cf.last ? 'Last collected by a device ' + cfEsc(cfAgo(cf.last)) + '.' : 'No device has collected it yet.'}</p>
    <div class="cf-row">
      <a class="btn" href="${cfEsc(cfWebcal(cf.url))}">Open in my calendar</a>
      <button type="button" class="btn ghost" onclick="cfHide()">Hide it</button>
      <button type="button" class="btn ghost cf-danger" onclick="cfReplace()">Replace</button>
    </div>
  </div>`;
}

/* ---- the buttons -------------------------------------------------- */

function cfPaint(){
  const host = typeof document !== 'undefined' && document.getElementById('cfHost');
  if (host) host.innerHTML = cfPanel();
}

/* cfGetUrl owns the busy flag. Setting it here too would make the very call
   this is about to issue refuse itself. */
async function cfShow(){
  await cfGetUrl(false);
  cfPaint();
}

function cfHide(){ cf.shown = false; cf.url = ''; cfPaint(); }

async function cfReplace(){
  if (typeof confirm === 'function' &&
      !confirm('Replace the address? Every device subscribed to the old one stops updating until you give it the new one.')) return;
  const r = await cfGetUrl(true);
  cfPaint();
  if (typeof toast === 'function') toast(r.ok ? 'New address. Re-subscribe each device.' : r.error);
}

function cfCopy(){
  if (!cf.url) return;
  const done = () => { if (typeof toast === 'function') toast('Copied. Paste it into your calendar app.'); };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cf.url).then(done, cfCopyFallback);
    } else cfCopyFallback();
  } catch (e) { cfCopyFallback(); }
}
function cfCopyFallback(){
  const el = document.getElementById('cfUrl');
  if (!el) return;
  try {
    const r = document.createRange(); r.selectNodeContents(el);
    const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    if (typeof toast === 'function') toast('Selected — press copy.');
  } catch (e) {}
}

/* The Calendar screen mounts this under the grid. */
function cfHostHTML(){ return '<div id="cfHost">' + cfPanel() + '</div>'; }
