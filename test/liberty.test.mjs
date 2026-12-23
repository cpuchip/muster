import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { RULES } from '../src/state.mjs';
import { exportBackup } from '../src/backup.mjs';
import { parseLibertyConfig, selectLibertySeats } from '../src/liberty.mjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function rig(cfg = {}, { startAt = Date.UTC(2026, 11, 21, 20, 0, 0), db = ':memory:' } = {}) {
  const clock = { t: startAt };
  const sent = { dm: [], ntfy: [] };
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      sent.dm.push({ ...JSON.parse(init.body), at: clock.t });
      return { ok: true, status: 200 };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.ntfy.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const logs = [];
  const app = makeApp({
    db,
    publicUrl: 'http://board.example',
    projects: ['alpha'],
    ntfy: { url: 'https://ntfy.example', topic: 'test' },
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' },
    wakeSettleSeconds: 0,
    wakeGapMinutes: 0,
    wakeRoomPerMinute: 20,
    unansweredMinutes: 30,
    ...cfg,
  }, {
    now: () => clock.t,
    fetch: fetchFake,
    log: (m) => logs.push(String(m)),
  });
  return { app, clock, sent, logs };
}

test('T433 parseLibertyConfig: off by default, fails fast on typos/bad settings, validates valid config', () => {
  assert.equal(parseLibertyConfig({}).enabled, false);
  assert.equal(parseLibertyConfig({ liberty: null }).enabled, false);
  assert.equal(parseLibertyConfig({ liberty: false }).enabled, false);
  assert.equal(parseLibertyConfig({ liberty: { enabled: false } }).enabled, false);
  assert.equal(parseLibertyConfig({ liberty: { enabled: false, at: '21:00', tz: 'America/Chicago' } }).enabled, false);
  assert.throws(() => parseLibertyConfig({ liberty: { enabled: false, at: '99:00' } }), /at/i);

  const ok = parseLibertyConfig({ liberty: { at: '21:00', tz: 'America/Chicago' } });
  assert.equal(ok.enabled, true);
  assert.equal(ok.targetMinute, 21 * 60);
  assert.equal(ok.windowHours, 18);
  assert.equal(ok.cooldownHours, 2);
  assert.deepEqual(ok.exclude, []);
  assert.ok(ok.brief.length > 40);

  assert.throws(() => parseLibertyConfig({ libery: { at: '21:00', tz: 'UTC' } }), /spelled liberty/i);
  assert.throws(() => parseLibertyConfig({ liberty: '21:00' }), /object/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', bogus: 1 } }), /unknown/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '25:00', tz: 'UTC' } }), /at/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'Mars/Olympus' } }), /tz/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', windowHours: 0 } }), /windowHours/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', windowHours: 25 } }), /windowHours/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', cooldownHours: 0 } }), /cooldownHours/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', cooldownHours: -1 } }), /cooldownHours/i);
  assert.throws(() => parseLibertyConfig({ liberty: { at: '21:00', tz: 'UTC', exclude: ['bad seat!'] } }), /exclude/i);
});

