/* schedule.test.mjs: Phase 1 scheduled wakes, dated gate tickets, and paced wake queue (E276). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup, stateHash, canonical } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function rig(cfg = {}, extraSeats = []) {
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
    {
      now: () => clock.t,
      fetch: fetchFake,
      log: () => {},
    },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  const seats = [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ...extraSeats.map((s) => [s, 'seat'])];
  for (const [n, r] of seats) tok[n] = app.store.tokens.mint(n, r, clock.t);
  for (const [name, lead] of [['alpha', null], ['beta', 'bob']]) {
    assert.equal(app.api(H, 'POST', '/api/projects', { name, lead, quiet: true }).status, 200);
  }
  const as = (n) => app.store.tokens.verify(tok[n]);
  views.setRefs(app.refHref);
  return { app, clock, as, tok, sent };
}

const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => {
  assert.equal(r.status, status, JSON.stringify(r.body));
  if (code) assert.equal(r.body.code, code);
  return r.body;
};
const homeHtml = (app) => { views.setRefs(app.refHref); return views.home(app.exceptions(), H); };
const ticketHtml = (app, id) => {
  views.setRefs(app.refHref);
  return views.ticket({ ...app.card(app.S.tickets.get(id)), told: app.toldOf(id) }, app.store.eventsOf(id), app.exceptions().at, H);
};

/* --- 1. notBefore parsing, validation, and role enforcement -------------------------------------- */

test('notBefore parsing: accepts strict UTC ISO-8601 and epoch ms, rejects bad values and non-queued edits', () => {
  const { app, as, clock } = rig();
  const futureIso = '2030-01-01T15:00:00Z';
  const offsetIso = '2030-01-01T09:00:00-06:00'; // same instant as 15:00Z
  const expectedMs = Date.UTC(2030, 0, 1, 15, 0, 0);

  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'iso z', project: 'alpha', notBefore: futureIso })).ticket;
  assert.equal(t1.notBefore, expectedMs);

  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'iso offset', project: 'alpha', notBefore: offsetIso })).ticket;
  assert.equal(t2.notBefore, expectedMs);

  const t3 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epoch ms', project: 'alpha', notBefore: expectedMs })).ticket;
  assert.equal(t3.notBefore, expectedMs);

  // Reject timezone-less strings, invalid calendar rollover, out-of-range numbers, wrong types
  for (const bad of ['2030-01-01T15:00:00', '2030-02-30T00:00:00Z', 'not-a-date', 0, 1e16, true, {}]) {
    refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'bad', project: 'alpha', notBefore: bad }), 400, 'bad_request');
  }

  // Clear notBefore with null while queued
  const cleared = ok(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/set`, { fields: { notBefore: null } })).ticket;
  assert.equal(cleared.notBefore, null);

  // Once claimed, notBefore and gate cannot be edited
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1.id}/claim`));
  refused(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/set`, { fields: { notBefore: clock.t + HOUR } }), 409, 'wrong_state');
  refused(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/set`, { fields: { gate: true } }), 409, 'wrong_state');
});

