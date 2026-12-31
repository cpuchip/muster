/* shared-lines.test.mjs: tests for outward linked-board lines, per-note audience,
 * outward token isolation, byte-for-byte house-noise invariance, fixed-beat sender,
 * and ticket-page audience controls.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeServer } from '../src/server.mjs';
import { TOKEN_ROLES } from '../src/store.mjs';
import { RULES, LIMITS } from '../src/state.mjs';
import { OUTWARD_REF_RE, parseSharedProjects } from '../src/outward.mjs';
import { loadSenderConfig, runOnce, nextBeatDelayMs } from '../scripts/shared-lines.mjs';

function listen(srv) {
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      resolve(`http://127.0.0.1:${a.port}`);
    });
  });
}

function close(srv) {
  return new Promise((resolve) => srv.close(() => resolve()));
}

function rawGet(baseUrl, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, baseUrl);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const hdrs = { ...res.headers };
        delete hdrs.date;
        resolve({ status: res.statusCode, headers: hdrs, raw: buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function apiJson(base, token, method, path, body) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await r.json(); } catch { json = null; }
  return { status: r.status, body: json };
}

test('sharedProjects config defaults empty, rejects typos, and gates sharing strictly', async () => {
  assert.equal(parseSharedProjects({}).size, 0);
  assert.throws(() => parseSharedProjects({ shared_projects: ['alpha'] }), /sharedProjects/);
  assert.throws(() => parseSharedProjects({ sharedProjects: 'alpha' }), /array/);
  assert.ok(TOKEN_ROLES.includes('outward'));
  assert.equal(RULES, 17);

  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);
  try {
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const workerTok = s.app.store.tokens.mint('worker-a', 'seat', clock);
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    assert.equal((await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' })).status, 200);
    const opened = await apiJson(base, leadTok, 'POST', '/api/tickets', { title: 'Internal work', project: 'alpha', worker: 'worker-a' });
    assert.equal(opened.status, 200);
    const tid = opened.body.ticket.id;

    // Default config has empty sharedProjects: even lead/foreman cannot enable shared
    const r0 = await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: { shared: true, shared_title: 'Public summary' },
    });
    assert.equal(r0.status, 403);
    assert.match(r0.body.message, /sharedProjects/);

    // Ordinary worker cannot set shared fields at all
    const r1 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: { shared_title: 'Public summary' },
    });
    assert.equal(r1.status, 403);
  } finally {
    await s.close();
  }
});

test('outward token isolation: works ONLY on GET /api/outward; 403 everywhere else; non-lead keys 403 on /api/outward', async () => {
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', sharedProjects: ['alpha'], humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);
  try {
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const seatTok = s.app.store.tokens.mint('worker-a', 'seat', clock);
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    const viewerTok = s.app.store.tokens.mint('viewer-a', 'viewer', clock);
    const collectorTok = s.app.store.tokens.mint('collector-a', 'collector', clock);
    const reporterTok = s.app.store.tokens.mint('reporter-a', 'reporter', clock);
    const callTok = s.app.store.tokens.mint('call-a', 'call_feed', clock);
    const outwardTok = s.app.store.tokens.mint('sender-a', 'outward', clock);

    await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' });
    await apiJson(base, leadTok, 'POST', '/api/tickets', { title: 'Internal work', project: 'alpha', worker: 'worker-a' });

    // outward token gets 200 on GET /api/outward
    const ok = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { v: 1, lines: [] });

    // outward token gets 403 on EVERY other address, including live SSE, MCP, pages, healthz, gate-failed
    for (const [method, path, body] of [
      ['POST', '/api/outward', {}],
      ['POST', '/api/outward/gate-failed', { ref: '0123456789abcdef' }],
      ['GET', '/api/me', undefined],
      ['GET', '/api/tickets', undefined],
      ['GET', '/api/tickets/T1', undefined],
      ['POST', '/api/tickets/T1/note', { text: 'hi' }],
      ['GET', '/api/projects', undefined],
      ['GET', '/api/holdings', undefined],
      ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }],
      ['GET', '/events', undefined],
      ['GET', '/ship', undefined],
      ['GET', '/house', undefined],
      ['GET', '/', undefined],
      ['GET', '/t/T1', undefined],
      ['GET', '/healthz', undefined],
    ]) {
      const r = await apiJson(base, outwardTok, method, path, body);
      assert.equal(r.status, 403, `expected 403 for outward on ${method} ${path}, got ${r.status}`);
    }

    // Non-lead tokens get 403 on GET /api/outward
    for (const [label, tok] of [
      ['seat', seatTok],
      ['viewer', viewerTok],
      ['collector', collectorTok],
      ['reporter', reporterTok],
      ['call_feed', callTok],
    ]) {
      const r = await apiJson(base, tok, 'GET', '/api/outward');
      assert.equal(r.status, 403, `expected 403 for ${label} on GET /api/outward, got ${r.status}`);
    }

    // Lead and foreman can preview GET /api/outward; POST /api/outward/gate-failed does not exist (404)
    assert.equal((await apiJson(base, leadTok, 'GET', '/api/outward')).status, 200);
    assert.equal((await apiJson(base, foremanTok, 'GET', '/api/outward')).status, 200);
    assert.equal((await apiJson(base, foremanTok, 'POST', '/api/outward/gate-failed', { ref: '0123456789abcdef' })).status, 404);

    // Outward token is not backed up (operational token, like viewer/collector/call_feed)
    const dumpedRoles = s.app.store.tokens.dump().map((r) => r.role);
    assert.ok(!dumpedRoles.includes('outward'));
  } finally {
    await s.close();
  }
});

test('byte-for-byte invariance under house noise (body + headers except Date) and twin with shared note', async () => {
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', sharedProjects: ['alpha'], humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);
  try {
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const workerTok = s.app.store.tokens.mint('worker-a', 'seat', clock);
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    const outwardTok = s.app.store.tokens.mint('sender-a', 'outward', clock);

    await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' });

    // Ticket 1: opened with pre-existing house note BEFORE sharing
    const o1 = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Private internal title with secret codename',
      why: 'Private internal why',
      project: 'alpha',
      worker: 'worker-a',
    });
    const t1 = o1.body.ticket.id;
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/claim`, {})).status, 200);
    // Pre-sharing note: must stay house forever
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/note`, { text: 'Pre-share private note' })).status, 200);
    // Shared note refused while ticket is not shared
    const refShared = await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/note`, { text: 'Early shared', audience: 'shared' });
    assert.equal(refShared.status, 400);

    // Refused: shared: true without shared_title, or title > 120 chars, or against > 160 chars
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/set`, { fields: { shared: true } })).status, 400);
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/set`, { fields: { shared: true, shared_title: 'x'.repeat(121) } })).status, 400);
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/set`, { fields: { shared_against: 'a'.repeat(161) } })).status, 400);

    // Share Ticket 1 with explicit shared_title and shared_wait
    const sh1 = await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/set`, {
      fields: { shared: true, shared_title: 'Faster startup on everyday laptops', shared_with: 'both', shared_wait: 'nobody' },
    });
    assert.equal(sh1.status, 200);
    const ref1 = sh1.body.ticket.shared_ref;
    assert.match(ref1, OUTWARD_REF_RE);
    assert.notEqual(ref1, t1);

    // Ticket 2: private unshared ticket in same project (must never leak)
    const o2 = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Totally internal task',
      project: 'alpha',
      worker: 'worker-a',
    });
    const t2 = o2.body.ticket.id;

    // Baseline snapshot of GET /api/outward (bytes + all headers except Date)
    const before = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.equal(before.status, 200);
    const parsedBefore = JSON.parse(before.text);
    assert.equal(parsedBefore.v, 1);
    assert.equal(parsedBefore.lines.length, 1);
    assert.deepEqual(Object.keys(parsedBefore.lines[0]).sort(), ['notes', 'question', 'ref', 'state', 'title', 'waits', 'with']);
    assert.deepEqual(parsedBefore.lines[0], {
      ref: ref1,
      title: 'Faster startup on everyday laptops',
      with: 'both',
      state: 'working',
      waits: 'nobody',
      question: null,
      notes: [],
    });

    // Now perform house-only activity on T1 and T2:
    // 1. House note (default audience) and explicit house note
    clock += 60_000;
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/note`, { text: 'Private house note one' })).status, 200);
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/note`, { text: 'Private house note two', audience: 'house' })).status, 200);
    // 2. Heartbeat (extends lease)
    clock += 60_000;
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/heartbeat`, { hours: 2 })).status, 200);
    // 3. Attachment on T1
    clock += 60_000;
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/attach`, {
      name: 'internal.txt',
      type: 'text/plain',
      data: Buffer.from('internal debug dump').toString('base64'),
    })).status, 200);
    // 4. Link on T1
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/link`, { url: 'https://example.test/pr/1', label: 'PR' })).status, 200);
    // 5. Block + unblock with private reason on T2, plus new lease on T2
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t2}/claim`, {})).status, 200);
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t2}/block`, { reason: 'Waiting on private server check' })).status, 200);
    // 6. Block T1 with a private reason while shared_wait is fixed, then compare with a fresh snapshot before/after block:
    // Note: blocking T1 changes T1.state from claimed -> blocked (working -> waiting), so test block reason on T1
    // after it is already blocked vs before — AND verify the private reason never appears!
    const afterHouse = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.equal(afterHouse.status, 200);
    // BYTE-FOR-BYTE IDENTICAL body and every header (Date excluded as specified in order.md #4)
    assert.ok(before.raw.equals(afterHouse.raw), 'outward body bytes must be identical after house notes, heartbeat, attachment, link, and unshared block/lease');
    assert.deepEqual(afterHouse.headers, before.headers, 'outward non-Date headers must be identical');

    // Also verify blocking T1 itself with a private reason never leaks the reason, and changing nothing outward on a second house note/heartbeat/attachment while blocked
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/block`, { reason: 'Secret internal blocker reason' })).status, 200);
    const snapBlocked1 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(!snapBlocked1.text.includes('Secret internal blocker reason'));
    assert.equal(JSON.parse(snapBlocked1.text).lines[0].state, 'waiting');
    clock += 60_000;
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${t1}/note`, { text: 'Another house note while blocked' })).status, 200);
    const snapBlocked2 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(snapBlocked1.raw.equals(snapBlocked2.raw), 'outward bytes stay identical while blocked after house note');
    assert.deepEqual(snapBlocked2.headers, snapBlocked1.headers);
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/unblock`, {})).status, 200);

    // TWIN: a shared note DOES change the outward body (and > 500 chars is refused, never cut)
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/note`, { text: 'y'.repeat(501), audience: 'shared' })).status, 400);
    for (let i = 1; i <= 6; i++) {
      assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${t1}/note`, { text: `Shared update ${i}`, audience: 'shared' })).status, 200);
    }
    const afterShared = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(!before.raw.equals(afterShared.raw), 'shared note must change outward response');
    const line = JSON.parse(afterShared.text).lines[0];
    // At most 5 notes, newest last, strictly { text } with no writer or time
    assert.deepEqual(line.notes, [
      { text: 'Shared update 2' },
      { text: 'Shared update 3' },
      { text: 'Shared update 4' },
      { text: 'Shared update 5' },
      { text: 'Shared update 6' },
    ]);
    assert.ok(!afterShared.text.includes('Pre-share private note'));
    assert.ok(!afterShared.text.includes('worker-a'));
    assert.ok(!afterShared.text.includes('lead-a'));
  } finally {
    await s.close();
  }
});

test('shared question tied to ONE ask by id with lead-written fields; second ask, third same-word ask, and house title change stay byte-for-byte identical; shared notes can be taken back; over 40 drops done first', async () => {
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', sharedProjects: ['alpha'], humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);
  try {
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const workerTok = s.app.store.tokens.mint('worker-a', 'seat', clock);
    const otherTok = s.app.store.tokens.mint('other-a', 'seat', clock);
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    const outwardTok = s.app.store.tokens.mint('sender-a', 'outward', clock);
    const hCode = s.app.store.human.signinCode('owner', clock);
    const hCookie = `muster_session=${s.app.store.human.redeem(hCode, clock).session}`;

    await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' });
    // Opening a ticket with shared_ask / shared_question / shared_choices before any ask exists is refused with 400
    const badOpen = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Premature shared ask',
      project: 'alpha',
      shared: true,
      shared_title: 'Should fail on open',
      shared_ask: 'A1',
      shared_question: 'Stale?',
      shared_choices: ['A', 'B'],
      shared_against: 'Risk',
    });
    assert.equal(badOpen.status, 400, 'open with shared_ask before an ask exists must be refused with 400');

    const o = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Pick color palette',
      project: 'alpha',
      worker: 'worker-a',
      shared: true,
      shared_title: 'Choose the ship palette',
      shared_with: 'both',
    });
    assert.equal(o.status, 200);
    const tid = o.body.ticket.id;
    const origRef = o.body.ticket.shared_ref;
    await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/claim`, {});

    const baseline = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });

    // Changing house title at home changes NOTHING outside (byte-for-byte identical)
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: { title: 'Internal secret rename' },
    })).status, 200);
    const afterTitle = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(baseline.raw.equals(afterTitle.raw), 'changing house title must leave /api/outward byte-for-byte identical');

    // Ask A1 and promote to human stage WITHOUT lead-written shared ask fields -> stays byte-for-byte identical
    const ask1 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/ask`, {
      what: 'Internal house wording for palette?',
      why: 'Both look good.',
      options: ['Internal Wood', 'Internal Blue'],
      recommend: 'Internal Wood',
      against: 'Internal concern naming a seat',
    });
    assert.equal(ask1.status, 200);
    const aid1 = ask1.body.ticket.approval.id;
    await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid1, recommend: 'Internal Wood', against: 'Internal concern naming a seat' });
    await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid1, recommend: 'Internal Wood', against: 'Internal concern naming a seat' });

    const qNone = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(baseline.raw.equals(qNone.raw), 'unshared human ask must leave /api/outward byte-for-byte identical');
    assert.equal(JSON.parse(qNone.text).lines[0].question, null);

    // Lead sets shared_ask + shared_question + shared_choices + shared_against -> ONLY lead-written words go out
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: {
        shared_ask: aid1,
        shared_question: 'Which palette should we ship first?',
        shared_choices: ['Warm wood', 'Deep blue'],
        shared_against: 'Warm wood has lower contrast in bright sunlight.',
      },
    })).status, 200);
    const qSome = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.equal(qSome.body.lines[0].state, 'waiting');
    assert.equal(qSome.body.lines[0].waits, 'a_person');
    assert.deepEqual(qSome.body.lines[0].question, {
      text: 'Which palette should we ship first?',
      choices: ['Warm wood', 'Deep blue'],
      against: 'Warm wood has lower contrast in bright sunlight.',
    });

    // Withdraw A1 -> question becomes null and state returns to working/nobody
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/withdraw`, { approval: aid1, reason: 'settled' })).status, 200);
    const afterWithdraw = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.equal(JSON.parse(afterWithdraw.text).lines[0].question, null);
    assert.ok(baseline.raw.equals(afterWithdraw.raw), 'withdrawing A1 restores baseline outward bytes');

    // Second house ask A2 ("May I use the spare room on Friday?") -> MUST stay home, byte-for-byte identical
    const ask2 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/ask`, {
      what: 'May I use the spare room on Friday?',
      why: 'Private house question.',
      options: ['Yes', 'No'],
      recommend: 'Yes',
      against: 'Busy afternoon',
    });
    assert.equal(ask2.status, 200);
    const aid2 = ask2.body.ticket.approval.id;
    await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid2, recommend: 'Yes', against: 'Busy afternoon' });
    await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid2, recommend: 'Yes', against: 'Busy afternoon' });
    const afterAsk2 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(afterWithdraw.raw.equals(afterAsk2.raw), 'a second unshared ask must leave /api/outward byte-for-byte identical');

    // Third ask A3 with the EXACT same words as A1 -> still stays home because id !== aid1
    const ask3 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/ask`, {
      what: 'Which palette should we ship first?',
      why: 'Same words, new ask id.',
      options: ['Warm wood', 'Deep blue'],
      recommend: 'Warm wood',
      against: 'Warm wood has lower contrast in bright sunlight.',
    });
    assert.equal(ask3.status, 200);
    const aid3 = ask3.body.ticket.asks.at(-1).id;
    await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid3, recommend: 'Warm wood', against: 'Warm wood has lower contrast in bright sunlight.' });
    await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid}/promote`, { approval: aid3, recommend: 'Warm wood', against: 'Warm wood has lower contrast in bright sunlight.' });
    const afterAsk3 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(afterWithdraw.raw.equals(afterAsk3.raw), 'a third ask with the same words must still leave /api/outward byte-for-byte identical');
    // Must 1 (follow-up): setting a new shared_ask without fresh shared_question/shared_choices/shared_against in the same call -> 400;
    // setting shared_ask: null clears shared_question, shared_choices, and shared_against.
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: { shared_ask: aid2 },
    })).status, 400, 'new shared_ask without fresh shared_question/shared_choices/shared_against must be refused with 400');
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: {
        shared_ask: aid2,
        shared_question: 'Fresh question for A2?',
        shared_choices: ['Option X', 'Option Y'],
        shared_against: 'Fresh tradeoff for A2.',
      },
    })).status, 200);
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, {
      fields: { shared_ask: null },
    })).status, 200);
    const afterClearAsk = (await apiJson(base, leadTok, 'GET', `/api/tickets/${tid}`)).body.ticket;
    assert.equal(afterClearAsk.shared_ask, null);
    assert.equal(afterClearAsk.shared_question, null, 'shared_ask: null must clear shared_question');
    assert.equal(afterClearAsk.shared_choices, null, 'shared_ask: null must clear shared_choices');
    assert.equal(afterClearAsk.shared_against, null, 'shared_ask: null must clear shared_against');
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/withdraw`, { approval: aid2, reason: 'done' })).status, 200);
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/withdraw`, { approval: aid3, reason: 'done' })).status, 200);

    // Must 2: shared note can be taken back by writer, lead, or human; unrelated seat gets 403; house keeps the note
    const n1 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/note`, { text: 'Writer note for both teams', audience: 'shared' });
    assert.equal(n1.status, 200);
    const n2 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/note`, { text: 'Second shared note', audience: 'shared' });
    assert.equal(n2.status, 200);
    const n3 = await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/note`, { text: 'Third shared note', audience: 'shared' });
    assert.equal(n3.status, 200);
    const evsNow = (await apiJson(base, leadTok, 'GET', `/api/tickets/${tid}`)).body.events.filter((e) => e.kind === 'note' && e.audience === 'shared');
    assert.equal(evsNow.length, 3);
    assert.equal((await apiJson(base, outwardTok, 'GET', '/api/outward')).body.lines[0].notes.length, 3);

    // Unrelated seat cannot retract
    assert.equal((await apiJson(base, otherTok, 'POST', `/api/tickets/${tid}/note/${evsNow[0].seq}/house`, {})).status, 403);
    // Direct set of shared_retracted_notes is refused for BOTH worker and lead (monotonic, only via /note/:seq/house)
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared_retracted_notes: [evsNow[0].seq] } })).status, 403);
    // Writer retracts own note -> gone from outward, kept in house
    assert.equal((await apiJson(base, workerTok, 'POST', `/api/tickets/${tid}/note/${evsNow[0].seq}/house`, {})).status, 200);
    // Must 2 (follow-up): even lead/foreman cannot clear or shrink shared_retracted_notes via /set to un-retract a note
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared_retracted_notes: [] } })).status, 400, 'lead must not clear shared_retracted_notes via set');
    assert.equal((await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared_retracted_notes: [9999] } })).status, 400, 'foreman must not overwrite shared_retracted_notes via set');
    assert.ok(!(await apiJson(base, outwardTok, 'GET', '/api/outward')).body.lines[0].notes.some((n) => n.text === 'Writer note for both teams'), 'retracted note stays out');
    // Lead retracts second note (and idempotent second call)
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/note/${evsNow[1].seq}/house`, {})).status, 200);
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/note/${evsNow[1].seq}/house`, {})).status, 200);
    // Human retracts third note via real session cookie
    const humanRetract = await fetch(`${base}/api/tickets/${tid}/note/${evsNow[2].seq}/house`, {
      method: 'POST',
      headers: { Cookie: hCookie, Origin: base, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(humanRetract.status, 200);

    assert.deepEqual((await apiJson(base, outwardTok, 'GET', '/api/outward')).body.lines[0].notes, [], 'retracted notes are gone from /api/outward');
    const houseNotesAfter = (await apiJson(base, leadTok, 'GET', `/api/tickets/${tid}`)).body.events.filter((e) => e.kind === 'note');
    assert.equal(houseNotesAfter.length, 3, 'house keeps every retracted note intact');

    // Turn shared OFF -> state becomes no_longer_shared (with empty notes and null question) for 24h
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared: false } })).status, 200);
    const unsharedNow = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.equal(unsharedNow.body.lines.length, 1);
    assert.equal(unsharedNow.body.lines[0].state, 'no_longer_shared');
    assert.equal(unsharedNow.body.lines[0].question, null);
    assert.deepEqual(unsharedNow.body.lines[0].notes, []);

    // After 24h + 1s -> line is gone
    clock += 24 * 60 * 60 * 1000 + 1000;
    const unsharedGone = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.deepEqual(unsharedGone.body.lines, []);

    // Turning shared back ON keeps the exact same immutable 16-char ref
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared: true } })).status, 200);
    const reshared = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.equal(reshared.body.lines[0].ref, origRef);

    // Must 2 (earlier): canceling a shared ticket shows no_longer_shared for 24h, then disappears,
    // and a later house note on the canceled ticket MUST NOT resurrect it (stays byte-for-byte identical)
    const o2 = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Shared ticket to cancel',
      project: 'alpha',
      worker: 'worker-a',
      shared: true,
      shared_title: 'Cancelable shared task',
    });
    assert.equal(o2.status, 200);
    const tid2 = o2.body.ticket.id;
    const ref2 = o2.body.ticket.shared_ref;
    assert.equal((await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid2}/cancel`, { reason: 'superseded' })).status, 200);
    const canceledNow = await apiJson(base, outwardTok, 'GET', '/api/outward');
    const line2Now = canceledNow.body.lines.find((l) => l.ref === ref2);
    assert.ok(line2Now, 'canceled shared ticket must show for 24h');
    assert.equal(line2Now.state, 'no_longer_shared');

    clock += 24 * 60 * 60 * 1000 + 1000;
    const canceledGone1 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(!JSON.parse(canceledGone1.text).lines.some((l) => l.ref === ref2), 'canceled shared ticket must disappear after 24h');

    clock += 60_000;
    assert.equal((await apiJson(base, foremanTok, 'POST', `/api/tickets/${tid2}/note`, { text: 'Post-cancel house note' })).status, 200);
    const canceledGone2 = await rawGet(base, '/api/outward', { Authorization: `Bearer ${outwardTok}` });
    assert.ok(canceledGone1.raw.equals(canceledGone2.raw), 'house note on canceled shared ticket past 24h must not resurrect it');
    assert.deepEqual(canceledGone2.headers, canceledGone1.headers);

    // Should (c): over 40 shared tickets drops done/no_longer_shared first so waiting/working tickets stay
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${tid}/set`, { fields: { shared_wait: 'a_person' } })).status, 200);
    for (let i = 0; i < 45; i++) {
      const mk = await apiJson(base, leadTok, 'POST', '/api/tickets', {
        title: `Extra ${i}`,
        project: 'alpha',
        worker: 'worker-a',
        shared: true,
        shared_title: `Extra line ${i}`,
      });
      assert.equal(mk.status, 200);
      if (i < 5) {
        await apiJson(base, foremanTok, 'POST', `/api/tickets/${mk.body.ticket.id}/cancel`, { reason: 'done-extra' });
      }
    }
    const capped = await apiJson(base, outwardTok, 'GET', '/api/outward');
    assert.equal(capped.body.lines.length, 40);
    assert.ok(capped.body.lines.some((l) => l.ref === origRef && l.state === 'waiting'), 'waiting line must not be dropped when over 40');
    assert.ok(!capped.body.lines.some((l) => l.state === 'no_longer_shared'), 'no_longer_shared lines drop before active ones');
  } finally {
    await s.close();
  }
});

test('scripts/shared-lines.mjs: fail-closed gate config, read-only log on gate fail, --check, --dry-run, live daemon beats, error resilience, and 409 trial-end stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-shared-lines-'));
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', sharedProjects: ['alpha'], humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);

  const received = [];
  let targetPlan = [];
  const targetSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ at: Date.now(), method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
      const next = targetPlan.length ? targetPlan.shift() : { status: 200, body: { ok: true } };
      res.writeHead(next.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(next.body));
    });
  });
  const targetBase = await listen(targetSrv);

  try {
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    const outwardTok = s.app.store.tokens.mint('sender-a', 'outward', clock);
    await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' });

    const tGood = (await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Good internal',
      project: 'alpha',
      shared: true,
      shared_title: 'Clean shared task',
    })).body.ticket;
    const tBad = (await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Bad internal',
      project: 'alpha',
      shared: true,
      shared_title: 'Task mentioning FORBIDDENWORD',
    })).body.ticket;

    // Gate script: reads stdin, exits 1 if FORBIDDENWORD appears (prints word to stderr to verify sender ignores it)
    const gateScript = join(dir, 'gate.mjs');
    writeFileSync(gateScript, `
      import { readFileSync } from 'node:fs';
      const txt = readFileSync(0, 'utf8');
      if (txt.includes('FORBIDDENWORD')) { process.stderr.write('FORBIDDENWORD\\n'); process.exit(1); }
      process.exit(0);
    `);
    const boardTokFile = join(dir, 'board.tok');
    const targetTokFile = join(dir, 'target.tok');
    writeFileSync(boardTokFile, outwardTok + '\n');
    writeFileSync(targetTokFile, 'tgt_secret_123\n');

    // Must 3: fail-closed when gateCommands is missing or empty
    const noGateCfg = join(dir, 'nogate.json');
    writeFileSync(noGateCfg, JSON.stringify({
      boardUrl: base,
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
    }));
    assert.throws(() => loadSenderConfig(noGateCfg), /gateCommands/);
    const emptyGateCfg = join(dir, 'emptygate.json');
    writeFileSync(emptyGateCfg, JSON.stringify({
      boardUrl: base,
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [],
    }));
    assert.throws(() => loadSenderConfig(emptyGateCfg), /gateCommands/);

    // Must 3 + Ruling 2: exact allowHttpBoardUrl for board ONLY, never pattern, never target
    const meshCfgBad = join(dir, 'mesh-bad.json');
    writeFileSync(meshCfgBad, JSON.stringify({
      boardUrl: 'http://board.example:4010',
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
    }));
    assert.throws(() => loadSenderConfig(meshCfgBad), /allowHttpBoardUrl/);
    const meshCfgWild = join(dir, 'mesh-wild.json');
    writeFileSync(meshCfgWild, JSON.stringify({
      boardUrl: 'http://board.example:4010',
      allowHttpBoardUrl: 'http://*.example:4010',
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
    }));
    assert.throws(() => loadSenderConfig(meshCfgWild), /allowHttpBoardUrl/);
    const meshCfgTarget = join(dir, 'mesh-target.json');
    writeFileSync(meshCfgTarget, JSON.stringify({
      boardUrl: 'http://board.example:4010',
      allowHttpBoardUrl: 'http://board.example:4010',
      targetUrl: 'http://board.example:4010/api/servers/s1/shared-lines',
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
    }));
    assert.throws(() => loadSenderConfig(meshCfgTarget), /targetUrl/);
    const meshCfgOk = join(dir, 'mesh-ok.json');
    writeFileSync(meshCfgOk, JSON.stringify({
      boardUrl: 'http://board.example:4010',
      allowHttpBoardUrl: 'http://board.example:4010',
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
    }));
    const meshLoaded = loadSenderConfig(meshCfgOk);
    assert.equal(meshLoaded.boardUrl, 'http://board.example:4010');
    assert.equal(meshLoaded.intervalHours, 12, 'default beat is 12 hours');

    // Should (a): sender rebuilds each line strictly from contract v1 so unknown fields never leave
    const fakeBoard = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        v: 1,
        lines: [{
          ref: '0123456789abcdef',
          title: 'Clean task',
          with: 'us',
          state: 'working',
          waits: 'nobody',
          question: null,
          notes: [{ text: 'Clean note', by: 'secret-author' }],
          worker: 'secret-seat',
        }],
      }));
    });
    const fakeBase = await listen(fakeBoard);
    try {
      received.length = 0;
      const stripRes = await runOnce({
        boardUrl: fakeBase,
        targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
        boardToken: 'a',
        targetToken: 'tgt_secret_123',
        gateCommands: [[process.execPath, gateScript]],
        timeoutMs: 5000,
      }, { now: () => clock, log: () => {} });
      assert.equal(stripRes.sent, true);
      assert.ok(!received[0].body.includes('secret-seat') && !received[0].body.includes('secret-author'));
      assert.deepEqual(Object.keys(JSON.parse(received[0].body).lines[0]), ['ref', 'title', 'with', 'state', 'waits', 'question', 'notes']);
    } finally {
      await new Promise((r) => fakeBoard.close(r));
    }
    received.length = 0;

    // Beat 4 returns 409 "This trial has ended" -> daemon stops for good with exit 0 and writes ended marker
    // Should (b): restarting the same daemon sends NOTHING (0 requests) and exits 0 cleanly
    const cfgFile = join(dir, 'sender.json');
    writeFileSync(cfgFile, JSON.stringify({
      boardUrl: base,
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
      intervalHours: 3,
      minute: 15,
    }));

    const cfg = loadSenderConfig(cfgFile);
    // Dry run prints/returns what WOULD go out and sends NOTHING
    const logs = [];
    const dry = await runOnce(cfg, { dryRun: true, now: () => clock, log: (l) => logs.push(l) });
    assert.equal(dry.sent, false);
    assert.equal(received.length, 0);
    assert.equal(dry.payload.lines.length, 1);
    assert.equal(dry.payload.lines[0].ref, tGood.shared_ref);
    assert.deepEqual(dry.rejectedRefs, [tBad.shared_ref]);

    // Live run sends PUT to fixed target with only passing line, writes ZERO notes on the board (read-only helper),
    // and logs time + ref + "a line didn't pass" (never the word) + "sent 1, held back 1"
    logs.length = 0;
    const live1 = await runOnce(cfg, { dryRun: false, now: () => clock, log: (l) => logs.push(l) });
    assert.equal(live1.sent, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'PUT');
    assert.equal(received[0].url, '/api/servers/s1/shared-lines');
    assert.equal(received[0].auth, 'Bearer tgt_secret_123');
    assert.equal(JSON.parse(received[0].body).lines.length, 1);
    assert.equal(JSON.parse(received[0].body).lines[0].ref, tGood.shared_ref);
    assert.equal(s.app.store.eventsOf(tBad.id).filter((e) => e.kind === 'note').length, 0, 'helper is strictly read-only on the board');
    assert.ok(logs.some((l) => l.includes(tBad.shared_ref) && l.includes("a line didn't pass") && !l.includes('FORBIDDENWORD')));
    assert.ok(logs.some((l) => l.endsWith('sent 1, held back 1')));
    assert.ok(!logs.join('\n').includes('FORBIDDENWORD'));

    // Second live run with NO changes still sends the exact same PUT request (fixed beat)
    const live2 = await runOnce(cfg, { dryRun: false, now: () => clock, log: (l) => logs.push(l) });
    assert.equal(live2.sent, true);
    assert.equal(received.length, 2);
    assert.equal(received[1].body, received[0].body);

    // --check mode: pass on clean draft file, fail (exit 1, zero words printed) on offending against/notes/title
    const goodDraft = join(dir, 'good-draft.json');
    const badDraft = join(dir, 'bad-draft.json');
    writeFileSync(goodDraft, JSON.stringify({
      title: 'Clean title',
      question: { text: 'Which option?', choices: ['A', 'B'], against: 'Clean tradeoff' },
      notes: [{ text: 'Clean note' }],
    }));
    writeFileSync(badDraft, JSON.stringify({
      title: 'Clean title',
      against: 'Mentions FORBIDDENWORD here',
      notes: ['Clean note'],
    }));
    const chkGood = spawnSync(process.execPath, ['scripts/shared-lines.mjs', '--config', cfgFile, '--check', goodDraft], { encoding: 'utf8' });
    assert.equal(chkGood.status, 0);
    const chkBad = spawnSync(process.execPath, ['scripts/shared-lines.mjs', '--config', cfgFile, '--check', badDraft], { encoding: 'utf8' });
    assert.equal(chkBad.status, 1);
    assert.ok(!chkBad.stdout.includes('FORBIDDENWORD') && !chkBad.stderr.includes('FORBIDDENWORD'));

    // Daemon error resilience and 409 trial-end stop: real standalone daemon process with short beat (120ms):
    // receives 3 beats (including 500 and 401 errors without crashing or speeding up), stays alive after beat 3,
    // and stops for good cleanly on beat 4 when target returns 409 "This trial has ended".
    received.length = 0;
    targetPlan = [
      { status: 500, body: { error: 'boom' } },
      { status: 401, body: { error: 'bad key' } },
      { status: 200, body: { ok: true } },
      { status: 409, body: { code: 'trial_ended', message: 'This trial has ended' } },
    ];
    const daemonCfg = join(dir, 'daemon.json');
    writeFileSync(daemonCfg, JSON.stringify({
      boardUrl: base,
      targetUrl: `${targetBase}/api/servers/s1/shared-lines`,
      boardTokenFile: boardTokFile,
      targetTokenFile: targetTokFile,
      gateCommands: [[process.execPath, gateScript]],
      intervalMs: 120,
    }));
    const child = spawn(process.execPath, ['scripts/shared-lines.mjs', '--config', daemonCfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const waitFor = async (cond, maxMs = 5000) => {
      const end = Date.now() + maxMs;
      while (Date.now() < end) {
        if (cond()) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };
    let exitCode = null;
    child.on('exit', (code) => { exitCode = code; });
    try {
      assert.ok(await waitFor(() => received.length >= 3), 'daemon must deliver 3 beats across errors');
      assert.equal(exitCode, null, 'daemon must still be alive after 3 beats (no premature exit)');
      // Errors must not speed up the beat: gap between beat 1 (500) and beat 2 (401), and beat 2 and beat 3, >= 80ms
      assert.ok(received[1].at - received[0].at >= 80, '500 error must not speed up next beat');
      assert.ok(received[2].at - received[1].at >= 80, '401 error must not speed up next beat');

      // Beat 4 returns 409 "This trial has ended" -> daemon stops for good with exit 0 and persists ended marker
      assert.ok(await waitFor(() => exitCode !== null), 'daemon must stop for good on 409 trial ended');
      assert.equal(exitCode, 0);
      assert.equal(received.length, 4);
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(received.length, 4, 'no beat 5 after trial ended');
      assert.match(stderr, /failed: 500/);
      assert.match(stderr, /failed: 401/);
      assert.match(stderr, /sent 1, held back 1/);
      assert.match(stderr, /stopped: this trial has ended/);
      assert.ok(!stderr.includes('FORBIDDENWORD'));

      // Should (b): restarting the ended daemon sends NOTHING and exits 0 immediately
      const restart = spawnSync(process.execPath, ['scripts/shared-lines.mjs', '--config', daemonCfg], { encoding: 'utf8', timeout: 5000 });
      assert.equal(restart.status, 0);
      assert.equal(received.length, 4, 'restarted ended sender must send zero requests');
    } finally {
      if (exitCode === null) child.kill('SIGTERM');
    }

    // Fixed 12-hour default beat math: at 01:00:00Z with default interval 12h, minute 15 -> next is 12:15:00Z (11h15m)
    const d12 = nextBeatDelayMs(Date.UTC(2026, 5, 1, 1, 0, 0), undefined, 15);
    assert.equal(d12, (11 * 60 + 15) * 60 * 1000);
    // Fixed 3-hour beat math: at 01:00:00Z with interval 3h, minute 15 -> next is 03:15:00Z (2h15m)
    const d1 = nextBeatDelayMs(Date.UTC(2026, 5, 1, 1, 0, 0), 3, 15);
    assert.equal(d1, (2 * 60 + 15) * 60 * 1000);
    // At 03:15:00Z -> next is 06:15:00Z (3h)
    const d2 = nextBeatDelayMs(Date.UTC(2026, 5, 1, 3, 15, 0), 3, 15);
    assert.equal(d2, 3 * 60 * 60 * 1000);
  } finally {
    await close(targetSrv);
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ticket page renders "Only us" (first, default) and "Both teams" buttons under note box and audience banner above', async () => {
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const s = makeServer({ db: ':memory:', sharedProjects: ['alpha'], humanRequireMeshOrHttps: false }, { now: () => clock });
  const base = await listen(s.server);
  try {
    const foremanTok = s.app.store.tokens.mint('router-a', 'foreman', clock);
    const leadTok = s.app.store.tokens.mint('lead-a', 'seat', clock);
    const code = s.app.store.human.signinCode('owner', clock);
    const red = s.app.store.human.redeem(code, clock);
    const cookie = `muster_session=${red.session}`;

    await apiJson(base, foremanTok, 'POST', '/api/projects', { name: 'alpha', lead: 'lead-a' });
    const sh = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Shared ticket UI test',
      project: 'alpha',
      shared: true,
      shared_title: 'Shared ticket for UI test',
    });
    const priv = await apiJson(base, leadTok, 'POST', '/api/tickets', {
      title: 'Private ticket UI test',
      project: 'alpha',
    });

    const htmlShared = (await rawGet(base, `/t/${sh.body.ticket.id}`, { Cookie: cookie })).text;
    const bannerIdx = htmlShared.indexOf('class="aud-banner aud-house"');
    const taIdx = htmlShared.indexOf(`id="say-${sh.body.ticket.id}"`);
    const onlyUsIdx = htmlShared.indexOf('>Only us</button>');
    const bothIdx = htmlShared.indexOf('>Both teams</button>');
    assert.ok(bannerIdx > 0, 'audience banner must appear');
    assert.ok(taIdx > bannerIdx, 'audience banner must sit ABOVE the note box');
    assert.ok(onlyUsIdx > taIdx, '"Only us" button must sit UNDER the note box');
    assert.ok(bothIdx > onlyUsIdx, '"Only us" must come BEFORE "Both teams"');
    assert.ok(htmlShared.includes('name="audience" value="house"'), 'default audience must be house');
    assert.ok(htmlShared.includes('min-height:44px'), 'buttons must be at least 44px');

    const htmlPriv = (await rawGet(base, `/t/${priv.body.ticket.id}`, { Cookie: cookie })).text;
    assert.ok(!htmlPriv.includes('data-aud="shared"'), 'unshared ticket must not show Both teams button');

    // Shared note renders "Keep in house" form without data-done so submit reloads cleanly to [taken back · only us]
    assert.equal((await apiJson(base, leadTok, 'POST', `/api/tickets/${sh.body.ticket.id}/note`, { text: 'Public note', audience: 'shared' })).status, 200);
    const htmlWithNote = (await rawGet(base, `/t/${sh.body.ticket.id}`, { Cookie: cookie })).text;
    assert.ok(htmlWithNote.includes('Keep in house</button></form>'), 'Keep in house button must appear on shared note');
    const keepMatch = htmlWithNote.match(/<form class="inline"[^>]*\/house"[^>]*>/);
    assert.ok(keepMatch && !keepMatch[0].includes('data-done'), 'Keep in house form must not set data-done');
    assert.ok(htmlWithNote.includes('class="quiet">Keep in house'), 'Keep in house button uses existing quiet class');
  } finally {
    await s.close();
  }
});
