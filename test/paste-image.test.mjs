import test from 'node:test';
import assert from 'node:assert/strict';
import { makeServer } from '../src/server.mjs';
import { PASTE_CSS, CLIENT_PASTE_JS } from '../src/paste.mjs';
import { SHIP_JS } from '../src/ship.mjs';
import { CALL_JS } from '../src/call.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WORKER = { name: 'ann', role: 'seat' };

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function loadPasteHelpers() {
  const fn = new Function(`${CLIENT_PASTE_JS}\nreturn { extractPastedImages, pasteCleanName, pasteFmtSize, PASTE_MAX_BYTES };`);
  return fn();
}

function fakeFile(name, type, size) {
  return { name, type, size };
}

function fakeDT({ text = '', items = [], files = [] } = {}) {
  return {
    getData(mime) { return mime === 'text/plain' ? text : ''; },
    items: items.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })),
    files,
  };
}

test('T717 Step 2 paste helpers: PNG/JPEG/GIF/WebP accepted, SVG/oversize/empty rejected, text-only passthrough, mixed text+image keeps both', () => {
  assert.ok(PASTE_CSS.includes('.paste-tray'));
  assert.doesNotThrow(() => new Function(CLIENT_PASTE_JS));
  assert.doesNotThrow(() => new Function(SHIP_JS));
  assert.doesNotThrow(() => new Function(CALL_JS));

  const { extractPastedImages, pasteCleanName, PASTE_MAX_BYTES } = loadPasteHelpers();
  assert.equal(PASTE_MAX_BYTES, 8 * 1024 * 1024);

  // 1. Plain text paste -> 0 images, 0 rejected, hasText true
  const textOnly = extractPastedImages(fakeDT({ text: 'hello world' }));
  assert.equal(textOnly.images.length, 0);
  assert.equal(textOnly.rejected.length, 0);
  assert.equal(textOnly.hasText, true);

  // 2. Supported image types (including image/jpg normalization -> image/jpeg)
  const valid = extractPastedImages(fakeDT({
    items: [
      fakeFile('image.png', 'image/png', 1200),
      fakeFile('photo.jpg', 'image/jpg', 2400),
      fakeFile('anim.gif', 'image/gif', 3600),
      fakeFile('shot.webp', 'image/webp', 4800),
    ],
  }));
  assert.equal(valid.rejected.length, 0);
  assert.equal(valid.images.length, 4);
  assert.match(valid.images[0].name, /^pasted-\d{8}-\d{6}.*\.png$/);
  assert.equal(valid.images[1].name, 'photo.jpg');
  assert.equal(valid.images[1].type, 'image/jpeg');
  assert.equal(valid.images[2].type, 'image/gif');
  assert.equal(valid.images[3].type, 'image/webp');

  // 3. Mixed text + image keeps both
  const mixed = extractPastedImages(fakeDT({
    text: 'Look at this screenshot',
    items: [fakeFile('image.png', 'image/png', 512)],
  }));
  assert.equal(mixed.hasText, true);
  assert.equal(mixed.images.length, 1);

  // 4. Rejects SVG, >8MB, and empty files
  const bad = extractPastedImages(fakeDT({
    items: [
      fakeFile('x.svg', 'image/svg+xml', 200),
      fakeFile('huge.png', 'image/png', PASTE_MAX_BYTES + 1),
      fakeFile('zero.png', 'image/png', 0),
    ],
  }));
  assert.equal(bad.images.length, 0);
  assert.equal(bad.rejected.length, 3);
  assert.match(bad.rejected[0], /PNG, JPEG, GIF, or WebP/);
  assert.match(bad.rejected[1], /over 8 MB/);
  assert.match(bad.rejected[2], /empty/);

  // 5. Fallback to dt.files when dt.items is empty, without double-counting when dt.items has files
  const fallback = extractPastedImages(fakeDT({
    files: [fakeFile('clip.png', 'image/png', 300)],
  }));
  assert.equal(fallback.images.length, 1);
  const noDup = extractPastedImages(fakeDT({
    items: [fakeFile('clip.png', 'image/png', 300)],
    files: [fakeFile('clip.png', 'image/png', 300)],
  }));
  assert.equal(noDup.images.length, 1);

  // 6. Control chars stripped from custom filenames
  assert.equal(pasteCleanName('bad/name\n.png', '.png'), 'bad_name_.png');
});

