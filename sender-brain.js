/* sender-brain.js — the Sender's brain: every decision, and nothing else.
 *
 * WHY THIS FILE EXISTS
 * The Sender mails cold leads from the owner's own free Gmail inboxes with no
 * person watching. Free Gmail is fragile: a burst, a wrong ramp, one identical
 * line too many, and an inbox is gone for good. So every rule that decides WHEN
 * to send, HOW MANY, FROM WHICH inbox and WHAT the words are lives here, as
 * plain functions a test can run ten thousand times.
 *
 * RULES FOR THIS FILE
 * - Pure. No database, no network, no Date.now(), no Math.random(). The time is
 *   passed in as a number and randomness as a function `rand() -> [0,1)`, so a
 *   test can replay any day exactly.
 * - Every global starts with `snb` (`sb` is the Supabase client in the hub).
 * - `function` declarations and `var` only, no `export`, no `import`: the hub
 *   loads this as a classic <script> and the tests run it into a vm context.
 *   The edge function reads the SAME text through
 *   supabase/functions/sender-tick/brain.ts, which is this file plus one export
 *   line (tests/sender-brain.test.mjs fails when the copy is stale).
 * - Nothing here throws. A bad argument gives an empty plan, never an exception:
 *   an empty plan sends nothing, which is always the safe answer.
 * - WHEN THE SPEC IS SILENT, THE INBOX WINS: send less, rest more. Each such
 *   choice is marked "SAFER:" below.
 */

/* ===================== 1. TIME (zones, days, the sending window) ===================== */

var SNB_DEFAULT_TZ = 'America/New_York';
var SNB_HARD_CEILING = 20;          /* the database refuses more than this too */
var SNB_MINUTE = 60000;
var snbFmtCache = {};

/* One formatter per zone, kept: building an Intl formatter is slow and a day's
   plan asks for thousands of local times. A zone the runtime does not know falls
   back to New York (the settings default) instead of throwing. */
function snbFmt(tz){
  var key = String(tz || SNB_DEFAULT_TZ);
  if (snbFmtCache[key]) return snbFmtCache[key];
  var opts = { hourCycle:'h23', year:'numeric', month:'2-digit', day:'2-digit',
               hour:'2-digit', minute:'2-digit', second:'2-digit' };
  var f;
  try { opts.timeZone = key; f = new Intl.DateTimeFormat('en-US', opts) }
  catch (e) { opts.timeZone = SNB_DEFAULT_TZ; f = new Intl.DateTimeFormat('en-US', opts) }
  snbFmtCache[key] = f;
  return f;
}

/* The wall clock in `tz` at the instant `ms`. */
function snbParts(ms, tz){
  var out = { y:1970, m:1, d:1, h:0, mi:0, s:0 };
  if (!isFinite(ms)) return out;
  var parts = snbFmt(tz).formatToParts(new Date(ms));
  for (var i = 0; i < parts.length; i++){
    var p = parts[i], n = parseInt(p.value, 10);
    if (p.type === 'year') out.y = n;
    else if (p.type === 'month') out.m = n;
    else if (p.type === 'day') out.d = n;
    else if (p.type === 'hour') out.h = n % 24;   /* some engines say 24 for midnight */
    else if (p.type === 'minute') out.mi = n;
    else if (p.type === 'second') out.s = n;
  }
  return out;
}

function snbPad(n){ return (n < 10 ? '0' : '') + n }

/* How far `tz` is ahead of UTC at the instant `ms`, in milliseconds (negative in
   the Americas). This is the one thing daylight saving changes. */
function snbOffsetMs(ms, tz){
  var p = snbParts(ms, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/* 'YYYY-MM-DD' in tz. The Sender's day is the owner's leads' day, not UTC's. */
function snbLocalDay(nowMs, tz){
  var p = snbParts(nowMs, tz);
  return p.y + '-' + snbPad(p.m) + '-' + snbPad(p.d);
}

/* 'YYYY-MM-DD' -> [y, m, d], or null when it is not a real date string. */
function snbDayParts(day){
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day == null ? '' : day));
  if (!m) return null;
  return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
}

/* A day key moved by n days. Pure calendar arithmetic, so no zone can bend it. */
function snbAddDays(day, n){
  var p = snbDayParts(day);
  if (!p) return '';
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + (parseInt(n, 10) || 0)));
  return d.getUTCFullYear() + '-' + snbPad(d.getUTCMonth() + 1) + '-' + snbPad(d.getUTCDate());
}

/* Whole days from day a to day b (b - a). NaN when either is not a day. */
function snbDayDiff(a, b){
  var x = snbDayParts(a), y = snbDayParts(b);
  if (!x || !y) return NaN;
  return Math.round((Date.UTC(y[0], y[1] - 1, y[2]) - Date.UTC(x[0], x[1] - 1, x[2])) / 86400000);
}

/* 'HH:MM' or 'HH:MM:SS' (Postgres hands a time back with seconds) -> minutes
   after midnight, or NaN. */
function snbMinutes(hhmm){
  var m = /^\s*(\d{1,2}):(\d{2})/.exec(String(hhmm == null ? '' : hhmm));
  if (!m) return NaN;
  var h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
  if (h > 24 || mi > 59) return NaN;
  return h * 60 + mi;
}

/* The instant a wall-clock time happens in tz. Guess as if the zone were UTC,
   correct by the zone's offset, then check the offset again at the corrected
   instant: on the two days a year the clocks move, the first guess can sit on
   the wrong side of the change. */
function snbLocalToUtc(day, minutes, tz){
  var p = snbDayParts(day);
  if (!p || !isFinite(minutes)) return NaN;
  var guess = Date.UTC(p[0], p[1] - 1, p[2], 0, minutes, 0);
  var t = guess - snbOffsetMs(guess, tz);
  var again = snbOffsetMs(t, tz);
  if (guess - again !== t) t = guess - again;
  return t;
}

/* The sending window for one local day, as two instants.
   SAFER: a window that ends before it starts (an overnight window) is treated as
   empty, so nothing is sent, rather than guessed at. */
function snbWindowUtc(day, tz, startHHMM, endHHMM){
  var a = snbLocalToUtc(day, snbMinutes(startHHMM), tz);
  var b = snbLocalToUtc(day, snbMinutes(endHHMM), tz);
  if (!isFinite(a) || !isFinite(b)) return { startMs: NaN, endMs: NaN };
  if (b < a) b = a;
  return { startMs: a, endMs: b };
}