test('permissions: only router (foreman), project lead, or human can set notBefore or gate', () => {
  const { app, as, clock } = rig();
  const when = clock.t + 2 * HOUR;

  // Regular seat refused on open and set for both notBefore and gate
  refused(app.api(as('ann'), 'POST', '/api/tickets', { title: 'seat timed', project: 'alpha', worker: 'ann', notBefore: when }), 403, 'role');
  refused(app.api(as('ann'), 'POST', '/api/tickets', { title: 'seat gate', project: 'alpha', gate: true, notBefore: when }), 403, 'role');
  const own = ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'own', project: 'alpha', worker: 'ann' })).ticket;
  refused(app.api(as('ann'), 'POST', `/api/tickets/${own.id}/set`, { fields: { notBefore: when } }), 403, 'role');

  // Project lead (bob leads beta, not alpha) allowed on beta, refused on alpha
  refused(app.api(as('bob'), 'POST', '/api/tickets', { title: 'wrong proj', project: 'alpha', notBefore: when }), 403, 'role');
  const betaTimed = ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'beta timed', project: 'beta', worker: 'cat', notBefore: when })).ticket;
  assert.equal(betaTimed.notBefore, when);
  const betaGate = ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'beta gate', project: 'beta', gate: true, notBefore: when })).ticket;
  assert.equal(betaGate.gate, true);

  // Router (foreman) and human allowed anywhere
  const routerGate = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'router gate', project: 'alpha', gate: true, notBefore: when })).ticket;
  assert.equal(routerGate.gate, true);
  const humanTimed = ok(app.api(H, 'POST', '/api/tickets', { title: 'human timed', project: 'alpha', worker: 'ann', notBefore: when })).ticket;
  assert.equal(humanTimed.notBefore, when);
});

/* --- 2. notBefore + blockedBy combination, claim refusal, idle clock, and no double-wake --------- */

test('notBefore holds claim and wakes until due, combines with blockedBy in both orders, and delays idle clock', async () => {
  const { app, as, clock, sent } = rig();
  const tOpen = clock.t;
  const tDue = tOpen + 3 * HOUR;

  // Blocker ticket B1 and B2
  const b1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'blocker 1', project: 'alpha', worker: 'cat', check: { kind: 'human' } })).ticket;
  const b2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'blocker 2', project: 'alpha', worker: 'cat', check: { kind: 'human' } })).ticket;

  // T_a: blocker closes BEFORE notBefore -> wakes at notBefore
  const ta = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'blocker first', project: 'alpha', worker: 'ann', blockedBy: [b1.id], notBefore: tDue })).ticket;
  // T_b: notBefore passes BEFORE blocker closes -> wakes when blocker closes (and never twice)
  const tb = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'time first', project: 'alpha', worker: 'bob', blockedBy: [b2.id], notBefore: tDue })).ticket;
  // T_c: standalone notBefore (no blocker)
  const tc = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'standalone', project: 'alpha', worker: 'ann', notBefore: tDue })).ticket;

  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' || m.to === 'bob').length, 0);

  // Claim refused before notBefore; omitted from claimable in /api/me
  refused(app.api(as('ann'), 'POST', `/api/tickets/${tc.id}/claim`), 409, 'not_before');
  const meBefore = ok(app.api(as('ann'), 'GET', '/api/me'));
  assert.ok(!meBefore.claimable.some((x) => x.id === tc.id || x.id === ta.id));

  // Board shows "wakes at" on home and ticket pages
  assert.match(homeHtml(app), /wakes at 2030-01-01 15:00Z/);
  assert.match(ticketHtml(app, tc.id), /Wakes at/);

  // Close B1 at +1h (still 2h before notBefore): T_a must NOT wake yet
  clock.t = tOpen + 1 * HOUR;
  ok(app.api(as('cat'), 'POST', `/api/tickets/${b1.id}/claim`));
  ok(app.api(as('cat'), 'POST', `/api/tickets/${b1.id}/done`, { evidence: 'done' }));
  ok(app.api(H, 'POST', `/api/tickets/${b1.id}/check-result`, { pass: true }));
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 0);

  // Advance to notBefore (+3h): T_a and T_c wake ann; T_b still blocked by B2 so bob is NOT woken
  clock.t = tDue;
  await app.tick();
  const annDms = sent.dm.filter((m) => m.to === 'ann');
  assert.equal(annDms.length, 1);
  assert.match(annDms[0].text, new RegExp(ta.id));
  assert.match(annDms[0].text, new RegExp(tc.id));
  assert.equal(sent.dm.filter((m) => m.to === 'bob').length, 0);

  // Repeated ticks after notBefore do NOT double-wake ann
  clock.t = tDue + 10 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1);

  // Now close B2 at +4h (after T_b's notBefore): bob gets ONE unblocked wake, and next tick does NOT send a second scheduled wake
  clock.t = tDue + 1 * HOUR;
  ok(app.api(as('cat'), 'POST', `/api/tickets/${b2.id}/claim`));
  ok(app.api(as('cat'), 'POST', `/api/tickets/${b2.id}/done`, { evidence: 'done' }));
  ok(app.api(H, 'POST', `/api/tickets/${b2.id}/check-result`, { pass: true }));
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'bob').length, 1);
  assert.match(sent.dm.find((m) => m.to === 'bob').text, new RegExp(tb.id));
  clock.t += 10 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'bob').length, 1);

  // Idle clock: a ticket waiting on a far-future notBefore is NEVER idle; once due, idle starts at notBefore
  const far = tOpen + 5 * DAY;
  const td = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'far future', project: 'alpha', worker: 'ann', notBefore: far })).ticket;
  clock.t = far - 1 * HOUR;
  await app.tick();
  assert.ok(!app.exceptions().idle.some((x) => x.id === td.id));
  clock.t = far + 12 * HOUR;
  await app.tick();
  assert.ok(!app.exceptions().idle.some((x) => x.id === td.id)); // only 12h past notBefore
  clock.t = far + 25 * HOUR;
  await app.tick();
  assert.ok(app.exceptions().idle.some((x) => x.id === td.id)); // >24h past notBefore
});

