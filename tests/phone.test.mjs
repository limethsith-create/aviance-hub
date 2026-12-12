/* Tests for phone.css — the hub on a phone. Text checks only: no browser.
   What they hold: the file parses, nothing in it can reach a computer (every rule
   sits inside a max-width media query), fields are 16px so iOS does not zoom, the
   tab bar clears the home indicator, nothing is given a fixed width wider than a
   phone unless it lives in its own scroll box, full-height sheets use dvh (never
   vh), and index.html loads phone.css after every other stylesheet.
   Run with:  node --test tests/phone.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = fs.readFileSync(path.join(root, 'phone.css'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
/* comments out of the way: they are prose and may hold braces, "vh" and pixel numbers */
const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');

/* The shell's own phone breakpoint, read from index.html so the two cannot drift apart. */
const SHELL_BP = Number((html.match(/@media\s*\(max-width:\s*(\d+)px\)\s*\{\s*\.app\{grid-template-columns:1fr\}/) || [])[1]);

/* Rules allowed OUTSIDE a max-width media query. Empty on purpose: add a selector
   here only when the rule is safe on a computer too, and say why beside it. */
const ALLOWED_OUTSIDE = [];

/* The only things allowed a fixed width wider than a phone: tables that sit in a
   box that scrolls sideways by itself. table selector -> the box that must scroll. */
const WIDE_IN_SCROLL_BOX = { '.sn-tab': '.sn-scroll', '.tm-table': '.tm-scroll', '.fu-table': '.fu-scroll' };

/* Split a stylesheet into its top-level blocks: [{head, body}], braces matched. */
function blocks(text) {
  const out = []; let depth = 0, start = 0, head = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') { if (depth === 0) { head = text.slice(start, i).trim(); start = i + 1; } depth++; }
    else if (c === '}') { depth--; assert.ok(depth >= 0, 'a } with no { before it, near: ' + text.slice(Math.max(0, i - 60), i)); if (depth === 0) { out.push({ head, body: text.slice(start, i) }); start = i + 1; } }
  }
  assert.equal(depth, 0, 'phone.css ends with ' + depth + ' unclosed {');
  assert.equal(text.slice(start).trim(), '', 'text after the last } that belongs to no rule');
  return out;
}
/* Every plain rule {selector, decls} inside a block body, nested media queries included. */
function rules(body) { return blocks(body).flatMap(b => b.head.startsWith('@') ? rules(b.body) : [{ sel: b.head, decls: b.body }]); }

const top = blocks(css);
const media = top.filter(b => /^@media/.test(b.head));
const phoneRules = media.flatMap(b => rules(b.body));
const maxOf = head => Number((head.match(/max-width:\s*(\d+)px/) || [])[1]);

test('phone.css parses: braces balance and there is something in it', () => {
  assert.ok(top.length > 0, 'phone.css has no rules');
  assert.ok(phoneRules.length > 20, 'phone.css has almost no rules inside its media queries');
  for (const r of phoneRules) {
    assert.ok(r.sel && !/[{};]/.test(r.sel), 'a broken selector: ' + r.sel);
    assert.ok(!/[{}]/.test(r.decls), 'braces inside the declarations of ' + r.sel);
  }
});

test('nothing in phone.css can reach a computer: every rule is inside a max-width media query', () => {
  for (const b of top) {
    if (/^@media/.test(b.head)) {
      assert.match(b.head, /max-width:\s*\d+px/, 'a media query with no max-width: ' + b.head);
      assert.doesNotMatch(b.head, /min-width/, 'a media query that opens upwards: ' + b.head);
    } else {
      assert.ok(ALLOWED_OUTSIDE.includes(b.head), 'a rule outside every media query, and not on the allow-list: ' + b.head);
    }
  }
});

test('no media query in phone.css is wider than the shell\'s own phone breakpoint', () => {
  assert.ok(SHELL_BP > 0, 'could not read the shell\'s phone breakpoint from index.html');
  assert.ok(media.some(b => maxOf(b.head) === SHELL_BP), 'no block matches the shell\'s breakpoint of ' + SHELL_BP + 'px exactly');
  for (const b of media) assert.ok(maxOf(b.head) <= SHELL_BP, b.head + ' reaches past the shell\'s ' + SHELL_BP + 'px');
});