/* ===================== 2. SMALL HELPERS ===================== */

/* A whole number from anything, or the fallback. */
function snbInt(v, fallback){
  var n = Math.floor(Number(v));
  return isFinite(n) ? n : fallback;
}

/* The injected random source, made safe: always a number in [0,1). */
function snbRand(rand){
  var r = typeof rand === 'function' ? Number(rand()) : 0;
  if (!(r >= 0)) r = 0;
  if (r >= 1) r = 0.999999;
  return r;
}

function snbPick(list, rand){
  return list[Math.min(list.length - 1, Math.floor(snbRand(rand) * list.length))];
}

/* The most any inbox may send in a day: the owner's ceiling, and never above 20. */
function snbCeiling(settings){
  var c = snbInt(settings && settings.ceiling, 15);
  if (c < 1) c = 1;
  if (c > SNB_HARD_CEILING) c = SNB_HARD_CEILING;
  return c;
}

/* Where an inbox of this age starts. */
function snbClassStart(ageClass, settings){
  var s = settings || {};
  var n = ageClass === 'aged' ? snbInt(s.aged_start, 10)
        : ageClass === 'dormant' ? snbInt(s.dormant_start, 3)
        : snbInt(s.new_start, 1);
  if (n < 1) n = 1;
  return Math.min(n, snbCeiling(settings));
}

/* How many warm-up days an inbox of this age needs before it may send cold. */
function snbWarmDays(ageClass, settings){
  var s = settings || {};
  if (ageClass === 'aged') return 0;
  if (ageClass === 'dormant') return Math.max(0, snbInt(s.warm_days_dormant, 7));
  return Math.max(0, snbInt(s.warm_days_new, 14));
}

/* "aviance.sales" for aviance.sales@gmail.com: how the diary names an inbox. */
function snbName(inbox){
  var e = String((inbox && inbox.email) || '');
  var at = e.indexOf('@');
  return (at > 0 ? e.slice(0, at) : e) || 'An inbox';
}

function snbDays(n){ return n + (n === 1 ? ' day' : ' days') }

/* ===================== 3. THE CAP (how many a day, and when it grows) ===================== */

/* Tomorrow's cap for one inbox, from how yesterday went.
   yesterday = {coldPlanned, coldSent, hardBounces, limitHit}; `today` is the day
   being planned ('YYYY-MM-DD'), passed as the 4th argument or as yesterday.today.
   Returns {cap, raised, reason}. */
function snbNextCap(inbox, settings, yesterday, today){
  var y = yesterday || {};
  var ceiling = snbCeiling(settings);
  var cap = snbInt(inbox && inbox.daily_cap, 1);
  var day = today || y.today || (y.day ? snbAddDays(y.day, 1) : '');
  var same = function(reason){ return { cap: cap, raised: false, reason: reason } };

  if (cap < 1) cap = 1;
  if (cap > ceiling){ cap = ceiling; return same('Brought down to the ceiling of ' + ceiling + ' a day.') }

  var planned = snbInt(y.coldPlanned, 0), sent = snbInt(y.coldSent, 0);
  if (!inbox || inbox.state !== 'active' || planned <= 0) return same('Was not sending yesterday, so no change.');
  /* a limit or bounce problem belongs to snbHealth; here it only means "do not grow" */
  if (y.limitHit) return same('Google slowed this inbox yesterday, so no increase.');
  /* SAFER: one hard bounce in a day is already above the 2-3% that gets inboxes
     banned, so the cap does not grow the day after one. */
  if (snbInt(y.hardBounces, 0) > 0) return same('An email bounced yesterday, so no increase.');
  /* its own warm-up mail landing in another of our inboxes' Spam is the clearest
     sign Google does not trust this sender right now */
  if (snbInt(y.spamHits, 0) > 0) return same('Its warm-up mail landed in Spam, so no increase.');
  if (sent < planned * 0.8) return same('Sent ' + sent + ' of ' + planned + ' yesterday (under 80%), so no increase.');
  if (cap >= ceiling) return same('Already at the ceiling of ' + ceiling + ' a day.');

  if (cap < 10) return { cap: cap + 1, raised: true, reason: 'Ramp: yesterday went well, so one more a day (' + (cap + 1) + ').' };

  /* 10 and over: one step every grow_every_days, counted from the last raise.
     SAFER: with no date of the last raise, or no "today", the answer is no; the
     engine starts the clock and the raise comes grow_every_days later. */
  var every = Math.max(1, snbInt(settings && settings.grow_every_days, 7));
  var since = snbDayDiff(inbox.cap_raised_on, day);
  if (!isFinite(since)) return same('No record of the last increase yet, so no change.');
  if (since < every) return same('Last increased ' + snbDays(since) + ' ago; the next step is after ' + snbDays(every) + '.');
  return { cap: cap + 1, raised: true, reason: snbDays(every) + ' at ' + cap + ' a day went well, so one more (' + (cap + 1) + ').' };
}

/* ===================== 4. HEALTH (when an inbox must stop) ===================== */

/* recent = {sent40, bounced40, limitHit, authFailed, consecutiveErrors}.
   Returns {action:'ok'|'rest'|'needs_attention', cap, restDays, reason}.
   `settings` (3rd argument) gives rest_days and the class start numbers; without
   it the database defaults are used. */
