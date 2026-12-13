/* =====================================================================
   ig-google.js — Aviance Spotter's Google-to-Instagram reader.

   WHAT THIS FILE DOES, IN FULL:
     1. reads the Google search results on the current page,
     2. extracts Instagram usernames from the results,
     3. scrolls down once to load more results,
     4. reads again,
     5. hands the usernames to the extension's background and stops.

   WHAT IT NEVER DOES: click any result, follow any link, or interact
   with Google in any way other than scrolling. It is inert until the
   extension's own background sends it a start message.
   ===================================================================== */
'use strict';

var IGGX_STARTED = false;
var IGGX_SKIP = /^(explore|about|p|reel|reels|stories|accounts|direct|tags|locations|developer|legal|static|ar|de|es|fr|it|ja|ko|pt|ru|zh|en|help)$/;

function iggxSleep(ms){ return new Promise(function(done){ setTimeout(done, ms); }); }

/* Extract Instagram usernames from the page text and links. */
function iggxReadPage(){
  var seen = {};
  var usernames = [];

  /* Method 1: "Instagram · username" pattern in visible text */
  var text = document.body.innerText || '';
  var pattern = /Instagram\s*[·•:]\s*([a-zA-Z0-9._]{2,30})/g;
  var match;
  while ((match = pattern.exec(text)) !== null) {
    var u = match[1].toLowerCase();
    /* strip trailing digits that are follower counts glued on */
    var stripped = u.replace(/\d+$/, '');
    if (stripped.length >= 2 && /[a-z._]$/.test(stripped)) u = stripped;
    if (!seen[u] && !IGGX_SKIP.test(u)) { seen[u] = true; usernames.push(u); }
  }

  /* Method 2: direct profile links in href attributes */
  var links = document.querySelectorAll('a[href*="instagram.com"]');
  for (var i = 0; i < links.length; i++) {
    var href = links[i].href || '';
    var m = href.match(/instagram\.com\/([a-zA-Z0-9._]{2,30})\/?(?:[?#]|$)/);
    if (!m) continue;
    var username = m[1].toLowerCase();
    if (IGGX_SKIP.test(username)) continue;
    if (!seen[username]) { seen[username] = true; usernames.push(username); }
  }

  return usernames;
}

/* Handle messages from background.js */
chrome.runtime.onMessage.addListener(function(msg, sender, sendResponse){
  if (!msg || msg.type !== 'ig-google-read' || IGGX_STARTED) return;
  IGGX_STARTED = true;

  (async function(){
    /* read the first page of results */
    var usernames = iggxReadPage();

    /* scroll down to load any lazy-loaded results */
    window.scrollTo(0, document.body.scrollHeight);
    await iggxSleep(2000);

    /* read again after scrolling */
    var more = iggxReadPage();
    var seen = {};
    for (var i = 0; i < usernames.length; i++) seen[usernames[i]] = true;
    for (var j = 0; j < more.length; j++) {
      if (!seen[more[j]]) { seen[more[j]] = true; usernames.push(more[j]); }
    }

    sendResponse({ok: true, usernames: usernames});
  })();
  return true;
});