test('lowering or clearing notBefore or removing a gate blocker via set wakes a waiting ticket right away', async () => {
  const { app, as, clock, sent } = rig();
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'moved up', project: 'alpha', worker: 'ann', notBefore: clock.t + 5 * HOUR })).ticket;
  const g = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'gate', project: 'alpha', gate: true, notBefore: clock.t + 5 * HOUR })).ticket;
  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'behind gate', project: 'alpha', worker: 'cat', blockedBy: [g.id] })).ticket;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' || m.to === 'cat').length, 0);

  ok(app.api(as('lead'), 'POST', `/api/tickets/${t1.id}/set`, { fields: { notBefore: null } }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t2.id}/set`, { fields: { blockedBy: [] } }));
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1);
  assert.match(sent.dm.find((m) => m.to === 'ann').text, new RegExp(t1.id));
  assert.equal(sent.dm.filter((m) => m.to === 'cat').length, 1);
  assert.match(sent.dm.find((m) => m.to === 'cat').text, new RegExp(t2.id));
});

/* --- 3. Gate tickets, chained gates, reopen, cancel ---------------------------------------------- */

test('gate tickets: invariants, self-close at notBefore, chained gates, cancel and reopen', async () => {
  const { app, as, clock, sent } = rig();
  const t1 = clock.t + 1 * HOUR;
  const t2 = clock.t + 2 * HOUR;

  // Invalid gate shapes refused
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'no time', project: 'alpha', gate: true }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'with worker', project: 'alpha', gate: true, notBefore: t1, worker: 'ann' }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic gate', project: 'alpha', gate: true, notBefore: t1, epic: true }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'goal gate', project: 'alpha', gate: true, notBefore: t1, goal: { text: 'g', limits: ['a'] } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'rev gate', project: 'alpha', gate: true, notBefore: t1, reviewer: 'bob' }), 400, 'bad_request');

  // Valid gate has no "has no check" warning and cannot be claimed or reassigned
  const g1Res = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Claude budget resets 12-07 02:00Z', project: 'alpha', gate: true, notBefore: t1 }));
  assert.equal(g1Res.warning, undefined);
  const g1 = g1Res.ticket;
  refused(app.api(as('ann'), 'POST', `/api/tickets/${g1.id}/claim`), 409, 'is_gate');
  refused(app.api(as('lead'), 'POST', `/api/tickets/${g1.id}/reassign`, { to: 'ann' }), 409, 'is_gate');
  assert.ok(!ok(app.api(as('ann'), 'GET', '/api/me')).claimable.some((x) => x.id === g1.id));

  // Chained gate G2 blocked by G1, plus work ticket W blocked by G2
  const g2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second gate', project: 'alpha', gate: true, notBefore: t1, blockedBy: [g1.id] })).ticket;
  const w = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'downstream work', project: 'alpha', worker: 'ann', blockedBy: [g2.id] })).ticket;

  // Before t1, neither gate closes
  clock.t = t1 - MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(g1.id).state, 'queued');
  assert.equal(app.S.tickets.get(g2.id).state, 'queued');
  assert.equal(sent.dm.length, 0);

  // At t1, G1 and G2 both close in one tick and wake ann for W
  clock.t = t1;
  await app.tick();
  assert.equal(app.S.tickets.get(g1.id).state, 'checked_done');
  assert.equal(app.S.tickets.get(g1.id).closedHow, 'gate');
  assert.equal(app.S.tickets.get(g2.id).state, 'checked_done');
  assert.equal(app.S.tickets.get(g2.id).closedHow, 'gate');
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1);
  assert.match(sent.dm[0].text, new RegExp(`${w.id}.*gate ${g2.id}`));
  assert.match(ticketHtml(app, g1.id), /gate opened on schedule/);

  // Reopening a closed gate clears gate & notBefore so tick() does not immediately re-close it
  ok(app.api(H, 'POST', `/api/tickets/${g1.id}/reopen`, { note: 'reopened manually' }));
  clock.t += 5 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(g1.id).state, 'queued');
  assert.equal(app.S.tickets.get(g1.id).gate, false);
  assert.equal(app.S.tickets.get(g1.id).notBefore, null);

  // Canceling a gate surfaces downstream ticket in deadBlocked
  const g3 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'canceled gate', project: 'alpha', gate: true, notBefore: t2 })).ticket;
  const w3 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'blocked on canceled', project: 'alpha', worker: 'bob', blockedBy: [g3.id] })).ticket;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${g3.id}/cancel`, { reason: 'no longer needed' }));
  assert.ok(app.exceptions().deadBlocked.some((x) => x.id === w3.id));
});

