import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import { SHIP_CSP } from '../src/ship.mjs';

const HUMAN = { name: 'owner1', role: 'human' };
const FOREMAN = { name: 'foreman1', role: 'foreman' };
const WORKER = { name: 'crew1', role: 'seat' };
const WORKER2 = { name: 'crew2', role: 'seat' };
const WATCHER_TOK_NAME = 'watch-bot';

async function signInHuman(baseUrl, srv, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(HUMAN.name);
  const r = await fetch(`${baseUrl}/signin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}${station ? '&station=1' : ''}`,
    redirect: 'manual',
  });
  assert.equal(r.status, 303);
  const m = /muster_session=([^;]+)/.exec(r.headers.get('set-cookie') || '');
  assert.ok(m, 'expected session cookie');
  return `muster_session=${m[1]}`;
}

function setupBoard(cfgExtra = {}) {
  let clock = 1_760_000_000_000;
  const now = () => { clock += 1000; return clock; };
  const advance = (ms) => { clock += ms; };
  const srv = makeServer({ db: ':memory:', ...cfgExtra }, { now });
  const app = srv.app;
  app.store.tokens.mint('foreman1', 'foreman');
  const seatTok = app.store.tokens.mint('crew1', 'seat');
  app.store.tokens.mint('crew2', 'seat');
  app.store.tokens.mint(WATCHER_TOK_NAME, 'collector');

  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Atlas', lead: 'foreman1' }).status, 200);
  assert.equal(app.api(HUMAN, 'POST', '/api/projects', { name: 'Harbor', lead: 'crew2' }).status, 200);

  // Check seats in with box names so Machines picks them up from what the board already knows.
  app.api(WORKER, 'POST', '/api/heartbeat', { box: 'node-alpha', vendor: 'test' });
  app.api(WORKER2, 'POST', '/api/heartbeat', { box: 'node-beta', vendor: 'test' });
  return { srv, app, seatTok, now, advance };
}