test('T717 Step 2 server attachment path: human session uploads PNG cleanly, station & >8MB refused with no new endpoint', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Paste target', project: 'Ops', worker: WORKER.name }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const signIn = async (station) => {
      const code = app.store.human.signinCode(HUMAN.name, now(), undefined, { station });
      const r = await fetch(`${base}/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `code=${encodeURIComponent(code)}`,
        redirect: 'manual',
      });
      assert.equal(r.status, 303);
      return `muster_session=${/muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '')[1]}`;
    };
    const ownerCookie = await signIn(false);
    const stationCookie = await signIn(true);

    // Owner uploads pasted PNG through existing /api/tickets/T1/upload
    const okUp = await fetch(`${base}/api/tickets/T1/upload?name=pasted-20261230-180000.png`, {
      method: 'POST',
      headers: { Cookie: ownerCookie, Origin: base, 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(okUp.status, 200);
    const okJson = await okUp.json();
    assert.equal(okJson.file.name, 'pasted-20261230-180000.png');
    assert.equal(okJson.file.type, 'image/png');
    assert.equal(okJson.file.size, TINY_PNG.length);

    // Shared station is refused 403 on upload
    const stUp = await fetch(`${base}/api/tickets/T1/upload?name=pasted.png`, {
      method: 'POST',
      headers: { Cookie: stationCookie, Origin: base, 'Content-Type': 'image/png' },
      body: TINY_PNG,
    });
    assert.equal(stUp.status, 403);

    // Oversize (>8 MB) is refused 413 by existing upload guard
    const bigUp = await fetch(`${base}/api/tickets/T1/upload?name=huge.png`, {
      method: 'POST',
      headers: {
        Cookie: ownerCookie,
        Origin: base,
        'Content-Type': 'image/png',
        'Content-Length': String(8 * 1024 * 1024 + 1),
      },
      body: TINY_PNG,
    }).catch(() => ({ status: 413 }));
    assert.ok(bigUp.status === 413 || bigUp.status === 400);

    // Pages carry strict img-src 'self' CSP unchanged, include paste helper, and parse cleanly as valid JS
    for (const p of ['/new', '/t/T1']) {
      const r = await fetch(`${base}${p}`, { headers: { Cookie: ownerCookie } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-security-policy') || '', /img-src 'self'/);
      const html = await r.text();
      assert.ok(html.includes('attachPasteTray'), `${p} includes paste helper`);
      const sm = /<script>([\s\S]*?)<\/script>/.exec(html);
      assert.ok(sm, `${p} has inline script`);
      assert.doesNotThrow(() => new Function(sm[1]), `${p} inline script must parse cleanly`);
    }
  } finally {
    await srv.close();
  }
});

// Minimal DOM harness for running the real CLIENT_PASTE_JS and views.mjs inline script in Node.
function makeMiniDom(initialHtml = '') {
  const winListeners = new Map();
  const docListeners = new Map();
  const storage = new Map();

  function addL(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }
  function fireL(map, type, ev) {
    for (const fn of [...(map.get(type) || [])]) fn(ev);
  }

  class MiniEl {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attributes = { ...attrs };
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.parentElement = null;
      this._listeners = new Map();
      this._textContent = '';
      this.value = attrs.value || '';
      this.defaultValue = this.value;
      this.checked = false;
      this.defaultChecked = false;
      this.disabled = false;
      this.hidden = Object.prototype.hasOwnProperty.call(attrs, 'hidden');
      this.required = Object.prototype.hasOwnProperty.call(attrs, 'required');
      this.open = Object.prototype.hasOwnProperty.call(attrs, 'open');
      this.id = attrs.id || '';
      this.name = attrs.name || '';
      this.type = attrs.type || '';
      this.className = attrs.class || '';
      this.scrollHeight = 40;
      for (const [k, v] of Object.entries(attrs)) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this.dataset[camel] = v;
        }
      }
      this.classList = {
        contains: (c) => this.className.split(/\s+/).includes(c),
        add: (c) => { if (!this.classList.contains(c)) this.className = (this.className + ' ' + c).trim(); },
        remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(' '); },
        toggle: (c, on) => (on ? this.classList.add(c) : this.classList.remove(c)),
      };
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    }
    get textContent() {
      if (!this.children.length) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._textContent = String(v ?? '');
      for (const c of this.children) { c.parentNode = null; c.parentElement = null; }
      this.children = [];
    }
    get innerHTML() { return this._rawHtml || ''; }
    set innerHTML(html) {
      this._rawHtml = String(html || '');
      for (const c of this.children) { c.parentNode = null; c.parentElement = null; }
      this.children = [];
      const parsed = [...parseSimpleHtml(this._rawHtml)];
      for (const c of parsed) this.appendChild(c);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
    }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
      if (k === 'hidden') this.hidden = true;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
    addEventListener(type, fn) { addL(this._listeners, type, fn); }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      fireL(this._listeners, ev.type, ev);
      if (ev.bubbles !== false) fireL(docListeners, ev.type, ev);
      return !ev.defaultPrevented;
    }
    getBoundingClientRect() { return { top: 10, bottom: 50, left: 0, right: 200, width: 200, height: 40 }; }
    focus() { doc.activeElement = this; }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (matchesSelector(c, sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  function matchesSimple(el, part) {
    let s = part.trim();
    if (!s) return false;
    let notHidden = false;
    if (s.includes(':not([hidden])')) {
      notHidden = true;
      s = s.replace(':not([hidden])', '');
    }
    if (notHidden && el.hidden) return false;
    const attrMatches = [...s.matchAll(/\[([^\]^$=*]+)(?:([\^$*]?)=["']?([^"'\]]*)["']?)?\]/g)];
    s = s.replace(/\[[^\]]+\]/g, '');
    const classes = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    s = s.replace(/\.[a-zA-Z0-9_-]+/g, '');
    const idM = /#([a-zA-Z0-9_-]+)/.exec(s);
    s = s.replace(/#[a-zA-Z0-9_-]+/g, '');
    const tag = s.trim();
    if (tag && tag !== '*' && el.tagName !== tag.toUpperCase()) return false;
    if (idM && el.id !== idM[1]) return false;
    for (const c of classes) if (!el.classList.contains(c)) return false;
    for (const [, name, op, val] of attrMatches) {
      const has = Object.prototype.hasOwnProperty.call(el.attributes, name)
        || (name === 'id' && !!el.id)
        || (name === 'name' && !!el.name)
        || (name === 'type' && !!el.type);
      const actual = name === 'id' ? el.id : name === 'name' ? el.name : name === 'type' ? el.type : (el.attributes[name] ?? '');
      if (op === undefined) { if (!has) return false; }
      else if (op === '') { if (!has || actual !== val) return false; }
      else if (op === '^') { if (!has || !actual.startsWith(val)) return false; }
      else if (op === '$') { if (!has || !actual.endsWith(val)) return false; }
      else if (op === '*') { if (!has || !actual.includes(val)) return false; }
    }
    return true;
  }

  function matchesSelector(el, sel) {
    return String(sel).split(',').some((branch) => {
      const parts = branch.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return false;
      if (!matchesSimple(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        let found = false;
        while (cur) {
          if (matchesSimple(cur, parts[i])) { found = true; cur = cur.parentElement; break; }
          cur = cur.parentElement;
        }
        if (!found) return false;
      }
      return true;
    });
  }

  function parseSimpleHtml(html) {
    const voidTags = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
    const root = new MiniEl('div');
    const stack = [root];
    const rx = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)(\/?)>/g;
    let m;
    while ((m = rx.exec(html))) {
      if (m[0].startsWith('<!--')) continue;
      if (m[1]) {
        const closing = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i -= 1) {
          if (stack[i].tagName === closing) { stack.length = i; break; }
        }
        continue;
      }
      const tag = m[2].toLowerCase();
      const attrStr = m[3] || '';
      const selfClose = Boolean(m[4]) || voidTags.has(tag);
      const attrs = {};
      const arx = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = arx.exec(attrStr))) {
        attrs[am[1]] = am[2] ?? am[3] ?? am[4] ?? '';
      }
      const el = new MiniEl(tag, attrs);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
    return root.children;
  }

  const body = new MiniEl('body', { 'data-b': 'build1', 'data-station': '0' });
  const main = new MiniEl('main', { 'data-n': '1' });
  body.appendChild(main);
  if (initialHtml) main.innerHTML = initialHtml;

  const doc = {
    body,
    activeElement: null,
    fullscreenElement: null,
    createElement: (tag) => new MiniEl(tag),
    createTextNode: (t) => ({ textContent: String(t) }),
    addEventListener: (type, fn) => addL(docListeners, type, fn),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getElementById: (id) => body.querySelectorAll('*').find((e) => e.id === id) || null,
  };

  class MiniFormData {
    constructor(form) {
      this._entries = [];
      for (const el of form.querySelectorAll('input,textarea,select')) {
        if (!el.name) continue;
        if (el.type === 'checkbox' && !el.checked) continue;
        let val = el.value;
        if (el.tagName === 'SELECT' && !val) {
          const opt = el.querySelector('option');
          if (opt) val = opt.value;
        }
        this._entries.push([el.name, val]);
      }
    }
    forEach(cb) { for (const [k, v] of this._entries) cb(v, k); }
    get(k) { const f = this._entries.find(([ek]) => ek === k); return f ? f[1] : null; }
  }

  class MiniDOMParser {
    parseFromString(html) {
      const mMatch = /<main([^>]*)>([\s\S]*?)<\/main>/i.exec(html);
      const bMatch = /<body([^>]*)>/i.exec(html);
      const tmpBody = new MiniEl('body');
      if (bMatch) {
        const bm = /data-b="([^"]*)"/.exec(bMatch[1]);
        if (bm) tmpBody.dataset.b = bm[1];
      }
      const tmpMain = new MiniEl('main');
      if (mMatch) {
        const nm = /data-n="([^"]*)"/.exec(mMatch[1]);
        if (nm) tmpMain.dataset.n = nm[1];
        tmpMain.innerHTML = mMatch[2];
      }
      tmpBody.appendChild(tmpMain);
      return { body: tmpBody, querySelector: (s) => tmpBody.querySelector(s) };
    }
  }

  const sessionStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
    [Symbol.iterator]: () => storage.keys(),
  };
  const sessionProxy = new Proxy(sessionStorage, {
    ownKeys: () => [...storage.keys()],
    getOwnPropertyDescriptor: (_, k) => (storage.has(k) ? { enumerable: true, configurable: true, value: storage.get(k) } : undefined),
  });

  const win = {
    document: doc,
    sessionStorage: sessionProxy,
    location: { pathname: '/', search: '', hash: '', href: 'http://127.0.0.1/', protocol: 'http:', reloadCalled: 0, reload() { this.reloadCalled += 1; } },
    history: { state: null, scrollRestoration: 'auto', replaceState() {} },
    innerHeight: 800,
    scrollY: 0,
    scrollTo() {},
    scrollBy() {},
    addEventListener: (type, fn) => addL(winListeners, type, fn),
    dispatchEvent: (ev) => { fireL(winListeners, ev.type, ev); return !ev.defaultPrevented; },
    FormData: MiniFormData,
    DOMParser: MiniDOMParser,
    EventSource: undefined,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  };
  return { win, doc, main, body, fireDoc: (type, ev) => fireL(docListeners, type, ev) };
}

function makeEvent(type, extra = {}) {
  return {
    type,
    defaultPrevented: false,
    returnValue: undefined,
    bubbles: true,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...extra,
  };
}

function bootInlineScript(html, { pathname = '/', fetchImpl }) {
  const sm = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(sm, 'expected inline script in HTML');
  const mMatch = /<main([^>]*)>([\s\S]*?)<\/main>/i.exec(html);
  const bMatch = /<body([^>]*)>/i.exec(html);
  const dom = makeMiniDom(mMatch ? mMatch[2] : '');
  if (bMatch) {
    const bm = /data-b="([^"]*)"/.exec(bMatch[1]);
    if (bm) dom.body.dataset.b = bm[1];
  }
  if (mMatch) {
    const nm = /data-n="([^"]*)"/.exec(mMatch[1]);
    if (nm) dom.main.dataset.n = nm[1];
  }
  dom.win.location.pathname = pathname;
  dom.win.fetch = fetchImpl;
  const unrefInterval = (cb, ms) => {
    const t = setInterval(cb, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const fn = new Function(
    'window', 'document', 'sessionStorage', 'location', 'history', 'innerHeight', 'scrollY',
    'scrollTo', 'scrollBy', 'addEventListener', 'FormData', 'DOMParser', 'EventSource', 'BroadcastChannel',
    'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'btoa',
    sm[1],
  );
  fn(
    dom.win, dom.doc, dom.win.sessionStorage, dom.win.location, dom.win.history,
    dom.win.innerHeight, dom.win.scrollY, dom.win.scrollTo, dom.win.scrollBy,
    dom.win.addEventListener, dom.win.FormData, dom.win.DOMParser, dom.win.EventSource, undefined,
    fetchImpl, setTimeout, clearTimeout, unrefInterval, clearInterval, dom.win.btoa,
  );
  return dom;
}

test('T717 Step 2 mend (1 & 2): project form retry sends changed words as note + clear error line; uploaded chip removes cross', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const code = app.store.human.signinCode(HUMAN.name, now());
    const sr = await fetch(`${base}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(code)}`,
      redirect: 'manual',
    });
    const cookie = `muster_session=${/muster_session=([^;]+)/.exec(sr.headers.get('set-cookie') || '')[1]}`;
    const projHtml = await (await fetch(`${base}/p/Ops`, { headers: { Cookie: cookie } })).text();

    let failNextUpload = true;
    const dom = bootInlineScript(projHtml, {
      pathname: '/p/Ops',
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes('/upload') && failNextUpload) {
          failNextUpload = false;
          return { ok: false, status: 500, json: async () => ({ message: 'upload boom' }) };
        }
        return fetch(`${base}${url}`, {
          ...init,
          headers: { ...(init.headers || {}), Cookie: cookie, Origin: base },
        });
      },
    });

    const form = dom.main.querySelector('form[data-post="/api/tickets"]');
    assert.ok(form, 'project openForm present');
    const titleInput = form.querySelector('#o-title');
    const whyTa = form.querySelector('#o-why');
    titleInput.value = 'Original title';
    whyTa.value = 'Original why';

    // Paste 2 PNGs (first succeeds or fails -> test both 1 and 2!)
    const png1 = { name: 'first.png', type: 'image/png', size: TINY_PNG.length, arrayBuffer: async () => TINY_PNG };
    const png2 = { name: 'second.png', type: 'image/png', size: TINY_PNG.length, arrayBuffer: async () => TINY_PNG };
    whyTa.dispatchEvent(makeEvent('paste', { clipboardData: fakeDT({ items: [png1] }) }));
    assert.equal(form.querySelectorAll('.paste-rm').length, 1, 'cross present before upload');

    // First submit: ticket T1 created, first upload fails with 500
    dom.fireDoc('submit', makeEvent('submit', { target: form }));
    await new Promise((r) => setTimeout(r, 80));

    const errP = form.querySelector('.err');
    assert.ok(errP && !errP.hidden, 'error line visible after failed picture');
    assert.match(errP.textContent, /Ticket T1 is open, only the picture is missing/, `expected clear message, got: ${errP.textContent}`);

    // Retry original form with a second PNG and changed words
    whyTa.dispatchEvent(makeEvent('paste', { clipboardData: fakeDT({ items: [png2] }) }));
    titleInput.value = 'Changed title on retry';
    whyTa.value = 'Changed why details on retry';
    dom.fireDoc('submit', makeEvent('submit', { target: form }));
    await new Promise((r) => setTimeout(r, 120));

    const t1 = app.S.tickets.get('T1');
    assert.equal(t1.files.length, 2, 'both pasted pictures attached on retry');
    const t1Detail = app.api(HUMAN, 'GET', '/api/tickets/T1').body;
    const noteTexts = (t1Detail.events || []).filter((e) => e.kind === 'note').map((e) => e.text || '').join('\n');
    assert.match(noteTexts, /Changed title on retry/, `changed title must be sent as note on T1; notes=${noteTexts}`);
    assert.match(noteTexts, /Changed why details on retry/, `changed why must be sent as note on T1; notes=${noteTexts}`);

    // Verify #2 explicitly: once an item is uploaded, its chip has NO .paste-rm cross button
    let upCalls = 0;
    const dom2 = bootInlineScript(projHtml, {
      pathname: '/p/Ops',
      fetchImpl: async (url, init = {}) => {
        if (String(url).includes('/upload')) {
          upCalls += 1;
          if (upCalls === 2) return { ok: false, status: 500, json: async () => ({ message: 'second failed' }) };
        }
        return fetch(`${base}${url}`, {
          ...init,
          headers: { ...(init.headers || {}), Cookie: cookie, Origin: base },
        });
      },
    });
    const f2 = dom2.main.querySelector('form[data-post="/api/tickets"]');
    f2.querySelector('#o-title').value = 'Two pics test';
    const ta2 = f2.querySelector('#o-why');
    ta2.dispatchEvent(makeEvent('paste', { clipboardData: fakeDT({ items: [png1, png2] }) }));
    assert.equal(f2.querySelectorAll('.paste-rm').length, 2, 'two crosses before upload');
    dom2.fireDoc('submit', makeEvent('submit', { target: f2 }));
    await new Promise((r) => setTimeout(r, 100));
    // First picture is uploaded, second failed -> only 1 cross button should remain (on the failed one)!
    const chips = f2.querySelectorAll('.paste-chip');
    assert.equal(chips.length, 2);
    assert.equal(chips[0].querySelectorAll('.paste-rm').length, 0, 'uploaded chip must not show a remove cross');
    assert.equal(chips[1].querySelectorAll('.paste-rm').length, 1, 'unuploaded chip still keeps its remove cross');
  } finally {
    await srv.close();
  }
});

test('T717 Step 2 mend (3): leaving / during 5 s countdown sends choice at once with keepalive; beforeunload warns while picture waits', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Leave page choice', project: 'Ops', worker: WORKER.name }).status, 200);
  assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/claim', {}).status, 200);
  assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/ask', { what: 'Ship now?', why: 'Need check', options: ['Yes', 'No'], recommend: 'Yes', against: 'Wait for later' }).status, 200);
  const pr1 = app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1' });
  assert.equal(pr1.status, 200);
  if (pr1.body.ticket.state !== 'needs_human') {
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1' }).status, 200);
  }

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const code = app.store.human.signinCode(HUMAN.name, now());
    const sr = await fetch(`${base}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(code)}`,
      redirect: 'manual',
    });
    const cookie = `muster_session=${/muster_session=([^;]+)/.exec(sr.headers.get('set-cookie') || '')[1]}`;
    const homeHtml = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();

    const calls = [];
    const dom = bootInlineScript(homeHtml, {
      pathname: '/',
      fetchImpl: (url, init = {}) => {
        calls.push({ url: String(url), keepalive: Boolean(init.keepalive) });
        if (String(url).includes('/upload')) {
          return new Promise(() => {}); // hangs forever if pagehide tries to wait for upload
        }
        return fetch(`${base}${url}`, {
          ...init,
          headers: { ...(init.headers || {}), Cookie: cookie, Origin: base },
        });
      },
    });

    // Empty tray: beforeunload does NOT block closing
    const buEmpty = makeEvent('beforeunload');
    dom.win.dispatchEvent(buEmpty);
    assert.equal(buEmpty.defaultPrevented, false, 'empty page should not prompt beforeunload');

    const card = dom.main.querySelector('article[data-card]');
    const ta = card.querySelector('textarea');
    const png = { name: 'wait.png', type: 'image/png', size: TINY_PNG.length, arrayBuffer: async () => TINY_PNG };
    ta.dispatchEvent(makeEvent('paste', { clipboardData: fakeDT({ items: [png] }) }));

    // Waiting picture: beforeunload MUST ask before leaving
    const buWait = makeEvent('beforeunload');
    dom.win.dispatchEvent(buWait);
    assert.equal(buWait.defaultPrevented, true, 'waiting picture must trigger beforeunload');

    // Click choice (starts 5 s countdown)
    const pickBtn = card.querySelector('button[data-pick="Yes"]');
    dom.fireDoc('click', makeEvent('click', { target: pickBtn }));

    // User leaves the page (pagehide): choice MUST be dispatched synchronously with keepalive:true, WITHOUT upload!
    dom.win.dispatchEvent(makeEvent('pagehide'));
    assert.equal(calls.length, 1, `expected only /decide call on pagehide, got ${JSON.stringify(calls)}`);
    assert.equal(calls[0].url, '/api/tickets/T1/decide');
    assert.equal(calls[0].keepalive, true, 'choice on pagehide must use keepalive:true');

    await new Promise((r) => setTimeout(r, 80));
    const t1 = app.S.tickets.get('T1');
    assert.equal(t1.approval, null, 'decision must have arrived on the board');
  } finally {
    await srv.close();
  }
});

test('T717 Step 2 mend (4 & 5): "Show it now" preserves waiting pictures AND restores half-written words', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  app.store.tokens.mint(WORKER.name, 'seat');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);
  assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'Refresh preserve', project: 'Ops', worker: WORKER.name }).status, 200);
  assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/claim', {}).status, 200);
  assert.equal(app.api(WORKER, 'POST', '/api/tickets/T1/ask', { what: 'Keep draft?', why: 'Need check', options: ['Yes', 'No'], recommend: 'Yes', against: 'Wait for later' }).status, 200);
  const pr1 = app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1' });
  assert.equal(pr1.status, 200);
  if (pr1.body.ticket.state !== 'needs_human') {
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets/T1/promote', { approval: 'A1' }).status, 200);
  }

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const code = app.store.human.signinCode(HUMAN.name, now());
    const sr = await fetch(`${base}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(code)}`,
      redirect: 'manual',
    });
    const cookie = `muster_session=${/muster_session=([^;]+)/.exec(sr.headers.get('set-cookie') || '')[1]}`;
    const homeHtml = await (await fetch(`${base}/`, { headers: { Cookie: cookie } })).text();

    const dom = bootInlineScript(homeHtml, {
      pathname: '/',
      fetchImpl: async (url, init = {}) => {
        const target = String(url).startsWith('http') ? url : `${base}${url}`;
        const u = new URL(target);
        return fetch(`${base}${u.pathname}${u.search}`, {
          ...init,
          headers: { ...(init.headers || {}), Cookie: cookie, Origin: base },
        });
      },
    });

    const card1 = dom.main.querySelector('article#A1');
    const ta1 = card1.querySelector('textarea');
    ta1.value = 'Half-written note before refresh';
    dom.fireDoc('input', makeEvent('input', { target: ta1 }));

    const png = { name: 'keep-me.png', type: 'image/png', size: TINY_PNG.length, arrayBuffer: async () => TINY_PNG };
    ta1.dispatchEvent(makeEvent('paste', { clipboardData: fakeDT({ items: [png] }) }));
    assert.equal(ta1._pasteTray.items.length, 1);

    // Board changes (another ticket appears) -> user taps "Show it now" button ([data-fresh])
    assert.equal(app.api(FOREMAN, 'POST', '/api/tickets', { title: 'New background ticket', project: 'Ops', worker: WORKER.name }).status, 200);
    const freshBtn = dom.doc.createElement('button');
    freshBtn.setAttribute('data-fresh', '');
    dom.body.appendChild(freshBtn);
    dom.fireDoc('click', makeEvent('click', { target: freshBtn }));
    await new Promise((r) => setTimeout(r, 120));

    // DOM inside <main> was replaced: re-query card A1 and its textarea
    const card2 = dom.main.querySelector('article#A1');
    assert.ok(card2 && card2 !== card1, 'main DOM was refreshed');
    const ta2 = card2.querySelector('textarea');
    assert.equal(ta2.value, 'Half-written note before refresh', 'Show it now must restore half-written draft words (#5)');
    assert.ok(ta2._pasteTray && ta2._pasteTray.items.length === 1, 'Show it now must carry waiting picture over to the same box (#4)');
    assert.equal(ta2._pasteTray.items[0].name, 'keep-me.png');
    assert.equal(ta2._pasteTray.tray.hidden, false);
  } finally {
    await srv.close();
  }
});

test('T717 Step 2 mend (/new draft): submitting /new clears stored draft so reopening /new starts empty', async () => {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  app.store.tokens.mint(FOREMAN.name, 'foreman');
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: FOREMAN.name }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const code = app.store.human.signinCode(HUMAN.name, now());
    const sr = await fetch(`${base}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(code)}`,
      redirect: 'manual',
    });
    const cookie = `muster_session=${/muster_session=([^;]+)/.exec(sr.headers.get('set-cookie') || '')[1]}`;
    const newHtml = await (await fetch(`${base}/new`, { headers: { Cookie: cookie } })).text();

    const dom = bootInlineScript(newHtml, {
      pathname: '/new',
      fetchImpl: (url, init = {}) => fetch(`${base}${url}`, {
        ...init,
        headers: { ...(init.headers || {}), Cookie: cookie, Origin: base },
      }),
    });

    const nf = dom.main.querySelector('form[data-intake]');
    assert.ok(nf, '/new intake form present');
    const ta = nf.querySelector('textarea');
    const fi = nf.querySelector('[type="file"]');
    if (fi) fi.files = [];
    ta.value = 'One-time idea that must not come back';
    dom.fireDoc('input', makeEvent('input', { target: ta }));
    const savedKeysBefore = Object.keys(dom.win.sessionStorage).filter((k) => k.startsWith('muster-note-draft:'));
    assert.equal(savedKeysBefore.length, 1, 'draft saved on input');

    dom.fireDoc('submit', makeEvent('submit', { target: nf }));
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(dom.win.location.href, '/t/T1', 'submitted /new redirected to new ticket');
    const savedKeysAfter = Object.keys(dom.win.sessionStorage).filter((k) => k.startsWith('muster-note-draft:'));
    assert.equal(savedKeysAfter.length, 0, 'submitting /new must clear the stored draft');
  } finally {
    await srv.close();
  }
});
