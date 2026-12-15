/* =====================================================================
   scan.js — Aviance Spotter's reader (content script on facebook.com).

   WHAT THIS FILE DOES ON FACEBOOK, IN FULL:
     1. scrolls the page down,
     2. presses "See more" inside feed posts so the whole post shows,
     3. reads the text and the group/author links of each post,
     4. hands what it read to the extension's background and stops.

   WHAT IT NEVER DOES: type, post, comment, like, message, join, follow,
   fill in a form, send anything over the network, or press anything that
   is not a "See more" inside the feed. There is exactly one click in this
   file and it lives in fbxSeeMore() below.

   IT IS INERT until the extension's own background sends it a start
   message for a page the extension itself opened. On pages the owner
   browses himself nothing here runs: it only registers one listener.
   ===================================================================== */
'use strict';

var FBX_FEED = 'div[role="feed"]';
var FBX_SEE_MORE = 'See more';          /* the only thing ever pressed */
var FBX_MIN_TEXT = 80;                  /* shorter cards are placeholders */
var FBX_MAX_TEXT = 8000;
var FBX_MAX_POSTS = 300;
var FBX_NOT_GROUPS = {feed: 1, discover: 1, joins: 1, create: 1, search: 1, categories: 1, notifications: 1, you: 1};
var FBX_HOST = '(?:https?:\\/\\/(?:www\\.|web\\.|m\\.)?facebook\\.com)?';
var FBX_GROUP_RE = new RegExp('^' + FBX_HOST + '\\/groups\\/([^/?#]+)\\/?(?:[?#].*)?$');
var FBX_USER_RE = new RegExp('^' + FBX_HOST + '\\/groups\\/([^/?#]+)\\/user\\/([^/?#]+)\\/?(?:[?#].*)?$');
var FBX_POST_RE = new RegExp('^' + FBX_HOST + '\\/groups\\/([^/?#]+)\\/(posts|permalink)\\/([0-9]+)');
var FBX_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

var fbxStarted = false;

function fbxSleep(ms){ return new Promise(function(done){ setTimeout(done, ms); }); }

/* Collapse whitespace. Pure. */
function fbxClean(text){ return String(text == null ? '' : text).replace(/\s+/g, ' ').trim(); }

/* Which group a page is, from its address and title. Pure.
   The combined feed (/groups/feed/) answers {group_id: '', group_name: ''}. */
