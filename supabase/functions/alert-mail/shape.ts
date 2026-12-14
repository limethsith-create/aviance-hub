// alert-mail: the words of an alert email. Pure functions, no input or output, no imports.
//
// Written in plain JavaScript on purpose (no type annotations), with the one `export` on the
// last line: tests/alertmail.test.mjs runs this very file in node after removing that line,
// so what is tested is what is sent.
//
// deno-lint-ignore-file
// @ts-nocheck

var AM_SUBJECT_START = "Aviance Alert";     // the owner's Gmail filter looks for exactly this
var AM_SITE = "https://aviance.store/";
var AM_LINK = /^#[A-Za-z0-9_/.:-]{1,160}$/;  // a place inside the hub, and nothing else
var AM_FIRST_LINE_MAX = 70;
var AM_LABELS = {
  fb_lead: "Facebook lead",
  sender_reply: "Email reply",
  ig_queue: "Instagram list ready",
  ig_pool_low: "Instagram pool low",
  ig_finder_key: "Instagram finder needs its key",
  site_visit: "Website visitor",
  booking_started: "Started booking",
  site_message: "Website message",
  booking_done: "Call booked",
  booking_soon: "Call booked, soon",
  client_message: "Client message",
  client_request: "Client request",
  client_unhappy: "Client unhappy",
  invoice_paid: "Invoice paid",
  agreement_signed: "Agreement signed",
  client_booked_call: "Client booked",
  needs_answer: "Waiting on you",
  email_engaged: "Email read",
};

/** Text on one line: no line breaks or control characters (a subject must never carry one). */
function amOneLine(s) {
  return String(s == null ? "" : s).replace(/[\x00-\x1F\x7F]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Cut to `max` characters, with an ellipsis when something was cut. */
function amClip(s, max) {
  var t = String(s == null ? "" : s);
  if (t.length <= max) return t;
  return t.slice(0, Math.max(0, max - 3)).replace(/\s+$/, "") + "...";   /* plain dots and a plain dash below: nothing in this file that a deploy can mangle */
}

/** What a kind of alert is called in the email. */
function amLabel(kind) {
  var k = String(kind == null ? "" : kind);
  if (Object.prototype.hasOwnProperty.call(AM_LABELS, k)) return AM_LABELS[k];
  var words = amOneLine(k.replace(/[^A-Za-z0-9]+/g, " "));
  return words ? amClip(words, 60) : "Alert";
}

/* Every kind of line break, the two Unicode ones included. Built from numbers so that no
   line-separator character ever sits inside this file (a deploy once turned the escape into the
   real character, which ends a regex in the middle). */
var AM_BREAK = new RegExp("\\r\\n|\\r|\\n|" + String.fromCharCode(8232) + "|" + String.fromCharCode(8233));

/** The alert's lines: trimmed, empty ones dropped, control characters removed. */
function amLines(text) {
  return String(text == null ? "" : text).split(AM_BREAK).map(amOneLine).filter(function (l) { return l !== ""; });
}

/** Where the email's link goes. Only '#place' inside the hub is ever followed; anything else is the front page. */
function amLink(link) {
  var l = String(link == null ? "" : link);
  return AM_LINK.test(l) ? AM_SITE + l : AM_SITE;
}

/** Every character that means something in HTML, made harmless. */
function amEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The subject. It always starts with "Aviance Alert". */
function amSubject(alerts) {
  var list = Array.isArray(alerts) ? alerts : [];
  if (list.length === 1) {
    var first = amLines(list[0] && list[0].text)[0] || "";
    var label = amLabel(list[0] && list[0].kind);
    return AM_SUBJECT_START + ": " + label + (first ? " - " + amClip(first, AM_FIRST_LINE_MAX) : "");
  }
  var seen = {}, labels = [];
  for (var i = 0; i < list.length; i++) {
    var lb = amLabel(list[i] && list[i].kind);
    if (!seen[lb]) { seen[lb] = true; labels.push(lb); }
  }
  return amClip(AM_SUBJECT_START + ": " + list.length + " new" + (labels.length ? " (" + labels.join(", ") + ")" : ""), 200);
}

/** The plain-text part. */
function amText(alerts) {
  var list = Array.isArray(alerts) ? alerts : [];
  var blocks = list.map(function (a) {
    return [amLabel(a && a.kind)].concat(amLines(a && a.text)).concat(["Open: " + amLink(a && a.link)]).join("\n");
  });
  return blocks.join("\n\n") + "\n\n--\nAviance OS. You get these because alert email is on in the hub.\n";
}

/** The HTML part: the same words, every one escaped. */
function amHtml(alerts) {
  var list = Array.isArray(alerts) ? alerts : [];
  var blocks = list.map(function (a) {
    var lines = amLines(a && a.text).map(amEsc).join("<br>");
    var url = amEsc(amLink(a && a.link));
    return '<div style="margin:0 0 18px">' +
      '<div style="font-weight:bold">' + amEsc(amLabel(a && a.kind)) + "</div>" +
      (lines ? "<div>" + lines + "</div>" : "") +
      '<div><a href="' + url + '">Open in Aviance OS</a></div>' +
      "</div>";
  });
  return '<div dir="ltr" style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5">' + blocks.join("") +
    '<div style="color:#666;font-size:12px">Aviance OS. You get these because alert email is on in the hub.</div></div>';
}

/** Everything one email needs. */
function amShape(alerts) {
  return { subject: amSubject(alerts), text: amText(alerts), html: amHtml(alerts) };
}

export { AM_SUBJECT_START, amOneLine, amClip, amLabel, amLines, amLink, amEsc, amSubject, amText, amHtml, amShape };
