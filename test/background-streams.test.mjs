import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { makeServer } from '../src/server.mjs';
import * as views from '../src/views.mjs';
import { HOUSE_JS, HOUSE_ADMIN_JS } from '../src/house.mjs';
import { SHIP_JS } from '../src/ship.mjs';
import { CALL_JS } from '../src/call.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };
const WORKER = { name: 'ann', role: 'seat' };

async function signIn(base, srv, now, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name, now(), undefined, { station });
  const r = await fetch(`${base}/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
    redirect: 'manual',
  });
  assert.equal(r.status, 303);
  const m = /muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '');
  assert.ok(m);
  const ses = srv.app.store.human.listSessions(HUMAN.name, now())[0];
  return { cookie: `muster_session=${m[1]}`, sid: ses.sid };
}

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(matches.length > 0, 'expected inline <script>');
  return matches[matches.length - 1];
}

/* Minimal deterministic multi-tab browser simulator with shared BroadcastChannel,
 * controllable document.hidden, fake timers, EventSource tracking, and stubbed fetch. */
function makeBrowserSim() {
  const channels = new Map(); // name -> Set<bc>
  const openSources = new Set();
  const createdSources = [];
  let timerSeq = 1;
  const timers = new Map();
  let nowMs = 1000;

  function makeBroadcastChannel(name) {
    if (!channels.has(name)) channels.set(name, new Set());
    const set = channels.get(name);
    const bc = {
      name,
      onmessage: null,
      _listeners: [],
      addEventListener(type, fn) { if (type === 'message') this._listeners.push(fn); },
      postMessage(data) {
        const copy = JSON.parse(JSON.stringify(data));
        for (const peer of [...set]) {
          if (peer === bc) continue;
          const ev = { data: copy };
          if (typeof peer.onmessage === 'function') peer.onmessage(ev);
          for (const fn of peer._listeners) fn(ev);
        }
      },
      close() { set.delete(bc); },
    };
    set.add(bc);
    return bc;
  }

  function advanceTime(ms) {
    const target = nowMs + ms;
    while (true) {
      let next = null;
      for (const t of timers.values()) {
        if (!t.interval && t.at <= target && (!next || t.at < next.at)) next = t;
      }
      if (!next) break;
      timers.delete(next.id);
      nowMs = next.at;
      next.fn();
    }
    nowMs = target;
  }

  function makeEl(tag, attrs = {}) {
    const listeners = new Map();
    const classes = new Set((attrs.className || '').split(/\s+/).filter(Boolean));
    const el = {
      tagName: tag.toUpperCase(),
      id: attrs.id || '',
      className: attrs.className || '',
      dataset: { ...(attrs.dataset || {}) },
      style: {},
      hidden: Boolean(attrs.hidden),
      disabled: false,
      value: attrs.value || '',
      defaultValue: attrs.defaultValue || '',
      checked: false,
      defaultChecked: false,
      files: [],
      textContent: attrs.textContent || '',
      innerText() { return this.textContent || this.children.map((c) => (c.innerText ? c.innerText() : c.textContent || '')).join(' '); },
      innerHTML: attrs.innerHTML || '',
      children: [],
      parentNode: null,
      parentElement: null,
      attributes: new Map(),
      classList: {
        add(c) { classes.add(c); el.className = [...classes].join(' '); },
        remove(c) { classes.delete(c); el.className = [...classes].join(' '); },
        toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); el.className = [...classes].join(' '); },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = String(v);
        }
      },
      getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
      removeAttribute(k) { this.attributes.delete(k); },
      appendChild(c) { c.parentNode = this; c.parentElement = this; this.children.push(c); return c; },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
        }
      },
      contains(other) {
        if (other === this) return true;
        return this.children.some((c) => c.contains && c.contains(other));
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        if (!listeners.has(type)) return;
        listeners.set(type, listeners.get(type).filter((x) => x !== fn));
      },
      dispatchEvent(ev) {
        for (const fn of (listeners.get(ev.type) || [])) fn(ev);
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const match = (n) => {
          if (sel === 'iframe') return n.tagName === 'IFRAME';
          if (sel === '[data-bg-cover]') return 'bgCover' in n.dataset;
          if (sel === 'button') return n.tagName === 'BUTTON';
          return false;
        };
        const walk = (n) => {
          for (const c of n.children) {
            if (match(c)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      replaceWith() {},
    };
    return el;
  }

  function spawnTab({ script, hidden = false, isStation = false, hasMainN = '1', canvasGuard = false, ownGuard = false, fetchHandler = null, name = 'tab' }) {
    const docListeners = new Map();
    const winListeners = new Map();
    const body = makeEl('body', { dataset: { b: 'build1', station: isStation ? '1' : '0' } });
    const main = makeEl('main', { dataset: hasMainN !== null ? { n: hasMainN } : {} });
    const guardEl = canvasGuard ? makeEl('div', { dataset: { canvasGuard: '1' } })
      : ownGuard ? makeEl('div', { dataset: { ownScreenGuard: '1' } }) : null;
    if (guardEl) main.appendChild(guardEl);
    body.appendChild(main);
    const nav = makeEl('nav');

    const tabSources = [];
    let replacedTo = null;
    let reloaded = 0;

    class SimEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.tabName = name;
        this._listeners = new Map();
        this.onmessage = null;
        this.onerror = null;
        this.onopen = null;
        openSources.add(this);
        createdSources.push(this);
        tabSources.push(this);
      }
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      }
      emit(type, data) {
        if (this.readyState === 2) return;
        const ev = { type, data: typeof data === 'string' ? data : JSON.stringify(data) };
        if (type === 'message' && typeof this.onmessage === 'function') this.onmessage(ev);
        for (const fn of (this._listeners.get(type) || [])) fn(ev);
      }
      close() {
        this.readyState = 2;
        openSources.delete(this);
      }
    }

    const doc = {
      hidden,
      visibilityState: hidden ? 'hidden' : 'visible',
      body,
      activeElement: null,
      fullscreenElement: null,
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => ({ textContent: String(t) }),
      getElementById: () => null,
      querySelector(sel) {
        if (sel === 'main') return main;
        if (sel === '[data-canvas-guard]') return canvasGuard ? guardEl : null;
        if (sel === '[data-own-screen-guard]') return ownGuard ? guardEl : null;
        if (sel === 'header.top nav') return nav;
        if (sel === '[data-bg-cover]') return body.querySelector('[data-bg-cover]');
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-bg-cover]') return body.querySelectorAll('[data-bg-cover]');
        return [];
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    };

    const loc = {
      href: 'http://127.0.0.1/',
      pathname: '/',
      search: '',
      hash: '',
      origin: 'http://127.0.0.1',
      protocol: 'http:',
      reload() { reloaded += 1; },
      replace(u) { replacedTo = u; },
    };

    const win = {
      document: doc,
      location: loc,
      EventSource: SimEventSource,
      BroadcastChannel: class { constructor(ch) { return makeBroadcastChannel(ch); } },
      CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
      URL,
      fetch: async (url, opts) => {
        if (fetchHandler) return fetchHandler(url, opts);
        return { ok: true, status: 200, json: async () => ({ ok: true, isStation }), text: async () => '' };
      },
      setTimeout(fn, ms = 0) {
        const id = timerSeq++;
        timers.set(id, { id, fn, at: nowMs + Math.max(0, Number(ms) || 0), interval: false });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
      setInterval(fn, ms = 1000) {
        const id = timerSeq++;
        timers.set(id, { id, fn, at: nowMs + ms, interval: true });
        return id;
      },
      clearInterval(id) { timers.delete(id); },
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        for (const fn of (winListeners.get(ev.type) || [])) fn(ev);
      },
      scrollY: 0,
      innerHeight: 800,
      scrollTo() {},
      sessionStorage: {},
      DOMParser: class { parseFromString() { return { querySelector: () => null, body: { dataset: {} } }; } },
      Date: { now: () => nowMs },
    };
    win.window = win;
    win.globalThis = win;

    vm.runInNewContext(script, win, { filename: `${name}.js` });

    return {
      name,
      doc,
      body,
      guardEl,
      win,
      get replacedTo() { return replacedTo; },
      get reloaded() { return reloaded; },
      activeSources: () => tabSources.filter((s) => s.readyState !== 2),
      allSources: () => [...tabSources],
      setHidden(next) {
        doc.hidden = Boolean(next);
        doc.visibilityState = doc.hidden ? 'hidden' : 'visible';
        for (const fn of (docListeners.get('visibilitychange') || [])) fn({ type: 'visibilitychange' });
      },
      firePageshow(persisted = true) {
        for (const fn of (winListeners.get('pageshow') || [])) fn({ type: 'pageshow', persisted });
      },
      firePagehide() {
        for (const fn of (winListeners.get('pagehide') || [])) fn({ type: 'pagehide' });
      },
    };
  }

  return { spawnTab, advanceTime, openSources, createdSources };
}

test('T546 server wording: voice move and /screens use honest "not in view" wording when no live stream is open', async () => {
  let clock = 1_798_200_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', callScreen: { enabled: true } }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const owner = await signIn(base, srv, now);
    const feedTok = srv.app.store.tokens.mint('spin-desk', 'call_feed', now());
    const ren = await fetch(`${base}/api/screens/${owner.sid}/name`, {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Desk' }),
    });
    assert.equal(ren.status, 200);

    // Unnamed voice move with no live screen -> 404 with honest "not in view" message.
    const rUnnamed = await fetch(`${base}/api/screens/move`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${feedTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: 'logs' }),
    });
    assert.equal(rUnnamed.status, 404);
    const jUnnamed = await rUnnamed.json();
    assert.equal(jUnnamed.code, 'no_active_screen');
    assert.equal(jUnnamed.message, "That screen isn't in view. Look at it once, then ask again.");

    // Named his screen with 0 live streams -> delivered 0 and honest "not in view" message.
    const rNamed = await fetch(`${base}/api/screens/move`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${feedTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ screen: 'Desk', room: 'logs' }),
    });
    assert.equal(rNamed.status, 200);
    const jNamed = await rNamed.json();
    assert.equal(jNamed.screen.delivered, 0);
    assert.equal(jNamed.message, "That screen isn't in view. Look at it once, then ask again.");

    // /house-screens.js uses the same honest wording for signed-in screens.
    assert.ok(HOUSE_ADMIN_JS.includes("isn\\'t in view. Look at it once, then ask again.") || HOUSE_ADMIN_JS.includes("isn't in view. Look at it once, then ask again."));
    // Wall screen (/house) NEVER pauses on document.hidden.
    assert.ok(!HOUSE_JS.includes('visibilitychange'), 'paired wall screen /house must never pause');
  } finally {
    await srv.close();
  }
});

test('T546 signedOut broadcast: only genuine 401 sign-in page posts signed_out, never a 404 page', async () => {
  let clock = 1_798_200_100_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const owner = await signIn(base, srv, now);
    const r401 = await fetch(`${base}/`);
    assert.equal(r401.status, 401);
    const html401 = await r401.text();
    assert.ok(html401.includes('muster-session') && html401.includes('signed_out'), '401 sign-in page must broadcast signed_out');

    const r404 = await fetch(`${base}/t/T99999`, { headers: { Cookie: owner.cookie } });
    assert.equal(r404.status, 404);
    const html404 = await r404.text();
    assert.ok(!html404.includes('signed_out'), '404 page while signed in must NOT broadcast signed_out');
  } finally {
    await srv.close();
  }
});

test('T546 tab lifecycle: opened-hidden never connects, 10 tabs within 10s stay <= 2 streams, 2-tab bounce keeps grace, 10s closes', async () => {
  const html = views.tickets([], Date.now(), { q: '', state: '', project: '', worker: '' }, { name: 'owner', role: 'human', ownScreen: true });
  const script = extractInlineScript(html);
  const sim = makeBrowserSim();

  // 1. Tab opened already hidden never connects.
  const bg = sim.spawnTab({ script, hidden: true, name: 'opened-bg' });
  assert.equal(bg.activeSources().length, 0, 'tab opened already hidden must not open EventSource');
  assert.equal(sim.openSources.size, 0);

  // 2. Ten tabs opened and viewed one after another within 2 seconds: never more than 2 streams at any point.
  const tabs = [];
  let maxConcurrent = 0;
  for (let i = 0; i < 10; i++) {
    if (tabs.length > 0) tabs[tabs.length - 1].setHidden(true);
    const t = sim.spawnTab({ script, hidden: false, name: `tab-${i}` });
    tabs.push(t);
    maxConcurrent = Math.max(maxConcurrent, sim.openSources.size);
    sim.advanceTime(200);
  }
  assert.ok(maxConcurrent <= 2, `expected <= 2 concurrent streams across 10 rapid tabs, saw ${maxConcurrent}`);
  assert.equal(tabs[9].activeSources().length, 1, 'current visible tab holds its stream');
  assert.equal(tabs[8].activeSources().length, 1, 'last-left tab keeps its 10s grace stream');
  assert.equal(tabs[0].activeSources().length, 0, 'earlier hidden tabs closed immediately');

  // 3. Switching back to tab 8 within 10s reuses its existing stream without reconnecting.
  const before8Count = tabs[8].allSources().length;
  tabs[9].setHidden(true);
  tabs[8].setHidden(false);
  assert.equal(tabs[8].allSources().length, before8Count, '2-tab bounce within 10s must not reconnect');
  assert.equal(tabs[8].activeSources().length, 1);

  // 4. After 10s, the hidden tab closes its grace stream.
  sim.advanceTime(10500);
  assert.equal(tabs[9].activeSources().length, 0, 'hidden tab must close stream after 10s grace');
  assert.equal(sim.openSources.size, 1, 'only the single visible tab keeps a stream');

  // 5. Opened-hidden tab connects once first looked at.
  tabs[8].setHidden(true);
  bg.setHidden(false);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(bg.activeSources().length, 1, 'opened-hidden tab must connect when first shown');
});

test('T546 station broadcast + canvas/owner cover on return + Back button bfcache + unreachable stays covered', async () => {
  const canvasHtml = views.canvas({ url: 'http://canvas.local', label: 'Canvas' }, { name: 'owner', role: 'human', ownScreen: true });
  const canvasScript = extractInlineScript(canvasHtml);
  const sim = makeBrowserSim();

  // 1. Canvas tab covers content when returning from hidden until /api/ship/state answers; stays covered if unreachable.
  let resolveFetch = null;
  let fetchMode = 'pending';
  const cTab = sim.spawnTab({
    script: canvasScript,
    hidden: false,
    canvasGuard: true,
    hasMainN: null,
    name: 'canvas',
    fetchHandler: () => {
      if (fetchMode === 'pending') return new Promise((res) => { resolveFetch = res; });
      if (fetchMode === 'offline') return Promise.reject(new Error('offline'));
      if (fetchMode === 'owner') return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, isStation: false }) });
      if (fetchMode === 'station') return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, isStation: true }) });
      return Promise.resolve({ ok: false, status: 401, json: async () => ({ ok: false, code: 'no_auth' }) });
    },
  });
  assert.equal(cTab.activeSources().length, 1);
  cTab.setHidden(true);
  sim.advanceTime(10500);
  assert.equal(cTab.activeSources().length, 0);

  // Return while /api/ship/state is still pending -> cover MUST be up!
  fetchMode = 'pending';
  cTab.setHidden(false);
  const cover = cTab.doc.querySelector('[data-bg-cover]');
  assert.ok(cover && !cover.hidden, 'canvas must be covered while checking state on return');

  // Resolve as owner -> cover hides and stream reconnects.
  resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true, isStation: false }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(cover.hidden, true, 'cover must hide once owner state confirmed');
  assert.equal(cTab.activeSources().length, 1);

  // Hide, close, return while board is unreachable -> stays covered with plain message!
  cTab.setHidden(true);
  sim.advanceTime(10500);
  fetchMode = 'offline';
  cTab.setHidden(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(cover.hidden, false, 'canvas must STAY covered when board is unreachable');
  assert.match(cover.innerText(), /reach the board/i);

  // 2. Loading a tab with data-station="1" broadcasts station and wipes canvas without looping on itself.
  const stHtml = views.tickets([], Date.now(), { q: '', state: '', project: '', worker: '' }, { name: 'owner', role: 'human', isStation: true });
  const stScript = extractInlineScript(stHtml);
  const stTab = sim.spawnTab({ script: stScript, hidden: false, isStation: true, name: 'station-load' });
  assert.equal(stTab.reloaded, 0, 'station tab must not reload itself on its own broadcast');
  assert.match(cTab.guardEl.innerText(), /shared screens/i, 'canvas tab must wipe when another tab loads as station');

  // 3. Back button (pageshow persisted) after sign-out redirects away without showing old content.
  const listHtml = views.tickets([], Date.now(), { q: '', state: '', project: '', worker: '' }, { name: 'owner', role: 'human', ownScreen: true });
  const listScript = extractInlineScript(listHtml);
  let listAuth = 200;
  const listTab = sim.spawnTab({
    script: listScript,
    hidden: false,
    name: 'list-bfcache',
    fetchHandler: async () => ({ ok: listAuth === 200, status: listAuth, json: async () => (listAuth === 200 ? { ok: true, isStation: false } : { ok: false, code: 'no_auth' }) }),
  });
  listAuth = 401;
  listTab.firePageshow(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(listTab.replacedTo, '/', 'Back button after sign-out must replace to /');
});

test('T546 client scripts syntax check: SHIP_JS, CALL_JS, HOUSE_ADMIN_JS parse cleanly and wire visibility + BroadcastChannel', () => {
  for (const [label, code] of [['SHIP_JS', SHIP_JS], ['CALL_JS', CALL_JS], ['HOUSE_ADMIN_JS', HOUSE_ADMIN_JS]]) {
    new Function(code);
    assert.ok(code.includes('visibilitychange'), `${label} must listen to visibilitychange`);
    assert.ok(code.includes('muster-session'), `${label} must join BroadcastChannel('muster-session')`);
    assert.ok(code.includes('tab_active'), `${label} must coordinate tab_active`);
  }
});

test('T546 served pages and styles contain no merge conflict markers and keep valid .bg-cover CSS', async () => {
  let clock = 1_798_200_300_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', callScreen: { enabled: true } }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const owner = await signIn(base, srv, now);
    const paths = [
      '/', '/new', '/crew', '/reports', '/reports?view=lounge', '/lounge.css', '/lounge.js',
      '/ship', '/ship.css', '/ship.js', '/call', '/call.css', '/call.js',
      '/screens', '/house-screens.css', '/house-screens.js', '/house', '/house/house.css', '/house/house.js',
      '/window', '/window.css', '/window.js',
    ];
    const markerRe = /^(<{7}\s|={7}$|>{7}\s)/m;
    for (const p of paths) {
      const r = await fetch(`${base}${p}`, { headers: { Cookie: owner.cookie } });
      assert.equal(r.status, 200, `${p} must return 200`);
      const text = await r.text();
      assert.equal(markerRe.test(text), false, `${p} must not contain merge conflict markers`);
      if (p === '/' || p === '/house-screens.css') {
        assert.match(text, /\}\s*\.bg-cover\{position:fixed;/, `${p} must carry intact .bg-cover fixed overlay rule`);
      }
    }
  } finally {
    await srv.close();
  }
});