test('T433 qualification: 18h board events or hub speech, no cap, excludes non-workers/non-seats, no lease/follow-up, busy-safe', async () => {
  // 2026-12-21 in America/Chicago is CST (UTC-6), so 21:00 CST = 2026-12-22 03:00:00Z
  const { app, clock, sent } = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18, exclude: ['excl'] },
  }, { startAt: Date.UTC(2026, 11, 21, 18, 0, 0) }); // 12:00 CST

  const leadTok = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  assert.equal(app.api(leadTok, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);

  // 8 seats that will qualify (7 via ticket work + 1 via hub speech), proving no cap
  const workers = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
  const toks = {};
  for (const name of [...workers, 'hubtalk', 'idle1', 'hbonly', 'ackonly', 'assignedonly', 'excl', 'revoked']) {
    toks[name] = app.store.tokens.verify(app.store.tokens.mint(name, 'seat', clock.t));
  }
  const colTok = app.store.tokens.verify(app.store.tokens.mint('hubcol', 'collector', clock.t));
  app.store.tokens.mint('stage', 'viewer', clock.t);
  app.store.tokens.mint('rep', 'reporter', clock.t);
  app.store.tokens.revoke('revoked', clock.t);

  // s1..s7 work tickets at 15:00 CST (21:00Z, 6h before 21:00 CST wake). Keep s1 claimed (busy!) at 21:00 CST.
  clock.t = Date.UTC(2026, 11, 21, 21, 0, 0); // 15:00 CST
  for (const name of workers) {
    const tid = app.api(leadTok, 'POST', '/api/tickets', { title: `work ${name}`, project: 'alpha', worker: name }).body.ticket.id;
    assert.equal(app.api(toks[name], 'POST', `/api/tickets/${tid}/claim`).status, 200);
    if (name === 's1') {
      assert.equal(app.api(toks[name], 'POST', `/api/tickets/${tid}/heartbeat`, { hours: 12 }).status, 200);
    } else {
      assert.equal(app.api(toks[name], 'POST', `/api/tickets/${tid}/note`, { text: 'progress' }).status, 200);
    }
  }
  // excl also worked, but is in exclude list
  const tExcl = app.api(leadTok, 'POST', '/api/tickets', { title: 'excl work', project: 'alpha', worker: 'excl' }).body.ticket.id;
  assert.equal(app.api(toks.excl, 'POST', `/api/tickets/${tExcl}/claim`).status, 200);
  // assignedonly has a ticket assigned by foreman, never touched by assignedonly
  app.api(leadTok, 'POST', '/api/tickets', { title: 'untouched', project: 'alpha', worker: 'assignedonly' });
  // hbonly only heartbeats and reads /api/me
  assert.equal(app.api(toks.hbonly, 'POST', '/api/heartbeat', {}).status, 200);
  assert.equal(app.api(toks.hbonly, 'GET', '/api/me').status, 200);

  // hub snapshot at 20:30 CST (2026-12-22 02:30Z): hubtalk sent a DM at 22:00Z (16:00 CST), ackonly only sent an ack (kind 1)
  clock.t = Date.UTC(2026, 11, 22, 2, 30, 0);
  const hubRes = app.api(colTok, 'POST', '/api/hub', {
    v: 1,
    at: clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['hubtalk', 'ackonly', 's1', 'muster'],
    hours: [
      { h: Date.UTC(2026, 11, 21, 22, 0, 0), e: [[0, 2, 0, 1], [1, 2, 1, 3], [1, 3, 0, 1]] },
    ],
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 5, lastId: 5, lastAt: clock.t },
    skipped: {},
  });
  assert.equal(hubRes.status, 200);

  // At 20:59 CST (02:59Z), liberty must NOT have fired yet
  clock.t = Date.UTC(2026, 11, 22, 2, 59, 0);
  await app.tick();
  assert.equal(sent.dm.filter((m) => /Liberty time:/i.test(m.text)).length, 0);

  // At 21:00 CST (03:00Z), liberty queues for lead + s1..s7 + hubtalk (9 seats, no cap!), and nobody else
  // (s2..s7 just received a stale nudge at 02:59Z so their per-seat wakeGap paces delivery by 3 min)
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await app.tick();
  clock.t = Date.UTC(2026, 11, 22, 3, 4, 0);
  await app.tick();
  const libDms = sent.dm.filter((m) => /Liberty time:/i.test(m.text));
  const recipients = libDms.map((m) => m.to).sort();
  assert.deepEqual(recipients, ['hubtalk', 'lead', 's1', 's2', 's3', 's4', 's5', 's6', 's7']);
  for (const m of libDms) {
    assert.ok(!m.text.includes('the ticket is the record'), 'liberty DM has no ticket footer');
    assert.match(m.text, /No reply needed\./);
  }

  // No follow-up unanswered wake to foreman 45 minutes later for any liberty wake (hubtalk had ONLY liberty)
  sent.dm.length = 0;
  clock.t += 45 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'lead' && /hubtalk|liberty/i.test(m.text)).length, 0);
  const hubInbox = app.store.inbox.ofSeat('hubtalk', 10).filter((r) => r.kind === 'liberty');
  assert.equal(hubInbox.length, 1);
  assert.equal(hubInbox[0].nudged, 0, 'liberty wake is settled with no router nudge');

  // Disabled liberty config never fires
  const off = rig({ liberty: { enabled: false, at: '21:00', tz: 'America/Chicago' } }, { startAt: Date.UTC(2026, 11, 22, 3, 0, 0) });
  const offLead = off.app.store.tokens.verify(off.app.store.tokens.mint('lead', 'foreman', off.clock.t));
  off.app.api(offLead, 'POST', '/api/projects', { name: 'alpha', lead: null });
  await off.app.tick();
  assert.equal(off.sent.dm.length, 0);
});

