/* ===================== aviance.store/p — one prospect's page (p.js) =====================
   The one link in each follow-up email lands here: https://aviance.store/p#<token>.
   The token rides in the #fragment, so it never reaches a server log or a Referer header,
   and the database minted it (20261211_followups.sql), so nothing here can invent one.

   What the page does
     - asks the database for its words with the token (followup_page) and draws them:
       their name, the one line from the call, what Aviance would do for a company like
       theirs, the guarantee, and a "Book a time" button;
     - reports ONE read per visit, and only after real engagement: 8 seconds with the page
       actually visible, or a real scroll, or a real click or key. A link scanner loads and
       leaves; it never gets here. The database then checks the rest itself — that the page
       was opened long enough ago, that it is not within 20 seconds of an email's sent_at, and
       not the same visit twice — so the browser is trusted for the token and nothing else;
     - #<token>?stop ends the emails (followup_unsubscribe), in one click from the email;
     - #<token>?preview (the owner's "Their page" button) records nothing, and nor does a
       browser the owner is signed in to Aviance OS on.

   It records nothing identifying: no cookie, no storage, no fingerprint, no IP — only the
   token and the kind of engagement ('dwell' / 'scroll' / 'click'). It says so in its footer.

   Prefix pp. Pure renders, data functions return {ok,data,error} and never throw.
   ========================================================================= */

const PP_SUPA_URL = 'https://zjbxnkpktbghhudjbxhk.supabase.co';
const PP_SUPA_KEY = 'sb_publishable_WV4FANV2hNsmbzK3DbiLFg_9bjiB8Z1';   /* public by design, as in index.html */
const PP_BOOK = 'https://www.aviance.online/book';
const PP_DWELL_MS = 8000;           /* visible time that counts as reading */
const PP_SCROLL_PX = 40;            /* a real scroll, not a layout nudge */
const PP_MAX_TRIES = 4;             /* the server can say "not yet"; it is asked again, a few times */
/* answers after which there is nothing more to report this visit */
const PP_FINAL = ['already', 'owner', 'not_sent', 'bad'];

const ppEsc = coreEsc;

/* ---- the address ---- */

/* '#<48 hex>' with an optional '?stop' or '?preview' after it (or '&', which some mail
   clients rewrite '?' to). Anything else is not one of our links. */
function ppParseHash(h){
  const raw = String(h == null ? '' : h).replace(/^#/, '');
  const m = raw.match(/^([0-9a-f]{48})(?:[?&](stop|preview))?\/?$/i);
  if (!m) return {token:'', stop:false, preview:false};
  const flag = (m[2] || '').toLowerCase();
  return {token:m[1].toLowerCase(), stop:flag === 'stop', preview:flag === 'preview'};
}

/* The owner, signed in to Aviance OS in this browser (same origin, aviance.store), is looking at
   his own work. Only the KEY's presence is read — never the session. */
function ppOwnerHere(store){
  try {
    const s = store || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!s) return false;
    for (let i = 0; i < s.length; i++) {
      const k = String(s.key(i) || '');
      if (/^sb-.*-auth-token$/.test(k)) return true;
    }
  } catch (e) { /* storage refused: assume a visitor */ }
  return false;
}

/* ---- deciding when a visit has been a read ----
   A tiny state machine, pure so it can be tested without a browser:
     ppTrack(state, event) -> {state, send}   send is 'dwell' | 'scroll' | 'click' | ''
     ppAnswer(state, answer) -> state         after the database has replied
   Events: {type:'tick', at, visible}  {type:'scroll', trusted, y}  {type:'click', trusted}. */
function ppTrackStart(at){ return {visibleMs:0, lastAt:at || 0, done:false, pending:false, tries:0, waitUntil:0} }
function ppTrack(state, ev){
  const s = Object.assign({}, state);
  const e = ev || {};
  let send = '';
  if (e.type === 'tick') {
    const step = Math.max(0, Math.min(2000, (e.at || 0) - (s.lastAt || 0)));  /* a sleeping laptop is not reading */
    if (e.visible) s.visibleMs += step;
    s.lastAt = e.at || 0;
    if (s.visibleMs >= PP_DWELL_MS) send = 'dwell';
  } else if (e.type === 'scroll') {
    if (e.trusted && (e.y || 0) >= PP_SCROLL_PX) send = 'scroll';
  } else if (e.type === 'click') {
    if (e.trusted) send = 'click';
  }
  if (!send || s.done || s.pending || (s.waitUntil && (s.lastAt || 0) < s.waitUntil)) return {state:s, send:''};
  s.pending = true;
  return {state:s, send};
}
/* "Not yet" (too soon after the email, or the page not open long enough) is asked again
   PP_RETRY_MS later, not on the next tick: four tries in four seconds would all say the same. */