test('T514 Projects room: groups asks, notes, and snoozed items per board project and supports Bring back', async () => {
  const { srv, app, seatTok } = setupBoard();
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Open an ask with option effects in Atlas
    const tAsk = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Enable dusk theme',
      why: 'Easier on the eyes',
      project: 'Atlas',
      worker: 'crew1',
      reviewer: 'foreman1',
      check: { kind: 'review' },
    }).body.ticket.id;
    app.api(WORKER, 'POST', `/api/tickets/${tAsk}/claim`, {});
    const askRes = app.api(FOREMAN, 'POST', `/api/tickets/${tAsk}/ask`, {
      what: 'Switch default palette to dusk?',
      why: 'Reduces glare on evening runs.',
      against: 'Needs one extra contrast pass.',
      options: ['Switch now', 'Keep current'],
      recommend: 'Switch now',
      effects: { 'Switch now': { check: { kind: 'human', mode: 'ack' } } },
    });
    assert.equal(askRes.status, 200, JSON.stringify(askRes.body));
    const askId = askRes.body.ticket.approval.id;
    assert.ok(askId);

    // 2. Open a snoozed ask in Atlas
    const tSnooze = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Archive winter logs',
      why: 'Tidy storage',
      project: 'Atlas',
      worker: 'crew1',
    }).body.ticket.id;
    app.api(WORKER, 'POST', `/api/tickets/${tSnooze}/claim`, {});
    const sAsk = app.api(FOREMAN, 'POST', `/api/tickets/${tSnooze}/ask`, {
      what: 'Compress last quarter logs?',
      why: 'Frees disk space.',
      against: 'Slower to search later.',
      options: ['Compress', 'Leave raw'],
      recommend: 'Compress',
    });
    assert.equal(sAsk.status, 200, JSON.stringify(sAsk.body));
    const sAskId = sAsk.body.ticket.approval.id;
    assert.ok(sAskId);
    assert.equal(app.api(HUMAN, 'POST', `/api/tickets/${tSnooze}/defer`, {
      approval: sAskId,
      preset: 'tomorrow',
    }).status, 200);

    // 3. Add active work + note in Atlas and Harbor
    const tWork = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Calibrate compass dial',
      why: 'Keeps heading true',
      project: 'Atlas',
      worker: 'crew1',
    }).body.ticket.id;
    app.api(WORKER, 'POST', `/api/tickets/${tWork}/claim`, {});
    app.api(WORKER, 'POST', `/api/tickets/${tWork}/note`, { text: 'Measured drift at 0.2 degrees.' });

    const tHarbor = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Inspect mooring lines',
      why: 'Routine check',
      project: 'Harbor',
      worker: 'crew2',
    }).body.ticket.id;
    app.api(WORKER2, 'POST', `/api/tickets/${tHarbor}/claim`, {});
    app.api(WORKER2, 'POST', `/api/tickets/${tHarbor}/note`, { text: 'All four lines sound.' });

    // Auth walls hold on /ship/projects and /api/ship/state
    assert.equal((await fetch(`${base}/ship/projects`)).status, 401);
    assert.equal((await fetch(`${base}/api/ship/state`, { headers: { Authorization: `Bearer ${seatTok}` } })).status, 403);

    const cookie = await signInHuman(base, srv);
    const pageRes = await fetch(`${base}/ship/projects`, { headers: { Cookie: cookie } });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('content-security-policy'), SHIP_CSP);

    const snap = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(snap.ok, true);
    assert.deepEqual(snap.projects.map((p) => p.name), ['Atlas', 'Harbor']);

    const atlas = snap.projects.find((p) => p.name === 'Atlas');
    assert.equal(atlas.lead, 'foreman1');
    assert.equal(atlas.asks.length, 1);
    assert.equal(atlas.asks[0].what, 'Switch default palette to dusk?');
    assert.equal(atlas.asks[0].effects['Switch now'], 'Nobody will check this work');
    assert.equal(atlas.snoozed.length, 1);
    assert.equal(atlas.snoozed[0].what, 'Compress last quarter logs?');
    assert.ok(atlas.notes.some((n) => n.title === 'Calibrate compass dial' && n.text.includes('0.2 degrees')));

    const harbor = snap.projects.find((p) => p.name === 'Harbor');
    assert.equal(harbor.asks.length, 0);
    assert.equal(harbor.snoozed.length, 0);
    assert.ok(harbor.notes.some((n) => n.title === 'Inspect mooring lines' && n.text.includes('four lines sound')));

    // Bringing back the snoozed item moves it out of snoozed and into open asks
    const bring = await fetch(`${base}/api/tickets/${tSnooze}/defer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: JSON.stringify({ approval: sAskId, clear: true }),
    });
    assert.equal(bring.status, 200);
    const snap2 = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    const atlas2 = snap2.projects.find((p) => p.name === 'Atlas');
    assert.equal(atlas2.snoozed.length, 0);
    assert.equal(atlas2.asks.length, 2);
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T514 Engineering room: machines, services, and GPU holdings from board state only with zero IPs or ticket IDs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'muster-t514-'));
  const tokFile = join(tmp, 'helper.tok');
  writeFileSync(tokFile, 'secret-helper-tok-1234567890\n', { mode: 0o600 });
  const { srv, app, now } = setupBoard({
    watchers: {
      boxes: [
        { watcher: 'deck-watch', box: 'node-alpha', token: WATCHER_TOK_NAME, everyMinutes: 5, graceMinutes: 15 },
        { watcher: 'hull-watch', box: 'node-beta', token: WATCHER_TOK_NAME, everyMinutes: 5, graceMinutes: 15 },
      ],
    },
    claudeAuth: {
      boxes: [
        { box: 'node-alpha', url: 'https://198.51.100.77:9443', tokenFile: tokFile },
      ],
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    // Record a watcher check-in on node-alpha (hull-watch stays quiet)
    const wRes = app.api({ name: WATCHER_TOK_NAME, role: 'collector' }, 'POST', '/api/watchers', {
      watcher: 'deck-watch',
      box: 'node-alpha',
      ok: true,
      checked: 4,
      stalled: 0,
    });
    assert.equal(wRes.status, 200, JSON.stringify(wRes.body));

    // Create a GPU holding + queued request (referencing a ticket id that must NOT leak into engineering GPU rows)
    const tGpu = app.api(FOREMAN, 'POST', '/api/tickets', {
      title: 'Render test scene',
      why: 'Benchmark',
      project: 'Atlas',
      worker: 'crew1',
    }).body.ticket.id;
    const hRes = app.api(FOREMAN, 'POST', '/api/holdings', {
      resource: 'gpu-north',
      holder: 'crew1',
      until: now() + 45 * 60 * 1000,
      terms: 'render pass',
      ticket: tGpu,
    });
    assert.equal(hRes.status, 200, JSON.stringify(hRes.body));
    const qRes = app.api(WORKER2, 'POST', '/api/holdings/requests', {
      resource: 'gpu-north',
      lengthMinutes: 20,
      terms: 'voice pass',
      ticket: tGpu,
    });
    assert.equal(qRes.status, 200, JSON.stringify(qRes.body));

    const cookie = await signInHuman(base, srv);
    const pageRes = await fetch(`${base}/ship/engineering`, { headers: { Cookie: cookie } });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('content-security-policy'), SHIP_CSP);

    const snap = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    assert.equal(snap.ok, true);
    const eng = snap.engineering;

    // Machines aggregated from seats + claudeAuth + watchers
    const alpha = eng.machines.find((m) => m.name === 'node-alpha');
    const beta = eng.machines.find((m) => m.name === 'node-beta');
    assert.ok(alpha && beta, 'both machines present');
    assert.equal(alpha.liveSeats, 1);
    assert.equal(alpha.watchersUp, 1);

    // GPU holdings + queue (holder, machine, until only; zero free-text terms or ticket IDs)
    const gpu = eng.gpus.find((g) => g.resource === 'gpu-north');
    assert.ok(gpu, 'gpu-north present');
    assert.equal(gpu.state, 'held');
    assert.equal(gpu.holder, 'crew1');
    assert.equal(gpu.queue.length, 1);
    assert.equal(gpu.queue[0].seat, 'crew2');
    assert.equal('terms' in gpu.queue[0], false, 'GPU queue must not carry free-text terms');
    assert.equal('ticket' in gpu.queue[0], false, 'GPU queue must not carry ticket IDs');

    // Services from watchersView
    const deck = eng.services.find((s) => s.name === 'deck-watch');
    assert.ok(deck && deck.status === 'up' && deck.checked === 4);

    // Zero helper URLs, IPs, secrets, free-text terms, or ticket IDs in engineering JSON
    const engJson = JSON.stringify(eng);
    assert.ok(!engJson.includes('198.51.100.77'), 'no helper IP in engineering snapshot');
    assert.ok(!engJson.includes('secret-helper-tok'), 'no helper secret in engineering snapshot');
    assert.ok(!engJson.includes('render pass'), 'no holding terms in engineering snapshot');
    assert.ok(!engJson.includes('voice pass'), 'no queued request terms in engineering snapshot');
    assert.ok(!engJson.includes(tGpu), 'no ticket ID in engineering snapshot');
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('T514 round 2 regressions: watcher fault counts in issueCount, paused GPU keeps holder and is not an alarm', async () => {
  const { srv, app, now } = setupBoard({
    watchers: {
      boxes: [
        { watcher: 'deck-watch', box: 'node-alpha', token: WATCHER_TOK_NAME, everyMinutes: 5, graceMinutes: 15 },
      ],
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Watcher reports ok:false -> fault counts in issueCount and machine attentionReasons
    assert.equal(app.api({ name: WATCHER_TOK_NAME, role: 'collector' }, 'POST', '/api/watchers', {
      watcher: 'deck-watch', box: 'node-alpha', ok: false, checked: 2, stalled: 1,
    }).status, 200);

    // 2. GPU queue paused for manual grants while held by crew1 -> state stays 'held', manualQueue true, NOT a GPU alarm
    assert.equal(app.api(FOREMAN, 'POST', '/api/holdings', {
      resource: 'gpu-north', holder: 'crew1', until: now() + 30 * 60 * 1000, terms: 'render pass',
    }).status, 200);
    assert.equal(app.api(FOREMAN, 'POST', '/api/holdings/queues/gpu-north/pause', { paused: true, reason: 'grants by hand' }).status, 200);

    const cookie = await signInHuman(base, srv);
    const snap = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    const eng = snap.engineering;

    const svc = eng.services.find((s) => s.name === 'deck-watch');
    assert.equal(svc.status, 'attention');
    const mach = eng.machines.find((m) => m.name === 'node-alpha');
    assert.equal(mach.status, 'ok', 'watcher fault appears once on service card, not double-counted on machine');

    const gpu = eng.gpus.find((g) => g.resource === 'gpu-north');
    assert.equal(gpu.state, 'held');
    assert.equal(gpu.holder, 'crew1');
    assert.equal(gpu.manualQueue, true);
    assert.equal(gpu.overdue, false);

    // 1 watcher fault = 1 issueCount (not double-counted on machine, waiting messages are normal, paused GPU is not an alarm)
    assert.equal(eng.issueCount, 1);
    assert.equal(snap.counts.engineering, 1);
    assert.equal(snap.counts.projects, 0, 'counts.projects counts waiting questions, not total projects');

    // 3. Claude sign-in expiring in 1 hour shows due soon (attention), unchecked and unknown-expiry boxes stay quiet (untracked strip)
    const tAt = now();
    app.store.claudeAuth.put({ box: 'node-alpha', loggedIn: true, expiresAt: tAt + 60 * 60 * 1000, checkedAt: tAt }, tAt);
    const srvAuth = makeServer({
      db: ':memory:',
      claudeAuth: { boxes: [{ box: 'box-soon', statusOnly: true }, { box: 'box-unchecked', statusOnly: true }, { box: 'box-unknown', statusOnly: true }] },
    }, { now: () => tAt });
    srvAuth.app.store.claudeAuth.put({ box: 'box-soon', loggedIn: true, expiresAt: tAt + 60 * 60 * 1000, checkedAt: tAt }, tAt);
    srvAuth.app.store.claudeAuth.put({ box: 'box-unknown', loggedIn: true, expiresAt: null, checkedAt: tAt }, tAt);
    const authAddr = await srvAuth.listen(0, '127.0.0.1');
    try {
      const aBase = `http://127.0.0.1:${authAddr.port}`;
      const aCookie = await signInHuman(aBase, srvAuth);
      const aSnap = await (await fetch(`${aBase}/api/ship/state`, { headers: { Cookie: aCookie } })).json();
      const soon = aSnap.engineering.machines.find((m) => m.name === 'box-soon');
      const unch = aSnap.engineering.machines.find((m) => m.name === 'box-unchecked');
      const unkn = aSnap.engineering.machines.find((m) => m.name === 'box-unknown');
      assert.equal(soon.status, 'attention');
      assert.equal(soon.authStatus, 'sign-in due soon');
      assert.equal(unch.status, 'quiet');
      assert.equal(unch.authStatus, 'not checked yet');
      assert.equal(unkn.status, 'quiet', 'unknown sign-in expiry sits in grey untracked strip, not red Needs attention');
      assert.equal(unkn.authStatus, 'sign-in expiry unknown');
      assert.equal(aSnap.engineering.issueCount, 1, 'only box-soon counts in issueCount');
      assert.equal(aSnap.engineering.wakeCount, 0);
      assert.equal(aSnap.engineering.wakeStaleSeats, 0);
    } finally {
      srvAuth.server?.closeAllConnections?.();
      await srvAuth.close();
    }
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});

