import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { RULES } from '../src/state.mjs';
import { exportBackup } from '../src/backup.mjs';
import { parseWatchersConfig } from '../src/watchers.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function rig(cfg = {}, { startAt = Date.UTC(2026, 11, 22, 20, 0, 0), db = ':memory:' } = {}) {
  const clock = { t: startAt };
  const sent = { dm: [], ntfy: [] };
  const logs = [];
  const fetchFake = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/send')) {
      sent.dm.push(JSON.parse(init.body));
      return { ok: true, status: 200, text: async () => '{"ok":true}' };
    }
    if (u.startsWith('http://ntfy.example/')) {
      sent.ntfy.push({ url: u, headers: init.headers || {}, body: String(init.body || '') });
      return { ok: true, status: 200, text: async () => '{"id":"n1"}' };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    db,
    publicUrl: 'http://board.example',
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'hub-tok' },
    ntfy: { url: 'http://ntfy.example', topic: 'alerts', token: 'ntfy-tok' },
    quietHours: { from: '23:00', to: '07:00', tz: 'America/Chicago' },
    wakeSettleSeconds: 0,
    ...cfg,
  }, {
    now: () => clock.t,
    fetch: fetchFake,
    log: (m) => logs.push(String(m)),
  });
  return { app, clock, sent, logs };
}

test('T457 parseWatchersConfig: off by default, fails fast on typos/duplicates/bad values', () => {
  assert.equal(parseWatchersConfig({}).entries.size, 0);
  assert.equal(parseWatchersConfig({ watchers: null }).entries.size, 0);
  assert.equal(parseWatchersConfig({ watchers: false }).entries.size, 0);
  assert.throws(() => parseWatchersConfig({ watcher: {} }), /watchers/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: 'nope' } }), /array/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'col-a', bogus: 1 }] } }), /unknown key/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'col-a' }, { box: 'box-a', token: 'col-b' }] } }), /duplicate/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'shared' }, { box: 'box-b', token: 'shared' }] } }), /one box/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'col-a', everyMinutes: 0 }] } }), /everyMinutes/);
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'col-a', graceMinutes: 0 }] } }), /graceMinutes/);

  const parsed = parseWatchersConfig({
    watchers: {
      boxes: [
        { box: 'box-a', token: 'col-a', everyMinutes: 5 },
        { box: 'box-b', token: 'rep-b', everyMinutes: 5, graceMinutes: 20 },
      ],
    },
  });
  assert.equal(parsed.entries.size, 2);
  assert.equal(parsed.entries.get('stall-watch:box-a').graceMinutes, 15);
  assert.equal(parsed.entries.get('stall-watch:box-b').graceMinutes, 20);
});