const PP_RETRY_MS = 15000;
function ppAnswer(state, answer){
  const s = Object.assign({}, state, {pending:false});
  const a = answer || {};
  if (a.counted === true || PP_FINAL.indexOf(a.why) >= 0) { s.done = true; return s; }
  s.tries += 1;
  s.waitUntil = (s.lastAt || 0) + PP_RETRY_MS;
  if (s.tries >= PP_MAX_TRIES) s.done = true;
  return s;
}

/* ---- talking to the database ---- */

let ppClient = null;
function ppDb(){
  if (ppClient) return ppClient;
  try {
    if (typeof window === 'undefined' || !window.supabase) return null;
    /* no session, no storage: this page is anonymous, and must never pick up the owner's */
    ppClient = window.supabase.createClient(PP_SUPA_URL, PP_SUPA_KEY,
      {auth:{persistSession:false, autoRefreshToken:false, detectSessionInUrl:false}});
  } catch (e) { ppClient = null; }
  return ppClient;
}
async function ppRpc(name, args, db){
  const c = db || ppDb();
  if (!c) return coreErr(CORE_OFFLINE);
  try { return coreWrap(await c.rpc(name, args), null); } catch (e) { return coreErr(e); }
}

/* ================= the words ================= */

const PP_MARK = '<svg class="pp-mark" viewBox="0 0 200 200" aria-hidden="true"><polygon points="28,88 100,128 172,88 172,150 100,190 28,150" fill="#101015"/><polygon points="28,88 100,128 100,190 28,150" fill="#1C1C22"/><polygon points="100,128 172,88 172,150 100,190" fill="#0A0A0C"/><polygon points="30,72 100,110 170,72 100,34" fill="#E0290F"/><g transform="matrix(0.35,-0.19,0.35,0.19,30,72)"><g transform="translate(4,4) scale(0.92)"><path fill-rule="evenodd" d="M100 18 L156 172 L128 172 L117 140 L83 140 L72 172 L44 172 Z M91 114 L109 114 L100 84 Z" fill="#FFFFFF"/></g></g></svg>';

/* What the page says first, per follow-up. Each headline is two lines that rise in turn. */
function ppHead(t, first, co){
  if (t === 'later') return {a:'For when the timing', b:'is right, ' + first + '.',
    lede:'No pitch. Everything we talked about, in one place, for whenever ' + co + ' needs more sales calls on the calendar.'};
  if (t === 'doubtful') return {a:'Calls on your calendar, ' + first + '.', b:'Or your money back.',
    lede:'You have heard promises before. This one is written into the agreement, with a number on it and a refund behind it.'};
  return {a:first + ', here is what we', b:'would do for ' + co + '.',
    lede:'The short version of our call, on one page. Two minutes to read; if it fits, book a time at the bottom.'};
}

const PP_STEPS = [
  ['Days 1–4', 'Foundation', 'A kickoff call. We map your market, draft the profile of who you sell to, and set up fresh domains and inboxes. Nothing ever sends from yours.'],
  ['Days 5–11', 'Sample run', 'A small run to part of your market tests the angles. You sign off the winning message and the list before anything scales.'],
  ['Day 14', 'Live', 'The full campaign goes out on the proven message, and calls start landing on your calendar.'],
  ['Every month', 'Your number', 'Lists rebuilt and re-verified, copy rewritten, replies handled, calls booked. The guarantee runs every month.']
];
/* [name, calls a month, monthly, a month on a 3-month term, 'from' when the price is a floor] */
const PP_PLANS = [
  ['Core', 10, 3500, 3150, ''], ['Growth', 20, 6000, 5400, ''], ['Enterprise', 40, 11000, 9900, 'from ']
];
/* The way in before a plan: one time, 30 days, no call target. */
const PP_LAUNCH = { fee: 1000, back: 2000 };
function ppUsd(n){ return '$' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',') }