/* --- 4. 50-ticket cascade pacing test (no flood, priority order, busy seat, visible queue) ------- */

test('cascade pacing: one gate frees 50 tickets across 18 seats with no flood, priority order, busy-seat hold, and visible queue', async () => {
  const seatNames = Array.from({ length: 18 }, (_, i) => `s${String(i + 1).padStart(2, '0')}`);
  const { app, as, clock, sent } = rig(
    {
      projects: ['urgent', 'normal', 'low'],
      wakeGapMinutes: 1,
      wakeRoomPerMinute: 6,
      wakeRoomWindowSeconds: 60,
      wakeSettleSeconds: 0,
      wakeMaxItemsPerDm: 10,
    },
    seatNames,
  );
  for (const name of ['urgent', 'normal', 'low']) {
    ok(app.api(H, 'POST', '/api/projects', { name, lead: null }));
  }

  const gateAt = clock.t + 30 * MIN;

  // s01 is BUSY: holds an active non-stale claimed ticket
  const busyTicket = ok(app.api(as('lead'), 'POST', '/api/tickets', {
    title: 'active work on s01', project: 'urgent', worker: 's01', check: { kind: 'human' },
  })).ticket;
  ok(app.api(as('s01'), 'POST', `/api/tickets/${busyTicket.id}/claim`));
  // Drain the initial assignment wake for busyTicket before starting the cascade test
  await app.tick();
  sent.dm.length = 0;

  // Open 1 dated gate ticket
  const gate = ok(app.api(as('lead'), 'POST', '/api/tickets', {
    title: 'Claude budget resets 12-07 02:00Z', project: 'urgent', gate: true, notBefore: gateAt,
  })).ticket;

  // Open 50 tickets all blockedBy the gate (WITHOUT quiet: true, proving gate-blocked tickets stay quiet until gate opens):
  // - s01..s06 (6 seats) have urgent tickets (s01 is busy, so s02..s06 = 5 non-busy urgent seats)
  // - s07..s12 (6 seats) have normal tickets, with s12's ticket blocking 2 extra open tickets (highest leverage in normal!)
  // - s13..s18 (6 seats) have low tickets
  // Total: 50 tickets distributed across s01..s18 (first 14 seats get 3 each = 42, last 4 seats get 2 each = 8 -> 50 total)
  const cascadeIds = [];
  const bySeat = new Map(seatNames.map((s) => [s, []]));
  const projectForSeat = (idx) => (idx < 6 ? 'urgent' : idx < 12 ? 'normal' : 'low');

  for (let i = 0; i < 50; i++) {
    const seatIdx = i % seatNames.length;
    const seat = seatNames[seatIdx];
    const project = projectForSeat(seatIdx);
    const t = ok(app.api(as('lead'), 'POST', '/api/tickets', {
      title: `cascade work #${i + 1}`,
      project,
      worker: seat,
      blockedBy: [gate.id],
    })).ticket;
    cascadeIds.push(t.id);
    bySeat.get(seat).push(t.id);
  }
  assert.equal(cascadeIds.length, 50);

  // Give s12's first ticket downstream unblock leverage (2 open tickets blocked on it) so it wins the 6th slot in minute 0!
  const s12Top = bySeat.get('s12')[0];
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'dep 1 on s12', project: 'normal', worker: 'ann', blockedBy: [s12Top] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'dep 2 on s12', project: 'normal', worker: 'ann', blockedBy: [s12Top] }));

  // Before gateAt: nothing closed, no DMs sent
  clock.t = gateAt - 5 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get(gate.id).state, 'queued');
  assert.equal(sent.dm.length, 0);

  // Minute 0: gate fires and releases all 50 tickets at once!
  clock.t = gateAt;
  await app.tick();
  assert.equal(app.S.tickets.get(gate.id).state, 'checked_done');

  // 1. Room-wide cap enforced: at most 6 DMs sent in minute 0 (no flood!)
  const min0 = sent.dm.filter((m) => m.at === gateAt);
  assert.equal(min0.length, 6, `expected 6 DMs at minute 0, got ${min0.length}`);

  // 2. Priority order + busy-seat suppression:
  //    - s01 (busy!) MUST NOT be woken for new work even though its tickets are in 'urgent'
  //    - s02..s06 (all 5 non-busy urgent seats) MUST be woken first
  //    - s12 (normal project, 2 downstream blockers) MUST win the 6th slot over s07..s11!
  const min0Seats = min0.map((m) => m.to);
  assert.ok(!min0Seats.includes('s01'), 'busy seat s01 must not be woken for new work');
  assert.deepEqual(min0Seats.slice(0, 5), ['s02', 's03', 's04', 's05', 's06']);
  assert.equal(min0Seats[5], 's12', 'highest-leverage ticket in normal project should take slot #6');

  // 3. Visible wake queue on /api/wakes, exceptions().wakeQueue, and Home HTML
  const wq = ok(app.api(H, 'GET', '/api/wakes'));
  assert.equal(wq.roomCap, 6);
  assert.equal(wq.roomUsed, 6);
  assert.ok(wq.queued.length >= 12); // remaining 11 non-busy seats + s01 busy
  assert.equal(wq.queued[0].position, 1);
  const s01Entry = wq.queued.find((e) => e.seat === 's01');
  assert.ok(s01Entry && s01Entry.status === 'busy', 's01 should appear in queue as busy');
  const pacedEntry = wq.queued.find((e) => e.seat === 's07');
  assert.ok(pacedEntry && pacedEntry.status === 'paced_room', 's07 should appear in queue as paced_room');
  // Regular seat cannot view room-wide /api/wakes
  refused(app.api(as('ann'), 'GET', '/api/wakes'), 403, 'role');
  // Home HTML renders Wake queue panel with order & statuses
  const html = homeHtml(app);
  assert.match(html, /Wake queue/);
  assert.match(html, /#1/);
  assert.match(html, /seat busy/);
  assert.match(html, /paced \(room cap\)/);

  // 4. Urgent human note (tier 0) STILL reaches busy seat s01 while its new-work wakes stay held
  ok(app.api(H, 'POST', `/api/tickets/${busyTicket.id}/note`, { text: 'pause after this step' }));

  // Step minute-by-minute so the remaining 11 non-busy seats + s01's urgent note drain under pacing
  for (let step = 1; step <= 4; step++) {
    clock.t = gateAt + step * MIN;
    await app.tick();
  }

  // Verify urgent note reached s01 on minute 1 (tier 0 jumped ahead of tier 2 normal/low!),
  // AND none of s01's cascade tickets were included in that DM!
  const s01Urgent = sent.dm.filter((m) => m.to === 's01');
  assert.equal(s01Urgent.length, 1);
  assert.equal(s01Urgent[0].at, gateAt + 1 * MIN);
  assert.match(s01Urgent[0].text, /pause after this step/);
  for (const cid of bySeat.get('s01')) {
    assert.ok(!s01Urgent[0].text.includes(cid), `busy seat s01 should not get cascade ticket ${cid} yet`);
  }

  // Verify every non-busy seat (s02..s18) received every single one of its cascade tickets
  for (const seat of seatNames) {
    if (seat === 's01') continue;
    const dms = sent.dm.filter((m) => m.to === seat);
    assert.equal(dms.length, 1, `expected 1 bundled DM for ${seat}, got ${dms.length}`);
    for (const cid of bySeat.get(seat)) {
      assert.ok(dms[0].text.includes(cid), `${seat} DM missing ${cid}`);
    }
  }

  // Verify pacing invariants across the ENTIRE delivery timeline:
  //   (a) Never more than 6 DMs in any 60-second window (room cap)
  //   (b) Never more than 1 DM to the same seat within 60 seconds (per-seat gap)
  for (const m of sent.dm) {
    const inWindow = sent.dm.filter((x) => x.at > m.at - 60 * 1000 && x.at <= m.at);
    assert.ok(inWindow.length <= 6, `room flood detected at ${m.at}: ${inWindow.length} DMs in 60s window`);
    const sameSeat = inWindow.filter((x) => x.to === m.to);
    assert.equal(sameSeat.length, 1, `seat flood detected for ${m.to} at ${m.at}`);
  }

  // 5. Now s01 finishes its claimed ticket (no longer busy) -> its queued cascade tickets finally deliver!
  ok(app.api(as('s01'), 'POST', `/api/tickets/${busyTicket.id}/done`, { evidence: 'finished active task' }));
  clock.t = gateAt + 6 * MIN;
  await app.tick();
  const s01After = sent.dm.filter((m) => m.to === 's01');
  assert.equal(s01After.length, 2);
  for (const cid of bySeat.get('s01')) {
    assert.ok(s01After[1].text.includes(cid), `freed seat s01 DM missing ${cid}`);
  }

  // Every one of the 50 cascade tickets has now been delivered in a DM, and wakeQueue is empty
  const allText = sent.dm.map((m) => m.text).join('\n');
  for (const cid of cascadeIds) assert.ok(allText.includes(cid), `cascade ticket ${cid} was never delivered`);
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).queued.length, 0);
});