test('fields are at least 16px on a phone, so iOS does not zoom the page on focus', () => {
  const field = phoneRules.filter(r => r.sel.split(',').some(s => /^(input|select|textarea)$/.test(s.trim())) && /font-size/.test(r.decls));
  assert.ok(field.length > 0, 'no rule sets a font-size on input, select and textarea');
  const covered = new Set(field.flatMap(r => r.sel.split(',').map(s => s.trim())));
  for (const tag of ['input', 'select', 'textarea']) assert.ok(covered.has(tag), tag + ' gets no font-size');
  for (const r of phoneRules) {
    if (!/(^|[\s,>.])(input|select|textarea)\b|\.cb-in\b/.test(r.sel)) continue;
    for (const m of r.decls.matchAll(/font-size:\s*([\d.]+)px/g)) assert.ok(Number(m[1]) >= 16, r.sel + ' sets a field to ' + m[1] + 'px');
  }
});

test('the tab bar clears the home indicator', () => {
  const bar = phoneRules.filter(r => /(^|,)\s*\.tabbar\s*(,|$)/.test(r.sel)).map(r => r.decls).join(';');
  assert.match(bar, /padding-bottom:\s*env\(safe-area-inset-bottom\)|padding:[^;]*env\(safe-area-inset-bottom\)/, '.tabbar has no safe-area padding at the bottom');
  assert.match(css, /env\(safe-area-inset-top\)/, 'nothing respects the notch');
});

test('nothing is given a fixed width wider than a 390px phone, except a table inside its own scroll box', () => {
  for (const r of phoneRules) {
    for (const m of r.decls.matchAll(/(?:^|;|\s)(min-width|width|flex-basis|flex):\s*([^;]*)/g)) {
      const px = [...m[2].matchAll(/([\d.]+)px/g)].map(x => Number(x[1])).filter(n => n > 390);
      if (!px.length) continue;
      const sels = r.sel.split(',').map(s => s.trim());
      for (const s of sels) assert.ok(s in WIDE_IN_SCROLL_BOX, s + ' is ' + px[0] + 'px wide: wider than the phone, and not a table in a scroll box');
    }
  }
  for (const [table, box] of Object.entries(WIDE_IN_SCROLL_BOX)) {
    const scrolls = phoneRules.some(r => r.sel.split(',').some(s => s.trim().startsWith(box)) && /overflow-x:\s*auto/.test(r.decls));
    assert.ok(scrolls, table + ' is wider than the phone but its box ' + box + ' is not told to scroll sideways');
  }
});

test('full-height sheets use dvh, never vh', () => {
  const bad = css.match(/[\d.]+(?<![dsl])vh\b/g);
  assert.equal(bad, null, 'vh in phone.css (use dvh, the part of the screen that is visible): ' + bad);
  const modal = phoneRules.filter(r => /(^|,)\s*\.modal\s*(,|$)/.test(r.sel)).map(r => r.decls).join(';');
  assert.match(modal, /max-height:[^;]*100dvh/, 'the sheet (.modal) is not capped to the visible screen');
});

test('every !important says why', () => {
  /* Each rule that uses it must have a comment that mentions it within the three lines above. */
  const lines = raw.split('\n');
  /* the same lines with every comment blanked out, line breaks kept, so line numbers still match */
  const codeLines = raw.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' ')).split('\n');
  let used = 0;
  codeLines.forEach((code, i) => {
    if (!/!important/.test(code)) return;
    used++;
    const near = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
    assert.match(near, /\/\*[\s\S]*!important[\s\S]*\*\//, 'line ' + (i + 1) + ' uses !important with no comment saying why');
  });
  assert.ok(used <= 8, 'phone.css uses !important on ' + used + ' lines: it is meant to be rare');
});

test('index.html loads phone.css after every other stylesheet', () => {
  const links = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].map(m => ({ at: m.index, href: (m[0].match(/href="([^"]+)"/) || [])[1] }));
  const mine = links.filter(l => l.href === 'phone.css');
  assert.equal(mine.length, 1, 'phone.css should be linked exactly once');
  assert.equal(links[links.length - 1].href, 'phone.css', 'the last stylesheet is ' + links[links.length - 1].href + ', not phone.css');
  const lastStyle = html.lastIndexOf('</style>');
  assert.ok(mine[0].at > lastStyle, 'phone.css is linked before the shell\'s own <style> block, which would then win');
});

test('the viewport lets the page reach the edges, so the safe-area insets mean something', () => {
  const vp = (html.match(/<meta name="viewport" content="([^"]+)"/) || [])[1] || '';
  assert.match(vp, /width=device-width/);
  assert.match(vp, /viewport-fit=cover/, 'without viewport-fit=cover every env(safe-area-inset-*) is 0');
  assert.doesNotMatch(vp, /user-scalable=no|maximum-scale=1(\.0)?\b/, 'the page must stay zoomable');
});