test('T433 non-recursivity: liberty-only activity never qualifies a seat for the next day (18h window AND cooldown)', async () => {
  // Day 1: 2026-12-21, 21:00 CST = 2026-12-22 03:00:00Z
  const { app, clock, sent } = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) }); // Day 1 14:00 CST

  const leadTok = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  const annTok = app.store.tokens.verify(app.store.tokens.mint('ann', 'seat', clock.t));
  const colTok = app.store.tokens.verify(app.store.tokens.mint('hubcol', 'collector', clock.t));
  app.api(leadTok, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tid = app.api(leadTok, 'POST', '/api/tickets', { title: 'day 1 work', project: 'alpha', worker: 'ann' }).body.ticket.id;
  app.api(annTok, 'POST', `/api/tickets/${tid}/claim`);
  app.api(annTok, 'POST', `/api/tickets/${tid}/heartbeat`, { hours: 12 });
  app.api(annTok, 'POST', `/api/tickets/${tid}/note`, { text: 'worked on day 1' });

  // Day 1 21:00 CST -> ann gets liberty
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await app.tick();
  assert.deepEqual(sent.dm.filter((m) => /Liberty time:/i.test(m.text)).map((m) => m.to).sort(), ['ann', 'lead']);

  // Day 1 21:20 CST (during liberty): ann reacts with heartbeat, inbox ack, a hub DM, AND even a board note/ask!
  clock.t = Date.UTC(2026, 11, 22, 3, 20, 0);
  app.api(annTok, 'POST', '/api/heartbeat', {});
  const pending = app.api(annTok, 'GET', '/api/inbox').body.items;
  if (pending.length) app.api(annTok, 'POST', '/api/inbox/ack', { upTo: pending.at(-1).id });
  app.api(annTok, 'POST', `/api/tickets/${tid}/note`, { text: 'liberty tool idea' });
  app.api(colTok, 'POST', '/api/hub', {
    v: 1,
    at: clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['ann', 'lead'],
    hours: [{ h: Date.UTC(2026, 11, 22, 3, 0, 0), e: [[0, 1, 0, 2]] }],
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 2, lastId: 2, lastAt: clock.t },
    skipped: {},
  });

  // Day 2 14:00 CST: ann only sends a heartbeat (no real work)
  clock.t = Date.UTC(2026, 11, 22, 20, 0, 0);
  app.api(annTok, 'POST', '/api/heartbeat', {});

  // Day 2 21:00 CST (2026-12-23 03:00Z): ann's only activity was from Day 1's liberty -> NOT woken again!
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await app.tick();
  assert.equal(app.store.inbox.ofSeat('ann', 50).filter((x) => x.kind === 'liberty' && x.at === clock.t).length, 0, 'liberty must not be recursive');

  // Day 3 15:00 CST: ann does real work -> Day 3 21:00 CST: ann qualifies again!
  clock.t = Date.UTC(2026, 11, 23, 21, 0, 0);
  app.api(annTok, 'POST', `/api/tickets/${tid}/heartbeat`, { hours: 12 });
  app.api(annTok, 'POST', `/api/tickets/${tid}/note`, { text: 'real day 3 work' });
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 24, 3, 0, 0);
  await app.tick();
  assert.deepEqual(sent.dm.filter((m) => /Liberty time:/i.test(m.text)).map((m) => m.to), ['ann']);

  // Cooldown check even if windowHours is 24: activity 20 min after Day 3 liberty still excluded by 2h cooldown
  const r24 = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 24, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) });
  const l24 = r24.app.store.tokens.verify(r24.app.store.tokens.mint('lead', 'foreman', r24.clock.t));
  const a24 = r24.app.store.tokens.verify(r24.app.store.tokens.mint('ann', 'seat', r24.clock.t));
  r24.app.api(l24, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const t24 = r24.app.api(l24, 'POST', '/api/tickets', { title: 'w', project: 'alpha', worker: 'ann' }).body.ticket.id;
  r24.app.api(a24, 'POST', `/api/tickets/${t24}/claim`);
  r24.app.api(a24, 'POST', `/api/tickets/${t24}/heartbeat`, { hours: 12 });
  r24.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await r24.app.tick();
  assert.equal(r24.sent.dm.filter((m) => m.to === 'ann' && /Liberty time:/i.test(m.text)).length, 1);
  // 20 min after liberty, ann writes a note inside cooldown
  r24.clock.t = Date.UTC(2026, 11, 22, 3, 20, 0);
  r24.app.api(a24, 'POST', `/api/tickets/${t24}/note`, { text: 'liberty spillover' });
  r24.sent.dm.length = 0;
  r24.clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await r24.app.tick();
  assert.equal(r24.app.store.inbox.ofSeat('ann', 50).filter((x) => x.kind === 'liberty' && x.at === r24.clock.t).length, 0, 'cooldown blocks liberty-window recursion even at windowHours 24');

  // Non-aligned tick (:15s) does not drop hub speech inside the first hour of the 18h window (03:55 -> bucket 03:00Z, tick at 21:00:15 CST = 03:00:15Z)
  const rHub = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18 },
  }, { startAt: Date.UTC(2026, 11, 21, 9, 55, 0) }); // 03:55 CST
  const hSeat = rHub.app.store.tokens.verify(rHub.app.store.tokens.mint('early', 'seat', rHub.clock.t));
  const hCol = rHub.app.store.tokens.verify(rHub.app.store.tokens.mint('col', 'collector', rHub.clock.t));
  assert.ok(hSeat);
  rHub.clock.t = Date.UTC(2026, 11, 22, 2, 50, 0);
  assert.equal(rHub.app.api(hCol, 'POST', '/api/hub', {
    v: 1,
    at: rHub.clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['early', 'peer'],
    hours: [{ h: Date.UTC(2026, 11, 21, 9, 0, 0), e: [[0, 1, 0, 1]] }], // 03:00-03:59 CST
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 1, lastId: 1, lastAt: rHub.clock.t },
    skipped: {},
  }).status, 200);
  rHub.clock.t = Date.UTC(2026, 11, 22, 3, 0, 15); // 21:00:15 CST
  await rHub.app.tick();
  assert.deepEqual(rHub.sent.dm.filter((m) => /Liberty time:/i.test(m.text)).map((m) => m.to), ['early']);

  // Pull-only inbox (no chillacks): acking a liberty wake hours later anchors cooldown at acked timestamp
  const rPull = rig({
    chillacks: null,
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 24, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) });
  const lPull = rPull.app.store.tokens.verify(rPull.app.store.tokens.mint('lead', 'foreman', rPull.clock.t));
  const aPull = rPull.app.store.tokens.verify(rPull.app.store.tokens.mint('ann', 'seat', rPull.clock.t));
  rPull.app.api(lPull, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tPull = rPull.app.api(lPull, 'POST', '/api/tickets', { title: 'w', project: 'alpha', worker: 'ann' }).body.ticket.id;
  rPull.app.api(aPull, 'POST', `/api/tickets/${tPull}/claim`);
  rPull.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await rPull.app.tick();
  // Seat polls and acks liberty 5h later, then writes a note 20m after ack -> still inside cooldown!
  rPull.clock.t = Date.UTC(2026, 11, 22, 8, 0, 0);
  const pullItems = rPull.app.api(aPull, 'GET', '/api/inbox').body.items;
  assert.equal(pullItems.filter((x) => x.kind === 'liberty').length, 1);
  rPull.app.api(aPull, 'POST', '/api/inbox/ack', { upTo: pullItems.at(-1).id });
  rPull.clock.t = Date.UTC(2026, 11, 22, 8, 20, 0);
  rPull.app.api(aPull, 'POST', `/api/tickets/${tPull}/note`, { text: 'late pull liberty note' });
  rPull.clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await rPull.app.tick();
  assert.equal(rPull.app.api(aPull, 'GET', '/api/inbox').body.items.filter((x) => x.kind === 'liberty').length, 0, 'acked timestamp anchors cooldown on pull-only boards');

  // FIX 2: delivered wake acked late the next day must NOT restart cooldown and drop a seat that worked all day
  const rAckLate = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) });
  const lLate = rAckLate.app.store.tokens.verify(rAckLate.app.store.tokens.mint('lead', 'foreman', rAckLate.clock.t));
  const aLate = rAckLate.app.store.tokens.verify(rAckLate.app.store.tokens.mint('ann', 'seat', rAckLate.clock.t));
  rAckLate.app.api(lLate, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tLate = rAckLate.app.api(lLate, 'POST', '/api/tickets', { title: 'day work', project: 'alpha', worker: 'ann' }).body.ticket.id;
  rAckLate.app.api(aLate, 'POST', `/api/tickets/${tLate}/claim`);
  rAckLate.app.api(aLate, 'POST', `/api/tickets/${tLate}/heartbeat`, { hours: 12 });
  // Day 1 21:00 CST: liberty delivered via chillacks
  rAckLate.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await rAckLate.app.tick();
  assert.equal(rAckLate.sent.dm.filter((m) => m.to === 'ann' && /Liberty time:/i.test(m.text)).length, 1);
  // Day 2 09:00, 12:00, 16:00 CST: ann writes real notes, then acks inbox late at 19:30 CST (1.5h before Day 2 liberty)
  for (const hUtc of [15, 18, 22]) {
    rAckLate.clock.t = Date.UTC(2026, 11, 22, hUtc, 0, 0);
    rAckLate.app.api(aLate, 'POST', `/api/tickets/${tLate}/note`, { text: `note ${hUtc}` });
  }
  rAckLate.app.api(aLate, 'POST', `/api/tickets/${tLate}/heartbeat`, { hours: 12 });
  rAckLate.clock.t = Date.UTC(2026, 11, 23, 1, 30, 0); // 19:30 CST
  const latePending = rAckLate.app.api(aLate, 'GET', '/api/inbox').body.items;
  assert.ok(latePending.length >= 1);
  rAckLate.app.api(aLate, 'POST', '/api/inbox/ack', { upTo: latePending.at(-1).id });
  // Day 2 21:00 CST: ann STILL qualifies (late ack of an already-delivered wake does not restart cooldown)
  rAckLate.sent.dm.length = 0;
  rAckLate.clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await rAckLate.app.tick();
  assert.equal(rAckLate.sent.dm.filter((m) => m.to === 'ann' && /Liberty time:/i.test(m.text)).length, 1, 'late ack of delivered liberty must not restart cooldown');

  // Hub speech inside cooldown (windowHours 24, cooldownHours 2) must NOT re-qualify tomorrow
  const rHubCd = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 24, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) });
  const lHc = rHubCd.app.store.tokens.verify(rHubCd.app.store.tokens.mint('lead', 'foreman', rHubCd.clock.t));
  const aHc = rHubCd.app.store.tokens.verify(rHubCd.app.store.tokens.mint('ann', 'seat', rHubCd.clock.t));
  const cHc = rHubCd.app.store.tokens.verify(rHubCd.app.store.tokens.mint('col', 'collector', rHubCd.clock.t));
  rHubCd.app.api(lHc, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tHc = rHubCd.app.api(lHc, 'POST', '/api/tickets', { title: 'w', project: 'alpha', worker: 'ann' }).body.ticket.id;
  rHubCd.app.api(aHc, 'POST', `/api/tickets/${tHc}/claim`);
  rHubCd.app.api(aHc, 'POST', `/api/tickets/${tHc}/heartbeat`, { hours: 12 });
  rHubCd.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await rHubCd.app.tick();
  assert.equal(rHubCd.sent.dm.filter((m) => m.to === 'ann' && /Liberty time:/i.test(m.text)).length, 1);
  // Hub DM inside 2h cooldown (04:00Z = 1h after 03:00Z liberty)
  rHubCd.clock.t = Date.UTC(2026, 11, 22, 4, 30, 0);
  rHubCd.app.api(cHc, 'POST', '/api/hub', {
    v: 1, at: rHubCd.clock.t, since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['ann', 'lead'], hours: [{ h: Date.UTC(2026, 11, 22, 4, 0, 0), e: [[0, 1, 0, 1]] }],
    open: [], answerMs: DAY, services: ['muster', 'chillacks'], archive: { lines: 1, lastId: 1, lastAt: rHubCd.clock.t }, skipped: {},
  });
  rHubCd.sent.dm.length = 0;
  rHubCd.clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await rHubCd.app.tick();
  assert.equal(rHubCd.app.store.inbox.ofSeat('ann', 50).filter((x) => x.kind === 'liberty' && x.at === rHubCd.clock.t).length, 0, 'hub speech inside cooldown must not re-qualify');
});