/* --- 5. Obsolete wake pruning, stale-lease not busy, rules 12 backup/restore, and MCP ------------ */

test('a seat whose claimed lease has gone stale is not treated as busy forever', async () => {
  const { app, as, clock, sent } = rig();
  const tBusy = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'will go stale', project: 'alpha', worker: 'ann', check: { kind: 'human' } })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${tBusy.id}/claim`));
  await app.tick();
  sent.dm.length = 0;

  // Open a dated gate 20m out while ann's lease is active: ann stays busy and does not get woken at +20m
  const gateAt = clock.t + 20 * MIN;
  const g = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'gate', project: 'alpha', gate: true, notBefore: gateAt })).ticket;
  const tNext = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'next', project: 'alpha', worker: 'ann', blockedBy: [g.id] })).ticket;

  clock.t = gateAt;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).queued.find((e) => e.seat === 'ann').status, 'busy');

  // Once ann's 60m lease expires (stale), ann is no longer considered actively busy and receives queued work
  clock.t += 45 * MIN;
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'ann' && m.text.includes(tNext.id)));
});

test('obsolete work-start wakes for tickets canceled while waiting in the paced queue are pruned without sending', async () => {
  const { app, as, clock, sent } = rig({ wakeRoomPerMinute: 1, wakeGapMinutes: 1 });
  const gateAt = clock.t + HOUR;
  const g = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'gate', project: 'alpha', gate: true, notBefore: gateAt })).ticket;
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', project: 'alpha', worker: 'ann', blockedBy: [g.id], quiet: true })).ticket;
  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', project: 'alpha', worker: 'bob', blockedBy: [g.id], quiet: true })).ticket;

  clock.t = gateAt;
  await app.tick();
  assert.equal(sent.dm.length, 1);
  assert.equal(sent.dm[0].to, 'ann');

  // Cancel t2 quietly while its unblocked wake is sitting in the paced queue waiting for minute +1
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t2.id}/cancel`, { reason: 'superseded', quiet: true }));
  clock.t = gateAt + 2 * MIN;
  await app.tick();
  assert.equal(sent.dm.length, 1, 'obsolete work-start wake for canceled ticket should be pruned');
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).queued.length, 0);
});

