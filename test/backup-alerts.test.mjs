/* Two-seat backup & missing-file alerts, 2h hub-down/unreachable escalation, and overnight heal drop tests. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOON = Date.UTC(2027, 0, 5, 18, 0, 0); // 12:00 CST (America/Chicago)
const QUIET = { from: '23:00', to: '07:00', tz: 'America/Chicago' };
const SEATS_CFG = {
  'box-drill': ['ann', 'bob'],
  backup: ['bob', 'lead'],
  files: ['bob', 'lead'],
  _default: ['ann', 'bob'],
};

function rig({ startAt = NOON, backupAlertSeats = SEATS_CFG, cfg = {} } = {}) {
  const clock = { t: startAt };
  const sent = { dm: [], ntfy: [] };
  const net = { hubMode: 'ok', seatStatus: new Map(), away: new Set() };
  const logs = [];
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith('/send')) {
      const m = JSON.parse(init.body);
      if (net.hubMode === 'network') throw new TypeError('fetch failed');
      if (net.seatStatus.has(m.to)) return { ok: false, status: net.seatStatus.get(m.to), text: async () => '' };
      const deliveredTo = net.away.has(m.to) ? 0 : 1;
      sent.dm.push({ ...m, at: clock.t, delivered_to: deliveredTo });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, delivered_to: deliveredTo }) };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.ntfy.push({ at: clock.t, title: init.headers?.Title || '', body: String(init.body || '') });
      return { ok: true, status: 200, text: async () => '{}' };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    publicUrl: 'http://board.example:8150',
    wakeSettleSeconds: 0,
    unansweredMinutes: 0,
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' },
    ntfy: { url: 'https://ntfy.example', topic: 'alerts', token: 'nt' },
    backupAlertSeats,
    ...cfg,
  }, { now: () => clock.t, fetch, log: (m) => logs.push(String(m)) });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, role] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['box-drill', 'reporter']]) {
    tok[n] = app.store.tokens.verify(app.store.tokens.mint(n, role, clock.t));
  }
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  return { app, clock, sent, net, logs, tok };
}

test('backup drill failure alerts both mapped seats with unproven wording and never pages phone immediately', async () => {
  const r = rig();
  assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', {
    kind: 'restore', pass: false, detail: { error: 'checksum mismatch' },
  }).status, 200);
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0, 'first tier goes to two seats, not phone');
  assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /unproven copy/.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /unproven copy/.test(m.text)).length, 1);

  // If still red after 24h -> escalates once to phone
  r.clock.t += 23 * HOUR;
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 0);
  r.clock.t += 2 * HOUR; // 25h total
  await r.app.tick();
  assert.equal(r.sent.ntfy.length, 1);
  assert.match(r.sent.ntfy[0].body, /unproven copy/);

  // Recovery sends notice to both seats
  assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: true }).status, 200);
  r.clock.t += 5 * MIN;
  await r.app.tick();
  assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /recovered|green again/i.test(m.text)).length, 1);
  assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /recovered|green again/i.test(m.text)).length, 1);
});

test('hub down (both pending), one given up + one pending, and both given up all escalate to phone at 2h', async () => {
  // Case A: hub completely down (neither inbox row delivered after 2h)
  const a = rig();
  a.net.hubMode = 'network';
  assert.equal(a.app.api(a.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  await a.app.tick();
  a.clock.t += 119 * MIN;
  await a.app.tick();
  assert.equal(a.sent.ntfy.length, 0, 'before 2h no hub-down escalation yet');
  a.clock.t += 2 * MIN; // 121 min
  await a.app.tick();
  assert.equal(a.sent.ntfy.length, 1);
  assert.match(a.sent.ntfy[0].body, /could not reach either seat/i);

  // Case B: both seats return 400 -> markGaveUp sets BOTH delivered AND gave_up -> must STILL count as unreached!
  const b = rig();
  b.net.seatStatus.set('ann', 400);
  b.net.seatStatus.set('bob', 400);
  assert.equal(b.app.api(b.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  for (let i = 0; i < 6; i++) { await b.app.tick(); b.clock.t += 4 * MIN; }
  // Confirm both rows were marked gave_up (which also sets delivered != null in SQLite)
  assert.ok(b.app.store.inbox.ofSeat('ann')[0].gave_up > 0);
  assert.ok(b.app.store.inbox.ofSeat('bob')[0].gave_up > 0);
  b.clock.t += 2 * HOUR;
  await b.app.tick();
  assert.equal(b.sent.ntfy.length, 1, 'both gave_up must NOT count as delivered');
  assert.match(b.sent.ntfy[0].body, /could not reach either seat/i);

  // Case C: one seat gave_up (400) + second seat still pending (hub down) -> neither reached -> escalates at 2h
  const c = rig();
  c.net.seatStatus.set('ann', 400);
  assert.equal(c.app.api(c.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  // Make bob fail with 503 while ann fails with 400 (5 tries -> ann gave_up, bob stays pending)
  c.net.seatStatus.set('bob', 503);
  for (let i = 0; i < 6; i++) { await c.app.tick(); c.clock.t += 4 * MIN; }
  assert.ok(c.app.store.inbox.ofSeat('ann')[0].gave_up > 0);
  assert.equal(c.app.store.inbox.ofSeat('bob')[0].delivered, null);
  c.clock.t += 2 * HOUR;
  await c.app.tick();
  assert.equal(c.sent.ntfy.length, 1, 'one gave_up + one pending must escalate at 2h');
  assert.match(c.sent.ntfy[0].body, /could not reach either seat/i);

  // Case D: one seat fails (400) while second seat SUCCEEDS (200) -> second seat WAS reached -> NO 2h escalation!
  const d = rig();
  d.net.seatStatus.set('ann', 400);
  assert.equal(d.app.api(d.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  await d.app.tick();
  d.clock.t += 3 * HOUR;
  await d.app.tick();
  assert.equal(d.sent.ntfy.length, 0, 'when the second seat receives the alert, no 2h hub-down escalation fires');
});

test('overnight recovery before 07:00 drops held escalation for BOTH drills and missing attached files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-backup-heal-'));
  try {
    // 23:30 CST (quiet hours)
    const night = Date.UTC(2027, 0, 6, 5, 30, 0);
    const r = rig({
      startAt: night,
      cfg: { quietHours: QUIET, backupDir: join(dir, 'backups'), filesDir: join(dir, 'files') },
    });

    // 1. Trigger a failed drill at 23:30 CST with hub down (2h escalation would be due at 01:30 CST, held by quiet hours)
    r.net.hubMode = 'network';
    assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
    await r.app.tick();

    // 2. Attach a file, then delete its blob to trigger missing-file alert in writeBackup() (4h escalation due at 03:30 CST)
    assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets', { title: 'has file', project: 'alpha', worker: 'ann' }).status, 200);
    const up = r.app.api(r.tok.lead, 'POST', '/api/tickets/T1/attach', { name: 'a.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') });
    assert.equal(up.status, 200);
    const sha = up.body.ticket.files[0].sha256;
    const origWhere = r.app.store.blobs.where;
    r.app.store.blobs.where = (s) => (s === sha ? null : origWhere(s));
    r.app.writeBackup();
    await r.app.tick();

    // At 04:00 CST (still quiet hours): both escalations would be overdue, 0 pages sent in quiet hours
    r.clock.t = Date.UTC(2027, 0, 6, 10, 0, 0);
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 0);

    // At 05:00 CST (before 07:00): BOTH drill passes AND missing file is restored + backup succeeds!
    r.clock.t = Date.UTC(2027, 0, 6, 11, 0, 0);
    r.net.hubMode = 'ok';
    assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: true }).status, 200);
    r.app.store.blobs.where = origWhere;
    r.app.writeBackup();
    await r.app.tick();

    // At 07:05 CST (quiet hours over): ZERO stale pages sent to phone for either drills or files!
    r.clock.t = Date.UTC(2027, 0, 6, 13, 5, 0);
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 0, 'healed overnight drill and missing-file escalations must be dropped before morning');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing attached files escalate at 4h outside quiet hours when unhealed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-files-4h-'));
  try {
    const r = rig({ cfg: { backupDir: join(dir, 'backups'), filesDir: join(dir, 'files') } });
    assert.equal(r.app.api(r.tok.lead, 'POST', '/api/tickets', { title: 'has file', project: 'alpha', worker: 'ann' }).status, 200);
    const up = r.app.api(r.tok.lead, 'POST', '/api/tickets/T1/attach', { name: 'a.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') });
    assert.equal(up.status, 200);
    const sha = up.body.ticket.files[0].sha256;
    const origWhere = r.app.store.blobs.where;
    r.app.store.blobs.where = (s) => (s === sha ? null : origWhere(s));
    r.app.writeBackup();
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 0);
    assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /missing from the board/.test(m.text)).length, 1);
    assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /missing from the board/.test(m.text)).length, 1);

    r.clock.t += 3 * HOUR;
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 0);

    r.clock.t += 2 * HOUR; // 5h total (> 4h)
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 1);
    assert.match(r.sent.ntfy[0].body, /missing from the board/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backupAlertSeats config validation rejects typos and non-pair seat lists', () => {
  assert.throws(() => makeApp({ backup_alert_seats: {} }), /backupAlertSeats/);
  assert.throws(() => makeApp({ backupAlertSeats: { _default: ['ann'] } }), /two distinct seat names/);
  assert.throws(() => makeApp({ backupAlertSeats: { _default: ['ann', 'ann'] } }), /two distinct seat names/);
  assert.doesNotThrow(() => makeApp({ backupAlertSeats: SEATS_CFG }));
});

test('backup alert with both seats away (delivered_to: 0) does NOT count as reached and escalates at 2h unless acked', async () => {
  // Case A: both seats away -> hub returns delivered_to: 0 -> neither reached -> 2h phone escalation fires!
  const a = rig();
  a.net.away.add('ann');
  a.net.away.add('bob');
  assert.equal(a.app.api(a.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  for (let i = 0; i < 40; i++) {
    await a.app.tick();
    a.clock.t += 5 * MIN;
  }
  assert.equal(a.sent.ntfy.length, 1, 'both seats away (delivered_to: 0) must escalate to phone at 2h');
  assert.match(a.sent.ntfy[0].body, /could not reach either seat/i);

  // Case B: both seats away at send time, then bob reads and acks its inbox before 2h -> reached -> NO 2h escalation!
  const b = rig();
  b.net.away.add('ann');
  b.net.away.add('bob');
  assert.equal(b.app.api(b.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false }).status, 200);
  await b.app.tick();
  b.clock.t += 30 * MIN;
  const q = b.app.api(b.tok.bob, 'GET', '/api/inbox');
  const up = Math.max(...(q.body.items || []).map((x) => x.id));
  assert.equal(b.app.api(b.tok.bob, 'POST', '/api/inbox/ack', { upTo: up }).status, 200);
  b.clock.t += 2 * HOUR;
  await b.app.tick();
  assert.equal(b.sent.ntfy.length, 0, 'inbox ack before 2h counts as reached and suppresses 2h escalation');
});

test('backup sweep parses per-copy name for routing and survives a passing nightly writeBackup without false recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-sweep-copy-'));
  try {
    // box-drill maps to ['ann', 'bob']; backup maps to ['bob', 'lead']; restore maps to ['bob', 'lead']
    const r = rig({
      backupAlertSeats: { 'box-drill': ['ann', 'bob'], backup: ['bob', 'lead'], restore: ['bob', 'lead'], _default: ['ann', 'bob'] },
      cfg: { backupDir: join(dir, 'backups'), filesDir: join(dir, 'files') },
    });
    // Record an initial passing backup and passing restore drill for box-drill (every: 24h -> grace 36h)
    r.app.writeBackup();
    assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: true, every: 24 }).status, 200);
    await r.app.tick();
    r.sent.dm.length = 0;

    // 40h later: box-drill is stale ("the copy box-drill has reported no restore drill in 36 hours")
    r.clock.t += 40 * HOUR;
    await r.app.tick();

    // Must route to box-drill's mapped seats (ann & bob), NOT backup's seats (lead)
    assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /box-drill.*no restore drill/.test(m.text)).length, 1, 'ann must get box-drill stale alert');
    assert.equal(r.sent.dm.filter((m) => m.to === 'bob' && /box-drill.*no restore drill/.test(m.text)).length, 1, 'bob must get box-drill stale alert');
    assert.equal(r.sent.dm.filter((m) => m.to === 'lead' && /box-drill/.test(m.text)).length, 0, 'lead must NOT receive box-drill alert under backup key');

    // A passing nightly writeBackup() MUST NOT heal box-drill's active alert or send false recovery!
    r.clock.t += 1 * HOUR;
    r.app.writeBackup();
    await r.app.tick();
    assert.equal(r.sent.dm.filter((m) => /recovered/i.test(m.text)).length, 0, 'passing writeBackup must not falsely heal stale copy alert');

    // 24h after stale alert started (without box-drill reporting), phone escalates once (clock was NOT reset by writeBackup!)
    r.clock.t += 24 * HOUR;
    r.app.writeBackup();
    await r.app.tick();
    assert.equal(r.sent.ntfy.length, 1, 'stale copy alert must still escalate at 24h despite passing nightly writeBackup');
    assert.match(r.sent.ntfy[0].body, /box-drill/);

    // Once box-drill reports a passing drill, alert heals cleanly
    assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: true, every: 24 }).status, 200);
    r.clock.t += 5 * MIN;
    await r.app.tick();
    assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /recovered|green again/i.test(m.text)).length, 1);

    // Stale copy -> failing drill -> tick() must NOT falsely heal or send "recovered"
    r.sent.dm.length = 0;
    r.sent.ntfy.length = 0;
    r.clock.t += 40 * HOUR;
    await r.app.tick(); // sweep raises box-drill with sweep: true
    assert.equal(r.sent.dm.filter((m) => m.to === 'ann' && /no restore drill/.test(m.text)).length, 1);
    r.sent.dm.length = 0;
    assert.equal(r.app.api(r.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false, every: 24 }).status, 200);
    r.clock.t += 5 * MIN;
    await r.app.tick();
    assert.equal(r.sent.dm.filter((m) => /recovered/i.test(m.text)).length, 0, 'failing drill after stale sweep must NOT send false recovered DM');
    const saved = JSON.parse(r.app.store.meta.get('backup_alerts') || '{}');
    assert.ok(saved['box-drill'], 'box-drill alert must remain active after failing drill');
    assert.equal(saved['box-drill'].sweep, false);

    // First-ever restore drill fails while "no restore drill has ever passed" ('restore') is active -> no false recovered DM
    const dir2 = mkdtempSync(join(tmpdir(), 'muster-restore-first-fail-'));
    try {
      const r2 = rig({
        backupAlertSeats: { 'box-drill': ['ann', 'bob'], backup: ['bob', 'lead'], restore: ['bob', 'lead'], _default: ['ann', 'bob'] },
        cfg: { backupDir: join(dir2, 'backups'), filesDir: join(dir2, 'files') },
      });
      r2.app.writeBackup();
      r2.clock.t += 3 * 24 * HOUR;
      r2.app.writeBackup();
      await r2.app.tick(); // raises 'restore' ("no restore drill has ever passed")
      r2.sent.dm.length = 0;
      assert.equal(r2.app.api(r2.tok['box-drill'], 'POST', '/api/drills', { kind: 'restore', pass: false, every: 24 }).status, 200);
      r2.clock.t += 5 * MIN;
      await r2.app.tick();
      assert.equal(r2.sent.dm.filter((m) => /recovered/i.test(m.text)).length, 0, 'first failing drill must NOT send false recovered DM for restore key');
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
