/* Hub outage wake retention and one-hour outage paging tests. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { exportBackup } from '../src/backup.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const DAY_START = Date.UTC(2030, 0, 1, 18, 0, 0); // 12:00 CST (America/Chicago)
const QUIET = { from: '23:00', to: '07:00', tz: 'America/Chicago' };
const OUTAGE_CFG = {
  afterMinutes: 60,
  hubName: 'desk',
  meeting: 'T9',
  lead: 'bob',
  notifyBack: ['bob', 'lead'],
  tz: 'America/Chicago',
};

function rig({ startAt = DAY_START, db = ':memory:', chillacks = {}, cfg = {}, fresh = true } = {}) {
  const clock = { t: startAt };
  const sent = { dm: [], tries: [], ntfy: [] };
  const logs = [];
  // hubMode controls /send behavior: 'ok' | 'network' | 'timeout' | 401 | 500 | 503 | (msg) => ...
  const net = {
    hubMode: 'ok',
    seatStatus: new Map(), // seat -> status code (e.g. 400) when hub is up
    away: new Set(),
    ntfyDown: false,
  };
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith('/roster')) {
      const mode = typeof net.hubMode === 'function' ? net.hubMode({ to: null, probe: true }, clock.t) : net.hubMode;
      if (mode === 'network') throw new TypeError('fetch failed');
      if (mode === 'timeout') {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      if (typeof mode === 'number' && mode !== 200) {
        return { ok: false, status: mode, text: async () => '' };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ members: [] }) };
    }
    if (String(url).endsWith('/send')) {
      const m = JSON.parse(init.body);
      sent.tries.push({ ...m, at: clock.t });
      const mode = typeof net.hubMode === 'function' ? net.hubMode(m, clock.t) : net.hubMode;
      if (mode === 'network') throw new TypeError('fetch failed');
      if (mode === 'timeout') {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      if (typeof mode === 'number' && mode !== 200) {
        return { ok: false, status: mode, text: async () => '' };
      }
      if (net.seatStatus.has(m.to)) {
        const st = net.seatStatus.get(m.to);
        return { ok: false, status: st, text: async () => '' };
      }
      const n = net.away.has(m.to) ? 0 : 1;
      sent.dm.push({ ...m, at: clock.t, delivered_to: n });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, delivered_to: n }) };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      if (net.ntfyDown) return { ok: false, status: 503, text: async () => '' };
      sent.ntfy.push({ at: clock.t, title: init.headers?.Title || '', body: String(init.body || '') });
      return { ok: true, status: 200, text: async () => '{}' };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    db,
    publicUrl: 'http://board.example:8150',
    wakeSettleSeconds: 0,
    unansweredMinutes: 0,
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht', ...chillacks },
    ntfy: { url: 'https://ntfy.example', topic: 'alerts', token: 'nt' },
    ...cfg,
  }, { now: () => clock.t, fetch, log: (m) => logs.push(String(m)) });
  const tok = {};
  if (fresh) {
    app.store.human.signinCode(H.name, clock.t);
    for (const [name, role] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat']]) {
      tok[name] = app.store.tokens.verify(app.store.tokens.mint(name, role, clock.t));
    }
    assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  }
  const openTicket = (title, worker = 'ann') => {
    const r = app.api(tok.lead || { name: 'lead', role: 'foreman' }, 'POST', '/api/tickets', { title, project: 'alpha', worker });
    assert.equal(r.status, 200);
    return r.body.ticket.id;
  };
  const advance = async (minutes, step = 1) => {
    for (let m = 0; m < minutes; m += step) {
      await app.tick();
      clock.t += step * MIN;
    }
  };
  return { app, clock, sent, logs, net, tok, openTicket, advance };
}

for (const goneMin of [14, 20, 60]) {
  test(`hub gone ${goneMin} minutes (network error): waiting wakes are never dropped and go out once grouped on return`, async () => {
    const r = rig();
    r.net.hubMode = 'network';
    r.openTicket('first job', 'ann');
    r.openTicket('second job', 'bob');
    const start = r.clock.t;
    // Queue a second wake for ann halfway through the outage
    while (r.clock.t - start < goneMin * MIN) {
      await r.app.tick();
      if (r.clock.t - start === Math.floor(goneMin / 2) * MIN) {
        r.openTicket('third job', 'ann');
      }
      r.clock.t += 1 * MIN;
    }
    assert.equal(r.sent.dm.length, 0);
    assert.equal(r.logs.filter((l) => /gave up/.test(l)).length, 0);
    assert.ok(r.app.store.inbox.ofSeat('ann').every((row) => !row.gave_up));
    assert.ok(r.app.store.inbox.ofSeat('bob').every((row) => !row.gave_up));

    // Hub comes back
    r.net.hubMode = 'ok';
    await r.advance(30, 1);

    const annDms = r.sent.dm.filter((m) => m.to === 'ann');
    const bobDms = r.sent.dm.filter((m) => m.to === 'bob');
    assert.equal(annDms.length, 1, 'ann must get one grouped DM, nothing twice');
    assert.match(annDms[0].text, /first job/);
    assert.match(annDms[0].text, /third job/);
    assert.equal(bobDms.length, 1, 'bob must get one DM, nothing twice');
    assert.match(bobDms[0].text, /second job/);
    assert.equal(r.app.store.inbox.undelivered().length, 0);
  });
}

for (const [label, mode] of [
  ['HTTP 401 (unauthorized)', 401],
  ['HTTP 500 (server error)', 500],
  ['HTTP 503 (unavailable)', 503],
  ['timeout (TimeoutError)', 'timeout'],
  ['network error (fetch failed)', 'network'],
]) {
  test(`${label} never consumes tries toward giving up and delivers when hub recovers`, async () => {
    const r = rig();
    r.net.hubMode = mode;
    r.openTicket('held job', 'ann');
    await r.advance(30, 1); // ~10 failed attempts (well past 5)
    assert.ok(r.sent.tries.filter((m) => m.to === 'ann').length >= 8);
    assert.equal(r.logs.filter((l) => /gave up/.test(l)).length, 0);
    assert.equal(r.app.store.inbox.ofSeat('ann')[0].gave_up, null);
    if (mode === 401) {
      assert.ok(r.logs.some((l) => /401/.test(l) && /token|sign-in|auth/i.test(l)), '401 must log a clear board auth line');
    }

    r.net.hubMode = 'ok';
    await r.advance(10, 1);
    const annDms = r.sent.dm.filter((m) => m.to === 'ann');
    assert.equal(annDms.length, 1);
    assert.match(annDms[0].text, /held job/);
  });
}

test('single seat refused with HTTP 400 while hub is up keeps 5-try give-up rule; outages do not spend those tries', async () => {
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.seatStatus.set('ann', 400);
  r.openTicket('bad seat job', 'ann');
  r.openTicket('good seat job', 'bob');

  // 2 ticks with 400 for ann (bob succeeds on tick 1)
  await r.app.tick();
  r.clock.t += 4 * MIN;
  await r.app.tick();
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob').length, 1);
  assert.equal(r.sent.tries.filter((m) => m.to === 'ann').length, 2);
  assert.equal(r.app.store.inbox.ofSeat('ann')[0].gave_up, null);

  // Now whole hub goes down for 20 min: must NOT spend ann's remaining 3 tries
  r.net.hubMode = 503;
  r.clock.t += 4 * MIN;
  await r.advance(20, 4);
  assert.equal(r.app.store.inbox.ofSeat('ann')[0].gave_up, null);

  // Hub comes back, ann still returns 400: takes 3 more 400s (total 5) before giving up
  r.net.hubMode = 'ok';
  await r.app.tick(); // 400 #3
  r.clock.t += 4 * MIN;
  await r.app.tick(); // 400 #4
  assert.equal(r.app.store.inbox.ofSeat('ann')[0].gave_up, null);
  r.clock.t += 4 * MIN;
  await r.app.tick(); // 400 #5 -> gives up
  assert.ok(r.app.store.inbox.ofSeat('ann')[0].gave_up > 0);
  assert.ok(r.logs.some((l) => /gave up waking ann after 5 tries/.test(l)));
  assert.equal(r.sent.ntfy.length, 0, 'a single refused seat never triggers a hub outage page');
});

test('outage pager: 59 min pages nobody, 61 min pages once with one sentence, once per outage, back goes only to notifyBack seats', async () => {
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.hubMode = 'network';
  r.openTicket('waiting work', 'ann');

  // Tick at t=0..59 min -> still 0 pages
  await r.app.tick(); // t = 0, outage starts at 12:00 CST
  for (let m = 1; m <= 59; m++) {
    r.clock.t += 1 * MIN;
    await r.app.tick();
  }
  assert.equal(r.sent.ntfy.length, 0, '59 minutes silent must page nobody');

  // At 61 minutes -> pages once
  r.clock.t += 2 * MIN; // 61 min
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 1, '61 minutes silent must page once');
  assert.match(r.sent.ntfy[0].body, /^the hub on desk is gone since 12:00\b.*, the seats meet on T9, bob leads$/);

  // Still down at 120 and 180 minutes -> still only 1 page for this outage
  await r.advance(120, 5);
  assert.equal(r.sent.ntfy.length, 1, 'one page per outage');

  // Hub comes back -> waiting wake goes to ann, "back" goes ONLY to bob and lead (never phone, never ann/cat)
  r.net.hubMode = 'ok';
  r.clock.t += 5 * MIN;
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 1, '"back" must never page the phone');
  assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /waiting work/.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /\bback\b/i.test(m.text)).length, 0);
  assert.equal(r.sent.dm.filter((m) => m.to === 'cat').length, 0);
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /hub on desk is back/i.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /hub on desk is back/i.test(m.text)).length, 1);

  // Extra ticks after recovery -> nothing sent twice
  await r.advance(15, 5);
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /hub on desk is back/i.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /hub on desk is back/i.test(m.text)).length, 1);

  // A second distinct outage > 60 min gets its own 1 page
  r.net.hubMode = 'network';
  r.openTicket('second outage work', 'cat');
  await r.app.tick(); // outage #2 starts
  r.clock.t += 61 * MIN;
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 2, 'a new outage after recovery gets one page of its own');
});

test('quiet hours: outage starting at night pages at 07:00 if still gone', async () => {
  // 2030-01-02 05:30Z = 2030-01-01 23:30 CST (inside 23:00-07:00 Chicago quiet hours)
  const nightStart = Date.UTC(2030, 0, 2, 5, 30, 0);
  const r = rig({ startAt: nightStart, chillacks: { outage: OUTAGE_CFG }, cfg: { quietHours: QUIET } });
  r.net.hubMode = 'network';
  r.openTicket('night job', 'ann');
  await r.app.tick(); // 23:30 CST

  // 00:35 CST (65 min later, still quiet hours) -> 0 pages
  r.clock.t = Date.UTC(2030, 0, 2, 6, 35, 0);
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0);

  // 06:59 CST (still quiet hours, last fail 1 min before 07:00) -> 0 pages
  r.clock.t = Date.UTC(2030, 0, 2, 12, 59, 0);
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0);

  // 07:00 CST (quiet hours ended, hub still down) -> 1 page immediately (even 1 min after 06:59 try)
  r.clock.t = Date.UTC(2030, 0, 2, 13, 0, 0);
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 1);
  assert.match(r.sent.ntfy[0].body, /gone since 23:30/);
});

test('quiet hours: outage that recovers before 07:00 (even 30 s before 07:00) never sends a stale page at 07:00', async () => {
  const nightStart = Date.UTC(2030, 0, 2, 5, 30, 0); // 23:30 CST
  const r = rig({ startAt: nightStart, chillacks: { outage: OUTAGE_CFG }, cfg: { quietHours: QUIET } });
  r.net.hubMode = 'network';
  r.openTicket('night job', 'ann');
  await r.app.tick(); // 23:30 CST
  r.clock.t = Date.UTC(2030, 0, 2, 12, 59, 0); // 06:59 CST
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0);

  // Hub recovers at 06:59:30, tick runs at 07:00:00
  r.net.hubMode = 'ok';
  r.clock.t = Date.UTC(2030, 0, 2, 13, 0, 0);
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0, 'hub recovered before 07:00 must not send a stale page');
  assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /night job/.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /is back/i.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /is back/i.test(m.text)).length, 1);
});

test('hub outage state survives board restart without double-paging or leaking into backups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-hub-outage-'));
  const db = join(dir, 'muster.db');
  let a = null; let b = null; let c = null;
  try {
    a = rig({ db, chillacks: { outage: OUTAGE_CFG } });
    a.net.hubMode = 'network';
    a.openTicket('persist job', 'ann');
    await a.app.tick(); // t = 0
    a.clock.t += 40 * MIN;
    await a.app.tick(); // t = 40 min
    assert.equal(a.sent.ntfy.length, 0);
    const t40 = a.clock.t;
    a.app.store.close(); a = null;

    // Restart at t = 40 min -> 21 min later (t = 61 min) pages once
    b = rig({ db, startAt: t40, chillacks: { outage: OUTAGE_CFG }, fresh: false });
    b.net.hubMode = 'network';
    b.clock.t += 21 * MIN;
    await b.app.tick();
    assert.equal(b.sent.ntfy.length, 1);
    assert.ok(!exportBackup(b.app.store, b.clock.t).text.includes('hub_outage'));
    const t61 = b.clock.t;
    b.app.store.close(); b = null;

    // Restart again after paging -> must NOT page a second time
    c = rig({ db, startAt: t61, chillacks: { outage: OUTAGE_CFG }, fresh: false });
    c.net.hubMode = 'network';
    c.clock.t += 30 * MIN;
    await c.app.tick();
    assert.equal(c.sent.ntfy.length, 0, 'restart after paging must not page a second time');
    c.app.store.close(); c = null;
  } finally {
    try { a?.app.store.close(); } catch {}
    try { b?.app.store.close(); } catch {}
    try { c?.app.store.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chillacks.outage config validation rejects typos and invalid fields at startup', () => {
  const mk = (outage) => makeApp({
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht', outage },
  });
  assert.throws(() => mk('yes'), /chillacks\.outage/);
  assert.throws(() => mk({ afterMinutess: 60 }), /chillacks\.outage/);
  assert.throws(() => mk({ afterMinutes: 0 }), /afterMinutes/);
  assert.throws(() => mk({ tz: 'Mars/Phobos' }), /tz/);
  assert.throws(() => mk({ notifyBack: 'bob' }), /notifyBack/);
  assert.throws(() => mk({ notifyBack: [''] }), /notifyBack/);
  assert.throws(() => mk({ hubName: 'bad\nname' }), /hubName/);
  assert.doesNotThrow(() => mk(OUTAGE_CFG));
});

test('ntfy transient failure at minute 61 retries on next tick and still pages only once', async () => {
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.hubMode = 'network';
  r.net.ntfyDown = true;
  r.openTicket('retry page job', 'ann');
  await r.app.tick(); // t = 0
  r.clock.t += 61 * MIN;
  await r.app.tick(); // ntfy fails
  assert.equal(r.sent.ntfy.length, 0);

  r.net.ntfyDown = false;
  r.clock.t += 4 * MIN;
  await r.app.tick(); // ntfy succeeds
  assert.equal(r.sent.ntfy.length, 1);

  r.clock.t += 10 * MIN;
  await r.app.tick(); // already paged, must not repeat
  assert.equal(r.sent.ntfy.length, 1);
});

test('hub-back notice survives a flap during recovery and delivers once without a ticket footer', async () => {
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.hubMode = 'network';
  r.openTicket('flap job', 'ann');
  await r.app.tick(); // t = 0
  r.clock.t += 61 * MIN;
  await r.app.tick(); // paged once
  assert.equal(r.sent.ntfy.length, 1);

  // Recovery tick: ann's wake succeeds, bob's back notice succeeds, then hub flaps down for lead's back notice
  r.net.hubMode = (m) => (m.to === 'lead' ? 'network' : 'ok');
  r.clock.t += 4 * MIN;
  await r.app.tick();
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /is back/i.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /is back/i.test(m.text)).length, 0);

  // Hub stabilizes: lead gets its queued hub_back notice once, with no ticket footer
  r.net.hubMode = 'ok';
  r.clock.t += 4 * MIN;
  await r.app.tick();
  const leadBacks = r.sent.dm.filter((m) => m.to === 'lead' && /is back/i.test(m.text));
  assert.equal(leadBacks.length, 1);
  assert.doesNotMatch(leadBacks[0].text, /the ticket is the record/);
  assert.match(leadBacks[0].text, /No reply needed\.$/);
});

test('hub back after 1 min with waiting wake acked or ticket canceled: probes hub and sends no false page', async () => {
  // Case A: seat acks its own inbox while hub recovers -> no live wakes remain
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.hubMode = 'network';
  r.openTicket('one job', 'ann');
  await r.app.tick(); // t = 0, send fails
  r.clock.t += 1 * MIN;
  r.net.hubMode = 'ok';
  const q = r.app.api(r.tok.ann, 'GET', '/api/inbox');
  const up = Math.max(...(q.body.items || []).map((x) => x.id));
  assert.equal(r.app.api(r.tok.ann, 'POST', '/api/inbox/ack', { upTo: up }).status, 200);
  await r.advance(75, 1);
  assert.equal(r.sent.ntfy.length, 0, 'hub recovered while no wake waited must not false-page');
  assert.equal(r.sent.dm.filter((m) => /is back/i.test(m.text)).length, 0, 'unconfirmed 1-min blip must not send back notice');

  // Case B: ticket canceled while hub recovers -> no live wakes remain
  const r2 = rig({ chillacks: { outage: OUTAGE_CFG } });
  r2.net.hubMode = 'network';
  const tid = r2.openTicket('cancel job', 'ann');
  await r2.app.tick();
  r2.net.hubMode = 'ok';
  assert.equal(r2.app.api(r2.tok.lead, 'POST', `/api/tickets/${tid}/cancel`, { reason: 'done elsewhere' }).status, 200);
  await r2.advance(75, 1);
  assert.equal(r2.sent.ntfy.length, 0, 'canceled wake + recovered hub must not false-page');

  // Case C: ticket canceled while hub STAYS down -> probe confirms hub still down and pages once
  const r3 = rig({ chillacks: { outage: OUTAGE_CFG } });
  r3.net.hubMode = 'network';
  const tid3 = r3.openTicket('cancel while down', 'ann');
  await r3.app.tick();
  r3.app.api(r3.tok.lead, 'POST', `/api/tickets/${tid3}/cancel`, { reason: 'done elsewhere' });
  await r3.advance(75, 1);
  assert.equal(r3.sent.ntfy.length, 1, 'probe confirms hub still really down -> pages once');
});

test('HTTP 401 refusal pages with a true auth sentence (never says gone) and 413 on one seat never triggers outage', async () => {
  const r = rig({ chillacks: { outage: OUTAGE_CFG } });
  r.net.hubMode = 401;
  r.openTicket('auth job', 'ann');
  await r.advance(75, 1);
  assert.equal(r.sent.ntfy.length, 1);
  assert.doesNotMatch(r.sent.ntfy[0].title, /\bgone\b|\bunreachable\b/i);
  assert.doesNotMatch(r.sent.ntfy[0].body, /\bgone\b/i);
  assert.match(r.sent.ntfy[0].body, /refusing.*token|401/i);

  // Single seat getting 413 while other seats succeed must not page or block others
  const r2 = rig({ chillacks: { outage: OUTAGE_CFG } });
  r2.net.hubMode = (m) => (m.to === 'bob' ? 413 : 200);
  r2.openTicket('one job', 'ann');
  r2.openTicket('two job', 'bob');
  r2.openTicket('three job', 'cat');
  await r2.advance(75, 1);
  assert.equal(r2.sent.ntfy.length, 0, 'single-seat 413 refusal must not trigger hub outage page');
  assert.ok(r2.sent.dm.some((m) => m.to === 'cat'));
});

