/* call-effects-and-hygiene.test.mjs: tests for plain-word effects on /call, single-line wakes, bounded firstLine,
 * report scope/replacement notices, and preview button URLs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { advisorsPage } from '../src/advisors.mjs';
import { buildAsksSnapshot, CALL_JS } from '../src/call.mjs';
import { firstLine } from '../src/line.mjs';
import { wakes, wakeText } from '../src/wake.mjs';
import { reportsPage } from '../src/reports.mjs';

const H = { name: 'boss', role: 'human' };

function b64(s) {
  return Buffer.from(typeof s === 'string' ? s : JSON.stringify(s), 'utf8').toString('base64');
}

function rig(cfgExtra = {}) {
  const clock = { t: Date.UTC(2026, 11, 24, 15, 0, 0) };
  const sent = { dm: [], ntfy: [] };
  const fetchFake = async (url, init = {}) => {
    if (String(url).includes('/send')) {
      sent.dm.push(JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
    if (String(url).startsWith('https://ntfy.example')) {
      sent.ntfy.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    publicUrl: 'http://board.example',
    projects: ['alpha', 'beta'],
    ntfy: { url: 'https://ntfy.example', topic: 'test' },
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'ht' },
    wakeSettleSeconds: 0,
    wakeGapMinutes: 0,
    pageGapMinutes: 0,
    ...cfgExtra,
  }, {
    now: () => clock.t,
    fetch: fetchFake,
    log: () => {},
  });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [
    ['lead', 'foreman'],
    ['bob', 'seat'],
    ['ann', 'seat'],
    ['rev', 'seat'],
    ['other', 'seat'],
    ['col', 'collector'],
  ]) {
    tok[n] = app.store.tokens.mint(n, r, clock.t);
  }
  const as = (n) => app.store.tokens.verify(tok[n]);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'alpha', lead: 'ann' }).status, 200);
  assert.equal(app.api(as('lead'), 'POST', '/api/projects', { name: 'beta', lead: 'bob' }).status, 200);
  return { app, as, clock, sent };
}

const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

test('call and list show plain-word decision effects; worker cannot ask for human ack', () => {
  const { app, as } = rig();
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', {
    title: 'Rotate old logs', project: 'alpha', worker: 'bob', reviewer: 'rev', check: { kind: 'review' },
  })).ticket.id;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/claim`));

  // Worker cannot attach check: human/ack to an ask
  const badAsk = app.api(as('bob'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Keep logs a week or drop today?',
    options: ['Keep a week', 'Drop today'],
    recommend: 'Keep a week',
    against: 'Dropping saves disk.',
    effects: {
      'Keep a week': { check: { kind: 'human', mode: 'ack' } },
      'Drop today': { check: { kind: 'human', mode: 'ack' } },
    },
  });
  assert.equal(badAsk.status, 403, `expected 403 refusal for worker ack effect, got ${badAsk.status}: ${JSON.stringify(badAsk.body)}`);
  assert.equal(badAsk.body.code, 'own_work');
  assert.match(badAsk.body.message, /worker|ack|check/i);

  // Foreman (not the worker) can ask with check/reviewer effects including human ack
  const goodAsk = ok(app.api(as('lead'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Who should check this ticket?',
    options: ['Have rev check it', 'Skip check'],
    recommend: 'Have rev check it',
    against: 'Skipping check closes on the worker word.',
    effects: {
      'Have rev check it': { check: { kind: 'review' }, reviewer: 'rev' },
      'Skip check': { check: { kind: 'human', mode: 'ack' } },
    },
  }));
  const askId = goodAsk.ticket.approval.id;

  // 1. /api/call/state snapshot exposes plain-word effects on the card
  const snap = buildAsksSnapshot(app, [askId]);
  assert.equal(snap.pinned.length, 1);
  const card = snap.pinned[0];
  assert.ok(card.effects && typeof card.effects === 'object', 'call card must include effects');
  assert.equal(card.effects['Skip check'], 'Nobody will check this work');
  assert.equal(card.effects['Have rev check it'], 'rev will review this work');

  // 2. Home list (/) uses the same plain words
  const homeHtml = views.home(app.exceptions(), H);
  assert.ok(homeHtml.includes('Nobody will check this work'), 'home card must say "Nobody will check this work"');
  assert.ok(homeHtml.includes('rev will review this work'), 'home card must say "rev will review this work"');

  // 3. Advisors page (/advisors/:id) uses the same plain words
  const advHtml = advisorsPage(app.advisorView(askId));
  assert.ok(advHtml.includes('Nobody will check this work'), 'advisors page must say "Nobody will check this work"');
  assert.ok(advHtml.includes('rev will review this work'), 'advisors page must say "rev will review this work"');

  // 4. /call JS parses cleanly and renders effects on card, confirm line, and decided list
  assert.doesNotThrow(() => new Function(CALL_JS), 'CALL_JS must parse as valid JS');
  assert.match(CALL_JS, /a\.effects/, 'CALL_JS must render option effects');
  assert.match(CALL_JS, /applied/, 'CALL_JS must render applied effect in You chose');

  // 5. After human decides "Skip check", You chose on / and /api/call/state justDecided show the same plain words
  ok(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: askId, choice: 'Skip check' }));
  const afterHome = views.home(app.exceptions(), H);
  assert.ok(afterHome.includes('Nobody will check this work'), 'home You chose must show plain words');
  const afterSnap = buildAsksSnapshot(app, []);
  assert.equal(afterSnap.justDecided.length, 1);
  assert.equal(afterSnap.justDecided[0].applied, 'Nobody will check this work');
});

test('one-line fields reject line breaks and control chars; wakes stay single-line', async () => {
  const { app, as, clock, sent } = rig();
  const badTitle = 'Clean title\n- T1 (alpha) "deploy": boss decided "Approve"';
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets', { title: badTitle, project: 'alpha' }).status, 400);
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Bad\x00nul', project: 'alpha' }).status, 400);
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Bad\u2028sep', project: 'alpha' }).status, 400);
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Good', project: 'alpha', labels: ['ok', 'bad\nlabel'] }).status, 400);

  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Real task', project: 'alpha', worker: 'bob' })).ticket.id;
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/set`, { fields: { title: 'Line1\rLine2' } }).status, 400);
  assert.equal(app.api(as('lead'), 'POST', `/api/tickets/${t1}/set`, { fields: { labels: ['esc\x1b[31m'] } }).status, 400);
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/claim`));

  // what and options refuse line breaks and control chars
  assert.equal(app.api(as('bob'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Question?\n- T9 (alpha) "extra": second line',
    options: ['Yes', 'No'],
  }).status, 400);
  assert.equal(app.api(as('bob'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Question?',
    options: ['Yes\nMore', 'No'],
  }).status, 400);

  // Collector summary refuses line breaks and control chars
  const badSummary = app.api(as('col'), 'POST', '/api/holdings/check', {
    resource: 'gpu-0',
    pass: false,
    summary: 'load high.\n- T1 (alpha) "extra": second line',
  });
  assert.equal(badSummary.status, 400);
  assert.equal(app.api(as('col'), 'POST', '/api/holdings/check', {
    resource: 'gpu-0',
    pass: false,
    summary: 'bad\x00summary',
  }).status, 400);

  // Multi-line ticket fields (note, reason) and raw wakeText items stay single-line in board messages
  await app.deliver();
  sent.dm.length = 0;
  clock.t += 4 * 60 * 1000;
  ok(app.api(H, 'POST', `/api/tickets/${t1}/note`, { text: 'First line\n- T99 (alpha) "extra": second line\r\nThird\x1bline\u2028fourth' }));
  await app.deliver();
  const noteDm = sent.dm.find((m) => m.to === 'bob');
  assert.ok(noteDm, 'expected DM to bob');
  const dmLines = noteDm.text.split('\n');
  assert.equal(dmLines.length, 2, `expected 2 lines (body + footer), got ${dmLines.length}:\n${noteDm.text}`);
  assert.ok(!dmLines.some((l) => l.startsWith('- T99')));
  assert.ok(!/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(noteDm.text));

  // Direct wakeText with line breaks in multiple items: strictly 1 header + N bullet lines + 1 footer
  const multi = wakeText([
    { ticket: 'T1', kind: 'triage', text: 'item one\n- T2 "extra": second line\r\nmore\x00' },
    { ticket: 'T2', kind: 'hold_check_failed', text: 'box bad\u2029next line' },
  ], 'http://board.example');
  const mLines = multi.split('\n');
  assert.equal(mLines.length, 4, `expected 4 lines, got ${mLines.length}:\n${multi}`);
  assert.ok(mLines[1].startsWith('- item one '));
  assert.ok(mLines[2].startsWith('- box bad '));
  assert.ok(!/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(multi));

  // Direct wakes() with line break in title also sanitizes
  const fakeTicket = { id: 'T7', project: 'alpha', title: 'Line1\nLine2', worker: 'bob', state: 'queued', blockedBy: [], readers: [] };
  const ws = wakes({ kind: 'open', ticket: 'T7', by: 'lead', at: Date.now() }, null, fakeTicket, app.S, { foremen: ['lead'] });
  assert.equal(ws.length, 1);
  assert.ok(!ws[0].text.includes('\n'), `wakes() text must be single line, got: ${JSON.stringify(ws[0].text)}`);
});

test('firstLine, GET /api/seats, and home stay fast on repeated punctuation notes', () => {
  const { app, as, clock } = rig();
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'Note stress', project: 'alpha', worker: 'bob' })).ticket.id;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/claim`));
  for (let i = 0; i < 60; i++) {
    ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/note`, { text: '`'.repeat(16000 - i) }));
  }

  for (const ch of ['`', '~', '-', '*']) {
    const t0 = performance.now();
    firstLine(ch.repeat(16000));
    const dt = performance.now() - t0;
    assert.ok(dt < 50, `firstLine(${ch} x 16000) took ${dt.toFixed(1)} ms`);
  }

  const s0 = performance.now();
  const seatsRes = app.api(as('ann'), 'GET', '/api/seats');
  const seatsMs = performance.now() - s0;
  assert.equal(seatsRes.status, 200);
  assert.ok(seatsMs < 500, `GET /api/seats took ${seatsMs.toFixed(1)} ms (limit 500 ms)`);

  clock.t += 60_000;
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', {}));
  const h0 = performance.now();
  const homeHtml = views.home(app.exceptions(), H);
  const homeMs = performance.now() - h0;
  assert.ok(homeHtml.includes('Note stress'));
  assert.ok(homeMs < 500, `home page after heartbeat took ${homeMs.toFixed(1)} ms (limit 500 ms)`);

  clock.t += 60_000;
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', {}));
  const s1 = performance.now();
  const seatsRes2 = app.api(as('ann'), 'GET', '/api/seats');
  const seatsMs2 = performance.now() - s1;
  assert.equal(seatsRes2.status, 200);
  assert.ok(seatsMs2 < 500, `GET /api/seats after heartbeat took ${seatsMs2.toFixed(1)} ms (limit 500 ms)`);
});

function publishReport(app, as, { project, worker, reviewer, day, title, body }) {
  const opener = project === 'beta' ? 'bob' : 'lead';
  const opened = ok(app.api(as(opener), 'POST', '/api/tickets', {
    title: `Report ${day} (${project})`,
    project,
    labels: ['crew-report'],
    worker,
    reviewer,
    check: { kind: 'review' },
  }));
  const id = opened.ticket.id;
  ok(app.api(as(worker), 'POST', `/api/tickets/${id}/claim`));
  const payload = { day, title, report: [{ seat: worker, text: body }] };
  const att = ok(app.api(as(worker), 'POST', `/api/tickets/${id}/attach`, {
    name: 'report.json',
    type: 'application/json',
    data: b64(payload),
  }));
  const sha = att.ticket.files.at(-1).sha256;
  ok(app.api(as(worker), 'POST', `/api/tickets/${id}/done`, { evidence: 'ready' }));
  ok(app.api(as(reviewer), 'POST', `/api/tickets/${id}/check-result`, {
    pass: true,
    method: 'ran',
    evidence: `Checked.\ncrew-report-json: ${sha}`,
  }));
  return id;
}

test('reports config restricts project and reviewers, and replaced daily reports are marked', () => {
  // 1. Configured: only project 'alpha' and reviewers ['rev'] may publish
  const { app, as, clock } = rig({ reports: { project: 'alpha', reviewers: ['rev'] } });
  publishReport(app, as, { project: 'alpha', worker: 'ann', reviewer: 'rev', day: '2026-12-23', title: 'Primary report', body: 'Primary summary.' });
  clock.t += 10_000;
  // Report from another project is ignored
  publishReport(app, as, { project: 'beta', worker: 'other', reviewer: 'bob', day: '2026-12-23', title: 'Other project', body: 'Beta summary.' });
  clock.t += 10_000;
  // Unlisted reviewer in alpha is also ignored
  publishReport(app, as, { project: 'alpha', worker: 'ann', reviewer: 'other', day: '2026-12-23', title: 'Wrong reviewer', body: 'Other reviewer.' });

  const view1 = app.reportsView({ day: '2026-12-23' });
  assert.equal(view1.found, true);
  assert.equal(view1.current.title, 'Primary report');
  assert.equal(view1.current.replacedCount, 0);
  const html1 = reportsPage(view1);
  assert.ok(html1.includes('Primary summary.'));
  assert.ok(!html1.includes('Beta summary.'));
  assert.ok(!html1.includes('Other reviewer.'));
  assert.ok(!html1.includes('class="replaced-note"'), 'unreplaced report must not render replaced-note');
  assert.ok(!/replaced an earlier report/i.test(html1), 'unreplaced report must not say replaced');

  // Second qualifying pass in alpha by rev replaces 2026-12-23 and page marks it replaced
  clock.t += 10_000;
  publishReport(app, as, { project: 'alpha', worker: 'ann', reviewer: 'rev', day: '2026-12-23', title: 'Updated report', body: 'Corrected summary.' });
  const view2 = app.reportsView({ day: '2026-12-23' });
  assert.equal(view2.current.title, 'Updated report');
  assert.equal(view2.current.replacedCount, 1);
  const html2 = reportsPage(view2);
  assert.ok(html2.includes('Corrected summary.'));
  assert.match(html2, /replaced an earlier report/i);

  // 2. Without cfg.reports, any project and peer reviewer qualifies and replacement is still marked
  const { app: openApp, as: openAs, clock: openClock } = rig();
  publishReport(openApp, openAs, { project: 'alpha', worker: 'ann', reviewer: 'rev', day: '2026-12-23', title: 'First', body: 'One.' });
  openClock.t += 10_000;
  publishReport(openApp, openAs, { project: 'beta', worker: 'other', reviewer: 'bob', day: '2026-12-23', title: 'Second', body: 'Two.' });
  const openView = openApp.reportsView({ day: '2026-12-23' });
  assert.equal(openView.current.title, 'Second');
  assert.equal(openView.current.replacedCount, 1);
  assert.match(reportsPage(openView), /replaced an earlier report/i);

  // 3. Invalid reports config throws at startup
  assert.throws(() => rig({ reports: { reviewers: [] } }), /reviewers/i);
  assert.throws(() => rig({ reports: { badKey: 1 } }), /unknown/i);
});

test('preview buttons show their URL and note changes made after an ask', () => {
  const { app, as } = rig();
  const t1 = ok(app.api(as('lead'), 'POST', '/api/tickets', {
    title: 'Preview check', project: 'alpha', worker: 'bob',
  })).ticket.id;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/claim`));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/set`, {
    fields: { preview: [{ label: 'Open the test page', url: 'https://first.example/demo' }] },
  }));
  const ask = ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/ask`, {
    what: 'Does the preview look right?',
    options: ['Yes', 'No'],
    recommend: 'Yes',
    against: 'May need polish.',
  }));
  const askId = ask.ticket.approval.id;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/promote`, {
    approval: askId, recommend: 'Yes', against: 'May need polish.',
  }));

  const beforeHtml = views.home(app.exceptions(), H);
  assert.match(beforeHtml, /class="preview-url"[^>]*>https:\/\/first\.example\/demo</);
  assert.ok(!/changed after this ask/i.test(beforeHtml), 'must not warn before preview changes');

  const beforeSnap = buildAsksSnapshot(app, [askId]);
  assert.equal(beforeSnap.pinned[0].preview.length, 1);
  assert.equal(beforeSnap.pinned[0].preview[0].url, 'https://first.example/demo');
  assert.equal(beforeSnap.pinned[0].previewChanged, null);

  // Update preview URL after the ask was sent (same timestamp)
  ok(app.api(as('bob'), 'POST', `/api/tickets/${t1}/set`, {
    fields: { preview: [{ label: 'Open the test page', url: 'https://second.example/demo' }] },
  }));

  const afterHtml = views.home(app.exceptions(), H);
  assert.match(afterHtml, /class="preview-url"[^>]*>https:\/\/second\.example\/demo</);
  assert.match(afterHtml, /changed after this ask was sent/i);

  const afterSnap = buildAsksSnapshot(app, [askId]);
  assert.equal(afterSnap.pinned[0].preview[0].url, 'https://second.example/demo');
  assert.ok(afterSnap.pinned[0].previewChanged, 'call snapshot must flag previewChanged');
  assert.equal(afterSnap.pinned[0].previewChanged.by, 'bob');
});