test('T433 18h window boundary, fault isolation, standalone DM, and human exclusion', async () => {
  // FIX 3: exact 18h boundary for both ticket events (19h excluded, 17h included) and hub speech (19h excluded, 17h included)
  const wakeAt = Date.UTC(2026, 11, 22, 3, 0, 0); // 2026-12-21 21:00 CST
  const cfg18 = parseLibertyConfig({ liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18 } });
  const due = selectLibertySeats({
    seats: ['ev19', 'ev17', 'hub19', 'hub17', 'boss'],
    humans: ['boss'],
    events: [
      { by: 'ev19', kind: 'note', at: wakeAt - 19 * HOUR },
      { by: 'ev17', kind: 'note', at: wakeAt - 17 * HOUR },
      { by: 'boss', kind: 'note', at: wakeAt - 2 * HOUR },
    ],
    hub: {
      names: ['hub19', 'hub17', 'boss', 'peer'],
      services: ['muster', 'chillacks'],
      hours: [
        // 19h before 03:00Z is 08:00Z (bucket 08:00..09:00Z, ends at 09:00Z = exact lookbackStart -> NOT > lookbackStart)
        { h: wakeAt - 19 * HOUR, e: [[0, 3, 0, 1]] },
        // 17h before 03:00Z is 10:00Z (strictly inside 18h window)
        { h: wakeAt - 17 * HOUR, e: [[1, 3, 0, 1]] },
        { h: wakeAt - 2 * HOUR, e: [[2, 3, 0, 1]] },
      ],
    },
    cfg: cfg18,
    at: wakeAt,
    localDay: '2026-12-21',
  });
  assert.deepEqual(due, ['ev17', 'hub17'], '19h excluded, 17h included for both ticket events and hub speech; humans excluded');

  // FIX 1: a fault inside the liberty sweep must be logged and must NOT block subsequent wakes or deliver()
  const rFault = rig({ liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18 } }, {
    startAt: Date.UTC(2026, 11, 21, 20, 0, 0),
  });
  const lF = rFault.app.store.tokens.verify(rFault.app.store.tokens.mint('lead', 'foreman', rFault.clock.t));
  const aF = rFault.app.store.tokens.verify(rFault.app.store.tokens.mint('ann', 'seat', rFault.clock.t));
  rFault.app.api(lF, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tF = rFault.app.api(lF, 'POST', '/api/tickets', { title: 'fault test', project: 'alpha', worker: 'ann' }).body.ticket.id;
  rFault.app.api(aF, 'POST', `/api/tickets/${tF}/claim`);
  rFault.app.store.inbox.lastLibertyDelivered = () => { throw new Error('boom db'); };
  rFault.sent.dm.length = 0;
  rFault.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  // Queue a human 'said' wake right at the liberty hour
  rFault.app.api({ name: 'boss', role: 'human' }, 'POST', `/api/tickets/${tF}/note`, { text: 'urgent check-in' });
  await rFault.app.tick();
  assert.ok(rFault.sent.dm.some((m) => m.to === 'ann' && /urgent check-in/.test(m.text)), 'said wake still delivered despite liberty fault');
  assert.ok(rFault.logs.some((l) => /liberty sweep failed: boom db/.test(l)), 'liberty fault is logged');

  // Optional (a): when liberty is queued beside a ticket wake, ticket wake goes first and liberty arrives alone
  const rSolo = rig({ liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18 } }, {
    startAt: Date.UTC(2026, 11, 21, 20, 0, 0),
  });
  const lS = rSolo.app.store.tokens.verify(rSolo.app.store.tokens.mint('lead', 'foreman', rSolo.clock.t));
  const aS = rSolo.app.store.tokens.verify(rSolo.app.store.tokens.mint('ann', 'seat', rSolo.clock.t));
  rSolo.app.api(lS, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const tS = rSolo.app.api(lS, 'POST', '/api/tickets', { title: 'solo dm', project: 'alpha', worker: 'ann' }).body.ticket.id;
  rSolo.app.api(aS, 'POST', `/api/tickets/${tS}/claim`);
  rSolo.app.api(aS, 'POST', `/api/tickets/${tS}/heartbeat`, { hours: 12 });
  rSolo.sent.dm.length = 0;
  rSolo.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  rSolo.app.api({ name: 'boss', role: 'human' }, 'POST', `/api/tickets/${tS}/note`, { text: 'hello ann' });
  await rSolo.app.tick();
  const firstAnn = rSolo.sent.dm.filter((m) => m.to === 'ann');
  assert.equal(firstAnn.length, 1);
  assert.match(firstAnn[0].text, /hello ann/);
  assert.ok(!firstAnn[0].text.includes('Liberty time:'), 'liberty must not piggyback on ticket wake');
  rSolo.clock.t += 4 * MIN;
  await rSolo.app.tick();
  const secondAnn = rSolo.sent.dm.filter((m) => m.to === 'ann');
  assert.equal(secondAnn.length, 2);
  assert.match(secondAnn[1].text, /^\[muster\] Liberty time:/);
  assert.ok(!secondAnn[1].text.includes('the ticket is the record'), 'standalone liberty DM omits ticket footer');
});

