/**
 * Aviance — Attendance. Lives in aviancelk@gmail.com, next to the mail script.
 *
 * Aviance OS asks it two things about a call it made a Google Meet for:
 *   before the call: did the guest accept the calendar invite?  (yes / no / maybe / no_answer)
 *   after the call:  who actually joined the Meet, and for how long?
 *
 * It only reads. It never changes an event, never emails anyone.
 *
 * Script properties (Project Settings > Script properties):
 *   SHARED_SECRET  the same phrase as the mail script's SHARED_SECRET
 *   HOST_NAMES     names you show up as in Meet, comma separated, e.g. "Limethsith, Aviance"
 *                  (anyone else in the Meet counts as the guest)
 */
function doPost(e) {
  var out;
  try {
    var p = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var secret = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
    if (!secret || p.secret !== secret) return json_({ ok: false, error: 'not allowed' });
    out = check_(p);
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return json_(out);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function check_(p) {
  var res = { ok: true, phase: p.phase || 'after', rsvp: null, status: null, participants: [], guest_minutes: null, host_joined: null, note: '' };

  // 1. the invite answer, from the calendar event this account made
  try {
    if (p.eventId && p.guestEmail) {
      var ev = CalendarApp.getEventById(p.eventId);
      if (ev) {
        var g = ev.getGuestByEmail(p.guestEmail);
        if (g) {
          var st = String(g.getGuestStatus());
          res.rsvp = { YES: 'yes', NO: 'no', MAYBE: 'maybe', INVITED: 'no_answer', OWNER: 'yes' }[st] || 'no_answer';
        }
      }
    }
  } catch (err) { res.note += 'invite: ' + err.message + '. '; }
  if (res.phase === 'before') return res;

  // 2. who joined the Meet
  var code = (String(p.meetLink || '').match(/meet\.google\.com\/([a-z0-9-]+)/i) || [])[1];
  if (!code) { res.status = 'unavailable'; res.note += 'No Meet code in the link.'; return res; }
  var token = ScriptApp.getOAuthToken();
  var api = function (path) {
    var r = UrlFetchApp.fetch('https://meet.googleapis.com/v2/' + path, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    var body = {};
    try { body = JSON.parse(r.getContentText() || '{}'); } catch (x) {}
    if (r.getResponseCode() >= 300) throw new Error('Google Meet said ' + r.getResponseCode() + ': ' + ((body.error && body.error.message) || 'no reason given'));
    return body;
  };

  var space;
  try { space = api('spaces/' + encodeURIComponent(code)); }
  catch (err) { res.status = 'unavailable'; res.note += err.message; return res; }

  var start = new Date(p.startsAt).getTime();
  var from = start - 45 * 60000, to = start + (Number(p.minutes || 30) + 120) * 60000;
  var recs = (api('conferenceRecords?filter=' + encodeURIComponent('space.name="' + space.name + '"')).conferenceRecords || [])
    .filter(function (r) { var s = new Date(r.startTime).getTime(); return s >= from && s <= to; });
  if (!recs.length) { res.status = 'nobody'; return res; }    // nobody opened the Meet, or Google has not written it up yet

  var hosts = String(PropertiesService.getScriptProperties().getProperty('HOST_NAMES') || '')
    .toLowerCase().split(',').map(function (s) { return s.trim(); }).filter(String);
  var isHost = function (name) {
    var n = String(name || '').toLowerCase();
    return hosts.some(function (h) { return h && n.indexOf(h) >= 0; });
  };

  var people = [];
  recs.forEach(function (rec) {
    var page = '';
    do {
      var got = api(rec.name + '/participants?pageSize=100' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
      (got.participants || []).forEach(function (x) {
        var u = x.signedinUser || x.anonymousUser || x.phoneUser || {};
        var a = new Date(x.earliestStartTime).getTime();
        var b = x.latestEndTime ? new Date(x.latestEndTime).getTime() : Date.now();
        people.push({ name: u.displayName || 'Someone', minutes: Math.max(0, Math.round((b - a) / 60000)), kind: x.signedinUser ? 'google' : x.phoneUser ? 'phone' : 'guest' });
      });
      page = got.nextPageToken || '';
    } while (page);
  });

  var guests = people.filter(function (x) { return !isHost(x.name); });
  res.participants = people.map(function (x) { return { name: x.name, minutes: x.minutes, host: isHost(x.name) }; });
  res.host_joined = people.length > guests.length;
  if (guests.length) {
    res.status = 'joined';
    res.guest_minutes = guests.reduce(function (m, x) { return Math.max(m, x.minutes); }, 0);
  } else {
    res.status = people.length ? 'no_show' : 'nobody';
  }
  if (!hosts.length) res.note += 'HOST_NAMES is not set, so everyone in the Meet counted as the guest. ';
  return res;
}

/** Run this once from the editor to grant access, then deploy. */
function authorise() {
  CalendarApp.getDefaultCalendar().getName();
  ScriptApp.getOAuthToken();
  UrlFetchApp.fetch('https://meet.googleapis.com/$discovery/rest?version=v2', { muteHttpExceptions: true });
}