test('T514 Engineering source errors, stale watcher alert, and terms omission (#30808)', async () => {
  const { srv, app, now, advance } = setupBoard({
    watchers: {
      boxes: [
        { watcher: 'deck-watch', box: 'node-alpha', token: WATCHER_TOK_NAME, everyMinutes: 5, graceMinutes: 15 },
      ],
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    const cookie = await signInHuman(base, srv);

    // 1. Holding and request with marker words in terms must never appear in Engineering data
    assert.equal(app.api(FOREMAN, 'POST', '/api/holdings', {
      resource: 'gpu-north', holder: 'crew1', until: now() + 30 * 60 * 1000, terms: 'PRIVATE-TERM-MARKER-A',
    }).status, 200);
    assert.equal(app.api(WORKER2, 'POST', '/api/holdings/requests', {
      resource: 'gpu-north', lengthMinutes: 15, terms: 'PRIVATE-TERM-MARKER-B',
    }).status, 200);
    assert.equal(app.api(FOREMAN, 'POST', '/api/holdings/queues/gpu-north/pause', {
      paused: true, reason: 'PRIVATE-PAUSE-MARKER-C',
    }).status, 200);

    // 2. Watcher checks in OK, then clock advances past everyMinutes + graceMinutes -> stale (red, in issueCount)
    assert.equal(app.api({ name: WATCHER_TOK_NAME, role: 'collector' }, 'POST', '/api/watchers', {
      watcher: 'deck-watch', box: 'node-alpha', ok: true, checked: 3, stalled: 0,
    }).status, 200);
    advance(25 * 60 * 1000);

    const snapStale = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
    const engText = JSON.stringify(snapStale.engineering);
    assert.ok(!engText.includes('PRIVATE-TERM-MARKER-A'), 'holding terms must not be sent');
    assert.ok(!engText.includes('PRIVATE-TERM-MARKER-B'), 'queue terms must not be sent');
    assert.ok(!engText.includes('PRIVATE-PAUSE-MARKER-C'), 'pause reason free text must not be sent');
    const deck = snapStale.engineering.services.find((s) => s.name === 'deck-watch');
    assert.equal(deck.status, 'stale', 'old watcher report must be marked stale');
    assert.equal(snapStale.engineering.issueCount, 1);
    assert.equal(snapStale.counts.engineering, 1);

    // 3. Throwing watchersView -> Needs attention card "Couldn't read the watchers", counted in badge
    const origWatchers = app.watchersView;
    app.watchersView = () => { throw new Error('disk read failed'); };
    try {
      const snapW = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
      assert.ok(snapW.engineering.sourceErrors.some((e) => e.message === "Couldn't read the watchers"));
      assert.equal(snapW.engineering.issueCount, 1);
      assert.equal(snapW.counts.engineering, 1);
    } finally {
      app.watchersView = origWatchers;
    }

    // 4. Throwing holdingsView -> Needs attention card "Couldn't read the shared hardware", counted in badge
    const origHoldings = app.holdingsView;
    app.holdingsView = () => { throw new Error('holdings read failed'); };
    try {
      const snapH = await (await fetch(`${base}/api/ship/state`, { headers: { Cookie: cookie } })).json();
      assert.ok(snapH.engineering.sourceErrors.some((e) => e.message === "Couldn't read the shared hardware"));
      // 1 stale watcher + 1 holdings source error = 2
      assert.equal(snapH.engineering.issueCount, 2);
      assert.equal(snapH.counts.engineering, 2);
    } finally {
      app.holdingsView = origHoldings;
    }
  } finally {
    srv.server?.closeAllConnections?.();
    await srv.close();
  }
});