test('T433 restart persistence and RULES unchanged: one wake per seat per day survives restart even after post-cooldown work same day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t433-'));
  const db = join(dir, 'muster.db');
  let r1; let r2;
  try {
    // Use at: 10:00 CST (16:00Z) so we can do real work 4h later (14:00 CST, past 2h cooldown) on the SAME local day
    r1 = rig({ liberty: { enabled: true, at: '10:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2 } }, {
      startAt: Date.UTC(2026, 11, 21, 14, 0, 0), // 08:00 CST
      db,
    });
    const leadTok = r1.app.store.tokens.verify(r1.app.store.tokens.mint('lead', 'foreman', r1.clock.t));
    const annRaw = r1.app.store.tokens.mint('ann', 'seat', r1.clock.t);
    const annTok = r1.app.store.tokens.verify(annRaw);
    r1.app.api(leadTok, 'POST', '/api/projects', { name: 'alpha', lead: null });
    const tid = r1.app.api(leadTok, 'POST', '/api/tickets', { title: 'work', project: 'alpha', worker: 'ann' }).body.ticket.id;
    r1.app.api(annTok, 'POST', `/api/tickets/${tid}/claim`);
    r1.app.api(annTok, 'POST', `/api/tickets/${tid}/heartbeat`, { hours: 12 });

    // 10:00 CST (16:00Z) -> fires once
    r1.sent.dm.length = 0;
    r1.clock.t = Date.UTC(2026, 11, 21, 16, 0, 0);
    await r1.app.tick();
    assert.equal(r1.sent.dm.filter((m) => m.to === 'ann' && /Liberty time:/i.test(m.text)).length, 1);

    // RULES >= 15 (no bump) and backup carries zero liberty events
    assert.ok(RULES >= 15);
    const bak = exportBackup(r1.app.store, r1.clock.t);
    assert.ok(!bak.text.includes('Liberty time:'));
    r1.app.store.close();
    r1 = null;

    // Reopen board on the same DB, have ann do REAL work 4h later (14:00 CST, past 2h cooldown, same local day!),
    // then tick at 15:00 CST -> STILL zero second liberty wake on the same local day!
    r2 = rig({ liberty: { enabled: true, at: '10:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2 } }, {
      startAt: Date.UTC(2026, 11, 21, 20, 0, 0), // 14:00 CST
      db,
    });
    const annTok2 = r2.app.store.tokens.verify(annRaw);
    r2.app.api(annTok2, 'POST', `/api/tickets/${tid}/note`, { text: 'afternoon work past cooldown' });
    r2.clock.t = Date.UTC(2026, 11, 21, 21, 0, 0); // 15:00 CST (still 2026-12-21 CST)
    await r2.app.tick();
    assert.equal(r2.sent.dm.filter((m) => /Liberty time:/i.test(m.text)).length, 0, 'restart must not send second liberty wake same local day even after post-cooldown work');
    r2.app.store.close();
    r2 = null;
  } finally {
    if (r1) r1.app.store.close();
    if (r2) r2.app.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('T469 hub-only seats without a board token qualify and receive delivery, while board/hub/relays/bridges/humans/non-seat tokens stay excluded', async () => {
  const { app, clock, sent } = rig({
    chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 18, cooldownHours: 2, exclude: ['muted'] },
  }, { startAt: Date.UTC(2026, 11, 21, 18, 0, 0) }); // Day 1 12:00 CST

  const leadTok = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  const colTok = app.store.tokens.verify(app.store.tokens.mint('hubcol', 'collector', clock.t));
  app.store.tokens.mint('rep', 'reporter', clock.t);
  app.store.tokens.mint('stage', 'viewer', clock.t);
  app.store.tokens.mint('revoked', 'seat', clock.t);
  app.store.tokens.revoke('revoked', clock.t);
  // Rotated seat token (old revoked, new active): must still qualify via hub speech
  app.store.tokens.mint('rotated', 'seat', clock.t);
  app.store.tokens.revoke('rotated', clock.t);
  app.store.tokens.mint('rotated', 'seat', clock.t + 1);
  // Register human (mixed-case check: board has 'boss', hub speaks as 'Boss')
  app.store.human.signinCode('boss', clock.t);
  assert.equal(app.api(leadTok, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);

  // Hub snapshot at 20:30 CST (2026-12-22 02:30Z):
  // - hubonly, hubchan: seats with NO board token that spoke (DM / channel) within 18h -> MUST qualify & be delivered
  // - huback: tokenless seat that only sent an ack (kind 1) -> excluded
  // - hubsvc: tokenless seat that only DM'd a service -> excluded
  // - hubold: tokenless seat that last spoke 19h ago -> excluded
  // - muster, chillacks, board-bot, board, hub: board/hub services -> excluded
  // - ops-relay, chat-bridge, bridge, relay-2: relays & bridges -> excluded
  // - Boss: human (case-insensitive) -> excluded
  // - hubcol, rep, stage, revoked, muted: non-seat/revoked tokens & config exclude -> excluded
  clock.t = Date.UTC(2026, 11, 22, 2, 30, 0);
  const hRecent = Date.UTC(2026, 11, 21, 22, 0, 0); // 16:00 CST (5h before wake)
  const hOld = Date.UTC(2026, 11, 21, 8, 0, 0); // 19h before 03:00Z wake
  const names = [
    'hubonly', 'hubchan', 'huback', 'hubsvc', 'hubold',
    'muster', 'chillacks', 'board-bot', 'board', 'hub',
    'ops-relay', 'chat-bridge', 'bridge', 'relay-2',
    'Boss', 'hubcol', 'rep', 'stage', 'revoked', 'rotated', 'muted',
    'lead', '#team',
  ];
  const ix = (n) => names.indexOf(n);
  const hubRes = app.api(colTok, 'POST', '/api/hub', {
    v: 1,
    at: clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names,
    hours: [
      { h: hOld, e: [[ix('hubold'), ix('lead'), 0, 2]] },
      {
        h: hRecent,
        e: [
          [ix('hubonly'), ix('lead'), 0, 1],
          [ix('hubchan'), ix('#team'), 2, 1],
          [ix('huback'), ix('lead'), 1, 2],
          [ix('hubsvc'), ix('muster'), 0, 1],
          [ix('hubsvc'), ix('board-bot'), 0, 1],
          [ix('muster'), ix('lead'), 0, 1],
          [ix('chillacks'), ix('lead'), 0, 1],
          [ix('board-bot'), ix('lead'), 0, 1],
          [ix('board'), ix('lead'), 0, 1],
          [ix('hub'), ix('lead'), 0, 1],
          [ix('ops-relay'), ix('lead'), 0, 1],
          [ix('chat-bridge'), ix('lead'), 0, 1],
          [ix('bridge'), ix('lead'), 0, 1],
          [ix('relay-2'), ix('lead'), 0, 1],
          [ix('Boss'), ix('lead'), 0, 1],
          [ix('hubcol'), ix('lead'), 0, 1],
          [ix('rep'), ix('lead'), 0, 1],
          [ix('stage'), ix('lead'), 0, 1],
          [ix('revoked'), ix('lead'), 0, 1],
          [ix('rotated'), ix('lead'), 0, 1],
          [ix('muted'), ix('lead'), 0, 1],
        ],
      },
    ],
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 25, lastId: 25, lastAt: clock.t },
    skipped: {},
  });
  assert.equal(hubRes.status, 200);

  // Day 1 21:00 CST (03:00Z): hubonly, hubchan (no board token!), and lead (opened project) all get liberty delivered
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await app.tick();
  const libDms = sent.dm.filter((m) => /Liberty time:/i.test(m.text));
  assert.deepEqual(libDms.map((m) => m.to).sort(), ['hubchan', 'hubonly', 'lead', 'rotated']);
  // Verify delivery state in inbox for tokenless seat
  const hubOnlyRows = app.store.inbox.ofSeat('hubonly', 10).filter((r) => r.kind === 'liberty');
  assert.equal(hubOnlyRows.length, 1);
  assert.equal(hubOnlyRows[0].delivered, clock.t);
  assert.equal(hubOnlyRows[0].gave_up, null);

  // 45 minutes later: sent-and-nothing-since sweep settles liberty silently, never nudging foreman about tokenless seat
  sent.dm.length = 0;
  clock.t += 45 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 0);
  assert.equal(app.store.inbox.ofSeat('hubonly', 10)[0].nudged, 0);

  // Non-recursivity for tokenless seat: hub speech during Day 1 liberty (21:30 CST = 03:30Z) must NOT qualify Day 2
  clock.t = Date.UTC(2026, 11, 22, 3, 50, 0);
  assert.equal(app.api(colTok, 'POST', '/api/hub', {
    v: 1,
    at: clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['hubonly', 'lead'],
    hours: [{ h: Date.UTC(2026, 11, 22, 3, 0, 0), e: [[0, 1, 0, 2]] }],
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 2, lastId: 27, lastAt: clock.t },
    skipped: {},
  }).status, 200);
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 23, 3, 0, 0); // Day 2 21:00 CST
  await app.tick();
  assert.equal(sent.dm.filter((m) => /Liberty time:/i.test(m.text)).length, 0, 'tokenless seat free-time speech must not trigger Day 2');

  // Day 3: hubonly speaks during the workday (15:00 CST = 21:00Z) -> qualifies again at Day 3 21:00 CST
  clock.t = Date.UTC(2026, 11, 23, 22, 0, 0);
  assert.equal(app.api(colTok, 'POST', '/api/hub', {
    v: 1,
    at: clock.t,
    since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['hubonly', 'lead'],
    hours: [{ h: Date.UTC(2026, 11, 23, 21, 0, 0), e: [[0, 1, 0, 1]] }],
    open: [],
    answerMs: DAY,
    services: ['muster', 'chillacks'],
    archive: { lines: 1, lastId: 28, lastAt: clock.t },
    skipped: {},
  }).status, 200);
  sent.dm.length = 0;
  clock.t = Date.UTC(2026, 11, 24, 3, 0, 0); // Day 3 21:00 CST
  await app.tick();
  assert.deepEqual(sent.dm.filter((m) => /Liberty time:/i.test(m.text)).map((m) => m.to), ['hubonly']);

  // Also test windowHours: 24 cooldown guard for a tokenless seat speaking inside the 2h cooldown
  const r24 = rig({
    liberty: { enabled: true, at: '21:00', tz: 'America/Chicago', windowHours: 24, cooldownHours: 2 },
  }, { startAt: Date.UTC(2026, 11, 21, 20, 0, 0) });
  const c24 = r24.app.store.tokens.verify(r24.app.store.tokens.mint('col', 'collector', r24.clock.t));
  r24.clock.t = Date.UTC(2026, 11, 22, 2, 30, 0);
  r24.app.api(c24, 'POST', '/api/hub', {
    v: 1, at: r24.clock.t, since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['hubonly', 'peer'], hours: [{ h: Date.UTC(2026, 11, 21, 22, 0, 0), e: [[0, 1, 0, 1]] }],
    open: [], answerMs: DAY, services: ['muster', 'chillacks'], archive: { lines: 1, lastId: 1, lastAt: r24.clock.t }, skipped: {},
  });
  r24.clock.t = Date.UTC(2026, 11, 22, 3, 0, 0);
  await r24.app.tick();
  assert.deepEqual(r24.sent.dm.filter((m) => /Liberty time:/i.test(m.text)).map((m) => m.to), ['hubonly']);
  r24.clock.t = Date.UTC(2026, 11, 22, 4, 30, 0); // 1.5h after liberty -> inside 2h cooldown
  r24.app.api(c24, 'POST', '/api/hub', {
    v: 1, at: r24.clock.t, since: Date.UTC(2026, 11, 21, 0, 0, 0),
    names: ['hubonly', 'peer'], hours: [{ h: Date.UTC(2026, 11, 22, 4, 0, 0), e: [[0, 1, 0, 1]] }],
    open: [], answerMs: DAY, services: ['muster', 'chillacks'], archive: { lines: 1, lastId: 2, lastAt: r24.clock.t }, skipped: {},
  });
  r24.sent.dm.length = 0;
  r24.clock.t = Date.UTC(2026, 11, 23, 3, 0, 0);
  await r24.app.tick();
  assert.equal(r24.sent.dm.filter((m) => /Liberty time:/i.test(m.text)).length, 0, '2h cooldown blocks tokenless hub speech even at windowHours 24');
});