function snbHealth(inbox, recent, settings){
  var r = recent || {};
  var cap = Math.max(0, snbInt(inbox && inbox.daily_cap, 1));
  var rest = Math.max(1, snbInt(settings && settings.rest_days, 2));
  var start = snbClassStart(inbox && inbox.age_class, settings);
  /* half, but not under where its age class starts, and never MORE than it has now */
  var halved = Math.min(cap, Math.max(start, Math.floor(cap / 2)));

  if (r.authFailed){
    return { action: 'needs_attention', cap: cap, restDays: 0,
      reason: 'Google did not accept the app password. Replace the password to bring this inbox back.' };
  }
  if (r.limitHit){
    return { action: 'rest', cap: halved, restDays: rest * 2,
      reason: 'Google said this inbox is sending too much. Resting it for ' + snbDays(rest * 2) + ' and halving what it sends.' };
  }
  var sent = snbInt(r.sent40, 0), bounced = snbInt(r.bounced40, 0);
  if (sent >= 10 && bounced / sent > 0.05){
    return { action: 'rest', cap: halved, restDays: rest * 2,
      reason: 'Too many bounces (' + bounced + ' of the last ' + sent + '). Resting it for ' + snbDays(rest * 2) + ' and halving what it sends.' };
  }
  /* spamRecent = how many of this inbox's warm-up notes were found in the Spam
     folder of our other inboxes in the last three days. One can be chance; two
     is Google saying it. */
  if (snbInt(r.spamRecent, 0) >= 2){
    return { action: 'rest', cap: halved, restDays: rest * 2,
      reason: 'Its mail is landing in Spam (' + snbInt(r.spamRecent, 0) + ' warm-up notes in three days). Resting it for ' + snbDays(rest * 2) + ' and halving what it sends.' };
  }
  if (snbInt(r.consecutiveErrors, 0) >= 3){
    return { action: 'rest', cap: cap, restDays: rest,
      reason: 'Three sends in a row failed. Resting it for ' + snbDays(rest) + '.' };
  }
  return { action: 'ok', cap: cap, restDays: 0, reason: '' };
}

/* ===================== 4b. AGE (what an inbox really is) ===================== */

/* The owner's guess at "how old is this account" is often wrong, so the engine
   looks in the mailbox once and this decides. facts = {sentEver, firstMailOn,
   lastSentOn} (dates as YYYY-MM-DD, '' when unknown). Returns null when the
   mailbox could not be read, else {age_class, reason}.
     aged    : a year old or more, 200+ sent, and sent something in the last 45 days
     new     : has hardly ever sent mail (under 20) and is under a year old
     dormant : everything in between (old but quiet, or busy but young)        */
function snbJudgeAge(facts, today){
  var f = facts || {};
  var sent = Number(f.sentEver);
  if (!isFinite(sent) || sent < 0) return null;
  sent = Math.floor(sent);
  var age = snbDayDiff(f.firstMailOn, today);       /* days since the oldest mail */
  var gap = snbDayDiff(f.lastSentOn, today);        /* days since it last sent */
  var old = isFinite(age) && age >= 365;
  var said = 'It has sent ' + sent + (sent === 1 ? ' email' : ' emails') + ' in its life';
  if (sent < 20){
    return old ? { age_class: 'dormant', reason: said + ', but the account is over a year old.' }
               : { age_class: 'new', reason: said + ', so it is treated as new.' };
  }
  if (!isFinite(gap) || gap > 45){
    return { age_class: 'dormant', reason: said + (isFinite(gap) ? ', none in the last ' + snbDays(gap) + '.' : ', none lately.') };
  }
  if (old && sent >= 200) return { age_class: 'aged', reason: said + ' and is in regular use.' };
  return { age_class: 'dormant', reason: said + ' and is in use, but ' + (old ? 'has little history.' : 'is under a year old.') };
}

/* ===================== 5. ROTATION (who works, who rests) ===================== */

var SNB_CLASS_RANK = { aged: 0, dormant: 1, 'new': 2 };

/* Decides today's line-up. Returns {changes, advice}:
   changes = [{id, state, rest_until, active_days, reason}] for every inbox whose
   state moves; advice = plain sentences for the owner. paused and
   needs_attention inboxes are never touched. */
function snbRotate(inboxes, settings, today){
  var s = settings || {};
  var target = Math.max(1, snbInt(s.active_target, 6));
  var reserveTarget = Math.max(0, snbInt(s.reserve_target, 3));
  var workDays = Math.max(1, snbInt(s.work_days, 6));
  var restDays = Math.max(1, snbInt(s.rest_days, 2));
  var list = [], i;
  for (i = 0; i < (inboxes || []).length; i++){
    var src = inboxes[i];
    if (!src) continue;
    list.push({ id: src.id, email: src.email, was: src.state, state: src.state, age_class: src.age_class,
      rest_until: src.rest_until || null, active_days: snbInt(src.active_days, 0),
      warm_days_done: snbInt(src.warm_days_done, 0), since: Date.parse(src.state_since || '') || 0,
      fresh: false, reason: '' });
  }
  var inState = function(st){ return list.filter(function(x){ return x.state === st }) };

  /* 1. warm-up finished -> ready */
  list.forEach(function(x){
    if (x.state === 'warming' && x.warm_days_done >= snbWarmDays(x.age_class, s)){
      x.state = 'ready'; x.fresh = true;
      x.reason = snbName(x) + ' has finished warming up and is ready to send.';
    }
  });
  /* 2. rest finished -> ready. A resting inbox with no end date is let back in:
        the alternative is an inbox that rests for ever with nothing to say why. */
  list.forEach(function(x){
    if (x.state === 'resting' && (!x.rest_until || String(x.rest_until).slice(0, 10) <= today)){
      x.state = 'ready'; x.fresh = true; x.rest_until = null;
      x.reason = snbName(x) + ' has finished resting and is ready again.';
    }
  });
  /* The owner lowered the active number: stand the extra ones down, longest-working
     first. (Not in the spec's list; without it the active set could never shrink.) */
  var byWork = function(a, b){ return (b.active_days - a.active_days) || (a.since - b.since) || (a.email < b.email ? -1 : 1) };
  var extra = inState('active').sort(byWork);
  for (i = 0; i < extra.length - target; i++){
    extra[i].state = 'ready'; extra[i].fresh = true;
    extra[i].reason = snbName(extra[i]) + ' stood down: more inboxes were active than the ' + target + ' asked for.';
  }
  /* 3. worked its days -> rest, but only when a ready inbox can take the place */
  var spare = inState('ready').length;
  var rested = [];
  inState('active').sort(byWork).forEach(function(x){
    if (x.active_days < workDays || spare < 1) return;
    spare--;
    x.state = 'resting'; x.rest_until = snbAddDays(today, restDays);
    rested.push(x);
  });
  /* 4. fill the active set from ready: longest-rested first, then aged, dormant, new */
  var ready = inState('ready').sort(function(a, b){
    var ta = a.fresh ? Infinity : a.since, tb = b.fresh ? Infinity : b.since;
    if (ta !== tb) return ta < tb ? -1 : 1;
    var ra = SNB_CLASS_RANK[a.age_class], rb = SNB_CLASS_RANK[b.age_class];
    if (ra == null) ra = 3;
    if (rb == null) rb = 3;
    return (ra - rb) || (a.email < b.email ? -1 : a.email > b.email ? 1 : 0);
  });
  var room = target - inState('active').length;
  var started = [];
  for (i = 0; i < ready.length && room > 0; i++, room--){
    ready[i].state = 'active'; ready[i].active_days = 0; ready[i].rest_until = null;
    started.push(ready[i]);
  }
  /* the sentences: pair each rested inbox with the one that took over */
  rested.forEach(function(x, n){
    var heir = started[n];
    x.reason = snbName(x) + ' moved to rest for ' + snbDays(restDays) +
      (heir ? '; ' + snbName(heir) + ' took its place.' : '.');
  });
  started.forEach(function(x, n){
    x.reason = snbName(x) + ' is now sending' + (rested[n] ? ', in place of ' + snbName(rested[n]) + '.' : '.');
  });

  var changes = [];
  list.forEach(function(x){
    if (x.state === x.was) return;
    changes.push({ id: x.id, state: x.state, rest_until: x.state === 'resting' ? x.rest_until : null,
      active_days: x.state === 'active' ? x.active_days : 0, reason: x.reason });
  });

  var advice = [];
  var reserves = inState('ready').length + inState('warming').length;
  var active = inState('active').length;
  if (active < target){
    advice.push('Only ' + active + ' of ' + target + ' active inboxes are sending. Add ' +
      (target - active) + ' more ' + (target - active === 1 ? 'inbox' : 'inboxes') + ' to fill the set.');
  }
  if (reserves < reserveTarget){
    var need = reserveTarget - reserves;
    advice.push('Add ' + need + ' more ' + (need === 1 ? 'inbox' : 'inboxes') + ' to keep ' + reserveTarget + ' in reserve.');
  }
  var pool = list.filter(function(x){ return x.state === 'warming' || x.state === 'ready' || x.state === 'active' || x.state === 'resting' }).length;
  if (pool === 1 && inState('warming').length === 1){
    advice.push(snbName(inState('warming')[0]) + ' cannot warm up alone: warm-up mail goes between your own inboxes. Add a second inbox.');
  }
  return { changes: changes, advice: advice };
}