function ppPageHtml(d, token){
  const x = d || {};
  const first = String(x.first || 'there').trim() || 'there';
  const co = String(x.company || '').trim();
  const coWords = co || 'your team';
  const note = String(x.note || '').trim().replace(/[\s.!?]+$/, '');
  const h = ppHead(x.template, first, coWords);
  const stopHref = '#' + token + '?stop';
  const rows = PP_PLANS.map(p => `<tr><th scope="row">${p[0]}</th><td class="pp-fig">${p[1]}</td>
      <td class="pp-fig">${p[4]}${ppUsd(p[2])}</td><td class="pp-fig">${p[4]}${ppUsd(p[3])}</td><td class="pp-fig pp-back">${p[4]}${ppUsd(p[2] * 2)}</td></tr>`).join('');
  const steps = PP_STEPS.map((s, i) => `<li class="pp-step mo-in" style="--mo-i:${i + 6}">
      <span class="pp-when">${ppEsc(s[0])}</span><b>${ppEsc(s[1])}</b><p>${ppEsc(s[2])}</p></li>`).join('');
  const booked = x.booked ? `<p class="pp-booked" role="status">You have a call booked with us. See you there. This page stays here if you want it.</p>` : '';
  return `<header class="pp-bar"><div class="pp-wrap pp-bar-in">
      <span class="pp-brand mo-mark">${PP_MARK}<span>Aviance</span></span>
      <span class="pp-for">For ${ppEsc(co || first)}</span></div></header>
    <main class="pp-main" id="ppMain" tabindex="-1">
      <section class="pp-hero pp-wrap">
        <p class="pp-eyebrow mo-in" style="--mo-i:1">Prepared for ${ppEsc(first)}${co ? ' · ' + ppEsc(co) : ''}</p>
        <h1 class="pp-h1"><span class="mo-rise"><span style="--mo-i:2">${ppEsc(h.a)}</span></span><span class="mo-rise"><span style="--mo-i:3">${ppEsc(h.b)}</span></span></h1>
        <div class="pp-rule mo-wipe" style="--mo-i:4"></div>
        <p class="pp-lede mo-in" style="--mo-i:4">${ppEsc(h.lede)}</p>
        ${note ? `<blockquote class="pp-said mo-in" style="--mo-i:5"><span class="pp-cap">From our call</span>You mentioned ${ppEsc(note)}.</blockquote>` : ''}
        ${booked}
        <div class="pp-cta-row mo-in" style="--mo-i:5">
          <a class="pp-btn" href="${PP_BOOK}">Book a time &rarr;</a>
          <span class="pp-cta-note">30 minutes with Limethsith</span></div>
      </section>

      <section class="pp-sec pp-wrap" aria-labelledby="ppS1">
        <p class="pp-num">01</p>
        <h2 id="ppS1">What we would do for ${ppEsc(coWords)}</h2>
        <p>We build and run the whole cold email engine, end to end: domains, warmed inboxes, verified lists, the copy, the sending and the replies. You get one thing from it: <strong>qualified sales calls on your calendar, 10, 20 or 40 a month.</strong> You pay for calls that happen, not for emails sent.</p>
        <ol class="pp-steps">${steps}</ol>
      </section>

      <section class="pp-sec pp-wrap" aria-labelledby="ppS2">
        <p class="pp-num">02</p>
        <h2 id="ppS2">The guarantee</h2>
        <div class="pp-two">
          <p class="pp-big"><span class="pp-fig">2&times;</span></p>
          <div>
            <p class="pp-answer">Miss your number in your first paid month and we pay you back <strong>double</strong> that month's plan price. Miss it in any month after, and that month is refunded in full.</p>
            <p>Money in your account, not a credit and not extra calls later. A qualified call is a decision-maker at a company on the list you sign off, who booked a time and showed up. No-shows do not count toward your number. It is all written into the agreement before the first invoice.</p>
          </div>
        </div>
        <div class="pp-tw"><table class="pp-table">
          <thead><tr><th scope="col">Plan</th><th scope="col">Calls a month</th><th scope="col">Monthly</th><th scope="col">On a 3-month term</th><th scope="col">Back if we miss the first paid month</th></tr></thead>
          <tbody>${rows}</tbody></table></div>
        <p class="pp-small">No setup fee. Live 14 days after kickoff. The 3-month term is 10% off and commits you for 3 months; a monthly plan ends on 14 days' notice. The guarantee covers every month either way.</p>
        <p class="pp-small">Not ready for a plan? Start with the <strong>Launch Month</strong>: ${ppUsd(PP_LAUNCH.fee)} once, 30 days to find the copy that works for your market. Live by day 14 or ${ppUsd(PP_LAUNCH.back)} back. Any calls we book in it are a bonus, and the ${ppUsd(PP_LAUNCH.fee)} comes off your first invoice if you carry on, monthly or for 3 months.</p>
      </section>

      <section class="pp-close pp-wrap" aria-labelledby="ppS3">
        <h2 id="ppS3">Thirty minutes. One question: can we hit a number for ${ppEsc(coWords)}?</h2>
        <p>We look at who you sell to and what a qualified call means for you. If I do not think we can hit it, I will tell you on the call.</p>
        <a class="pp-btn pp-btn-light" href="${PP_BOOK}">Book a time &rarr;</a>
        <p class="pp-sign">Limethsith, Aviance</p>
      </section>
    </main>
    <footer class="pp-foot"><div class="pp-wrap pp-foot-in">
      <p>This page was made for ${ppEsc(first)}. It notes that it was read and when, and nothing about you or your device: no cookies, no tracking pixel in our emails.</p>
      <p>Rather not hear from us? <a href="${ppEsc(stopHref)}">Stop the emails</a>, or reply “no thanks” to any of them.</p>
    </div></footer>`;
}