function fbxPageInfo(href, title){
  var m = /^https?:\/\/[^/]+\/groups\/([^/?#]+)/.exec(String(href || ''));
  var id = m && FBX_ID_RE.test(m[1]) && !FBX_NOT_GROUPS[m[1]] ? m[1] : '';
  if (!id) return {group_id: '', group_name: ''};
  var name = fbxClean(String(title || '').replace(/^\(\d+\+?\)\s*/, '').replace(/\s*\|\s*Facebook\s*$/, ''));
  if (name === 'Facebook') name = '';
  return {group_id: id, group_name: name};
}

/* What Facebook wraps a post in, as seen on the live site (12 Dec 2026):

     Facebook            <- a dozen of these lines first (hidden filler)
     Group name          <- on the combined feed only
     Author name
     Admin / Top Voice   <- badges, sometimes
     ·
     o͏  e͏  n͏  …           <- the time, scrambled: one character a line
     ·
     THE POST
     Shared post         <- from here on it is counts, buttons and COMMENTS
     5
     17
     Somebody Else
     their comment…

   Only THE POST may reach the judge: a comment that says "I can help, DM me"
   must never make the post look like a seller's, or a buyer's. */
var FBX_HEAD_LINE = /^(?:[·•]|.{1,2}|admin|moderator|top voice|top contributor|rising contributor|group expert|valued responder|conversation starter|ai content|follow|author|new member|verified|active|online status indicator|accounts with a verified badge.*|just now|yesterday(?: at .*)?|\d{1,2}\s?(?:s|m|h|d|w|y|min|mins|hr|hrs)|(?:mon|tues|wednes|thurs|fri|satur|sun)day\b.*|\d{1,2} [a-z]+(?: \d{4})?(?: at \d{1,2}:\d{2})?)$/i;
var FBX_TAIL_LINE = /^(?:shared post|see less|all reactions:?|like|comment|share|send|reply|view more comments|view \d+ (?:more |previous )?(?:comments?|repl(?:y|ies)|answers?)|view (?:more|previous) (?:comments|answers)|write a (?:public )?comment…?\.{0,3}|write an answer…?\.{0,3}|no photo description available\.?|may be an? .*)$/i;

/* A card's text with only the post left: the filler, the names it opens
   with, the badges and the scrambled time taken off the front, and the
   counts, buttons and comments taken off the back. With the names gone the
   same post reads the same on the combined feed ("Group / Author") and on
   the group's own page ("Author"), so it is recognised as one post. Pure. */
function fbxBody(raw, groupName, authorName){
  var lines = String(raw == null ? '' : raw).split('\n').map(function(l){
    return l.replace(/[͏​-‏⁠﻿]/g, '').replace(/\s+/g, ' ').trim();
  });
  while (lines.length && (lines[0] === '' || lines[0] === 'Facebook')) lines.shift();
  var s = lines.join('\n');
  var names = [fbxClean(groupName), fbxClean(authorName)].filter(Boolean);
  for (var pass = 0; pass < 3; pass++) {
    var cut = false;
    for (var i = 0; i < names.length; i++) {
      if (s.indexOf(names[i]) === 0 && !/^[A-Za-z0-9]/.test(s.slice(names[i].length))) {
        s = s.slice(names[i].length).replace(/^[\s·•]+/, '');
        cut = true;
      }
    }
    if (!cut) break;
  }
  lines = s.split('\n');
  while (lines.length && (lines[0] === '' || FBX_HEAD_LINE.test(lines[0]))) lines.shift();
  for (var k = 0; k < lines.length; k++) {
    if (FBX_TAIL_LINE.test(lines[k])) { lines = lines.slice(0, k); break; }
  }
  return lines.join('\n').trim();
}

/* One feed card -> one post, or null when it is not a post. Pure: it only
   reads el.innerText and the links inside el.
   page = fbxPageInfo(...) — on a single-group page the group is the page. */
function fbxParseCard(el, page){
  if (!el) return null;
  var raw = String(el.innerText == null ? '' : el.innerText);
  if (fbxClean(raw).length < FBX_MIN_TEXT) return null;
  var links = [];
  try { links = Array.prototype.slice.call(el.querySelectorAll('a[href]') || []); } catch (e) { links = []; }
  var gid = page && page.group_id ? String(page.group_id) : '';
  var gname = page && page.group_name ? String(page.group_name) : '';
  var i, m, href, words;

  if (!gid) {                                     /* combined feed: the card names its group */
    for (i = 0; i < links.length; i++) {
      href = String(links[i].href || '');
      m = FBX_GROUP_RE.exec(href);
      if (!m || FBX_NOT_GROUPS[m[1]] || !FBX_ID_RE.test(m[1])) continue;
      words = fbxClean(links[i].innerText);
      if (!gid) gid = m[1];
      if (m[1] === gid && words) { gname = words; break; }
    }
    if (!gid) {                                   /* no plain group link: take it from the author link */
      for (i = 0; i < links.length; i++) {
        m = FBX_USER_RE.exec(String(links[i].href || ''));
        if (m && FBX_ID_RE.test(m[1])) { gid = m[1]; break; }
      }
    }
  }
  if (!gid) return null;                          /* not a group post (an advert, a suggestion) */

  var aid = '', aname = '';
  for (i = 0; i < links.length; i++) {
    m = FBX_USER_RE.exec(String(links[i].href || ''));
    if (!m || m[1] !== gid || !FBX_ID_RE.test(m[2])) continue;
    words = fbxClean(links[i].innerText);
    if (!aid) aid = m[2];
    if (m[2] === aid && words) { aname = words; break; }
  }

  var url = '';
  for (i = 0; i < links.length; i++) {
    m = FBX_POST_RE.exec(String(links[i].href || ''));
    if (m && m[1] === gid) { url = 'https://www.facebook.com/groups/' + gid + '/' + m[2] + '/' + m[3] + '/'; break; }
  }

  var body = fbxBody(raw, gname, aname).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, FBX_MAX_TEXT);
  if (body.length < 20) return null;              /* a picture, a poll, a share with no words: nothing to judge */
  return {
    group_id: gid, group_name: gname.slice(0, 200),
    author_id: aid, author_name: aname.slice(0, 200),
    text: body,
    post_url: url
  };
}

/* The same post is met at several scroll steps (Facebook recycles cards):
   this is what makes two readings "the same". Pure. */
function fbxBagKey(post){
  return post.group_id + '|' + post.author_id + '|' + fbxClean(post.text).slice(0, 120);
}

/* Read every card now in the feed into the bag (a Map). Keeps the longest
   reading of each post. Returns how many are in the bag. */
function fbxCollect(feed, page, bag){
  var kids = feed && feed.children ? Array.prototype.slice.call(feed.children) : [];
  for (var i = 0; i < kids.length; i++) {
    var post = fbxParseCard(kids[i], page);
    if (!post) continue;
    var key = fbxBagKey(post);
    var had = bag.get(key);
    if (!had) { if (bag.size < FBX_MAX_POSTS) bag.set(key, post); }
    else {
      if (post.text.length > had.text.length) had.text = post.text;
      if (!had.post_url && post.post_url) had.post_url = post.post_url;
      if (!had.author_name && post.author_name) had.author_name = post.author_name;
      if (!had.group_name && post.group_name) had.group_name = post.group_name;
    }
  }
  return bag.size;
}

/* THE ONLY CLICK IN THIS FILE.
   Allowed target: a button-role element inside the feed whose whole
   visible text is exactly "See more", that is not a link and not in a
   form. Anything else is left alone. Returns how many were pressed. */
function fbxSeeMore(feed){
  var pressed = 0;
  if (!feed) return pressed;
  var buttons = feed.querySelectorAll('[role="button"]');
  for (var i = 0; i < buttons.length && pressed < 15; i++) {
    var el = buttons[i];
    if (String(el.innerText == null ? '' : el.innerText).trim() !== FBX_SEE_MORE) continue;
    if (!feed.contains(el)) continue;
    if (el.closest('a[href], form, [contenteditable="true"]')) continue;
    el.click();
    pressed++;
  }
  return pressed;
}

/* Is this Facebook's sign-in page? Looks only; never touches the form. */
function fbxSignedOut(doc, href){
  var path = '';
  try { path = new URL(String(href || '')).pathname; } catch (e) { path = String(href || ''); }
  if (/\/login|\/checkpoint/.test(path)) return true;
  return !doc.querySelector(FBX_FEED) && !!doc.querySelector('input[type="password"]');
}

/* The groups the owner is in, read off /groups/joins/. The feed only shows
   the groups that posted lately, so without this list a quiet group is never
   known about and never gets a direct look. Pure. */
function fbxGroupList(doc){
  var out = {}, links = [], i, m, id, words;
  try { links = Array.prototype.slice.call(doc.querySelectorAll('a[href*="/groups/"]') || []); } catch (e) { links = []; }
  for (i = 0; i < links.length; i++) {
    m = FBX_GROUP_RE.exec(String(links[i].href || ''));
    if (!m || FBX_NOT_GROUPS[m[1]] || !FBX_ID_RE.test(m[1])) continue;
    id = m[1];
    words = fbxClean(links[i].innerText)
      .replace(/^Unread/, '')
      .replace(/\s*Last active.*$/i, '')
      .replace(/\s*has a new post\..*$/i, '')
      .replace(/\s*\d+\+?\s*(new posts?|unread).*$/i, '')
      .trim();
    if (!out[id] || (!out[id].name && words)) out[id] = {id: id, name: words.slice(0, 120)};
  }
  return Object.keys(out).map(function(k){ return out[k]; });
}

/* One reading of the groups list: scroll to the end, then report the groups. */
async function fbxRunJoins(token){
  var bag = {}, i, list, k;
  await fbxSleep(4000);
  if (fbxSignedOut(document, location.href)) {
    try { await chrome.runtime.sendMessage({type: 'aviance-scan-report', token: token, mode: 'joins', url: String(location.href).slice(0, 500), signed_out: true, groups: [], posts: []}); } catch (e) {}
    return;
  }
  for (i = 0; i < 16; i++) {
    list = fbxGroupList(document);
    for (k = 0; k < list.length; k++) if (!bag[list[k].id] || (!bag[list[k].id].name && list[k].name)) bag[list[k].id] = list[k];
    window.scrollBy(0, 1800);
    await fbxSleep(1100);
  }
  list = fbxGroupList(document);
  for (k = 0; k < list.length; k++) if (!bag[list[k].id] || (!bag[list[k].id].name && list[k].name)) bag[list[k].id] = list[k];
  var groups = Object.keys(bag).map(function(x){ return bag[x]; }).slice(0, 300);
  try {
    await chrome.runtime.sendMessage({
      type: 'aviance-scan-report', token: token, mode: 'joins',
      url: String(location.href).slice(0, 500),
      visibility: String(document.visibilityState || 'visible'),
      signed_out: false, feed_found: groups.length > 0, groups: groups, posts: []
    });
  } catch (e) { /* the background went away; its timeout closes this page */ }
}

/* How far down a page is read. A group's own page: until 15 posts are in hand
   (the owner asked for at least 10 from every group). The combined feed: 30.
   Never fewer than 6 steps, never more than 20, and it stops early when the
   page has stopped growing (the end of the group, or nothing more will load). */
var FBX_WANT_GROUP = 15, FBX_WANT_FEED = 30;
var FBX_MIN_STEPS = 4, FBX_MAX_STEPS = 20, FBX_STUCK_STEPS = 3;

/* Has this reading gone far enough? Pure. */
function fbxEnough(step, have, want, stuck){
  if (stuck >= FBX_STUCK_STEPS) return true;
  return step >= FBX_MIN_STEPS && have >= want;
}

/* One reading of the page: wait, then expand / read / scroll until enough is read. */
async function fbxRun(token){
  var bag = new Map();
  var hidden = document.visibilityState === 'hidden';
  var feedFound = false, pressed = 0;
  var steps = 0, stuck = 0, lastHeight = -1;
  await fbxSleep(5000);
  var signedOut = fbxSignedOut(document, location.href);
  var want = fbxPageInfo(location.href, document.title).group_id ? FBX_WANT_GROUP : FBX_WANT_FEED;
  for (var i = 0; i < FBX_MAX_STEPS && !signedOut; i++) {
    var feed = document.querySelector(FBX_FEED);
    if (feed) { feedFound = true; pressed += fbxSeeMore(feed); }
    await fbxSleep(600);
    if (feed) fbxCollect(feed, fbxPageInfo(location.href, document.title), bag);
    steps = i + 1;
    var height = document.documentElement ? document.documentElement.scrollHeight : 0;
    stuck = height === lastHeight ? stuck + 1 : 0;
    lastHeight = height;
    if (document.visibilityState === 'hidden') hidden = true;
    if (fbxEnough(steps, bag.size, want, stuck)) break;
    window.scrollBy(0, 2400);
    await fbxSleep(1500);
  }
  if (!signedOut) {
    var last = document.querySelector(FBX_FEED);
    if (last) { feedFound = true; fbxCollect(last, fbxPageInfo(location.href, document.title), bag); }
    else if (!feedFound) signedOut = fbxSignedOut(document, location.href);
  }
  var report = {
    type: 'aviance-scan-report', token: token,
    url: String(location.href).slice(0, 500),
    visibility: hidden ? 'hidden' : String(document.visibilityState || 'visible'),
    signed_out: signedOut, feed_found: feedFound, steps: steps, pressed: pressed,
    posts: Array.from(bag.values())
  };
  try { await chrome.runtime.sendMessage(report); } catch (e) { /* the background went away; its timeout closes this page */ }
}

/* The start switch. Only the extension's own background can flip it, and
   only once per page. */
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(function(msg, sender, reply){
    if (!msg || msg.type !== 'aviance-scan-start') return;
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return;   /* background only, never another page */
    if (typeof msg.token !== 'string' || !msg.token) return;
    if (fbxStarted) { reply({ok: true, already: true}); return; }
    fbxStarted = true;
    reply({ok: true});
    if (msg.mode === 'joins') fbxRunJoins(msg.token);
    else if (msg.mode === 'replies') fbxRunReplies(msg.token, msg.leadNames || []);
    else fbxRun(msg.token);
  });
}