/* ===================== 6. THE DAY'S PLAN (when each email goes) ===================== */

/* n instants between fromMs and toMs: the stretch is cut into n equal buckets
   and one random instant is taken in each, so the day is spread out and still
   looks like a person. Neighbours are always at least gapMs apart.
   SAFER: when n emails cannot fit with that gap, fewer are planned. An instant
   that would land exactly on a minute is pushed a few seconds on, and one pushed
   past the end is dropped. */
function snbSpread(fromMs, toMs, n, gapMs, rand){
  var room = toMs - fromMs, out = [];
  n = snbInt(n, 0);
  if (!(room > 0) || n < 1) return out;
  if (!(gapMs >= 1000)) gapMs = 1000;
  var fits = Math.floor(room / gapMs) + 1;
  if (n > fits) n = fits;
  var bucket = (room - (n - 1) * gapMs) / n;
  var prev = -Infinity;
  for (var i = 0; i < n; i++){
    var t = fromMs + i * (bucket + gapMs) + snbRand(rand) * bucket;
    t = Math.ceil(t / 1000) * 1000;
    if (t < prev + gapMs) t = Math.ceil((prev + gapMs) / 1000) * 1000;
    if (t % SNB_MINUTE === 0) t += (1 + Math.floor(snbRand(rand) * 59)) * 1000;
    if (t > toMs) break;
    out.push(t);
    prev = t;
  }
  return out;
}

/* How many of n still fit when part of the window has already gone: the same
   share of n as the share of the window that is left, rounded DOWN. A late start
   must never squeeze a whole day's mail into an afternoon. */
function snbScaled(n, win, fromMs){
  var total = win.endMs - win.startMs, left = win.endMs - fromMs;
  if (!(total > 0) || !(left > 0)) return 0;
  if (left >= total) return n;
  return Math.floor(n * left / total);
}

/* The slots for one inbox for one day: [{due_at (ISO string), kind}], in time order.
   `poolSize` (6th argument) is how many inboxes can swap warm-up mail (warming,
   ready, active, resting). SAFER: when it is not given, no warm mail is planned.
   - cold only when the inbox is 'active': daily_cap of them (never above the
     ceiling or 20), inside the owner's window.
   - warm between 08:00 and 20:00: warming -> min(2 + warm_days_done, 8),
     ready or resting -> 3, active -> 2; none unless the pool has 2 or more. */
function snbPlanDay(inbox, settings, day, nowMs, rand, poolSize){
  var out = [], s = settings || {}, b = inbox || {}, tz = s.timezone || SNB_DEFAULT_TZ;
  var gapMs = Math.max(1, snbInt(s.min_gap_minutes, 12)) * SNB_MINUTE;
  var now = isFinite(nowMs) ? Number(nowMs) : NaN;
  if (!snbDayParts(day) || !isFinite(now)) return out;
  var times, i;

  if (b.state === 'active'){
    var win = snbWindowUtc(day, tz, s.window_start || '09:00', s.window_end || '17:00');
    if (isFinite(win.startMs)){
      var cap = Math.max(0, Math.min(snbInt(b.daily_cap, 0), snbCeiling(s)));
      var from = Math.max(win.startMs, now);
      times = snbSpread(from, win.endMs, snbScaled(cap, win, from), gapMs, rand);
      for (i = 0; i < times.length; i++) out.push({ due_at: new Date(times[i]).toISOString(), kind: 'cold' });
    }
  }

  var warm = 0;
  if (b.state === 'warming') warm = Math.min(2 + Math.max(0, snbInt(b.warm_days_done, 0)), 8);
  else if (b.state === 'ready' || b.state === 'resting') warm = 3;
  else if (b.state === 'active') warm = 2;
  /* SAFER: a warming inbox that Google slowed down (rest_until still ahead) sends
     nothing at all until that date. */
  if (b.state === 'warming' && b.rest_until && String(b.rest_until).slice(0, 10) > day) warm = 0;
  if (!(snbInt(poolSize, 0) >= 2)) warm = 0;
  if (warm > 0){
    var wwin = snbWindowUtc(day, tz, '08:00', '20:00');
    if (isFinite(wwin.startMs)){
      var wfrom = Math.max(wwin.startMs, now);
      times = snbSpread(wfrom, wwin.endMs, snbScaled(warm, wwin, wfrom), gapMs, rand);
      for (i = 0; i < times.length; i++) out.push({ due_at: new Date(times[i]).toISOString(), kind: 'warm' });
    }
  }
  out.sort(function(a, c){ return a.due_at < c.due_at ? -1 : a.due_at > c.due_at ? 1 : 0 });
  return out;
}

