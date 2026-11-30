/* Round 10: the browser's Back button walks back through the hub's screens. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const from = html.indexOf('let hubFromPop=false;');
const to = html.indexOf("if(typeof window.addEventListener==='function')window.addEventListener('popstate',hubOnPop);");
const src = html.slice(from, to);

function make(){
  const stack = [{state:null}]; let at = 0; const drawn = []; const shut = [];
  const history = {
    get state(){ return stack[at].state },
    pushState(s){ stack.splice(at + 1); stack.push({state:s}); at++; },
    replaceState(s){ stack[at] = {state:s}; },
  };
  const ctx = { history, location:{pathname:'/', search:''}, authUser:{uid:'u1'},
    views:{home:{}, clients:{}, money:{}}, closeModal(){ shut.push('m') }, closeCmdk(){} };
  ctx.render = (v) => { drawn.push(v); ctx.hubRemember(v); };
  vm.createContext(ctx);
  vm.runInContext(src + ';this.hubRemember=hubRemember;this.hubOnPop=hubOnPop;', ctx);
  const back = () => { at--; ctx.hubOnPop({state: stack[at].state}); };
  return { ctx, stack, drawn, back, shut, at: () => at };
}

test('the first screen replaces, so Back from it still leaves the hub', () => {
  const h = make();
  h.ctx.render('home');
  assert.equal(h.stack.length, 1);
  assert.equal(JSON.stringify(h.stack[0].state), '{"hub":"home"}');
});

test('each new screen is a step, and Back returns to the one before', () => {
  const h = make();
  h.ctx.render('home'); h.ctx.render('clients'); h.ctx.render('money');
  assert.equal(h.stack.length, 3);
  h.back();
  assert.equal(h.drawn.at(-1), 'clients');
  assert.equal(h.stack.length, 3, 'going back adds nothing, so Forward still works');
  h.back();
  assert.equal(h.drawn.at(-1), 'home');
  assert.ok(h.shut.length >= 1, 'an open window is closed on the way back');
});

test('redrawing the same screen adds nothing', () => {
  const h = make();
  h.ctx.render('home'); h.ctx.render('clients'); h.ctx.render('clients');
  assert.equal(h.stack.length, 2);
});

test('signed out, or a screen that no longer exists, Back does nothing in the hub', () => {
  const h = make();
  h.ctx.render('home'); h.ctx.render('clients');
  h.ctx.authUser = null;
  const n = h.drawn.length;
  h.back();
  assert.equal(h.drawn.length, n);
  h.ctx.authUser = {uid:'u1'};
  h.ctx.hubOnPop({state:{hub:'gone'}});
  assert.equal(h.drawn.length, n);
});

test('render calls it only when the screen changes', () => {
  assert.match(html, /currentView=v;\n  if\(!sameView\)hubRemember\(v\);/);
});
