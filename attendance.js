/* =====================================================================
   attendance.js — did they turn up? One small badge, shown on a call.

   After every call the hub made a Google Meet for, attendance-tick asks
   Google who joined and keeps the answer on the booking or meeting
   (column `attendance`, 20261214). Before the call it also notes whether
   the guest accepted the invite. This file only draws that answer; the
   owner still presses "Call done" or "Nobody came", because a call's
   outcome moves money (the guarantee).
   ===================================================================== */

const AT_RSVP = {yes: 'Accepted the invite', no: 'Declined the invite', maybe: 'Said maybe', no_answer: 'Hasn’t answered the invite'};

function atEsc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])) }

/* What the evidence says, in words. Pure. */
function atRead(a){
  const r = a && typeof a === 'object' ? a : {};
  const mins = Number.isFinite(Number(r.guest_minutes)) && r.guest_minutes !== null ? Math.round(Number(r.guest_minutes)) : null;
  const who = Array.isArray(r.participants) ? r.participants.filter(p => p && !p.host).map(p => String(p.name || 'Someone')).slice(0, 3) : [];
  switch (String(r.status || '')) {
    case 'joined':   return {tone: 'ok',   words: 'Joined the call' + (mins != null ? ' · ' + mins + ' min' : ''), more: who.length ? 'In the Meet: ' + who.join(', ') : ''};
    case 'no_show':  return {tone: 'bad',  words: 'Didn’t join', more: 'You were in the Meet; nobody else came.'};
    case 'nobody':   return {tone: 'bad',  words: 'Nobody joined the Meet', more: 'Neither of you opened the link.'};
    case 'checking': return {tone: 'wait', words: 'Checking who joined…', more: 'Google writes it up a few minutes after the call.'};
    case 'unknown':  return {tone: 'wait', words: 'Couldn’t tell who joined', more: 'Google had no record of this call. Mark it yourself.'};
    case 'unavailable': return {tone: 'wait', words: 'Attendance not available', more: String(r.note || 'Google did not let the hub read this Meet.')};
  }
  if (r.rsvp && AT_RSVP[r.rsvp]) return {tone: r.rsvp === 'no' ? 'bad' : r.rsvp === 'yes' ? 'ok' : 'wait', words: AT_RSVP[r.rsvp], more: ''};
  return null;
}

/* The badge. Empty when there is nothing to say. */
function atChip(a){
  const r = atRead(a);
  if (!r) return '';
  return `<div class="at-chip at-${r.tone}" role="status"><b>${atEsc(r.words)}</b>${r.more ? `<span>${atEsc(r.more)}</span>` : ''}<i>from Google Meet</i></div>`;
}