/* ===================== 7. THE WORDS (spintax and {{variables}}) ===================== */

var SNB_LEAD_FIELDS = ['first_name', 'last_name', 'company', 'title', 'website', 'email'];

/* A lead's value, made safe to drop into an email: one line, and no braces (a
   company called "{A|B} Ltd" must not be read as a choice, and nothing a lead
   typed may look like an unfilled variable). */
function snbCleanValue(v){
  return String(v == null ? '' : v).replace(/[{}]/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/* {{first_name}}, {{ First Name }}, or any column the owner uploaded. */
function snbLeadValue(lead, name){
  var l = lead || {};
  var key = String(name).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (SNB_LEAD_FIELDS.indexOf(key) >= 0) return snbCleanValue(l[key]);
  var custom = (l.custom && typeof l.custom === 'object') ? l.custom : {};
  var raw = String(name).trim();
  if (Object.prototype.hasOwnProperty.call(custom, raw)) return snbCleanValue(custom[raw]);
  for (var k in custom){
    if (!Object.prototype.hasOwnProperty.call(custom, k)) continue;
    if (String(k).trim().toLowerCase().replace(/[\s-]+/g, '_') === key) return snbCleanValue(custom[k]);
  }
  return '';
}

/* {a|b|c}, nested as deep as you like. A pair of braces with no | inside is not
   a choice and is left exactly as written. An opening brace that never closes is
   left too, and snbRender then refuses the template. */
function snbSpin(text, rand){
  var out = '', i = 0, n = text.length;
  while (i < n){
    var ch = text.charAt(i);
    if (ch !== '{'){ out += ch; i++; continue }
    var depth = 0, end = -1, cuts = [];
    for (var j = i; j < n; j++){
      var c = text.charAt(j);
      if (c === '{') depth++;
      else if (c === '}'){ depth--; if (depth === 0){ end = j; break } }
      else if (c === '|' && depth === 1) cuts.push(j);
    }
    if (end < 0){ out += ch; i++; continue }
    if (!cuts.length){ out += '{' + snbSpin(text.slice(i + 1, end), rand) + '}'; i = end + 1; continue }
    var options = [], from = i + 1;
    for (var k = 0; k < cuts.length; k++){ options.push(text.slice(from, cuts[k])); from = cuts[k] + 1 }
    options.push(text.slice(from, end));
    out += snbSpin(snbPick(options, rand), rand);
    i = end + 1;
  }
  return out;
}

/* One piece of text (a subject or a body). Returns {text} or {skip}. */
function snbRenderText(text, lead, rand){
  /* characters this function uses as its own markers may not arrive from outside */
  var src = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/[\u0001-\u0003]/g, '');
  /* 1. lift the {{variables}} out first, so their | and braces are not spintax */
  var vars = [];
  src = src.replace(/\{\{([^{}]*)\}\}/g, function(_, inner){ vars.push(inner); return '\u0002' + (vars.length - 1) + '\u0003' });
  /* 2. the choices. Only variables in the branch that was chosen are needed. */
  src = snbSpin(src, rand);
  /* 3. the variables */
  var missing = '';
  src = src.replace(/\u0002(\d+)\u0003/g, function(_, idx){
    var inner = vars[parseInt(idx, 10)], bar = inner.indexOf('|');
    var name = (bar < 0 ? inner : inner.slice(0, bar)).trim();
    var value = snbLeadValue(lead, name);
    if (value) return value;
    if (bar < 0){ if (!missing) missing = name || 'a variable with no name'; return '' }
    var fallback = snbCleanValue(inner.slice(bar + 1));
    return fallback || '\u0001';            /* \u0001 marks "something was removed here" */
  });
  if (missing) return { skip: 'missing ' + missing };
  /* 4. tidy what a removed variable leaves: its line when nothing else is on it,
        otherwise the stray space it leaves behind */
  var lines = src.split('\n'), kept = [];
  for (var i = 0; i < lines.length; i++){
    var line = lines[i];
    if (line.indexOf('\u0001') >= 0){
      if (!line.replace(/\u0001/g, '').trim()) continue;
      line = line.replace(/[ \t]*\u0001[ \t]*([,.!?;:])/g, '$1').replace(/[ \t]*\u0001[ \t]*/g, ' ')
        .replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/, '');
    }
    kept.push(line.replace(/[ \t]+$/, ''));   /* no trailing spaces on any line */
  }
  src = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  /* 5. anything still looking like a variable or a choice is a broken template:
        better no email than one with "{{first_name" in it */
  if (/\{\{|\}\}|\{[^{}]*\|[^{}]*\}/.test(src)) return { skip: 'the message has a broken {{variable}} or {a|b} choice' };
  return { text: src };
}

/* template = {subject, body}. Returns {subject, body}, or {skip: reason} when the
   email must not go out (an empty variable with no fallback, a broken template,
   or nothing left to say). */
function snbRender(template, lead, rand){
  var t = template || {};
  var subject = snbRenderText(t.subject, lead, rand);
  if (subject.skip) return { skip: subject.skip };
  var body = snbRenderText(t.body, lead, rand);
  if (body.skip) return { skip: body.skip };
  var line = subject.text.replace(/\s+/g, ' ').trim();
  if (!line) return { skip: 'the subject is empty' };
  if (!body.text) return { skip: 'the message is empty' };
  return { subject: line, body: body.text };
}

/* The last lines of every cold email: how to opt out, and the postal address
   when there is one (US law, CAN-SPAM, expects it).
   SAFER: an emptied opt-out line falls back to the standard one; a cold email
   never goes out without a way to say stop. */