test('rules 12 backup, verify, restore, and MCP muster_open / muster_set', async () => {
  assert.ok(RULES >= 12);
  const { app, as, clock } = rig();
  const due = clock.t + HOUR;

  // MCP muster_open with gate + notBefore (allowed for foreman, refused for regular seat)
  const denied = mcpHandle(app, as('ann'), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'muster_open', arguments: { title: 'nope', project: 'alpha', notBefore: due } },
  });
  assert.equal(denied.result.isError, true);

  const openedGate = mcpHandle(app, as('lead'), {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'muster_open', arguments: { title: 'mcp gate', project: 'alpha', gate: true, notBefore: new Date(due).toISOString() } },
  });
  assert.equal(openedGate.result.isError, false);
  const gId = JSON.parse(openedGate.result.content[0].text).ticket.id;

  // Open a normal ticket without notBefore/gate (must omit both from canonical state) and a timed ticket via muster_set
  const plain = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', project: 'alpha', worker: 'ann' })).ticket;
  assert.equal(canonical(app.S.tickets.get(plain.id)).includes('"notBefore"'), false);
  assert.equal(canonical(app.S.tickets.get(plain.id)).includes('"gate"'), false);

  const timed = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'timed', project: 'alpha', worker: 'bob', blockedBy: [gId] })).ticket;
  const setRes = mcpHandle(app, as('lead'), {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'muster_set', arguments: { id: timed.id, fields: { notBefore: due + HOUR } } },
  });
  assert.equal(setRes.result.isError, false);

  // Trigger gate_close
  clock.t = due;
  await app.tick();
  assert.equal(app.S.tickets.get(gId).state, 'checked_done');
  assert.equal(app.S.tickets.get(gId).closedHow, 'gate');

  // Export, verify, and restore under rules >= 12
  const b = exportBackup(app.store, clock.t);
  assert.ok(b.text.startsWith(`{"muster_backup":3,"rules":${RULES},`));
  const v = verifyBackup(b.text);
  assert.equal(v.ok, true, v.reason);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(b.text, fresh).ok, true);
  for (const [id, t] of app.S.tickets) assert.deepEqual(fresh.S.tickets.get(id), t, id);

  // Rules 12 fingerprint differs from rules 11 when notBefore / gate are present
  assert.notEqual(stateHash(app.S, 11), stateHash(app.S, 12));
  assert.match(verifyBackup(b.text.replace(`"rules":${RULES}`, '"rules":11')).reason, /replayed state does not match/);
});

