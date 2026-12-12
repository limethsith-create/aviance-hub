/* awake.js — keeps ONE page, the one the add-on opened to read, believing it
   is on screen.

   Why this exists. Chrome tells a page when its window is buried or its tab is
   in the background, and Facebook then stops loading the feed to save work.
   Measured on the live site: six scrolls while the page believed it was hidden
   added nothing at all; the same six scrolls a moment later, believing it was
   visible, took the feed from 6 posts to 20. So a background read of the feed
   reads an empty page unless the page is told otherwise.

   What it does. It makes document.visibilityState say "visible", document.hidden
   say false, and document.hasFocus() say true, and it swallows the events that
   announce the opposite. It also keeps requestAnimationFrame running, because
   Chrome stops that in a hidden tab and some of the loading waits on it.

   What it does NOT do. It touches no page the owner opened himself: the add-on
   puts a marker in the address of the page it opens, and without that marker
   this file does nothing at all. It reads nothing, sends nothing and changes
   nothing else on the page.

   This runs in the page's own world (manifest: "world": "MAIN"), because that is
   the only place Facebook's own code can see it. scan.js runs in the add-on's
   separate world and so still sees the REAL visibility, which is what gets
   reported to the hub. */
(function () {
  'use strict';
  /* only the page the add-on opened */
  try { if (String(location.hash || '').indexOf('avsawake') < 0) return; } catch (e) { return; }

  var tell = function (name, value) {
    try { Object.defineProperty(document, name, {configurable: true, get: function () { return value; }}); } catch (e) {}
  };
  tell('visibilityState', 'visible');
  tell('hidden', false);
  tell('webkitVisibilityState', 'visible');
  tell('webkitHidden', false);

  try {
    var had = document.hasFocus;
    document.hasFocus = function () { try { return true; } catch (e) { return had.call(document); } };
  } catch (e) {}

  /* swallow "you are hidden" news before the page's own listeners hear it */
  ['visibilitychange', 'webkitvisibilitychange'].forEach(function (name) {
    try {
      document.addEventListener(name, function (ev) {
        ev.stopImmediatePropagation();
      }, true);
    } catch (e) {}
  });
  ['blur', 'pagehide'].forEach(function (name) {
    try {
      window.addEventListener(name, function (ev) {
        if (ev && ev.target === window) ev.stopImmediatePropagation();
      }, true);
    } catch (e) {}
  });

  /* Chrome stops requestAnimationFrame in a hidden tab. Anything waiting on a
     frame would wait for ever, so fall back to a timer when no frame arrives. */
  try {
    var raf = window.requestAnimationFrame;
    if (typeof raf === 'function') {
      window.requestAnimationFrame = function (fn) {
        var ran = false;
        var done = function (t) { if (ran) return; ran = true; try { fn(t === undefined ? Date.now() : t); } catch (e) {} };
        var id = raf.call(window, done);
        setTimeout(function () { done(Date.now()); }, 40);
        return id;
      };
    }
  } catch (e) {}
})();