test('T457 POST /api/watchers: token-to-box binding, role coverage, and zero prompt text accepted', () => {
  const { app, clock } = rig({
    watchers: {
      boxes: [
        { box: 'box-a', token: 'col-a', everyMinutes: 5 },
        { box: 'box-b', token: 'rep-b', everyMinutes: 5 },
        { box: 'box-c', token: 'seat-c', everyMinutes: 5 },
      ],
    },
  });
  const colA = app.store.tokens.verify(app.store.tokens.mint('col-a', 'collector', clock.t));
  const repB = app.store.tokens.verify(app.store.tokens.mint('rep-b', 'reporter', clock.t));
  const seatC = app.store.tokens.verify(app.store.tokens.mint('seat-c', 'seat', clock.t));
  const otherSeat = app.store.tokens.verify(app.store.tokens.mint('other', 'seat', clock.t));
  const viewer = app.store.tokens.verify(app.store.tokens.mint('stage', 'viewer', clock.t));

  // Each configured collector/reporter token posts for its own box
  assert.equal(app.api(colA, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true, checked: 10, stalled: 0 }).status, 200);
  assert.equal(app.api(repB, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-b', everyMinutes: 5, ok: true, checked: 4, stalled: 0 }).status, 200);

  // Seat tokens (even if named in config!), cross-box, unconfigured seat, and viewer are all refused (403)
  assert.equal(app.api(seatC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', everyMinutes: 5, ok: true, checked: 2, stalled: 1 }).status, 403);
  assert.equal(app.api(seatC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true }).status, 403);
  assert.equal(app.api(colA, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-b', ok: true }).status, 403);
  assert.equal(app.api(otherSeat, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', ok: true }).status, 403);
  assert.equal(app.api(viewer, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true }).status, 403);

  // Unknown fields (e.g. screen text) are refused (400)
  assert.equal(app.api(colA, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true, screen: 'secret prompt text' }).status, 400);

  // GET /api/watchers is human/foreman only
  assert.equal(app.api(seatC, 'GET', '/api/watchers').status, 403);
  assert.equal(app.api(viewer, 'GET', '/api/watchers').status, 403);
  const view = app.api({ name: 'boss', role: 'human' }, 'GET', '/api/watchers');
  assert.equal(view.status, 200);
  assert.equal(view.body.watchers.length, 3);
});

test('T457 dead-seat isolation: refused seat-token check-in never touches presence, lease, unanswered, or T433 liberty', async () => {
  // Start at Day 1 10:00 CST = 16:00Z
  const { app, clock, sent } = rig({
    watchers: { boxes: [{ box: 'box-c', token: 'seat-c', everyMinutes: 5 }] },
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 16, 0, 0) });

  const lead = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  const seatC = app.store.tokens.verify(app.store.tokens.mint('seat-c', 'seat', clock.t));
  app.api(lead, 'POST', '/api/projects', { name: 'ops', lead: null });
  const tid = app.api(lead, 'POST', '/api/tickets', { title: 'box-c work', project: 'ops', worker: 'seat-c' }).body.ticket.id;

  // seat-c claims on Day 1 10:00 CST (1h lease expires 11:00 CST); record baseline last_seen
  app.api(seatC, 'POST', `/api/tickets/${tid}/claim`);
  const seenBefore = app.store.seats.list().find((s) => s.name === 'seat-c').last_seen;
  const leaseBefore = app.S.tickets.get(tid).lease.expires;

  // For the next 2 hours, seat-c's token hits POST /api/watchers every 5 min -> refused 403 and NEVER touches last_seen!
  for (let m = 5; m <= 120; m += 5) {
    clock.t = Date.UTC(2026, 11, 21, 16, 0, 0) + m * MIN;
    assert.equal(app.api(seatC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', everyMinutes: 5, ok: true, checked: 1, stalled: 0 }).status, 403);
  }

  // 1. No presence / last_seen update
  const seenAfter = app.store.seats.list().find((s) => s.name === 'seat-c').last_seen;
  assert.equal(seenAfter, seenBefore, 'watcher check-in must not touch seats.last_seen');

  // 2. No lease renewal: lease still expired at its original time, and tick queues stale nudge
  assert.equal(app.S.tickets.get(tid).lease.expires, leaseBefore, 'watcher check-in must not renew lease');
  await app.tick();
  assert.ok(app.store.inbox.ofSeat('seat-c', 20).some((x) => x.kind === 'stale'), 'stale nudge must still fire for dead seat');

  // 3. Unanswered wake check still sees seat-c as silent when a fresh ticket is assigned
  clock.t += 4 * MIN;
  const tid2 = app.api(lead, 'POST', '/api/tickets', { title: 'needs answer', project: 'ops', worker: 'seat-c' }).body.ticket.id;
  assert.ok(tid2);
  await app.tick();
  clock.t += 40 * MIN;
  assert.equal(app.api(seatC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', everyMinutes: 5, ok: true }).status, 403);
  await app.tick();
  assert.ok(app.store.inbox.ofSeat('lead', 20).some((x) => x.kind === 'unanswered' && x.text.includes('seat-c')), 'watcher check-in must not mask unanswered wake');

  // 4. Advance 24 hours (Day 2 21:00 CST = Dec 23 03:00Z) with ONLY watcher calls in the last 18h -> NO T433 liberty wake!
  clock.t = Date.UTC(2026, 11, 23, 2, 55, 0);
  assert.equal(app.api(seatC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', everyMinutes: 5, ok: true }).status, 403);
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await app.tick();
  assert.equal(
    app.store.inbox.ofSeat('seat-c', 50).filter((x) => x.kind === 'liberty' && x.at === clock.t).length,
    0,
    'watcher check-in must not qualify a dead seat for T433 liberty',
  );
});

test('T457 silence/return alerts: once when reports stop, survives restart, once when they return, obeys quietHours, fault-isolated, RULES unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t457-'));
  const db = join(dir, 'muster.db');
  let r1; let r2;
  try {
    // Daytime: 2026-12-22 14:00 CST = 20:00Z
    const baseCfg = {
      watchers: { boxes: [{ box: 'box-a', token: 'col-a', everyMinutes: 5, graceMinutes: 15 }] },
    };
    r1 = rig(baseCfg, { startAt: Date.UTC(2026, 11, 22, 20, 0, 0), db });
    const colRaw = r1.app.store.tokens.mint('col-a', 'collector', r1.clock.t);
    const colA = r1.app.store.tokens.verify(colRaw);

    // Initial check-in -> no alert
    assert.equal(r1.app.api(colA, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true, checked: 5, stalled: 0 }).status, 200);
    await r1.app.tick();
    assert.equal(r1.sent.ntfy.length, 0);

    // 10 min later (within 15m grace) -> still no alert
    r1.clock.t += 10 * MIN;
    await r1.app.tick();
    assert.equal(r1.sent.ntfy.length, 0);

    // 16 min after check-in (past 15m grace) -> ONE alert
    r1.clock.t += 6 * MIN;
    await r1.app.tick();
    assert.equal(r1.sent.ntfy.length, 1);
    assert.match(r1.sent.ntfy[0].body, /box-a: stall-watch stopped reporting/);

    // Subsequent tick sends NO duplicate
    r1.clock.t += 10 * MIN;
    await r1.app.tick();
    assert.equal(r1.sent.ntfy.length, 1);

    // RULES stays >= 15 and backup contains zero watcher entries
    assert.ok(RULES >= 15);
    assert.ok(!exportBackup(r1.app.store, r1.clock.t).text.includes('stall-watch'));
    const restartAt = r1.clock.t + 10 * MIN;
    r1.app.store.close();
    r1 = null;

    // Reopen board on same DB -> still silent -> STILL zero duplicate down alert!
    r2 = rig(baseCfg, { startAt: restartAt, db });
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 0, 'restart must not send a second down alert');

    // Reports return -> ONE return alert, then no duplicate on next check-in
    const colA2 = r2.app.store.tokens.verify(colRaw);
    assert.equal(r2.app.api(colA2, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true, checked: 5, stalled: 0 }).status, 200);
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 1);
    assert.match(r2.sent.ntfy[0].body, /box-a: stall-watch is reporting again/);

    r2.clock.t += 5 * MIN;
    assert.equal(r2.app.api(colA2, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true, checked: 5, stalled: 0 }).status, 200);
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 1);

    // Second outage on the SAME UTC day (lepton #27422 point 3): must alert again, not be silenced by daily dedup!
    r2.clock.t += 20 * MIN;
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 2, 'second outage on the same UTC day must alert again');
    assert.match(r2.sent.ntfy[1].body, /box-a: stall-watch stopped reporting/);
    r2.clock.t += 10 * MIN;
    assert.equal(r2.app.api(colA2, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true }).status, 200);
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 3, 'second return on the same UTC day must alert again');
    assert.match(r2.sent.ntfy[2].body, /box-a: stall-watch is reporting again/);

    // Quiet hours: box stops reporting at 01:00 CST (07:00Z) -> held overnight, sent at 07:00 CST (13:00Z)
    r2.sent.ntfy.length = 0;
    r2.clock.t = Date.UTC(2026, 11, 23, 6, 40, 0); // 00:40 CST
    assert.equal(r2.app.api(colA2, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', everyMinutes: 5, ok: true }).status, 200);
    await r2.app.tick();
    r2.clock.t = Date.UTC(2026, 11, 23, 7, 0, 0); // 01:00 CST (20 min later, inside quiet hours)
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 0, 'watcher down alert must obey board quietHours');

    r2.clock.t = Date.UTC(2026, 11, 23, 13, 0, 0); // 07:00 CST (quiet hours over)
    await r2.app.tick();
    assert.equal(r2.sent.ntfy.length, 1);
    assert.match(r2.sent.ntfy[0].body, /box-a: stall-watch stopped reporting/);

    // Box that has NEVER reported alerts once past graceMinutes, then once when it first reports
    const rNever = rig({
      watchers: { boxes: [{ box: 'box-z', token: 'col-z', everyMinutes: 5, graceMinutes: 15 }] },
    }, { startAt: Date.UTC(2026, 11, 22, 20, 0, 0) });
    const colZ = rNever.app.store.tokens.verify(rNever.app.store.tokens.mint('col-z', 'collector', rNever.clock.t));
    await rNever.app.tick();
    assert.equal(rNever.sent.ntfy.length, 0);
    rNever.clock.t += 16 * MIN;
    await rNever.app.tick();
    assert.equal(rNever.sent.ntfy.length, 1);
    assert.match(rNever.sent.ntfy[0].body, /box-z: stall-watch has never reported/);
    rNever.clock.t += 10 * MIN;
    await rNever.app.tick();
    assert.equal(rNever.sent.ntfy.length, 1);
    assert.equal(rNever.app.api(colZ, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-z', ok: true }).status, 200);
    await rNever.app.tick();
    assert.equal(rNever.sent.ntfy.length, 2);
    assert.match(rNever.sent.ntfy[1].body, /box-z: stall-watch is reporting again/);

    // Fault isolation: error inside watcher sweep must not block queued wakes
    const lead2 = r2.app.store.tokens.verify(r2.app.store.tokens.mint('lead', 'foreman', r2.clock.t));
    const ann2 = r2.app.store.tokens.verify(r2.app.store.tokens.mint('ann', 'seat', r2.clock.t));
    r2.app.api(lead2, 'POST', '/api/projects', { name: 'alpha', lead: null });
    const t2 = r2.app.api(lead2, 'POST', '/api/tickets', { title: 'fault', project: 'alpha', worker: 'ann' }).body.ticket.id;
    r2.app.api(ann2, 'POST', `/api/tickets/${t2}/claim`);
    r2.sent.dm.length = 0;
    r2.app.api({ name: 'boss', role: 'human' }, 'POST', `/api/tickets/${t2}/note`, { text: 'wake despite watcher fault' });
    r2.app.store.watchers.get = () => { throw new Error('boom watchers'); };
    r2.clock.t += 5 * MIN;
    await r2.app.tick();
    assert.ok(r2.logs.some((l) => l.includes('watcher sweep failed: boom watchers')));
    assert.ok(r2.sent.dm.some((m) => m.to === 'ann' && m.text.includes('wake despite watcher fault')));

    r2.app.store.close();
    r2 = null;
  } finally {
    if (r1) r1.app.store.close();
    if (r2) r2.app.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T457 board downtime grace: reopening after 60m downtime does not falsely accuse boxes or clear pre-existing down alerts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t457-down-'));
  const db = join(dir, 'muster.db');
  let b1; let b2;
  try {
    const cfg = {
      watchers: {
        boxes: [
          { box: 'box-a', token: 'col-a', everyMinutes: 5, graceMinutes: 15 },
          { box: 'box-b', token: 'col-b', everyMinutes: 5, graceMinutes: 15 },
          { box: 'box-c', token: 'col-c', everyMinutes: 5, graceMinutes: 15 },
          { box: 'box-never', token: 'col-n', everyMinutes: 5, graceMinutes: 15 },
          { box: 'box-dead', token: 'col-d', everyMinutes: 5, graceMinutes: 15 },
        ],
      },
    };
    const t0 = Date.UTC(2026, 11, 22, 18, 0, 0); // 12:00 CST (daytime)
    b1 = rig(cfg, { startAt: t0, db });
    const rawA = b1.app.store.tokens.mint('col-a', 'collector', t0);
    const rawB = b1.app.store.tokens.mint('col-b', 'collector', t0);
    const rawC = b1.app.store.tokens.mint('col-c', 'collector', t0);
    b1.app.store.tokens.mint('col-n', 'collector', t0);
    const rawD = b1.app.store.tokens.mint('col-d', 'collector', t0);

    const tokA = b1.app.store.tokens.verify(rawA);
    const tokB = b1.app.store.tokens.verify(rawB);
    const tokC = b1.app.store.tokens.verify(rawC);
    const tokD = b1.app.store.tokens.verify(rawD);

    // box-dead reports at t0 and then goes silent so it is ALREADY marked 'down' before board closes
    assert.equal(b1.app.api(tokD, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-dead', ok: true }).status, 200);
    b1.clock.t = t0 + 16 * MIN;
    assert.equal(b1.app.api(tokA, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true }).status, 200);
    assert.equal(b1.app.api(tokB, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-b', ok: true }).status, 200);
    assert.equal(b1.app.api(tokC, 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-c', ok: true }).status, 200);
    await b1.app.tick();
    assert.equal(b1.sent.ntfy.length, 1);
    assert.match(b1.sent.ntfy[0].body, /box-dead: stall-watch stopped reporting/);
    b1.app.store.close();
    b1 = null;

    // Board itself is down for 60 minutes, then reopens at t0 + 76 min
    const reopenAt = t0 + 76 * MIN;
    b2 = rig(cfg, { startAt: reopenAt, db });
    // First tick immediately after reopen -> ZERO alerts (neither false down for a/b/c/never, nor false recovery for box-dead!)
    await b2.app.tick();
    assert.equal(b2.sent.ntfy.length, 0, 'reopen after 60m downtime must not accuse boxes or falsely recover box-dead');

    // 5 min later, box-a and box-b report normally -> STILL zero alerts
    b2.clock.t = reopenAt + 5 * MIN;
    assert.equal(b2.app.api(b2.app.store.tokens.verify(rawA), 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true }).status, 200);
    assert.equal(b2.app.api(b2.app.store.tokens.verify(rawB), 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-b', ok: true }).status, 200);
    await b2.app.tick();
    assert.equal(b2.sent.ntfy.length, 0);

    // 16 min after reopen, box-c (still silent) and box-never (still never reported) alert once; box-dead stays already-down
    b2.clock.t = reopenAt + 16 * MIN;
    assert.equal(b2.app.api(b2.app.store.tokens.verify(rawA), 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-a', ok: true }).status, 200);
    assert.equal(b2.app.api(b2.app.store.tokens.verify(rawB), 'POST', '/api/watchers', { watcher: 'stall-watch', box: 'box-b', ok: true }).status, 200);
    await b2.app.tick();
    assert.equal(b2.sent.ntfy.length, 1);
    assert.match(b2.sent.ntfy[0].body, /box-c: stall-watch stopped reporting/);
    assert.match(b2.sent.ntfy[0].body, /box-never: stall-watch has never reported/);
    assert.ok(!b2.sent.ntfy[0].body.includes('box-dead'));

    b2.app.store.close();
    b2 = null;
  } finally {
    if (b1) b1.app.store.close();
    if (b2) b2.app.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