function ppStoppedHtml(ok, token){
  return `<main class="pp-main pp-wrap pp-notice" id="ppMain" tabindex="-1">
    <span class="pp-brand mo-mark">${PP_MARK}<span>Aviance</span></span>
    <h1 class="pp-h1 pp-h1-small">${ok ? 'Done. No more emails from me.' : 'That link did not work.'}</h1>
    <div class="pp-rule"></div>
    <p class="pp-lede">${ok ? 'Sorry for the bother, and thanks for letting me know. If you ever want to talk about booked sales calls, the door is open at aviance.online.'
      : 'Nothing was changed. Reply “no thanks” to any of the emails and I will stop them myself.'}</p>
    ${ok && token ? `<p class="pp-small"><a href="#${ppEsc(token)}">See the page anyway</a></p>` : ''}
    <p class="pp-sign">Limethsith, Aviance</p>
  </main>`;
}
function ppDeadHtml(offline){
  return `<main class="pp-main pp-wrap pp-notice" id="ppMain" tabindex="-1">
    <span class="pp-brand mo-mark">${PP_MARK}<span>Aviance</span></span>
    <h1 class="pp-h1 pp-h1-small">${offline ? 'We could not reach Aviance.' : 'This link is not working.'}</h1>
    <div class="pp-rule"></div>
    <p class="pp-lede">${offline ? 'Check your connection and reload the page.' : 'It may have been copied without its end. Open it again from the email, or find us at aviance.online.'}</p>
    <p><a class="pp-btn" href="https://www.aviance.online">aviance.online &rarr;</a></p>
  </main>`;
}
function ppLoadingHtml(){
  return `<main class="pp-main pp-wrap pp-notice" role="status"><span class="pp-brand">${PP_MARK}<span>Aviance</span></span><p class="pp-lede">One moment…</p></main>`;
}

/* ================= running it in a browser ================= */

const pp = {token:'', track:null, timer:null, quiet:false, wired:false};

function ppShow(html){
  const root = typeof document !== 'undefined' && document.getElementById('ppRoot');
  if (root) root.innerHTML = html;
}

async function ppReport(kind){
  const r = await ppRpc('followup_seen', {p_token:pp.token, p_how:kind});
  pp.track = ppAnswer(pp.track, r.ok ? r.data : null);
  if (pp.track.done) ppStopWatching();
}
function ppFeed(ev){
  if (pp.quiet || !pp.track || pp.track.done) return;
  const out = ppTrack(pp.track, ev);
  pp.track = out.state;
  if (out.send) ppReport(out.send);
}
function ppStopWatching(){
  if (pp.timer) { clearInterval(pp.timer); pp.timer = null; }
}
function ppWatch(){
  ppStopWatching();
  pp.track = ppTrackStart(Date.now());
  pp.timer = setInterval(() => ppFeed({type:'tick', at:Date.now(), visible:document.visibilityState === 'visible'}), 1000);
  if (pp.wired) return;
  pp.wired = true;
  window.addEventListener('scroll', (e) => ppFeed({type:'scroll', trusted:e.isTrusted, y:window.scrollY || 0}), {passive:true});
  /* pointerdown, not click: it fires before the Book button navigates away */
  document.addEventListener('pointerdown', (e) => ppFeed({type:'click', trusted:e.isTrusted}), {passive:true});
  document.addEventListener('keydown', (e) => ppFeed({type:'click', trusted:e.isTrusted}));
}

async function ppBoot(){
  const a = ppParseHash(location.hash);
  pp.token = a.token;
  ppStopWatching();
  if (!a.token) { document.title = 'Aviance'; ppShow(ppDeadHtml(false)); return; }
  if (a.stop) {
    ppShow(ppLoadingHtml());
    const r = await ppRpc('followup_unsubscribe', {p_token:a.token});
    document.title = 'Aviance — stopped';
    ppShow(ppStoppedHtml(!!(r.ok && r.data && r.data.ok), a.token));
    return;
  }
  ppShow(ppLoadingHtml());
  const r = await ppRpc('followup_page', {p_token:a.token});
  if (!r.ok || !r.data) { document.title = 'Aviance'; ppShow(ppDeadHtml(!r.ok && r.error === CORE_OFFLINE)); return; }
  document.title = (r.data.company ? r.data.company + ' — ' : '') + 'Aviance';
  ppShow(ppPageHtml(r.data, a.token));
  /* a preview, the owner on his own device, or somebody who asked us to stop: record nothing */
  pp.quiet = a.preview || ppOwnerHere() || !!r.data.stopped;
  if (!pp.quiet) ppWatch();
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById) {
  window.addEventListener('hashchange', () => { ppBoot(); try { window.scrollTo(0, 0); } catch (e) { /* fine */ } });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ppBoot); else ppBoot();
}
