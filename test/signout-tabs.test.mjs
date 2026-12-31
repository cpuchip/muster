import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { makeServer } from '../src/server.mjs';
import * as reports from '../src/reports.mjs';
import * as views from '../src/views.mjs';

const HUMAN = { name: 'owner', role: 'human' };
const FOREMAN = { name: 'lead', role: 'foreman' };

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

function openSse(port, path, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let closed = false;
    let buf = '';
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: { Cookie: cookie, Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE ${path} status ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const data = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (data.length) events.push({ event: ev, data: data.join('\n') });
        }
      });
      res.on('end', () => { closed = true; });
      res.on('close', () => { closed = true; });
      resolve({
        events,
        isClosed: () => closed,
        close: () => { try { req.destroy(); } catch {} },
      });
    });
    req.on('error', (e) => { if (!closed) reject(e); });
    req.end();
  });
}

async function waitFor(fn, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return fn();
}

test('T549 server SSE push: signout, revoke, and signout-all emit event: signout before closing; other browser stays open', async () => {
  let clock = 1_798_300_000_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:', callScreen: { enabled: true } }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const a = await signIn(base, srv, now);
    const b = await signIn(base, srv, now);

    // 1. /api/signout on A emits event: signout on A's /events, /ship/events, /call/events and leaves B open.
    const aEv = await openSse(addr.port, '/events', a.cookie);
    const aShip = await openSse(addr.port, '/ship/events?room=bridge', a.cookie);
    const aCall = await openSse(addr.port, '/call/events', a.cookie);
    const bEv = await openSse(addr.port, '/events', b.cookie);
    assert.ok(await waitFor(() => aEv.events.length > 0 && aShip.events.length > 0 && aCall.events.length > 0 && bEv.events.length > 0));

    const r1 = await fetch(`${base}/api/signout`, {
      method: 'POST',
      headers: { Cookie: a.cookie, Origin: base, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r1.status, 200);
    assert.ok(await waitFor(() => aEv.events.some((e) => e.event === 'signout') && aEv.isClosed()), 'A /events must receive event: signout and close');
    assert.ok(await waitFor(() => aShip.events.some((e) => e.event === 'signout') && aShip.isClosed()), 'A /ship/events must receive event: signout and close');
    assert.ok(await waitFor(() => aCall.events.some((e) => e.event === 'signout') && aCall.isClosed()), 'A /call/events must receive event: signout and close');
    assert.equal(bEv.isClosed(), false, 'other browser B stream must stay open');
    assert.equal(bEv.events.some((e) => e.event === 'signout'), false);

    // 2. Remote revoke from B ends C's stream with event: signout while B stays open.
    const c = await signIn(base, srv, now);
    const cEv = await openSse(addr.port, '/events', c.cookie);
    assert.ok(await waitFor(() => cEv.events.length > 0));
    const r2 = await fetch(`${base}/api/sessions/${c.sid}/revoke`, {
      method: 'POST',
      headers: { Cookie: b.cookie, Origin: base, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r2.status, 200);
    assert.ok(await waitFor(() => cEv.events.some((e) => e.event === 'signout') && cEv.isClosed()), 'revoked C stream must receive event: signout and close');
    assert.equal(bEv.isClosed(), false, 'B stays open after revoking C');

    // 3. /api/signout-all emits event: signout on every open browser of that human.
    const d = await signIn(base, srv, now);
    const dEv = await openSse(addr.port, '/events', d.cookie);
    assert.ok(await waitFor(() => dEv.events.length > 0));
    const r3 = await fetch(`${base}/api/signout-all`, {
      method: 'POST',
      headers: { Cookie: d.cookie, Origin: base, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r3.status, 200);
    assert.ok(await waitFor(() => bEv.events.some((e) => e.event === 'signout') && bEv.isClosed()), 'signout-all must sign out B');
    assert.ok(await waitFor(() => dEv.events.some((e) => e.event === 'signout') && dEv.isClosed()), 'signout-all must sign out D');

    aEv.close(); aShip.close(); aCall.close(); bEv.close(); cEv.close(); dEv.close();
  } finally {
    await srv.close();
  }
});

test('T549 REPORTS_CSP hash matches exact inline script in /reports HTML and forbids self/unsafe-inline/unsafe-hashes', async () => {
  let clock = 1_798_300_100_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const owner = await signIn(base, srv, now);
    const r = await fetch(`${base}/reports`, { headers: { Cookie: owner.cookie } });
    assert.equal(r.status, 200);
    const csp = r.headers.get('content-security-policy') || '';
    const html = await r.text();

    assert.equal(csp, reports.REPORTS_CSP);
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1, 'reports page must have exactly one inline script');
    const inlineBody = scriptMatches[0][1];
    assert.equal(inlineBody, reports.REPORTS_SIGNOUT_SCRIPT);
    assert.ok(!inlineBody.includes('/api/'), 'reports inline script must not embed /api/ URLs');

    const computedHash = createHash('sha256').update(inlineBody, 'utf8').digest('base64');
    const m = /script-src\s+([^;]+)/.exec(csp);
    assert.ok(m, 'CSP must have script-src');
    assert.equal(m[1].trim(), `'sha256-${computedHash}'`, 'script-src hash must match the exact script in the page');
    assert.ok(!/'self'|'unsafe-inline'|'unsafe-hashes'/.test(m[1]), 'script-src must not allow self, unsafe-inline, or unsafe-hashes');
    assert.match(csp, /connect-src 'self'/);

    // Confirm rendered reportsPage() directly matches too.
    const directHtml = reports.reportsPage({ current: null, older: [], episodes: [], totalCount: 0, showAll: false, requestedDay: null, unplacedBrokenCount: 0 });
    const directScripts = [...directHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(directScripts.length, 1);
    assert.equal(directScripts[0][1], reports.REPORTS_SIGNOUT_SCRIPT);
  } finally {
    await srv.close();
  }
});

test('T549 client sign-out vs board-down distinction: network drop preserves page and typed note; signout wipes immediately', async () => {
  // 1. Reports inline script: network error keeps page; 401 on visibilitychange empties body and replaces to /.
  let repMode = 'offline';
  let repReplaced = null;
  let repBodyText = 'REPORT_CONTENT';
  const repDocListeners = new Map();
  const repWinListeners = new Map();
  const repDoc = {
    hidden: false,
    body: { get textContent() { return repBodyText; }, set textContent(v) { repBodyText = String(v); } },
    querySelectorAll: () => [],
    addEventListener(t, fn) { if (!repDocListeners.has(t)) repDocListeners.set(t, []); repDocListeners.get(t).push(fn); },
  };
  const repWin = {
    document: repDoc,
    location: { replace(u) { repReplaced = u; } },
    fetch: async () => {
      if (repMode === 'offline') throw new Error('network down');
      if (repMode === '401') return { status: 401, ok: false };
      return { status: 200, ok: true };
    },
    addEventListener(t, fn) { if (!repWinListeners.has(t)) repWinListeners.set(t, []); repWinListeners.get(t).push(fn); },
  };
  repWin.window = repWin;
  vm.runInNewContext(reports.REPORTS_SIGNOUT_SCRIPT, repWin, { filename: 'reports-signout.js' });

  // Board down -> page stays intact.
  repDoc.hidden = false;
  for (const fn of (repDocListeners.get('visibilitychange') || [])) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(repReplaced, null, 'board down must not redirect /reports');
  assert.equal(repBodyText, 'REPORT_CONTENT');

  // Signed out (401) -> empties body and calls location.replace('/').
  repMode = '401';
  for (const fn of (repDocListeners.get('visibilitychange') || [])) fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(repBodyText, '', '/reports must empty body on 401');
  assert.equal(repReplaced, '/', '/reports must replace to / on 401');

  // 2. views.mjs page: es.onerror while board is down keeps typed note; event: signout wipes DOM, inputs, storage, and replaces to /.
  const html = views.tickets([], Date.now(), { q: '', state: '', project: '', worker: '' }, { name: 'owner', role: 'human', ownScreen: true });
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  let vFetchMode = 'offline';
  let vReplaced = null;
  let vBodyText = 'BOARD_CONTENT';
  const ta = { tagName: 'TEXTAREA', value: 'TYPED_NOTE', defaultValue: '' };
  const sStore = { 'muster-draft': 'TYPED_NOTE', keep: '1' };
  const sessionStorage = {
    ...sStore,
    removeItem(k) { delete this[k]; },
  };
  let lastEs = null;
  class FakeES {
    constructor(u) { this.url = u; this.readyState = 1; this._l = new Map(); this.onerror = null; lastEs = this; }
    addEventListener(t, fn) { if (!this._l.has(t)) this._l.set(t, []); this._l.get(t).push(fn); }
    emit(t, d) { for (const fn of (this._l.get(t) || [])) fn({ type: t, data: d }); }
    close() { this.readyState = 2; }
  }
  const vWin = {
    document: {
      hidden: false,
      visibilityState: 'visible',
      body: { dataset: { b: '1', station: '0' }, get textContent() { return vBodyText; }, set textContent(v) { vBodyText = String(v); } },
      activeElement: null,
      fullscreenElement: null,
      querySelector(sel) {
        if (sel === 'main') return { dataset: { n: '1' } };
        if (sel === 'header.top nav') return {};
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'input,textarea') return [ta];
        return [];
      },
      addEventListener() {},
    },
    location: { href: 'http://127.0.0.1/', pathname: '/', search: '', hash: '', origin: 'http://127.0.0.1', protocol: 'http:', reload() {}, replace(u) { vReplaced = u; } },
    EventSource: FakeES,
    fetch: async () => {
      if (vFetchMode === 'offline') throw new Error('server restarting');
      return { status: 401, ok: false, json: async () => ({ ok: false, code: 'no_auth' }) };
    },
    sessionStorage,
    localStorage: { removeItem() {} },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    addEventListener() {},
    scrollY: 0, innerHeight: 800, scrollTo() {},
  };
  vWin.window = vWin;
  vm.runInNewContext(script, vWin, { filename: 'views-signout.js' });
  assert.ok(lastEs, 'expected EventSource');

  // Simulate board restart (onerror + fetch rejects): typed note and body stay untouched.
  lastEs.onerror();
  await new Promise((r) => setImmediate(r));
  assert.equal(vReplaced, null, 'board restart must not sign out page');
  assert.equal(ta.value, 'TYPED_NOTE', 'board restart must preserve typed note');
  assert.equal(vBodyText, 'BOARD_CONTENT');

  // Simulate server-pushed event: signout: wipes body, typed input, muster-* storage, and replaces to /.
  lastEs.emit('signout', '{"signedOut":true}');
  assert.equal(vBodyText, '', 'event: signout must empty body immediately');
  assert.equal(ta.value, '', 'event: signout must clear typed inputs');
  assert.equal(Object.hasOwn(sessionStorage, 'muster-draft'), false, 'event: signout must clear muster-* storage');
  assert.equal(vReplaced, '/', 'event: signout must replace to /');
});

test('T549 Observation Lounge (/lounge.js): empties body, stops audio, and redirects on sign-out while keeping page if board is down', async () => {
  let clock = 1_798_300_150_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const owner = await signIn(base, srv, now);
    const res = await fetch(`${base}/lounge.js`, { headers: { Cookie: owner.cookie } });
    assert.equal(res.status, 200);
    const loungeScript = await res.text();
    assert.doesNotThrow(() => new Function(loungeScript), '/lounge.js must parse cleanly');

    let fetchMode = 'offline';
    let replaced = null;
    let bodyText = 'LOUNGE_SECRET_WORDS';
    let audioPaused = false;
    let audioSrcRemoved = false;
    let bcInstance = null;
    const docListeners = new Map();
    const lWin = {
      document: {
        hidden: true,
        body: { get textContent() { return bodyText; }, set textContent(v) { bodyText = String(v); } },
        getElementById() { return null; },
        querySelectorAll(sel) {
          if (sel === 'audio,video') {
            return [{
              pause() { audioPaused = true; },
              removeAttribute(attr) { if (attr === 'src') audioSrcRemoved = true; },
            }];
          }
          return [];
        },
        addEventListener(t, fn) { if (!docListeners.has(t)) docListeners.set(t, []); docListeners.get(t).push(fn); },
      },
      location: { replace(u) { replaced = u; } },
      BroadcastChannel: class {
        constructor() { this.onmessage = null; bcInstance = this; }
      },
      fetch: async (u) => {
        assert.ok(String(u).startsWith('/reports'), `/lounge.js signout probe must hit /reports*, got ${u}`);
        if (fetchMode === 'offline') throw new Error('offline');
        return { status: 401 };
      },
      addEventListener() {},
    };
    lWin.window = lWin;
    vm.runInNewContext(loungeScript, lWin, { filename: 'lounge.js' });

    // Board down -> page stays intact.
    if (bcInstance && bcInstance.onmessage) bcInstance.onmessage({ data: { type: 'signed_out' } });
    await new Promise((r) => setImmediate(r));
    assert.equal(replaced, null, 'board down must not redirect /reports?view=lounge');
    assert.equal(bodyText, 'LOUNGE_SECRET_WORDS');

    // Signed out (401) -> pauses audio, clears body, and replaces to /.
    fetchMode = '401';
    if (bcInstance && bcInstance.onmessage) bcInstance.onmessage({ data: { type: 'signed_out' } });
    await new Promise((r) => setImmediate(r));
    assert.equal(audioPaused, true, '/lounge.js must pause playing audio on sign-out');
    assert.equal(audioSrcRemoved, true, '/lounge.js must remove audio src on sign-out');
    assert.equal(bodyText, '', '/lounge.js must empty body on sign-out');
    assert.equal(replaced, '/', '/lounge.js must replace to / on sign-out');
  } finally {
    await srv.close();
  }
});

test('T549 /reports?signed-in check does not mark the newest report as opened', async () => {
  let clock = 1_798_300_200_000;
  const now = () => { clock += 1000; return clock; };
  const srv = makeServer({ db: ':memory:' }, { now });
  const app = srv.app;
  const addr = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    app.store.tokens.mint('lead', 'foreman', now());
    app.store.tokens.mint('writer', 'seat', now());
    app.store.tokens.mint('checker', 'seat', now());
    assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Ops', lead: 'lead' }).status, 200);
    const opened = app.api({ name: 'lead', role: 'foreman' }, 'POST', '/api/tickets', {
      title: 'Daily report',
      project: 'Ops',
      labels: ['crew-report'],
      worker: 'writer',
      reviewer: 'checker',
      check: { kind: 'review' },
    });
    assert.equal(opened.status, 200);
    const tid = opened.body.ticket.id;
    assert.equal(app.api({ name: 'writer', role: 'seat' }, 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
    const aud = app.api({ name: 'writer', role: 'seat' }, 'POST', `/api/tickets/${tid}/attach`, {
      name: 'daily.mp3',
      type: 'audio/mpeg',
      data: Buffer.from('ID3-test-audio').toString('base64'),
    });
    assert.equal(aud.status, 200);
    const audioSha = aud.body.ticket.files.at(-1).sha256;
    const repJson = JSON.stringify({
      day: '2026-12-27',
      entries: [{ seat: 'writer', text: 'All steady.' }],
      audio: { seconds: 12, sha256: audioSha },
    });
    const js = app.api({ name: 'writer', role: 'seat' }, 'POST', `/api/tickets/${tid}/attach`, {
      name: 'daily.crew-report.json',
      type: 'application/json',
      data: Buffer.from(repJson).toString('base64'),
    });
    assert.equal(js.status, 200);
    const jsonSha = js.body.ticket.files.at(-1).sha256;
    assert.equal(app.api({ name: 'writer', role: 'seat' }, 'POST', `/api/tickets/${tid}/done`, { evidence: 'attached' }).status, 200);
    assert.equal(app.api({ name: 'checker', role: 'seat' }, 'POST', `/api/tickets/${tid}/check-result`, {
      pass: true,
      method: 'read',
      evidence: `crew-report-json: ${jsonSha}`,
    }).status, 200);

    const owner = await signIn(base, srv, now);

    // Before check: newest report waits unopened on the short list.
    const homeBefore = await (await fetch(`${base}/`, { headers: { Cookie: owner.cookie } })).text();
    assert.match(homeBefore, /listen-strip/, 'newest report must wait in listen strip before opened');

    // Script's signed-in check hits /reports?signed-in: returns empty 200 and leaves report unopened.
    assert.ok(reports.REPORTS_SIGNOUT_SCRIPT.includes('/reports?signed-in'), 'reports script must probe /reports?signed-in');
    const probe = await fetch(`${base}/reports?signed-in`, { headers: { Cookie: owner.cookie } });
    assert.equal(probe.status, 200);
    assert.equal(await probe.text(), '', '/reports?signed-in must return an empty 200');
    const homeAfter = await (await fetch(`${base}/`, { headers: { Cookie: owner.cookie } })).text();
    assert.match(homeAfter, /listen-strip/, 'newest report must STILL wait after /reports?signed-in');

    // Signed-out probe gets 401.
    const probeOut = await fetch(`${base}/reports?signed-in`);
    assert.equal(probeOut.status, 401);
  } finally {
    await srv.close();
  }
});