/* ---- reply checking: read the notifications page for lead replies ----- */

/* Read all notification texts from the notifications page. Each notification
   that mentions someone replying to a comment is a potential lead reply.
   leadNames = array of author names from fb_leads to match against. */
async function fbxRunReplies(token, leadNames){
  await fbxSleep(4000);
  if (fbxSignedOut(document, location.href)) {
    try { await chrome.runtime.sendMessage({type: 'aviance-scan-report', token: token, mode: 'replies', signed_out: true, replies: []}); } catch (e) {}
    return;
  }

  /* scroll down a few times to load more notifications */
  for (var i = 0; i < 5; i++) {
    window.scrollBy(0, 1200);
    await fbxSleep(800);
  }

  /* read all notification text from the page */
  var items = document.querySelectorAll('[role="listitem"], [data-visualcompletion="ignore-dynamic"]');
  var texts = [];
  for (var j = 0; j < items.length; j++) {
    var t = fbxClean(items[j].innerText || '');
    if (t.length > 10) texts.push(t);
  }

  /* also try aria-label on links which often has the full notification text */
  var links = document.querySelectorAll('a[href*="/groups/"]');
  for (var k = 0; k < links.length; k++) {
    var label = links[k].getAttribute('aria-label') || '';
    var linkText = fbxClean(links[k].innerText || '');
    if (label.length > 15) texts.push(label);
    if (linkText.length > 15) texts.push(linkText);
  }

  /* match notification texts against lead names */
  var nameSet = {};
  for (var n = 0; n < leadNames.length; n++) {
    var name = String(leadNames[n] || '').trim();
    if (name.length >= 2) nameSet[name.toLowerCase()] = name;
  }

  var replies = [];
  var seen = {};
  var allText = texts.join('\n').toLowerCase();
  for (var low in nameSet) {
    if (!Object.prototype.hasOwnProperty.call(nameSet, low)) continue;
    if (allText.indexOf(low) >= 0 && !seen[low]) {
      seen[low] = true;
      /* check if this is a reply-type notification (replied, commented, mentioned) */
      for (var ti = 0; ti < texts.length; ti++) {
        if (texts[ti].toLowerCase().indexOf(low) >= 0 &&
            /\b(replied|commented|responded|mentioned|reacted|tagged)\b/i.test(texts[ti])) {
          replies.push({name: nameSet[low], text: texts[ti].slice(0, 300)});
          break;
        }
      }
    }
  }

  try {
    await chrome.runtime.sendMessage({
      type: 'aviance-scan-report', token: token, mode: 'replies',
      signed_out: false, replies: replies, total_notifications: texts.length
    });
  } catch (e) { /* background went away */ }
}
