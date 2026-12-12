/* popup.js — Aviance Spotter's small window. It only asks the background
   what is going on and shows it; the one thing set here is the sign-in.
   The password goes straight to the background for one sign-in call and
   is cleared from the field; it is never stored. */
'use strict';

const $ = id => document.getElementById(id);
let busy = false;

function ask(msg){
  return new Promise(done => {
    try {
      chrome.runtime.sendMessage(msg, answer => {
        if (chrome.runtime.lastError || !answer) done({ok: false, error: 'The extension did not answer. Close this and open it again.'});
        else done(answer);
      });
    } catch (e) { done({ok: false, error: 'The extension did not answer. Close this and open it again.'}); }
  });
}

/* "12 minutes ago" / "in about 14 minutes". Pure. */
function ago(ms, now){
  const m = Math.round(Math.abs(now - ms) / 60000);
  const words = m < 1 ? 'under a minute' : m === 1 ? '1 minute' : m < 90 ? m + ' minutes' : Math.round(m / 60) + ' hours';
  return ms <= now ? (m < 1 ? 'just now' : words + ' ago') : 'in about ' + words;
}
function clock(ms){
  try { return new Date(ms).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'}); } catch (e) { return ''; }
}
function say(words, bad){
  $('msg').textContent = words || '';
  $('msg').className = bad ? 'msg bad' : 'msg';
}

function show(st){
  const s = st || {};
  const now = Date.now();
  $('out').hidden = !!s.signedIn;
  $('in').hidden = !s.signedIn;
  $('who').textContent = s.signedIn ? 'Signed in as ' + (s.email || 'the owner') : 'Signed out';

  const brainOk = !s.brain || s.brain.ok;
  $('warn').hidden = brainOk;
  if (!brainOk) $('warn').textContent = 'Scanning is stopped: the built-in self-check failed (' + ((s.brain.failed || []).join('; ') || 'no detail') + '). Alerts still work.';
  if (!s.signedIn) return;

  const pill = $('onoff');
  pill.textContent = s.enabled === null || s.enabled === undefined ? 'Unknown' : s.enabled ? 'On' : 'Off';
  pill.className = 'pill' + (s.enabled === true ? ' on' : s.enabled === false ? ' off' : '');

  const l = s.lastScan;
  if (s.scanning) {
    $('lastWhen').textContent = 'Scanning now…';
    $('lastNote').textContent = ''; $('lastCounts').textContent = '';
  } else if (l && l.at) {
    $('lastWhen').textContent = ago(l.at, now) + ' (' + clock(l.at) + ')';
    $('lastNote').textContent = String(l.note || '') + (l.reported === false ? ' — not sent to the hub' + (l.error ? ': ' + l.error : '') : '');
    $('lastCounts').textContent = (l.seen || 0) + ' posts read, ' + (l.matched || 0) + ' matched, ' + (l.added || 0) + ' new in the hub';
  } else {
    $('lastWhen').textContent = 'Not yet';
    $('lastNote').textContent = ''; $('lastCounts').textContent = '';
  }

  $('next').textContent = !brainOk ? 'Stopped (self-check failed)'
    : s.enabled === false ? 'Off in the hub'
    : s.nextScanAt > now ? ago(s.nextScanAt, now) + ' (' + clock(s.nextScanAt) + ')'
    : s.nextScanAt ? 'Any moment' : 'Not set yet';
  $('scan').disabled = busy || s.scanning || !brainOk || s.enabled === false;
  if (!s.scanning && $('msg').textContent === 'Scanning now.') say('');      /* the scan it spoke of is over */
}

async function refresh(fresh){
  const st = await ask({type: 'sp-status', fresh: !!fresh});
  if (st && st.signedIn !== undefined) show(st);
  else say(st && st.error, true);
}

$('form').addEventListener('submit', async ev => {
  ev.preventDefault();
  if (busy) return;
  const email = $('email').value.trim();
  const password = $('password').value;
  if (!email || !password) { say('Type your email and password.', true); return; }
  busy = true; $('signin').disabled = true; say('Signing in…');
  const r = await ask({type: 'sp-signin', email, password});
  $('password').value = '';
  busy = false; $('signin').disabled = false;
  if (r.ok) { say('Signed in.'); show(r.status); }
  else { say(r.error || 'That did not work.', true); $('password').focus(); }
});

$('scan').addEventListener('click', async () => {
  if (busy) return;
  busy = true; $('scan').disabled = true; say('Starting…');
  const r = await ask({type: 'sp-scan-now'});
  busy = false;
  say(r.words || r.error || '', !r.ok);
  if (r.status) show(r.status); else refresh(false);
});

$('signout').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  const r = await ask({type: 'sp-signout'});
  busy = false;
  say(r.ok ? 'Signed out.' : (r.error || ''), !r.ok);
  if (r.status) show(r.status); else refresh(false);
});

refresh(false).then(() => refresh(true));
setInterval(() => refresh(false), 5000);