function snbFooter(settings){
  var s = settings || {};
  var line = String(s.optout_line == null ? '' : s.optout_line).trim() ||
    'Not relevant? Reply "no" and I won\'t email again.';
  var address = String(s.postal_address == null ? '' : s.postal_address).trim();
  return address ? line + '\n' + address : line;
}

/* ===================== 8. READING WHAT COMES BACK ===================== */

/* The part of a reply the person actually wrote: everything above the quoted
   email, first 300 characters. */
function snbTopText(text){
  var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n'), out = [];
  for (var i = 0; i < lines.length; i++){
    var l = lines[i], next = lines[i + 1] || '';
    if (/^\s*>/.test(l)) break;
    if (/^\s*On\s.{5,}/.test(l) && (/wrote:\s*$/i.test(l) || /wrote:\s*$/i.test(next))) break;
    if (/^\s*-{2,}\s*(Original|Forwarded) Message/i.test(l)) break;
    if (/^\s*_{8,}\s*$/.test(l)) break;
    if (out.length && /^\s*(From|Sent):\s/i.test(l)) break;
    out.push(l);
  }
  return out.join('\n').trim().slice(0, 300);
}

var SNB_BOUNCE_FROM = /mailer-daemon|postmaster@|mail delivery (sub)?system/i;
var SNB_BOUNCE_SUBJECT = /delivery status notification|undeliverable|undelivered mail|returned mail|returned to sender|delivery (has )?fail|failure notice|mail delivery (failed|failure|subsystem)|delivery incomplete|message not delivered|could ?n[o']t be delivered/i;
var SNB_AUTO_SUBJECT = /auto(matic)?[\s-]?(reply|response)|autoreply|out[\s-]of[\s-](the[\s-])?office|\booo\b|away from (the |my )?(office|desk)|on (annual |parental |maternity |paternity |sick )?leave|on vacation|on holiday|vacation (reply|responder)|^\s*auto:/i;
var SNB_AUTO_TEXT = /^\s*(hi|hello|thanks?( you)?)?[\s,.!]*(i am|i'm|i will be|i'll be) (currently |now )?(out of (the )?office|away|on (annual |parental |maternity )?leave|on vacation|on holiday)/i;
var SNB_OPTOUT = /\bunsubscribe\b|\bremove me\b|\btake me off\b|\bremove (my|this) (e-?mail|address|name)\b|\bstop (e-?mailing|contacting|messaging|sending|mailing|writing)\b|\bnot interested\b|\bno longer interested\b|\bno,? thank(s| you)\b|\b(do not|don'?t|never) (e-?mail|contact|message|write)\b|\bopt(ing)?[\s-]?out\b|\bleave me alone\b/i;
var SNB_OPTOUT_ALONE = /^(no|nope|stop|remove|unsubscribe|pass)[\s.!,]*$/i;

/* What an incoming email is: 'bounce' | 'auto' | 'optout' | 'reply'.
   Takes {from, subject, text} and, when known, `headers` (the raw header text or
   an object) or `autoSubmitted`. A bounce is checked first (it must never be read
   as a person), then an automatic reply (an out-of-office that happens to say
   "no" is not an opt-out), then an opt-out. */
function snbClassifyReply(mail){
  var m = mail || {};
  var from = String(m.from == null ? '' : m.from), subject = String(m.subject == null ? '' : m.subject);
  var headers = '';
  if (m.headers && typeof m.headers === 'object'){
    for (var k in m.headers) if (Object.prototype.hasOwnProperty.call(m.headers, k)) headers += k + ': ' + m.headers[k] + '\n';
  } else if (m.headers) headers = String(m.headers);
  if (m.autoSubmitted) headers += 'Auto-Submitted: ' + m.autoSubmitted + '\n';

  if (SNB_BOUNCE_FROM.test(from) || SNB_BOUNCE_SUBJECT.test(subject)) return 'bounce';
  if (/^auto-submitted:\s*(?!no\b)\S/im.test(headers) || /^x-auto(reply|respond)[\w-]*:/im.test(headers) ||
      /^precedence:\s*auto_reply/im.test(headers)) return 'auto';
  var top = snbTopText(m.text);
  if (SNB_AUTO_SUBJECT.test(subject) || SNB_AUTO_TEXT.test(top)) return 'auto';
  var first = top.split('\n')[0] || '';
  if (SNB_OPTOUT.test(top) || SNB_OPTOUT_ALONE.test(first.trim())) return 'optout';
  return 'reply';
}

/* What a failed send means: 'auth' | 'limit' | 'recipient' | 'temporary'.
   Takes whatever the mail library threw ({responseCode, response, code, message})
   or a plain string.
   - auth: the app password is wrong. Never retried; the owner must fix it.
   - limit: Google is telling this inbox to slow down. The inbox rests.
   - recipient: that one address is bad. The lead bounces, the inbox is fine.
   - temporary: anything else (a dropped line, a busy server). */
function snbSmtpVerdict(err){
  var e = err == null ? {} : err;
  var text = typeof e === 'string' ? e
    : [e.response, e.message, e.code].filter(function(x){ return x != null && x !== '' }).join(' ');
  var code = typeof e === 'object' ? snbInt(e.responseCode, 0) : 0;
  if (!code){ var m = /(?:^|[^\d.])([245]\d\d)[ -]/.exec(text); if (m) code = parseInt(m[1], 10) }
  var t = String(text).toLowerCase();

  if (code === 535 || code === 534 || code === 530) return 'auth';
  if (/5\.7\.[89]\b|username and password not accepted|application-specific password|badcredentials|invalid credentials/.test(t)) return 'auth';
  /* SAFER: any other 5.7.x is Google's policy or reputation speaking (blocked,
     unsolicited, unauthenticated). The inbox rests rather than trying again. */
  if (/5\.4\.5|sending limit|limit exceeded|rate limit|too many (messages|recipients|login|connections|emails)|4\.7\.\d+|5\.7\.\d+|unusual rate|temporarily (rate )?limited|try again later/.test(t)) return 'limit';
  if (code === 454) return 'limit';
  if ((typeof e === 'object' && e.code === 'EAUTH') || /authentication (failed|required|unsuccessful)/.test(t)) return 'auth';
  /* SAFER: a full or disabled mailbox (x.2.1, x.2.2) counts as a bad address even
     when Google calls it temporary; the lead is not tried again. */
  if (/[45]\.1\.\d+|[45]\.2\.[12]\b|does not exist|doesn't exist|no such (user|recipient|mailbox)|user unknown|unknown user|invalid (recipient|address|mailbox)|(recipient|address) rejected|mailbox unavailable|mailbox not found|over quota|account (is )?disabled/.test(t)) return 'recipient';
  if (code === 550 || code === 551 || code === 553) return 'recipient';
  return 'temporary';
}

/* ===================== 9. THE WARM-UP CIRCLE (ordinary notes between the owner's own inboxes) ===================== */

/* Short, dull, human work notes. No links, no numbers that look like offers, no
   marketing words: these have to look like two colleagues, because that is what
   Gmail rewards. */
var SNB_WARM_TEXTS = [
  ['Quick question about Thursday', 'Hi,\n\nAre we still on for Thursday morning? I can do any time before eleven.\n\nThanks'],
  ['Notes from this morning', 'Hi,\n\nI wrote up the notes from this morning. Nothing surprising, but have a look when you get a minute and tell me if I missed anything.\n\nThanks'],
  ['Running a bit late', 'Morning,\n\nI am running about ten minutes behind today. Start without me and I will catch up.\n\nSorry about that'],
  ['Did you get my last message?', 'Hi,\n\nJust checking my last message reached you. It may have got lost on my side.\n\nThanks'],
  ['Lunch on Friday?', 'Hi,\n\nAre you around for lunch on Friday? The usual place is fine with me.\n\nLet me know'],
  ['The draft', 'Hi,\n\nI read the draft last night. It reads well. I have two small comments on the second page and will send them over later today.\n\nThanks'],
  ['Checking a date', 'Hi,\n\nCan you remind me which day we agreed for the review? I have Tuesday written down but I am not sure it is right.\n\nThanks'],
  ['Thanks for yesterday', 'Hi,\n\nThank you for your help yesterday. It saved me a good hour.\n\nSpeak soon'],
  ['Moving our call', 'Hi,\n\nWould you mind if we moved our call to the afternoon? Something came up in the morning. Any time after two works for me.\n\nThanks'],
  ['The folder', 'Hi,\n\nI could not find the folder you mentioned. Is it under last month or this one?\n\nThanks'],
  ['Out on Monday', 'Hi,\n\nA heads up that I am out on Monday. Back on Tuesday as normal. If anything cannot wait, ring me.\n\nThanks'],
  ['One thing I forgot', 'Hi,\n\nOne thing I forgot to say earlier: the numbers on the last page are from the old version. I will fix them tonight.\n\nThanks'],
  ['Are you in tomorrow?', 'Hi,\n\nAre you in tomorrow? I would like ten minutes to go over the list with you.\n\nThanks'],
  ['Following up on the list', 'Hi,\n\nI went through the list again. About half of it is done. I will finish the rest by the end of the week.\n\nThanks'],
  ['Printer again', 'Hi,\n\nThe printer upstairs is jammed again. I have left a note on it. Do you know who looks after it?\n\nThanks'],
  ['Quick favour', 'Hi,\n\nCould you read the short paragraph I sent and tell me if it makes sense? I have looked at it too long to tell.\n\nThank you'],
  ['Meeting room', 'Hi,\n\nI booked the small room for Wednesday at ten. Tell me if you need the bigger one and I will change it.\n\nThanks'],
  ['Back from the dentist', 'Hi,\n\nI am back at my desk now. Sorry for the gap this morning. Did I miss anything?\n\nThanks'],
  ['About the schedule', 'Hi,\n\nI looked at the schedule again. I think the second week is too tight. Can we talk about it tomorrow?\n\nThanks'],
  ['Good news', 'Hi,\n\nThey said yes to the change we asked for. I will write it up properly this afternoon.\n\nSpeak later'],
  ['Small correction', 'Hi,\n\nSmall correction to what I said before: it is the third of the month, not the fourth. Sorry for the mix-up.\n\nThanks'],
  ['Coffee?', 'Hi,\n\nI am going for a coffee in a few minutes. Do you want anything?\n\nBack shortly'],
  ['The call went fine', 'Hi,\n\nThe call went fine. Shorter than I expected. I will tell you the rest when I see you.\n\nThanks'],
  ['Can you check something for me', 'Hi,\n\nWhen you have a moment, can you check whether the second file opens on your side? It will not open on mine.\n\nThanks'],
  ['Weekend', 'Hi,\n\nHope you had a good weekend. Mine was quiet, which was what I needed.\n\nSee you later today'],
  ['Still waiting to hear back', 'Hi,\n\nI am still waiting to hear back from them. I will chase again tomorrow morning if there is nothing by then.\n\nThanks'],
  ['Tomorrow morning', 'Hi,\n\nI will be in a little earlier tomorrow, around eight. If you want to go over things before the day starts, that is a good time.\n\nThanks'],
  ['Parking', 'Hi,\n\nThe car park at the back is closed this week. Use the one across the road.\n\nSee you there'],
  ['Thoughts on the wording?', 'Hi,\n\nI changed the wording in the opening paragraph. Read it when you can and tell me which version you prefer.\n\nThanks'],
  ['Done for today', 'Hi,\n\nI am finishing up for today. Everything on my side is saved. Pick it up from where I left it if you need to.\n\nSee you tomorrow']
];

var SNB_WARM_REPLIES = [
  'Thanks, got it.',
  'That works for me. Thanks.',
  'Yes, fine by me. Speak later.',
  'Got this, thank you. I will have a look this afternoon.',
  'No problem at all.',
  'Thanks for letting me know.',
  'Sounds good. See you then.',
  'Yes, that reached me. Thanks for checking.',
  'Good to know, thank you.',
  'Sure, I can do that. Give me until tomorrow.',
  'Thanks. I will come back to you on this in the morning.',
  'All good on my side.',
  'Understood, thanks.',
  'Perfect, thank you.',
  'I saw it. Looks right to me.',
  'Thanks, that helps.'
];

/* One ordinary note: {subject, body}. */
function snbWarmText(rand){
  var t = snbPick(SNB_WARM_TEXTS, rand);
  return { subject: t[0], body: t[1] };
}

/* One short answer to such a note: {body}. The engine puts "Re: " on the subject. */
function snbWarmReply(rand){
  return { body: snbPick(SNB_WARM_REPLIES, rand) };
}

/* ===================== 10. SELF-TEST (is the copy that is running the real one?) ===================== */

/* The engine runs a COPY of this file. This returns one long string made from
   fixed inputs put through every rule above; the engine hashes it and the test
   suite hashes it, and the two must agree. A copy with one character wrong in a
   rule, a pattern or a warm-up note gives a different string. */
function snbSelfTest(){
  var seed = 12345;
  var rand = function(){ seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 };
  var s = { timezone: 'America/New_York', window_start: '09:00', window_end: '17:00', active_target: 2, reserve_target: 1,
    aged_start: 10, dormant_start: 3, new_start: 1, ceiling: 15, grow_every_days: 7, work_days: 6, rest_days: 2,
    warm_days_new: 14, warm_days_dormant: 7, min_gap_minutes: 12, optout_line: 'Reply no to stop.', postal_address: '1 Test Street' };
  var out = [], i, j;
  var days = ['2027-01-15', '2027-03-14', '2027-07-04', '2027-11-07'];
  var states = ['active', 'warming', 'ready', 'resting'];
  for (i = 0; i < days.length; i++){
    var w = snbWindowUtc(days[i], s.timezone, '09:00', '17:00');
    out.push(w.startMs + '-' + w.endMs + '-' + snbLocalDay(w.startMs, s.timezone));
    for (j = 0; j < states.length; j++){
      out.push(JSON.stringify(snbPlanDay({ state: states[j], daily_cap: 4 + i * 3, warm_days_done: i * 2 }, s, days[i], w.startMs - 3600000 + j * 5400000, rand, 5)));
    }
  }
  for (i = 1; i <= 16; i++){
    out.push(JSON.stringify(snbNextCap({ state: 'active', daily_cap: i, cap_raised_on: '2027-01-0' + (1 + i % 9) },
      s, { coldPlanned: i, coldSent: i - (i % 4 === 0 ? 2 : 0), hardBounces: i % 5 === 0 ? 1 : 0 }, '2027-01-12')));
    out.push(JSON.stringify(snbHealth({ daily_cap: i, age_class: ['aged', 'dormant', 'new'][i % 3] },
      { sent40: 10 + i, bounced40: i % 4, limitHit: i % 7 === 0, authFailed: i % 11 === 0, consecutiveErrors: i % 5 }, s)));
  }
  for (i = 0; i < 6; i++){
    out.push(JSON.stringify(snbHealth({ daily_cap: 8, age_class: 'dormant' }, { sent40: 20, bounced40: 0, spamRecent: i }, s)));
    out.push(JSON.stringify(snbNextCap({ state: 'active', daily_cap: 5 }, s, { coldPlanned: 5, coldSent: 5, spamHits: i % 2 }, '2027-01-12')));
    out.push(JSON.stringify(snbJudgeAge({ sentEver: [0, 13, 176, 957, 957, 40][i], firstMailOn: ['2026-11-01', '2023-03-30', '2026-04-01', '2026-03-01', '2024-01-01', ''][i],
      lastSentOn: ['', '', '2026-06-09', '2027-01-08', '2027-01-08', '2027-01-10'][i] }, '2027-01-12')));
  }
  out.push(String(snbJudgeAge({}, '2027-01-12')));
  var boxes = [];
  for (i = 0; i < 7; i++) boxes.push({ id: 'b' + i, email: 'b' + i + '@x.co', state: ['active', 'active', 'ready', 'warming', 'resting', 'paused', 'needs_attention'][i],
    age_class: ['aged', 'dormant', 'new'][i % 3], active_days: i === 0 ? 6 : 2, warm_days_done: 14, rest_until: i === 4 ? '2027-01-10' : null,
    state_since: '2027-01-0' + (i + 1) + 'T10:00:00Z' });
  out.push(JSON.stringify(snbRotate(boxes, s, '2027-01-12')));
  var lead = { email: 'dana@acme.co', first_name: 'Dana', last_name: '', company: 'Acme {Ltd}', title: '', website: '', custom: { city: 'Austin' } };
  var tpls = ['{Hi|Hello|Hey} {{first_name|there}}, {quick {question|thought}|one thing} about {{company}} in {{city|your city}}.\n\n{{title|}}\n\nBest',
    'Hi {{last_name}}', 'Broken {{first_name', '{a|b|c} {{nope|fallback}}'];
  for (i = 0; i < tpls.length; i++) for (j = 0; j < 3; j++) out.push(JSON.stringify(snbRender({ subject: '{A|B} for {{company}}', body: tpls[i] }, lead, rand)));
  out.push(snbFooter(s) + '|' + snbFooter({}));
  var mails = [['mailer-daemon@googlemail.com', 'Delivery Status Notification (Failure)', 'Address not found'], ['a@b.co', 'Out of office', 'I am away'],
    ['a@b.co', 'Re: hi', 'Please remove me from your list'], ['a@b.co', 'Re: hi', 'No'], ['a@b.co', 'Re: hi', 'Sure, send details\n\nOn Mon, X wrote:\n> unsubscribe'],
    ['a@b.co', 'Automatic reply: hi', ''], ['postmaster@x.co', 'Undeliverable: hi', '']];
  for (i = 0; i < mails.length; i++) out.push(snbClassifyReply({ from: mails[i][0], subject: mails[i][1], text: mails[i][2] }));
  var errs = ['535-5.7.8 Username and Password not accepted', '550 5.4.5 Daily user sending limit exceeded', '550-5.1.1 The email account that you tried to reach does not exist',
    '421 4.7.0 Try again later', 'connect ETIMEDOUT', '552-5.2.2 The email account is over quota', '550 5.7.1 Unsolicited message blocked', '454 4.7.0 Too many login attempts'];
  for (i = 0; i < errs.length; i++) out.push(snbSmtpVerdict(errs[i]) + '/' + snbSmtpVerdict({ response: errs[i], responseCode: parseInt(errs[i], 10) || 0 }));
  for (i = 0; i < 200; i++){ var f = (function(v){ return function(){ return v } })(i / 200); out.push(snbWarmText(f).subject + '~' + snbWarmText(f).body.length + '~' + snbWarmReply(f).body) }
  return out.join('\n');
}
