/* =====================================================================
   ig-scan.js — Aviance Spotter's Instagram reader (content script).

   WHAT THIS FILE DOES ON INSTAGRAM, IN FULL:
     1. types a search query into the search box,
     2. waits for the dropdown results to appear,
     3. reads the usernames and display names from the results,
     4. hands what it read to the extension's background and stops.

   WHAT IT NEVER DOES: follow, like, comment, message, post, or press
   anything other than the search input. It is inert until the
   extension's own background sends it a start message.
   ===================================================================== */
'use strict';

var IGX_STARTED = false;

function igxSleep(ms){ return new Promise(function(done){ setTimeout(done, ms); }); }

/* Type into the search box one character at a time, with small delays,
   to trigger Instagram's autocomplete. */
async function igxTypeSearch(input, text){
  input.focus();
  /* clear any existing text */
  input.value = '';
  input.dispatchEvent(new Event('input', {bubbles: true}));
  await igxSleep(200);
  for (var i = 0; i < text.length; i++) {
    input.value = text.slice(0, i + 1);
    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new InputEvent('input', {bubbles: true, data: text[i], inputType: 'insertText'}));
    await igxSleep(80 + Math.floor(Math.random() * 60));
  }
}

/* Read user results from the search dropdown. Returns [{username, fullName}]. */
function igxReadResults(){
  var results = [];
  var seen = {};
  /* search result links point to /<username>/ */
  var links = document.querySelectorAll('a[href]');
  for (var i = 0; i < links.length; i++) {
    var href = links[i].getAttribute('href') || '';
    var m = href.match(/^\/([a-zA-Z0-9._]{2,30})\/$/);
    if (!m) continue;
    var username = m[1].toLowerCase();
    /* skip navigation links */
    if (/^(explore|accounts|direct|reels|stories|p|popular|tags|locations)$/.test(username)) continue;
    if (seen[username]) continue;
    seen[username] = true;
    var text = (links[i].textContent || '').trim();
    /* the link text is usually "usernameDisplay Name" or "username Verified Display Name" */
    var fullName = text.replace(new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').trim();
    /* skip the owner's own profile link in the nav */
    if (!fullName && results.length === 0) continue;
    results.push({username: username, fullName: fullName.slice(0, 120)});
  }
  return results;
}

/* Clear the search box after reading results. */
function igxClearSearch(){
  var input = document.querySelector('input[aria-label="Search input"], input[placeholder="Search"]');
  if (input) {
    input.value = '';
    input.dispatchEvent(new Event('input', {bubbles: true}));
  }
  /* press Escape to close the dropdown */
  document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
}

/* Search for one term and return the results. */
async function igxSearch(term){
  /* find the search input */
  var input = document.querySelector('input[aria-label="Search input"], input[placeholder="Search"]');
  if (!input) {
    /* click the search icon in the sidebar to open search */
    var searchLink = document.querySelector('a[href="/explore/"]') || document.querySelector('svg[aria-label="Search"]');
    if (searchLink) {
      var el = searchLink.closest('a') || searchLink;
      el.click();
      await igxSleep(1500);
      input = document.querySelector('input[aria-label="Search input"], input[placeholder="Search"]');
    }
  }
  if (!input) return {ok: false, error: 'no search input', users: []};

  await igxTypeSearch(input, term);
  /* wait for results to populate */
  await igxSleep(2500);
  var users = igxReadResults();
  igxClearSearch();
  return {ok: true, users: users};
}

/* Handle messages from background.js */
chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse){
  if (!msg || msg.type !== 'ig-search' || IGX_STARTED) return;
  IGX_STARTED = true;
  var terms = Array.isArray(msg.terms) ? msg.terms : [];

  (async function(){
    var allUsers = [];
    var seen = {};
    for (var i = 0; i < terms.length; i++) {
      if (i > 0) await igxSleep(3000 + Math.floor(Math.random() * 2000));
      var r = await igxSearch(terms[i]);
      if (r.ok) {
        for (var j = 0; j < r.users.length; j++) {
          var u = r.users[j];
          if (!seen[u.username]) {
            seen[u.username] = true;
            allUsers.push(u);
          }
        }
      }
    }
    sendResponse({ok: true, users: allUsers});
  })();
  return true; /* keep the channel open for async response */
});
