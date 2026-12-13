/* holdings-queue.test.mjs: Phase 1b per-resource holding queue, collector box checks,
 * foreman overrides, overrun escalation, MCP tools, and backup/restore (E276). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup, stateHash } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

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
      boxCheckMaxAgeMinutes: 10,
      holdOverrunForemanMinutes: 15,
      ...cfg,
    },
    { now: () => clock.t, fetch: fetchFake, log: () => {} },
  );
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['dan', 'seat'], ['boxmon', 'collector']]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null, quiet: true }).status, 200);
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

/* --- 1. Required test: three requests on one resource granted in order with no overlap ----------- */

test('holding queue: three requests on one resource are granted in order with no overlap, gated on post-close box checks', async () => {
  const { app, as, clock, sent } = rig();
  const res = 'fermion-gpu';

  // Open tickets to link requests to, and make bob busy on a claimed ticket (hold_granted must still reach bob!)
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'job 1', project: 'alpha', worker: 'ann', quiet: true })).ticket;
  const t2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'job 2', project: 'alpha', worker: 'bob', quiet: true })).ticket;
  const t3 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'job 3', project: 'alpha', worker: 'cat', quiet: true })).ticket;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t2.id}/claim`));

  // Initial clean collector box check
  ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: '674 MiB used, 0 unclaimed GPU processes',
    metrics: { vramUsedMb: 674, unclaimedProcesses: 0 },
  }));

  // Three seats queue requests for fermion-gpu: R1 (ann, 30m), R2 (bob, 45m), R3 (cat, 60m)
  const r1 = ok(app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: res, terms: 'whisper 45m bench', lengthMinutes: 30, ticket: t1.id }));
  assert.equal(r1.queueAction.action, 'granted');
  assert.equal(r1.holding.id, 'H1');
  assert.equal(r1.holding.holder, 'ann');

  const r2 = ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'eval sweep', lengthMinutes: 45, ticket: t2.id }));
  assert.equal(r2.queueAction.action, 'held');
  assert.equal(r2.request.state, 'queued');

  const r3 = ok(app.api(as('cat'), 'POST', '/api/holdings/requests', { resource: res, terms: 'embed index', lengthMinutes: 60, ticket: t3.id }));
  assert.equal(r3.queueAction.action, 'held');

  // Verify board visibility: places #1 and #2 with cumulative wait estimates
  const view1 = ok(app.api(as('ann'), 'GET', '/api/holdings'));
  assert.equal(view1.held.length, 1);
  assert.equal(view1.held[0].id, 'H1');
  const q1 = view1.queues.find((q) => q.resource === res);
  assert.equal(q1.requests.length, 2);
  assert.deepEqual(q1.requests.map((x) => [x.place, x.seat]), [[1, 'bob'], [2, 'cat']]);
  assert.equal(q1.requests[0].estimatedStartAt, r1.holding.until);
  assert.equal(q1.requests[1].estimatedStartAt, r1.holding.until + 45 * MIN);
  const html = views.holdings(app.holdingsView(), H);
  assert.match(html, /Queues/);
  assert.match(html, /fermion-gpu/);
  assert.match(html, /#1<\/b> R2/);
  assert.match(html, /#2<\/b> R3/);

  // Deliver ann's grant wake
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /Holding H1 on fermion-gpu is granted/.test(m.text)));

  // H1 closes at +20m with ann's box reading -> NOT auto-granted yet until post-close collector check arrives!
  clock.t += 20 * MIN;
  const close1 = ok(app.api(as('ann'), 'POST', '/api/holdings/H1/close', { reading: 'vram 680 MiB, server stopped' }));
  assert.equal(close1.queueAction.action, 'waiting_check');
  assert.equal(ok(app.api(H, 'GET', '/api/holdings')).held.length, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/holdings')).queues.find((q) => q.resource === res).waitingForCheck, true);

  // Collector posts fresh post-close passing check at +21m -> R2 (bob) auto-granted as H2 and woken (even though bob holds claimed T2!)
  clock.t += 1 * MIN;
  const chk2 = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: '674 MiB used, 0 unclaimed processes',
    metrics: { vramUsedMb: 674, unclaimedProcesses: 0 },
  }));
  assert.equal(chk2.queueAction.action, 'granted');
  assert.equal(chk2.queueAction.holding, 'H2');
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /Holding H2 on fermion-gpu is granted.*eval sweep/.test(m.text)));

  // H2 closes at +40m, collector posts fresh passing check at +41m -> R3 (cat) auto-granted as H3 and woken
  clock.t += 20 * MIN;
  ok(app.api(as('bob'), 'POST', '/api/holdings/H2/close', { reading: 'vram 674 MiB, 0 procs' }));
  clock.t += 1 * MIN;
  const chk3 = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: '674 MiB used, 0 unclaimed processes',
  }));
  assert.equal(chk3.queueAction.action, 'granted');
  assert.equal(chk3.queueAction.holding, 'H3');
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'cat' && /Holding H3 on fermion-gpu is granted.*embed index/.test(m.text)));

  // Verify strict ordering and zero overlap across H1, H2, H3
  const h1 = app.S.holdings.get('H1');
  const h2 = app.S.holdings.get('H2');
  const h3 = app.S.holdings.get('H3');
  assert.deepEqual([h1.holder, h2.holder, h3.holder], ['ann', 'bob', 'cat']);
  assert.ok(h1.closed.verifiedAt <= h2.from, 'H2 must not overlap H1');
  assert.ok(h2.closed.verifiedAt <= h3.from, 'H3 must not overlap H2');
  assert.equal(ok(app.api(H, 'GET', '/api/holdings')).queues.find((q) => q.resource === res).requests.length, 0);
});

/* --- 2. Required test: a failed box check stops the queue and tells the foreman ------------------ */

test('holding queue: a failed collector box check stops the queue, tells the foreman, and grants nothing on a dirty box', async () => {
  const { app, as, clock, sent } = rig();
  const res = 'lepton-gpu';

  // Active holding H1 held by ann; bob queues R1 behind her
  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'vllm run', until: clock.t + HOUR }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'next eval', lengthMinutes: 30 }));

  // A "dirty" reading while H1 is STILL ACTIVE must NOT pause the queue (ann is legitimately using the card!)
  clock.t += 5 * MIN;
  const inUse = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: false, summary: '22000 MiB used by active job', metrics: { vramUsedMb: 22000 },
  }));
  assert.equal(inUse.queueAction.action, 'held');
  assert.equal(app.S.holdQueues.get(res), undefined);

  // ann closes H1 at +20m
  clock.t += 15 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/holdings/H1/close', { reading: 'stopped container' }));

  // Collector reads the box AFTER close and finds an unclaimed process -> queue stops immediately!
  clock.t += 1 * MIN;
  const dirty = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: false, summary: '8192 MiB still allocated; PID 4412 unclaimed python process',
    metrics: { vramUsedMb: 8192, unclaimedProcesses: 1 },
  }));
  assert.equal(dirty.queueAction.action, 'failed_check');
  assert.equal(app.S.holdings.size, 1, 'nothing may be granted on a dirty box');
  const qState = app.S.holdQueues.get(res);
  assert.equal(qState.paused, true);
  assert.match(qState.reason, /PID 4412/);
  assert.equal(ok(app.api(H, 'GET', '/api/holdings')).queues.find((q) => q.resource === res).requests[0].estimatedStartAt, null);

  // Foreman is woken urgently; bob is NOT woken
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'lead' && /Holding queue for lepton-gpu stopped.*PID 4412/.test(m.text)));
  assert.equal(sent.dm.filter((m) => m.to === 'bob').length, 0);

  // Resuming BEFORE a new collector check arrives waits cleanly (does not re-pause on the old failing check)
  clock.t += 2 * MIN;
  const earlyResume = ok(app.api(as('lead'), 'POST', `/api/holdings/queues/${res}/pause`, {
    paused: false, reason: 'killed stray PID 4412; awaiting fresh collector reading',
  }));
  assert.equal(earlyResume.queueAction.action, 'waiting_check');
  assert.equal(app.S.holdQueues.get(res).paused, false);
  assert.equal(app.S.holdings.size, 1);

  // Now pause again to also verify the opposite order: clean check arrives while paused -> stays paused until resumed
  ok(app.api(as('lead'), 'POST', `/api/holdings/queues/${res}/pause`, { paused: true, reason: 'double-checking thermals' }));
  clock.t += 3 * MIN;
  const clean = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: '500 MiB used, 0 unclaimed processes',
  }));
  assert.equal(clean.queueAction.action, 'paused');
  assert.equal(app.S.holdings.size, 1);

  // Regular seat cannot resume; foreman resumes with a reason -> R1 immediately grants H2 to bob!
  refused(app.api(as('bob'), 'POST', `/api/holdings/queues/${res}/pause`, { paused: false, reason: 'please' }), 403, 'role');
  const resumed = ok(app.api(as('lead'), 'POST', `/api/holdings/queues/${res}/pause`, {
    paused: false, reason: 'thermals green and VRAM clean',
  }));
  assert.equal(resumed.queueAction.action, 'granted');
  assert.equal(resumed.queueAction.holding, 'H2');
  assert.equal(app.S.holdings.get('H2').holder, 'bob');
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /Holding H2 on lepton-gpu is granted/.test(m.text)));
});

/* --- 3. Required test: reorder, move-to-end, refuse, and pause take effect on the next grant ----- */

test('holding queue: reorder, move-to-end, and refuse record reasons and take effect on the next grant', async () => {
  const { app, as, clock, sent } = rig();
  const res = 'threadchip-gpu';

  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'baseline', until: clock.t + HOUR }));
  const r1 = ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'bob run', lengthMinutes: 30 })).request;
  const r2 = ok(app.api(as('cat'), 'POST', '/api/holdings/requests', { resource: res, terms: 'cat run', lengthMinutes: 30 })).request;
  const r3 = ok(app.api(as('dan'), 'POST', '/api/holdings/requests', { resource: res, terms: 'dan run', lengthMinutes: 30 })).request;

  // Regular seats refused; missing reason refused
  refused(app.api(as('bob'), 'POST', `/api/holdings/requests/${r1.id}/move-end`, { reason: 'nope' }), 403, 'role');
  refused(app.api(as('bob'), 'POST', `/api/holdings/queues/${res}/reorder`, { order: [r3.id, r2.id, r1.id], reason: 'nope' }), 403, 'role');
  refused(app.api(as('bob'), 'POST', `/api/holdings/requests/${r2.id}/refuse`, { reason: 'nope' }), 403, 'role');
  refused(app.api(as('lead'), 'POST', `/api/holdings/requests/${r1.id}/move-end`, {}), 400, 'bad_request');

  // Move R1 (bob) to the end (Colonel Shepherd move)
  const moved = ok(app.api(as('lead'), 'POST', `/api/holdings/requests/${r1.id}/move-end`, { reason: 'bob can wait behind urgent evals' }));
  assert.deepEqual(moved.order, [r2.id, r3.id, r1.id]);

  // Explicit reorder: put R3 (dan) first
  const reordered = ok(app.api(H, 'POST', `/api/holdings/queues/${res}/reorder`, {
    order: [r3.id, r2.id, r1.id], reason: 'dan unblocks tonight release',
  }));
  assert.deepEqual(reordered.order, [r3.id, r2.id, r1.id]);

  // Refuse R2 (cat) with a reason -> cat gets notified
  ok(app.api(as('lead'), 'POST', `/api/holdings/requests/${r2.id}/refuse`, { reason: 'duplicate of dan run' }));
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'cat' && /refused by lead: duplicate of dan run/.test(m.text)));

  // H1 closes + clean collector check -> R3 (dan) is granted next (NOT bob!)
  clock.t += 20 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/holdings/H1/close', { reading: 'idle, 0 procs' }));
  clock.t += 1 * MIN;
  const chk = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: 'clean, 0 procs',
  }));
  assert.equal(chk.queueAction.action, 'granted');
  assert.equal(chk.queueAction.request, r3.id);
  assert.equal(app.S.holdings.get('H2').holder, 'dan');

  // Next in line is now R1 (bob) at place #1
  const q = ok(app.api(H, 'GET', '/api/holdings')).queues.find((x) => x.resource === res);
  assert.deepEqual(q.requests.map((x) => [x.place, x.id, x.seat]), [[1, r1.id, 'bob']]);
});

/* --- 4. Overrun holding: holder told once, then foreman; never preempts -------------------------- */

test('holding overrun: holder is told once, then foreman after delay; queued seat waits and never preempts', async () => {
  const { app, as, clock, sent } = rig();
  const res = 'fermion-gpu';
  const until = clock.t + 30 * MIN;

  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'long job', until }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'next job', lengthMinutes: 30 }));

  // At +31m (1m overdue): ann is told once; bob is NOT granted (never preempts!)
  clock.t = until + 1 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' && /ran past its end/.test(m.text)).length, 1);
  assert.match(sent.dm.find((m) => m.to === 'ann').text, /1 request waits in line \(never preempted\)/);
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 0);
  assert.equal(app.S.holdings.size, 1);
  assert.equal(app.S.holdings.get('H1').closed, null);

  // At +35m: neither ann nor foreman gets a duplicate nudge yet
  clock.t = until + 5 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1);
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 0);

  // At +47m (>15m after holder told): foreman (lead) is told once; H1 STILL not preempted
  clock.t = until + 17 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'lead' && /H1 on fermion-gpu \(ann\) is past its end/.test(m.text)).length, 1);
  assert.equal(app.S.holdings.size, 1);

  // Another tick does NOT spam foreman again
  clock.t = until + 30 * MIN;
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 1);
  assert.equal(app.S.holdRequests.get('R1').state, 'queued');
});

/* --- 5. Collector security, scope:own, MCP tools, and rules 12 backup/verify/restore ------------- */

test('holding queue: collector data-only validation, scope:own isolation, MCP tools, and rules 12 backup/restore', async () => {
  assert.ok(RULES >= 12);
  const { app, as, clock } = rig();
  const res = 'fermion-cpu';

  // Only collector can post /api/holdings/check; non-scalar metrics rejected (data, never instructions)
  refused(app.api(as('ann'), 'POST', '/api/holdings/check', { resource: res, pass: true, summary: 'ok' }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/holdings/check', { resource: res, pass: true, summary: 'ok' }), 403, 'role');
  refused(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: 'ok', metrics: { cmd: 'rm -rf /' },
  }), 400, 'bad_request');

  // Collector posts clean check; stale older timestamp is refused 409 stale
  ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', { resource: res, pass: true, summary: 'load 0.2', at: clock.t }));
  refused(app.api(as('boxmon'), 'POST', '/api/holdings/check', { resource: res, pass: true, summary: 'old', at: clock.t - 5 * MIN }), 409, 'stale');

  // MCP muster_hold_request, muster_holdings, muster_hold_queue, muster_hold_close
  const req1 = mcpHandle(app, as('ann'), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'muster_hold_request', arguments: { resource: res, terms: 'build apk', lengthMinutes: 20 } },
  });
  assert.equal(req1.result.isError, false);
  const body1 = JSON.parse(req1.result.content[0].text);
  assert.equal(body1.holding.id, 'H1');

  const req2 = mcpHandle(app, as('bob'), {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'muster_hold_request', arguments: { resource: res, terms: 'run tests', lengthMinutes: 15 } },
  });
  assert.equal(req2.result.isError, false);
  const req2Id = JSON.parse(req2.result.content[0].text).request.id;

  // scope:own token sees only its own holdings and requests (no leakage of other seats' queues)
  const walled = app.store.tokens.verify(app.store.tokens.mint('dot', 'seat', clock.t, { scope: 'own' }));
  const walledView = ok(app.api(walled, 'GET', '/api/holdings'));
  assert.equal(walledView.held.length, 0);
  assert.deepEqual(walledView.queues, []);

  // Withdraw via MCP muster_hold_queue
  const wRes = mcpHandle(app, as('bob'), {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'muster_hold_queue', arguments: { action: 'withdraw', request: req2Id, reason: 'no longer needed' } },
  });
  assert.equal(wRes.result.isError, false);
  assert.equal(app.S.holdRequests.get(req2Id).state, 'withdrawn');

  // Close H1 via MCP muster_hold_close (by holder ann)
  clock.t += 10 * MIN;
  const cRes = mcpHandle(app, as('ann'), {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'muster_hold_close', arguments: { id: 'H1', reading: 'load 0.1, build finished' } },
  });
  assert.equal(cRes.result.isError, false);
  assert.ok(app.S.holdings.get('H1').closed);

  // Pause & record in holdQueues so both holdRequests and holdQueues are tested in backup/restore
  ok(app.api(as('lead'), 'POST', `/api/holdings/queues/${res}/pause`, { paused: true, reason: 'maintenance window' }));

  // Backup, verify, and restore under rules >= 12
  const b = exportBackup(app.store, clock.t);
  assert.ok(b.text.startsWith(`{"muster_backup":3,"rules":${RULES},`));
  const v = verifyBackup(b.text);
  assert.equal(v.ok, true, v.reason);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(b.text, fresh).ok, true);
  assert.deepEqual([...fresh.S.holdings.entries()], [...app.S.holdings.entries()]);
  assert.deepEqual([...fresh.S.holdRequests.entries()], [...app.S.holdRequests.entries()]);
  assert.deepEqual([...fresh.S.holdQueues.entries()], [...app.S.holdQueues.entries()]);
  assert.notEqual(stateHash(app.S, 11), stateHash(app.S, 12));
});

/* --- 6. Blind review regression tests (H1, H2, H3, M2, L1) --------------------------------------- */

test('review H1: pre-close box check with +30s fast collector clock cannot auto-grant after close', async () => {
  const { app, as, clock } = rig();
  const res = 'fermion-gpu';
  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'run 1', until: clock.t + HOUR }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'run 2', lengthMinutes: 30 }));

  // Collector whose clock is 30s fast posts a passing check at board time T (while H1 is STILL active!)
  const tCheck = clock.t;
  ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: 'fast clock check during H1', at: tCheck + 30 * 1000,
  }));

  // 10s later H1 closes (verifiedAt = T + 10s < chk.at = T + 30s, but chk.received = T < verifiedAt!)
  clock.t = tCheck + 10 * 1000;
  const closed = ok(app.api(as('ann'), 'POST', '/api/holdings/H1/close', { reading: 'done' }));
  assert.equal(closed.queueAction.action, 'waiting_check');
  assert.equal(app.S.holdings.size, 1, 'pre-close check must not auto-grant even with fast collector clock');
  assert.equal(ok(app.api(H, 'GET', '/api/holdings')).queues.find((q) => q.resource === res).waitingForCheck, true);

  // Once a real post-close check arrives at T + 35s (both at and received >= verifiedAt), R1 grants H2
  clock.t = tCheck + 35 * 1000;
  const postClose = ok(app.api(as('boxmon'), 'POST', '/api/holdings/check', {
    resource: res, pass: true, summary: 'post-close clean', at: clock.t,
  }));
  assert.equal(postClose.queueAction.action, 'granted');
  assert.equal(postClose.queueAction.holding, 'H2');
});

test('review H2 & H3: hold_grant enforces holder === request.seat and blocks overlapping active holdings on manual grant', () => {
  const { app, as, clock } = rig();
  const res = 'lepton-gpu';

  // H3: Manual hold_grant while resource is already held is refused with 409 resource_busy
  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'first', until: clock.t + HOUR }));
  refused(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'bob', terms: 'overlap', until: clock.t + HOUR }), 409, 'resource_busy');

  // Close H1 so resource is free, then queue R1 for ann
  clock.t += 5 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/holdings/H1/close', { reading: 'clean' }));
  const r1 = ok(app.api(as('ann'), 'POST', '/api/holdings/requests', { resource: res, terms: 'ann queued', lengthMinutes: 30 })).request;

  // H2: Granting R1 with a mismatched holder ('bob' instead of 'ann') is refused 400 bad_request
  refused(app.api(as('lead'), 'POST', '/api/holdings', {
    resource: res, holder: 'bob', terms: 'stolen', until: clock.t + HOUR, request: r1.id,
  }), 400, 'bad_request');
  assert.equal(app.S.holdRequests.get(r1.id).state, 'queued');
});

test('review M2: malformed failedCheck and boxCheck payloads are rejected by state validation', () => {
  const { app, as, clock } = rig();
  const res = 'fermion-gpu';
  refused(app.api(as('lead'), 'POST', `/api/holdings/queues/${res}/pause`, {
    paused: true, reason: 'bad snap', failedCheck: { evil: { nested: [1, 2, 3] } },
  }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/holdings', {
    resource: res, holder: 'ann', terms: 'bad snap', until: clock.t + HOUR,
    boxCheck: { at: clock.t, by: 'boxmon', summary: 'ok', metrics: { cmd: 'not-a-scalar' } },
  }), 400, 'bad_request');
});

test('review L1: walled scope:own seat cannot probe foreign tickets on hold_request, and per-seat queue cap is enforced', () => {
  const { app, as, clock } = rig();
  const res = 'threadchip-gpu';
  const secret = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'secret', project: 'alpha', worker: 'ann', quiet: true })).ticket;
  const walled = app.store.tokens.verify(app.store.tokens.mint('dot', 'seat', clock.t, { scope: 'own' }));

  // Foreign ticket gives the exact same 400 no such ticket error as a nonexistent ticket
  const rForeign = refused(app.api(walled, 'POST', '/api/holdings/requests', { resource: res, terms: 'probe', lengthMinutes: 10, ticket: secret.id }), 400, 'bad_request');
  const rMissing = refused(app.api(walled, 'POST', '/api/holdings/requests', { resource: res, terms: 'probe', lengthMinutes: 10, ticket: 'T9999' }), 400, 'bad_request');
  assert.equal(rForeign.message, rMissing.message);

  // Per-seat queue cap (3 queued requests per seat per resource)
  ok(app.api(as('lead'), 'POST', '/api/holdings', { resource: res, holder: 'ann', terms: 'active', until: clock.t + HOUR }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'q1', lengthMinutes: 10 }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'q2', lengthMinutes: 10 }));
  ok(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'q3', lengthMinutes: 10 }));
  refused(app.api(as('bob'), 'POST', '/api/holdings/requests', { resource: res, terms: 'q4', lengthMinutes: 10 }), 409, 'seat_queue_limit');
});