/* --- 6. Blind review regression tests (M1, M3, M4, M5) ------------------------------------------- */

test('review M1: Tier 0 urgent wakes bypass wakeSettleSeconds and deliver immediately', async () => {
  const { app, as, clock, sent } = rig({ wakeSettleSeconds: 45 });
  const tNormal = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'normal', project: 'alpha', worker: 'ann' })).ticket;
  const tUrgent = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'urgent', project: 'alpha', worker: 'bob' })).ticket;
  ok(app.api(H, 'POST', `/api/tickets/${tUrgent.id}/note`, { text: 'stop and read now' }));

  // At t = 0 (inside 45s settle window): bob's Tier 0 'said' goes out immediately; ann's Tier 2 'assigned' settles
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'bob' && /stop and read now/.test(m.text)).length, 1);
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 0);

  // After 45s settle passes, ann's Tier 2 wake delivers
  clock.t += 45 * 1000;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' && m.text.includes(tNormal.id)).length, 1);
});

test('review M3: gate tickets refuse check and blind: true on both open and set', () => {
  const { app, as, clock } = rig();
  const when = clock.t + HOUR;
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'checked gate', project: 'alpha', gate: true, notBefore: when, check: { kind: 'human' } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'blind gate', project: 'alpha', gate: true, notBefore: when, blind: true }), 400, 'bad_request');

  const g = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ok gate', project: 'alpha', gate: true, notBefore: when })).ticket;
  refused(app.api(as('lead'), 'POST', `/api/tickets/${g.id}/set`, { fields: { check: { kind: 'human' } } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', `/api/tickets/${g.id}/set`, { fields: { blind: true } }), 400, 'bad_request');
});

test('review M4: failed DM sends do not consume wakeRoomPerMinute room slots', async () => {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = [];
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      const body = JSON.parse(init.body);
      if (body.to === 'ann') return { ok: false, status: 400 }; // ann fails at the hub
      sent.push({ ...body, at: clock.t });
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200 };
  };
  const app = makeApp(
    { chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' }, wakeSettleSeconds: 0, wakeGapMinutes: 1, wakeRoomPerMinute: 1, wakeRoomWindowSeconds: 60 },
    { now: () => clock.t, fetch: fetchFake, log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  const as = (n) => app.store.tokens.verify(tok[n]);
  ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null, quiet: true }));

  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for failing ann', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for healthy bob', project: 'alpha', worker: 'bob' }));

  // First tick tries ann (fails), must NOT burn the 1 room slot; next tick at same timestamp immediately delivers bob!
  await app.tick();
  assert.equal(sent.length, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/wakes')).roomUsed, 0);
  await app.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'bob');
});

test('review M5: second readers are held until notBefore or gate opens, then woken once', async () => {
  const { app, as, clock, sent } = rig();
  const due = clock.t + 2 * HOUR;
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'future read', project: 'alpha', worker: 'ann', readers: ['cat'], notBefore: due })).ticket;
  const g = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'gate', project: 'alpha', gate: true, notBefore: due })).ticket;
  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'gated read', project: 'alpha', worker: 'bob', readers: ['cat'], blockedBy: [g.id] })).ticket;

  // Before due: cat receives zero read wakes
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'cat').length, 0);

  // At due: cat receives read wakes for both t1 and t2
  clock.t = due;
  await app.tick();
  const catDms = sent.dm.filter((m) => m.to === 'cat');
  assert.equal(catDms.length, 1);
  assert.match(catDms[0].text, new RegExp(t1.id));
  assert.match(catDms[0].text, new RegExp(t2.id));
});
