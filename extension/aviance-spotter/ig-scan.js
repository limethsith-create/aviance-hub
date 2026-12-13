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
var IGX_NAV_LINKS = /^(explore|accounts|direct|reels|stories|p|popular|tags|locations|about|blog|jobs|help|api|privacy|terms|meta|muse|threads)$/;

function igxSleep(ms){ return new Promise(function(done){ setTimeout(done, ms); }); }

/* Set a React-controlled input's value properly. React overrides the
   native setter, so setting .value alone does not trigger state updates. */
function igxSetInput(input, value){
  var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  input.dispatchEvent(new Event('change', {bubbles: true}));
}

/* Type into the search box, triggering Instagram's autocomplete.
   Types in chunks (not char-by-char) to be faster while still triggering. */
async function igxTypeSearch(input, text){
  input.focus();
  /* clear any existing text */
  igxSetInput(input, '');
  await igxSleep(300);
  /* type in 3-char chunks for speed */
  for (var i = 0; i < text.length; i += 3) {
    var chunk = text.slice(0, Math.min(i + 3, text.length));
    igxSetInput(input, chunk);
    await igxSleep(120 + Math.floor(Math.random() * 80));
  }
  /* final value */
  igxSetInput(input, text);
  await igxSleep(200);
}

/* Find the search input, clicking the search icon if needed. */
async function igxFindInput(){
  var input = document.querySelector('input[aria-label="Search input"], input[placeholder="Search"]');
  if (input) return input;
  /* try clicking the search nav link or icon */
  var searchNav = document.querySelector('a[href="/explore/"]');
  if (!searchNav) {
    var svgs = document.querySelectorAll('svg[aria-label="Search"]');
    for (var i = 0; i < svgs.length; i++) {
      var parent = svgs[i].closest('a, div[role="button"], span[role="link"]');
      if (parent) { searchNav = parent; break; }
    }
  }
  if (searchNav) {
    searchNav.click();
    await igxSleep(2000);
    input = document.querySelector('input[aria-label="Search input"], input[placeholder="Search"]');
  }
  return input || null;
}

/* Read user results from the search dropdown. Returns [{username, fullName}]. */
function igxReadResults(ownUsername){
  var results = [];
  var seen = {};
  if (ownUsername) seen[ownUsername.toLowerCase()] = true;
  /* search result links point to /<username>/ */
  var links = document.querySelectorAll('a[href]');
  for (var i = 0; i < links.length; i++) {
    var href = links[i].getAttribute('href') || '';
    var m = href.match(/^\/([a-zA-Z0-9._]{2,30})\/$/);
    if (!m) continue;
    var username = m[1].toLowerCase();
    /* skip navigation and known non-user links */
    if (IGX_NAV_LINKS.test(username)) continue;
    if (seen[username]) continue;
    seen[username] = true;
    /* read the visible text: "usernameDisplay Name · 7,078 followers" or similar */
    var text = (links[i].textContent || '').replace(/\s+/g, ' ').trim();
    /* strip the username from the start to get the display name / description */
    var fullName = text.replace(new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').trim();
    /* strip trailing follower counts and verification marks */
    fullName = fullName.replace(/\s*[•·]\s*[\d,.]+ followers?\s*$/i, '').trim();
    fullName = fullName.replace(/^✓\s*/, '').trim(); /* checkmark */
    /* only include if it looks like a user result (has some text beyond just the username) */
    if (fullName || links[i].querySelector('img')) {
      results.push({username: username, fullName: fullName.slice(0, 120)});
    }
  }
  return results;
}

/* Try to find the logged-in user's username from the page. */
function igxOwnUsername(){
  /* the profile link in the nav usually has the user's handle */
  var profileLink = document.querySelector('a[href*="/"][role="link"] span') ;
  var links = document.querySelectorAll('a[href]');
  for (var i = 0; i < links.length; i++) {
    var href = links[i].getAttribute('href') || '';
    var text = (links[i].textContent || '').trim().toLowerCase();
    if (text === 'profile' && href.match(/^\/[a-zA-Z0-9._]+\/$/)) {
      return href.replace(/\//g, '').toLowerCase();
    }
  }
  return '';
}

/* Clear the search box after reading results. */
function igxClearSearch(input){
  if (input) igxSetInput(input, '');
  document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true}));
}

/* Search for one term and return the results. */
async function igxSearch(input, term, ownUser){
  await igxTypeSearch(input, term);
  /* wait for Instagram to populate the dropdown */
  await igxSleep(3000);
  /* sometimes results take a moment longer — check and wait if empty */
  var users = igxReadResults(ownUser);
  if (users.length === 0) {
    await igxSleep(2000);
    users = igxReadResults(ownUser);
  }
  igxClearSearch(input);
  await igxSleep(800);
  return {ok: true, users: users, term: term};
}

/* Handle messages from background.js */
chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse){
  if (!msg || msg.type !== 'ig-search' || IGX_STARTED) return;
  IGX_STARTED = true;
  var terms = Array.isArray(msg.terms) ? msg.terms : [];

  (async function(){
    var input = await igxFindInput();
    if (!input) {
      sendResponse({ok: false, users: [], error: 'could not find the search input'});
      return;
    }
    var ownUser = igxOwnUsername();
    var allUsers = [];
    var seen = {};
    for (var i = 0; i < terms.length; i++) {
      if (i > 0) await igxSleep(2000 + Math.floor(Math.random() * 1500));
      var r = await igxSearch(input, terms[i], ownUser);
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
    sendResponse({ok: true, users: allUsers, searched: terms.length});
  })();
  return true; /* keep the channel open for async response */
});
