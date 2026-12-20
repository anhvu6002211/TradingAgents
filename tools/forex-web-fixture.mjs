// Exercise the actual inline script without starting the server, MT5 or a model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/forex/web.ts', import.meta.url), 'utf8');
// Cook the template's escaped characters just as the compiled server does.
const literal = source.match(/const PAGE = (`[^`]*`);/)[1];
assert.ok(!literal.includes('${'));
const html = vm.runInNewContext(literal);
const script = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
export const flush = () => new Promise(resolve => setImmediate(resolve));

class Element {
  children = [];
  style = {};
  classList = { toggle() {} };
  disabled = false;
  text = '';
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text; }
  set innerHTML(html) {
    this.textContent = html;
    if (this.className === 'market') this.children = Array.from({length: 4}, () => new Element());
  }
  replaceChildren(...children) { this.children = children; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); return child; }
  closest() { return this; }
  querySelector(name) { return this[name] ??= new Element(); }
  setAttribute() {}
}

export function dashboard(onPost) {
  const nodes = {}, requests = [], posts = [], timers = new Map(), calls = [];
  const el = id => nodes[id] ??= new Element();
  let tick;
  script.runInNewContext({
    document: {getElementById: el, createElement: () => new Element(), createTextNode: String},
    confirm: () => true, AbortController,
    setInterval(fn) { tick = fn; },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch(path, options = {}) {
      calls.push(path);
      if (options.method === 'POST') {
        posts.push([path, JSON.parse(options.body)]);
        if (onPost) return onPost(path, options);
      }
      if (path !== '/api/state') return {ok: true, json: () => ({})};
      return new Promise((resolve, reject) => {
        const signal = options.signal;
        requests.push({signal, reject, send: data => resolve({ok: true, json: () => data})});
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
  });
  return {el, calls, requests, posts, timers, tick, async send(data) { requests.at(-1).send(data); await flush(); }};
}
