/* not-now.test.mjs: tests for T498 ("Not now" deferral on questions & to-dos, and /?by=project + /?by=seat views). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import { makeServer } from '../src/server.mjs';
import { RULES, OLDEST_RULES, isDeferred } from '../src/state.mjs';
import { openStore } from '../src/store.mjs';
import { exportBackup, verifyBackup, restoreBackup } from '../src/backup.mjs';
import { handle as mcpHandle } from '../src/mcp.mjs';
import { buildAsksSnapshot } from '../src/call.mjs';

const H = { name: 'owner', role: 'human' };
const ASK = { what: 'Ship the release today?', why: 'Tests are green.', options: ['Yes', 'Wait'], recommend: 'Yes', against: 'late hour' };

function rig(cfg = {}, start = Date.UTC(2026, 5, 10, 15, 0, 0)) {
  const clock = { t: start };
  const wakes = [];
  const pages = [];
  const app = makeApp(
    { tz: 'America/Chicago', projects: ['Alpha', 'Beta'], asksAtOnce: 3, wakeSettleSeconds: 0, ...cfg },
    {
      now: () => clock.t,
      fetch: async (url, init = {}) => {
        const s = String(url);
        if (s.endsWith('/send')) {
          const body = JSON.parse(init.body || '{}');
          wakes.push({ to: body.to, text: body.text, at: clock.t });
          return { ok: true, status: 200, text: async () => JSON.stringify({ delivered_to: 1 }) };
        }
        pages.push({ url: s, headers: init.headers || {}, body: init.body || '', at: clock.t });
        return { ok: true, status: 200, text: async () => '' };
      },
      log() {},
    },
  );
  app.store.tokens.mint('router', 'foreman');
  app.store.tokens.mint('lead', 'seat');
  app.store.tokens.mint('ann', 'seat');
  app.store.tokens.mint('bob', 'seat');
  app.store.tokens.mint('carol', 'seat');
  app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: 'lead' });
  app.api(H, 'POST', '/api/projects', { name: 'Beta', lead: null });
  const as = (name) => ({ name, role: name === 'router' ? 'foreman' : 'seat' });
  return { app, as, clock, wakes, pages };
}

function makeHumanAsk(app, as, { project = 'Beta', worker = 'ann', asker = 'router', action = false, what = 'Approve this?', expiresInMinutes = undefined } = {}) {
  const opened = app.api(as('router'), 'POST', '/api/tickets', { title: 'Task: ' + what, project, worker, check: { kind: 'human' } });
  assert.equal(opened.status, 200);
  const tid = opened.body.ticket.id;
  assert.equal(app.api(as(worker), 'POST', `/api/tickets/${tid}/claim`, {}).status, 200);
  const body = action
    ? { action: true, what }
    : { ...ASK, what, ...(expiresInMinutes !== undefined ? { expiresInMinutes } : {}) };
  const asked = app.api(as(asker), 'POST', `/api/tickets/${tid}/ask`, body);
  assert.equal(asked.status, 200);
  const askId = asked.body.ticket.asks.at(-1).id;
  const stage = asked.body.ticket.asks.at(-1).to;
  if (stage === 'lead') {
    assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${tid}/promote`, { approval: askId }).status, 200);
  }
  if (app.S.tickets.get(tid).asks.find((a) => a.id === askId).to === 'foreman') {
    assert.equal(app.api(as('router'), 'POST', `/api/tickets/${tid}/promote`, {
      approval: askId,
      ...(action ? {} : { recommend: 'Yes', against: 'risk' }),
    }).status, 200);
  }
  return { tid, askId };
}

test('T498 rules and backup: RULES is 16, OLDEST_RULES is 2, timed and own-words deferrals round-trip cleanly', () => {
  assert.equal(RULES, 16);
  assert.equal(OLDEST_RULES, 2);
  const { app, as, clock } = rig();
  const q1 = makeHumanAsk(app, as, { what: 'Timed question' });
  const q2 = makeHumanAsk(app, as, { action: true, what: 'Own words to-do' });

  const r1 = app.api(H, 'POST', `/api/tickets/${q1.tid}/defer`, { approval: q1.askId, preset: 'tomorrow' });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ignored, undefined);
  const r2 = app.api(H, 'POST', `/api/tickets/${q2.tid}/defer`, { approval: q2.askId, when: 'a quiet hour' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.ignored, undefined);

  const bak = exportBackup(app.store, clock.t);
  assert.match(bak.text.split('\n')[0], /"rules":16/);
  const ver = verifyBackup(bak.text);
  assert.equal(ver.ok, true, ver.reason);

  const fresh = openStore();
  const rest = restoreBackup(bak.text, fresh);
  assert.equal(rest.ok, true, rest.reason);
  const a1 = fresh.S.tickets.get(q1.tid).asks.find((a) => a.id === q1.askId);
  const a2 = fresh.S.tickets.get(q2.tid).asks.find((a) => a.id === q2.askId);
  assert.equal(a1.deferred.label, 'tomorrow');
  assert.equal(a1.deferred.when, null);
  assert.equal(typeof a1.deferred.until, 'number');
  assert.equal(a2.deferred.until, null);
  assert.equal(a2.deferred.when, 'a quiet hour');
});

test('T498 presets and after-date resolve on local wall clock including DST transition', () => {
  // 2026-03-07 16:00 UTC = 10:00 AM CST (America/Chicago; DST spring-forward is 2026-03-08 02:00 -> 03:00 CDT)
  const { app, as, clock } = rig({ tz: 'America/Chicago' }, Date.UTC(2026, 2, 7, 16, 0, 0));
  const q1 = makeHumanAsk(app, as, { what: 'Tonight morning' });
  const q2 = makeHumanAsk(app, as, { what: 'Tomorrow across DST' });
  const q3 = makeHumanAsk(app, as, { what: 'Next week' });
  const q4 = makeHumanAsk(app, as, { what: 'After date' });

  // 10:00 CST -> tonight = 19:00 CST = 2026-03-08 01:00 UTC
  let r = app.api(H, 'POST', `/api/tickets/${q1.tid}/defer`, { approval: q1.askId, preset: 'tonight' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 8, 1, 0, 0));
  assert.equal(r.body.ticket.approval.deferred.label, 'tonight');

  // tomorrow = 2026-03-08 08:00 CDT (UTC-5 after spring-forward!) = 2026-03-08 13:00 UTC
  r = app.api(H, 'POST', `/api/tickets/${q2.tid}/defer`, { approval: q2.askId, preset: 'tomorrow' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 8, 13, 0, 0));
  assert.equal(r.body.ticket.approval.deferred.label, 'tomorrow');

  // next_week = 2026-03-14 08:00 CDT = 2026-03-14 13:00 UTC
  r = app.api(H, 'POST', `/api/tickets/${q3.tid}/defer`, { approval: q3.askId, preset: 'next_week' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 14, 13, 0, 0));
  assert.equal(r.body.ticket.approval.deferred.label, 'next week');

  // after 2026-03-20 -> 2026-03-21 08:00 CDT = 2026-03-21 13:00 UTC
  r = app.api(H, 'POST', `/api/tickets/${q4.tid}/defer`, { approval: q4.askId, date: '2026-03-20' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 21, 13, 0, 0));
  assert.equal(r.body.ticket.approval.deferred.label, 'after 2026-03-20');

  // Bad dates and past dates refused
  assert.equal(app.api(H, 'POST', `/api/tickets/${q4.tid}/defer`, { approval: q4.askId, date: '2026-02-30' }).status, 400);
  assert.equal(app.api(H, 'POST', `/api/tickets/${q4.tid}/defer`, { approval: q4.askId, date: '2026-03-05' }).status, 400);

  // Late evening (21:00 CST = 2026-03-08 03:00 UTC): "tonight" advances to tomorrow 08:00 CDT
  clock.t = Date.UTC(2026, 2, 8, 3, 0, 0);
  const q5 = makeHumanAsk(app, as, { what: 'Late night' });
  r = app.api(H, 'POST', `/api/tickets/${q5.tid}/defer`, { approval: q5.askId, preset: 'tonight' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.label, 'tomorrow morning');
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 8, 13, 0, 0));

  // After midnight before 4 AM (Tue 2026-03-10 00:30 CDT = 2026-03-10 05:30 UTC): "tomorrow" means this morning 08:00 CDT
  clock.t = Date.UTC(2026, 2, 10, 5, 30, 0);
  const q6 = makeHumanAsk(app, as, { what: 'Midnight tomorrow' });
  r = app.api(H, 'POST', `/api/tickets/${q6.tid}/defer`, { approval: q6.askId, preset: 'tomorrow' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ticket.approval.deferred.label, 'this morning');
  assert.equal(r.body.ticket.approval.deferred.until, Date.UTC(2026, 2, 10, 13, 0, 0));
});

test('T498 roles, muster_resume, zero wakes/pages, lease/expiry isolation, Next clearing, and timed auto-return', async () => {
  const { app, as, clock, wakes, pages } = rig({
    ntfy: { url: 'http://ntfy.example.invalid', topic: 'board' },
    chillacks: { url: 'http://hub.example.invalid', from: 'board', token: 'tok' },
  });
  const qTimed = makeHumanAsk(app, as, { project: 'Alpha', worker: 'ann', asker: 'ann', what: 'Timed question', expiresInMinutes: 30 });
  const qWords = makeHumanAsk(app, as, { project: 'Alpha', worker: 'bob', asker: 'bob', action: true, what: 'Quiet-hour task' });

  // Put qTimed on top as Next before deferring
  assert.equal(app.api(as('router'), 'POST', '/api/next', { approval: qTimed.askId }).status, 200);
  assert.equal(app.exceptions().his.next.ask.id, qTimed.askId);

  // Seats cannot defer
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${qTimed.tid}/defer`, { approval: qTimed.askId, preset: 'tomorrow' }).status, 403);
  assert.equal(app.api(as('router'), 'POST', `/api/tickets/${qTimed.tid}/defer`, { approval: qTimed.askId, when: 'later' }).status, 403);

  // Clear wake/page queues accumulated during setup
  await app.tick();
  wakes.length = 0;
  pages.length = 0;

  // Defer both as human
  const until = clock.t + 6 * 3600 * 1000;
  assert.equal(app.api(H, 'POST', `/api/tickets/${qTimed.tid}/defer`, { approval: qTimed.askId, until, label: 'tonight' }).status, 200);
  assert.equal(app.api(H, 'POST', `/api/tickets/${qWords.tid}/defer`, { approval: qWords.askId, when: 'a quiet hour' }).status, 200);

  // Next was cleared; POST /api/next refuses deferred ask
  assert.equal(app.exceptions().his.next, null);
  assert.equal(app.api(as('router'), 'POST', '/api/next', { approval: qTimed.askId }).status, 409);

  // Neither is in waiting, todo, or /call snapshot; both are in deferred and visible on the ticket
  const ex = app.exceptions();
  assert.equal(ex.waitingTotal, 0);
  assert.equal(ex.todo.length, 0);
  assert.equal(ex.deferred.length, 2);
  const approvals = app.api(as('ann'), 'GET', '/api/approvals').body;
  assert.equal(approvals.waiting.length, 0);
  assert.equal(approvals.deferred.length, 2);
  const callSnap = buildAsksSnapshot(app, [qTimed.askId, qWords.askId]);
  assert.equal(callSnap.pinned.length, 0);
  assert.equal(callSnap.waiting.length, 0);
  assert.equal(callSnap.openIds.length, 0);

  // Asking seat sees deferral on the ticket
  const tView = app.api(as('bob'), 'GET', `/api/tickets/${qWords.tid}`).body;
  assert.equal(tView.ticket.approval.deferred.when, 'a quiet hour');
  assert.ok(tView.events.some((e) => e.kind === 'defer_approval' && e.approval === qWords.askId));

  // Timed deferral produces zero wakes and zero pages; own-words deferral wakes the asking seat ONCE (with his words & muster_resume) and never nudges router
  clock.t += 2 * 3600 * 1000;
  await app.tick();
  assert.equal(pages.length, 0, 'deferral must produce zero pages');
  assert.equal(wakes.length, 1, 'own-words deferral wakes only the asking seat once; timed stays silent');
  assert.equal(wakes[0].to, 'bob');
  assert.match(wakes[0].text, /a quiet hour/);
  assert.match(wakes[0].text, /muster_resume/);
  // Advancing another 2 hours past unansweredMs must NOT nudge router about the deferred wake
  wakes.length = 0;
  clock.t += 2 * 3600 * 1000;
  await app.tick();
  assert.equal(wakes.length, 0, 'nobody nudges after own-words deferral wake');
  assert.equal(app.S.tickets.get(qTimed.tid).state, 'needs_human');
  assert.equal(app.S.tickets.get(qTimed.tid).lease.expires, null);
  assert.equal(app.exceptions().stale.length, 0);

  // Timed deferral: seats cannot bring it back early
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${qTimed.tid}/defer`, { approval: qTimed.askId, clear: true }).status, 403);
  assert.equal(app.api(as('router'), 'POST', `/api/tickets/${qTimed.tid}/defer`, { approval: qTimed.askId, clear: true }).status, 403);

  // Own-words deferral: unrelated seat cannot bring it back, asking seat (bob) CAN via MCP muster_resume
  assert.equal(app.api(as('carol'), 'POST', `/api/tickets/${qWords.tid}/defer`, { approval: qWords.askId, clear: true }).status, 403);
  const mcpRes = mcpHandle(app, as('bob'), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'muster_resume', arguments: { id: qWords.tid, approval: qWords.askId } },
  });
  assert.equal(mcpRes.result.isError, false, JSON.stringify(mcpRes));
  assert.equal(app.exceptions().todo.length, 1);
  assert.equal(app.exceptions().todo[0].ask.id, qWords.askId);
  assert.equal(app.exceptions().deferred.length, 1);

  // Timed deferral comes back by itself when clock reaches until, tick bumps pageMark and notifies listeners, and pageMark stays strictly monotonic
  let notified = 0;
  const off = app.onChange(() => { notified += 1; });
  const markBefore = app.pageMark();
  clock.t = until + 1000;
  assert.equal(isDeferred(app.S.tickets.get(qTimed.tid).approval, clock.t), false);
  await app.tick();
  off();
  assert.ok(app.pageMark() > markBefore, 'tick must advance pageMark when timed deferral matures');
  assert.ok(notified >= 1, 'tick must notify open-page listeners when timed deferral matures');
  assert.equal(app.S.tickets.get(qTimed.tid).state, 'needs_human');
  assert.equal(app.exceptions().waitingTotal, 1);
  assert.equal(app.exceptions().waiting[0].ask.id, qTimed.askId);
  assert.equal(app.exceptions().deferred.length, 0);

  // Deciding, re-deferring, or withdrawing a returned card must ALWAYS increase pageMark (never cancel out)
  const markBeforeDecide = app.pageMark();
  assert.equal(app.api(H, 'POST', `/api/tickets/${qTimed.tid}/decide`, { approval: qTimed.askId, choice: 'Yes' }).status, 200);
  assert.ok(app.pageMark() > markBeforeDecide, 'deciding a returned card must advance pageMark');

  const qMon = makeHumanAsk(app, as, { project: 'Alpha', worker: 'ann', asker: 'ann', what: 'Monotonic mark test' });
  assert.equal(app.api(H, 'POST', `/api/tickets/${qMon.tid}/defer`, { approval: qMon.askId, preset: 'tomorrow' }).status, 200);
  clock.t += 2 * 24 * 3600 * 1000;
  await app.tick();
  const markBeforeRedefer = app.pageMark();
  assert.equal(app.api(H, 'POST', `/api/tickets/${qMon.tid}/defer`, { approval: qMon.askId, preset: 'tomorrow' }).status, 200);
  assert.ok(app.pageMark() > markBeforeRedefer, 're-deferring a returned card must advance pageMark');
  clock.t += 2 * 24 * 3600 * 1000;
  await app.tick();
  const markBeforeWithdraw = app.pageMark();
  assert.equal(app.api(as('ann'), 'POST', `/api/tickets/${qMon.tid}/withdraw`, { approval: qMon.askId, reason: 'done elsewhere' }).status, 200);
  assert.ok(app.pageMark() > markBeforeWithdraw, 'withdrawing a returned card must advance pageMark');
});

test('T498 returning cards land in New today (never buried in Older or Waiting longer) and say Back on your list', async () => {
  const { app, as, clock } = rig({ foldTodosAfterDays: 14 });
  const DAY = 24 * 3600 * 1000;
  const oldTodo = makeHumanAsk(app, as, { project: 'Beta', worker: 'ann', asker: 'ann', action: true, what: 'Replug the box' });
  const oldQ = makeHumanAsk(app, as, { project: 'Beta', worker: 'ann', asker: 'ann', action: false, what: 'Ship the fix?' });
  const oldOwn = makeHumanAsk(app, as, { project: 'Beta', worker: 'bob', asker: 'bob', action: true, what: 'Call the vendor' });

  // Wait 10 days, then defer for next week / own words
  clock.t += 10 * DAY;
  assert.equal(app.api(H, 'POST', `/api/tickets/${oldTodo.tid}/defer`, { approval: oldTodo.askId, preset: 'next_week' }).status, 200);
  assert.equal(app.api(H, 'POST', `/api/tickets/${oldQ.tid}/defer`, { approval: oldQ.askId, preset: 'next_week' }).status, 200);
  assert.equal(app.api(H, 'POST', `/api/tickets/${oldOwn.tid}/defer`, { approval: oldOwn.askId, when: 'a quiet hour' }).status, 200);

  // Advance 7 days (to-do is now 17 days old > 14-day fold threshold): timed cards return into New today!
  clock.t += 7 * DAY + 3600 * 1000;
  await app.tick();
  const ex1 = app.exceptions();
  assert.ok(ex1.his.fresh.some((c) => c.ask && c.ask.id === oldTodo.askId), 'returned to-do must land in New today, not Older');
  assert.ok(!ex1.his.older.some((c) => c.ask && c.ask.id === oldTodo.askId), 'returned to-do must not be buried in Older');
  assert.ok(ex1.his.fresh.some((c) => c.ask && c.ask.id === oldQ.askId), 'returned question must land in New today, not Waiting longer');

  // Seat brings own-words to-do back on day 17: lands in New today!
  assert.equal(app.api(as('bob'), 'POST', `/api/tickets/${oldOwn.tid}/defer`, { approval: oldOwn.askId, clear: true }).status, 200);
  const ex2 = app.exceptions();
  assert.ok(ex2.his.fresh.some((c) => c.ask && c.ask.id === oldOwn.askId), 'seat-resumed to-do must land in New today, not Older');
  assert.ok(!ex2.his.older.some((c) => c.ask && c.ask.id === oldOwn.askId), 'seat-resumed to-do must not be buried in Older');

  // Rendered HTML marks returning cards clearly as "Back on your list"
  const { home } = await import('../src/views.mjs');
  const html = home(ex2, H);
  assert.match(html, /Back on your list/);
  assert.match(html, /brought back by bob/);
});

test('T498 views: /?by=project and /?by=seat keep every active card, honor project order, and render #put-off in all views', async () => {
  const clock = { t: Date.UTC(2026, 5, 20, 16, 0, 0) };
  const srv = makeServer(
    { db: ':memory:', tz: 'UTC', projects: ['Alpha', 'Beta'], asksAtOnce: 2, foldTodosAfterDays: 14 },
    { now: () => clock.t, clientIp: () => '100.64.0.9', log() {} },
  );
  const app = srv.app;
  app.store.tokens.mint('router', 'foreman');
  app.store.tokens.mint('ann', 'seat');
  app.store.tokens.mint('bob', 'seat');
  app.api(H, 'POST', '/api/projects', { name: 'Alpha', lead: null });
  app.api(H, 'POST', '/api/projects', { name: 'Beta', lead: null });
  const as = (name) => ({ name, role: name === 'router' ? 'foreman' : 'seat' });

  // 1 old to-do (20 days old, folded in Now view)
  clock.t -= 20 * 24 * 3600 * 1000;
  const oldTodo = makeHumanAsk(app, as, { project: 'Beta', worker: 'bob', asker: 'bob', action: true, what: 'Old folded to-do' });
  clock.t += 20 * 24 * 3600 * 1000;

  // 4 questions (exceeds asksAtOnce=2) across Alpha & Beta, ann & bob
  const a1 = makeHumanAsk(app, as, { project: 'Alpha', worker: 'ann', asker: 'ann', what: 'Alpha Q1' });
  const a2 = makeHumanAsk(app, as, { project: 'Alpha', worker: 'bob', asker: 'bob', what: 'Alpha Q2' });
  const a3 = makeHumanAsk(app, as, { project: 'Beta', worker: 'ann', asker: 'ann', what: 'Beta Q3' });
  const a4 = makeHumanAsk(app, as, { project: 'Beta', worker: 'bob', asker: 'bob', what: 'Beta Q4' });
  // 1 deferred card
  const aDef = makeHumanAsk(app, as, { project: 'Alpha', worker: 'ann', asker: 'ann', what: 'Deferred Alpha Q5' });
  assert.equal(app.api(H, 'POST', `/api/tickets/${aDef.tid}/defer`, { approval: aDef.askId, when: 'after dinner' }).status, 200);

  const addr = await srv.listen(0, '127.0.0.1');
  try {
    const code = app.store.human.signinCode('owner', clock.t);
    const signRes = await fetch(`http://127.0.0.1:${addr.port}/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'code=' + encodeURIComponent(code),
      redirect: 'manual',
    });
    const cookie = signRes.headers.get('set-cookie').split(';')[0];
    const getHtml = async (path) => {
      const r = await fetch(`http://127.0.0.1:${addr.port}${path}`, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200);
      return r.text();
    };

    const hNow = await getHtml('/');
    const hProj = await getHtml('/?by=project');
    const hSeat = await getHtml('/?by=seat');

    // All three views show tabs and the #put-off fold with Bring back
    for (const html of [hNow, hProj, hSeat]) {
      assert.match(html, /href="\/\?by=project"/);
      assert.match(html, /href="\/\?by=seat"/);
      assert.match(html, /id="put-off"/);
      assert.match(html, /Put off for later \(1\)/);
      assert.match(html, /Deferred Alpha Q5/);
      assert.match(html, /Bring back/);
    }

    // By project: Alpha comes before Beta; all 5 active items appear (4 questions + 1 old to-do) and deferred card is NOT inside project groups
    const alphaPos = hProj.indexOf('data-group-project="Alpha"');
    const betaPos = hProj.indexOf('data-group-project="Beta"');
    assert.ok(alphaPos > 0 && betaPos > alphaPos, 'Alpha must appear before Beta');
    const projBeforePutOff = hProj.slice(0, hProj.indexOf('id="put-off"'));
    for (const id of [a1.askId, a2.askId, a3.askId, a4.askId, oldTodo.askId]) {
      assert.ok(projBeforePutOff.includes(`id="${id}"`), `By project missing active card ${id}`);
    }
    assert.ok(!projBeforePutOff.includes(`id="${aDef.askId}"`), 'Deferred card must not appear in active project groups');

    // By seat: bob (3 active: a2, a4, oldTodo) comes before ann (2 active: a1, a3); all 5 active cards appear
    const bobPos = hSeat.indexOf('data-group-seat="bob"');
    const annPos = hSeat.indexOf('data-group-seat="ann"');
    assert.ok(bobPos > 0 && annPos > bobPos, 'bob (3) must appear before ann (2)');
    const seatBeforePutOff = hSeat.slice(0, hSeat.indexOf('id="put-off"'));
    for (const id of [a1.askId, a2.askId, a3.askId, a4.askId, oldTodo.askId]) {
      assert.ok(seatBeforePutOff.includes(`id="${id}"`), `By seat missing active card ${id}`);
    }
    assert.ok(!seatBeforePutOff.includes(`id="${aDef.askId}"`), 'Deferred card must not appear in active seat groups');

    // Ticket page shows defer_approval history in plain words
    const tHtml = await getHtml(`/t/${aDef.tid}`);
    assert.match(tHtml, /put ask .* off: &quot;after dinner&quot;/);
  } finally {
    await srv.close();
  }
});
