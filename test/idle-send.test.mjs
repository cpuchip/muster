/* idle-send.test.mjs: send-time re-check for held day-idle nudges (T284). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES } from '../src/state.mjs';
import { makeApp } from '../src/app.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function rig(cfg = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = { dm: [], page: [] };
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      sent.dm.push({ ...JSON.parse(init.body), at: clock.t });
      return { ok: true, status: 200 };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.page.push({ url, headers: init.headers, body: init.body, at: clock.t });
      return { ok: true, status: 200 };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp(
    {
      ntfy: { url: 'https://ntfy.example', topic: 'top', token: 'tk' },
      chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
      publicUrl: 'http://board.example:8150',
      wakeSettleSeconds: 0,
      wakeGapMinutes: 1,
      wakeRoomPerMinute: 6,
      wakeRoomWindowSeconds: 60,
      ...cfg,
    },
    { now: () => clock.t, fetch: fetchFake, log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['router', 'foreman'], ['starhold', 'seat'], ['ann', 'seat'], ['bob', 'seat']]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  const as = (n) => app.store.tokens.verify(tok[n]);
  ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: 'starhold', quiet: true }));
  return { app, as, clock, sent };
}

function ok(r) {
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.body.ok, true, JSON.stringify(r));
  return r.body;
}

test('T284 L1: 12-08 case: idle item held while seat is busy, then ticket claimed and blocked, is dropped and settled as obsolete', async () => {
  const { app, as, clock, sent } = rig();
  const t0 = clock.t;

  // Ticket queued with no worker at t = 0; starhold leads project alpha
  const tParked = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'parked waiting on Michael',
    project: 'alpha',
    quiet: true,
  })).ticket;

  // Keep starhold actively busy on another ticket when the 24h idle mark hits
  clock.t = t0 + 23 * HOUR + 30 * MIN;
  const tBusy = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'active work',
    project: 'alpha',
    worker: 'starhold',
    check: { kind: 'human' },
    quiet: true,
  })).ticket;
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tBusy.id}/claim`));

  // At t = 24h, tick queues the idle item for starhold and holds it under the busy hold
  clock.t = t0 + DAY;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.text.includes(tParked.id)).length, 0);
  const heldRow = app.store.inbox.ofTicket(tParked.id).find((r) => r.kind === 'idle');
  assert.ok(heldRow, 'idle item must be queued at 24h');
  assert.equal(heldRow.delivered, null);
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).queued.some((q) => q.status === 'busy' && q.items.some((i) => i.id === heldRow.id)), true);

  // Starhold claims and blocks tParked, then finishes tBusy so the busy hold lifts
  clock.t = t0 + DAY + 10 * MIN;
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tParked.id}/claim`));
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tParked.id}/block`, { reason: 'waiting on Michael' }));
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tBusy.id}/done`, { evidence: 'finished busy work' }));

  // Visible wake queue no longer shows the obsolete idle item even before deliver() runs
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).queued.some((q) => q.items.some((i) => i.id === heldRow.id)), false);

  // Delivery runs: nothing goes out for tParked, and the idle item is settled as obsolete (delivered != null, nudged === 0)
  clock.t = t0 + DAY + 20 * MIN;
  await app.deliver();
  assert.equal(sent.dm.filter((m) => m.text.includes(tParked.id)).length, 0, 'obsolete idle nudge must not be sent');

  const settled = app.store.inbox.ofTicket(tParked.id).find((r) => r.id === heldRow.id);
  assert.equal(settled.delivered, clock.t, 'obsolete idle item must be marked delivered at drop time');
  assert.equal(settled.nudged, 0, 'obsolete idle item must be settled with nudged = 0');
  assert.equal(app.store.inbox.undelivered().some((r) => r.id === heldRow.id), false);
});

test('T284 L3: held idle items dropped when ticket is claimed, noted, or given a worker (even if delivered 25h later)', async () => {
  const { app, as, clock, sent } = rig();
  const t0 = clock.t;

  const tClaimed = ok(app.api(as('router'), 'POST', '/api/tickets', { title: 'claimed later', project: 'alpha', quiet: true })).ticket;
  const tNoted = ok(app.api(as('router'), 'POST', '/api/tickets', { title: 'noted later', project: 'alpha', quiet: true })).ticket;
  const tAssigned = ok(app.api(as('router'), 'POST', '/api/tickets', { title: 'assigned later', project: 'alpha', quiet: true })).ticket;
  const tLate = ok(app.api(as('router'), 'POST', '/api/tickets', { title: 'assigned then 25h delay', project: 'alpha', quiet: true })).ticket;

  clock.t = t0 + 23 * HOUR + 30 * MIN;
  const tBusy = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'busy seat',
    project: 'alpha',
    worker: 'starhold',
    check: { kind: 'human' },
    quiet: true,
  })).ticket;
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tBusy.id}/claim`));

  // Queue all 4 idle items at t = 24h while starhold is busy
  clock.t = t0 + DAY;
  await app.tick();
  const oldIds = [tClaimed, tNoted, tAssigned, tLate].map((tk) => {
    const row = app.store.inbox.ofTicket(tk.id).find((r) => r.kind === 'idle');
    assert.ok(row && row.delivered === null, `expected held idle item for ${tk.id}`);
    return row.id;
  });

  // Touch the first 3 tickets while held
  clock.t = t0 + DAY + 10 * MIN;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${tClaimed.id}/claim`));
  ok(app.api(as('router'), 'POST', `/api/tickets/${tNoted.id}/note`, { text: 'waiting on external check' }));
  ok(app.api(as('router'), 'POST', `/api/tickets/${tAssigned.id}/set`, { fields: { worker: 'bob' }, quiet: true }));

  // Touch tLate at t = 25h (gives it a worker quietly), then wait 25h more so tLate is idle AGAIN at t = 50h!
  clock.t = t0 + DAY + HOUR;
  ok(app.api(as('router'), 'POST', `/api/tickets/${tLate.id}/set`, { fields: { worker: 'bob' }, quiet: true }));

  // Free starhold and deliver at t = 50h (25h after tLate was updated: isIdle(tLate, 50h) is true again,
  // yet the old 24h item predates the 25h event so it must still be dropped!)
  clock.t = t0 + 2 * DAY + 2 * HOUR;
  ok(app.api(as('starhold'), 'POST', `/api/tickets/${tBusy.id}/done`, { evidence: 'done' }));
  sent.dm.length = 0;

  await app.deliver();

  for (const tk of [tClaimed, tNoted, tAssigned, tLate]) {
    assert.equal(
      sent.dm.filter((m) => m.to === 'starhold' && m.text.includes(tk.id)).length,
      0,
      `stale held idle item for ${tk.id} must not be sent`,
    );
  }
  for (const id of oldIds) {
    const row = app.store.inbox.undelivered().find((r) => r.id === id);
    assert.equal(row, undefined, `old idle item ${id} must be settled as obsolete`);
  }
  // Verify settled nudged === 0 for tLate's old item
  const lateRow = app.store.inbox.ofTicket(tLate.id).find((r) => r.id === oldIds[3]);
  assert.equal(lateRow.nudged, 0);
  assert.notEqual(lateRow.delivered, null);
});

test('T284 L2 & L4: still-idle ticket delivers exact same text across worker -> lead -> router chain; RULES stays 12', async () => {
  assert.equal(RULES, 12);
  const { app, as, clock, sent } = rig();
  const t0 = clock.t;

  const tStill = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'really untouched',
    project: 'alpha',
    worker: 'ann',
    quiet: true,
  })).ticket;

  // Ann is busy at 24h so step 0 is held, then ann frees up without touching tStill
  clock.t = t0 + 23 * HOUR + 30 * MIN;
  const tBusy = ok(app.api(as('router'), 'POST', '/api/tickets', {
    title: 'ann busy',
    project: 'alpha',
    worker: 'ann',
    check: { kind: 'human' },
    quiet: true,
  })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${tBusy.id}/claim`));

  clock.t = t0 + DAY;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' && m.text.includes(tStill.id)).length, 0);

  // Ann finishes busy ticket; tStill is STILL idle -> step 0 goes out to ann with exact text
  clock.t = t0 + DAY + 20 * MIN;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${tBusy.id}/done`, { evidence: 'done' }));
  await app.deliver();
  const day1 = sent.dm.filter((m) => m.to === 'ann' && m.text.includes(tStill.id));
  assert.equal(day1.length, 1);
  assert.match(day1[0].text, /is assigned to you and nothing has happened on it for a day\. Claim it, or put a note on/);

  // Day 2: project lead (starhold) hears next
  clock.t = t0 + 2 * DAY;
  await app.tick();
  const day2 = sent.dm.filter((m) => m.to === 'starhold' && m.text.includes(tStill.id));
  assert.equal(day2.length, 1);
  assert.match(day2[0].text, /is assigned to ann, who was told, and nothing has happened on it for 2 days\. Reassign it, or put a note on/);

  // Day 3: foreman (router) hears next
  clock.t = t0 + 3 * DAY;
  await app.tick();
  const day3 = sent.dm.filter((m) => m.to === 'router' && m.text.includes(tStill.id));
  assert.equal(day3.length, 1);
  assert.match(day3[0].text, /is assigned to ann, who was told, and nothing has happened on it for 3 days\. Reassign it, or put a note on/);
});
