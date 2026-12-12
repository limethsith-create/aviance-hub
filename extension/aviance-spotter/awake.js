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
   announce the opposite. It keeps requestAnimationFrame running, because
   Chrome stops that in a hidden tab and some of the loading waits on it. And
   it stands in for IntersectionObserver, which Chrome also stops out of
   sight and which is what tells the feed to load its next batch.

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

  /* The feed loads its next batch when a marker at the bottom scrolls into
     view, and it learns that from an IntersectionObserver. Chrome delivers
     those only when it draws a frame, and it draws none for a tab out of
     sight. Measured on the live site in a tab that really was hidden: the feed
     stopped at 8 posts and stayed there for 20 seconds of scrolling; with the
     stand-in below it went on loading (98 cards to 143 in the same 20 seconds).

     The stand-in answers the same question the slow way: every 300 ms it
     measures each watched element against the window (measuring still works
     out of sight) and reports what changed. Same interface, so Facebook's own
     code uses it without knowing. */
  try {
    var watchers = [];
    var sides = function (str) {
      var p = String(str || '0px').trim().split(/\s+/);
      if (p.length === 1) p = [p[0], p[0], p[0], p[0]];
      else if (p.length === 2) p = [p[0], p[1], p[0], p[1]];
      else if (p.length === 3) p = [p[0], p[1], p[2], p[1]];
      return p.slice(0, 4);
    };
    var len = function (v, size) { var n = parseFloat(v) || 0; return /%$/.test(v) ? size * n / 100 : n; };
    var box = function (l, t, w, h) {
      try { return new DOMRect(l, t, w, h); } catch (e) { return {left: l, top: t, width: w, height: h, right: l + w, bottom: t + h, x: l, y: t}; }
    };
    var Watcher = function (cb, opts) {
      opts = opts || {};
      this._cb = cb;
      this._root = opts.root && opts.root.nodeType === 1 ? opts.root : null;
      this._m = sides(opts.rootMargin);
      var t = opts.threshold == null ? [0] : [].concat(opts.threshold);
      this._t = t.map(Number).filter(function (x) { return x >= 0 && x <= 1; }).sort(function (a, b) { return a - b; });
      if (!this._t.length) this._t = [0];
      this._els = []; this._was = [];
      this.root = opts.root || null; this.rootMargin = this._m.join(' '); this.thresholds = this._t.slice();
      watchers.push(this);
    };
    Watcher.prototype.observe = function (el) {
      if (!el || el.nodeType !== 1 || this._els.indexOf(el) >= 0) return;
      this._els.push(el); this._was.push(null);
      if (watchers.indexOf(this) < 0) watchers.push(this);
    };
    Watcher.prototype.unobserve = function (el) {
      var i = this._els.indexOf(el);
      if (i >= 0) { this._els.splice(i, 1); this._was.splice(i, 1); }
    };
    Watcher.prototype.disconnect = function () {
      this._els = []; this._was = [];
      var i = watchers.indexOf(this);
      if (i >= 0) watchers.splice(i, 1);
    };
    Watcher.prototype.takeRecords = function () { return []; };
    Watcher.prototype._look = function () {
      var r = this._root ? this._root.getBoundingClientRect() : {top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight};
      var w = r.right - r.left, h = r.bottom - r.top;
      var rb = {top: r.top - len(this._m[0], h), right: r.right + len(this._m[1], w), bottom: r.bottom + len(this._m[2], h), left: r.left - len(this._m[3], w)};
      var news = [];
      for (var i = 0; i < this._els.length; i++) {
        var el = this._els[i];
        if (el.isConnected === false) continue;
        var b = el.getBoundingClientRect();
        var top = Math.max(b.top, rb.top), left = Math.max(b.left, rb.left), bottom = Math.min(b.bottom, rb.bottom), right = Math.min(b.right, rb.right);
        var gone = b.width === 0 && b.height === 0 && b.top === 0 && b.left === 0;      /* display:none measures as all zeroes */
        var hit = bottom >= top && right >= left && !gone;
        var area = b.width * b.height;
        var ratio = hit ? (area > 0 ? Math.min(1, Math.max(0, right - left) * Math.max(0, bottom - top) / area) : 1) : 0;
        var step = -1;
        if (hit) for (var k = 0; k < this._t.length; k++) if (ratio >= this._t[k]) step = k;
        if (step < 0) hit = false;
        var now = (hit ? 1 : 0) + ':' + step;
        if (this._was[i] === now) continue;
        this._was[i] = now;
        news.push({
          target: el, isIntersecting: hit, isVisible: hit, intersectionRatio: ratio,
          time: (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(),
          boundingClientRect: b,
          intersectionRect: hit ? box(left, top, Math.max(0, right - left), Math.max(0, bottom - top)) : box(0, 0, 0, 0),
          rootBounds: box(rb.left, rb.top, rb.right - rb.left, rb.bottom - rb.top)
        });
      }
      if (news.length) { try { this._cb(news, this); } catch (e) {} }
    };
    setInterval(function () {
      var list = watchers.slice();
      for (var i = 0; i < list.length; i++) { try { list[i]._look(); } catch (e) {} }
    }, 300);
    window.IntersectionObserver = Watcher;
  } catch (e) {}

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
