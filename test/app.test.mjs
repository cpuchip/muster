import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeApp } from '../src/app.mjs';
import { openStore } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup, stateHash } from '../src/backup.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;

function rig(cfg = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = { dm: [], ntfy: [] };
  const forge = { answer: null };
  const fetchFake = async (url, init = {}) => {
    if (url.includes('/send')) { sent.dm.push(JSON.parse(init.body)); return { ok: true, status: 200 }; }
    if (url.startsWith('https://ntfy.example')) { sent.ntfy.push({ url, headers: init.headers, body: init.body }); return { ok: true, status: 200 }; }
    if (url.startsWith('https://forge.example')) {
      const a = forge.answer ? forge.answer(url) : { status: 404, body: null };
      return { ok: a.status === 200, status: a.status, json: async () => a.body };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const app = makeApp({
    ntfy: { url: 'https://ntfy.example', topic: 'top', token: 'tk' },
    chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
    forge: { api: 'https://forge.example', token: 'ft' },
    publicUrl: 'http://board.example:8150', ...cfg,
  }, { now: () => clock.t, fetch: fetchFake });
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['drill', 'reporter']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, sent, forge, as, tok };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

test('tokens: only hashes are stored; a revoked token stops working; reporter tokens only record drills', () => {
  const { app, as, tok } = rig();
  const rows = app.store.db.prepare('SELECT hash FROM tokens').all();
  assert.ok(rows.every((r) => !Object.values(tok).includes(r.hash)));
  assert.deepEqual(as('ann'), { name: 'ann', role: 'seat' });
  assert.equal(app.store.tokens.verify('mst_wrong'), null);
  assert.throws(() => app.store.tokens.mint('x', 'human'));
  assert.throws(() => app.store.tokens.mint('x', 'service'));
  assert.equal(app.api(as('drill'), 'GET', '/api/tickets').status, 403);
  assert.equal(app.api(as('drill'), 'POST', '/api/tickets/T1/claim').status, 403);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true, detail: { events: 3 } }));
  app.store.tokens.revoke('ann');
  assert.equal(app.store.tokens.verify(tok.ann), null);
  assert.equal(app.api(null, 'GET', '/api/me').status, 401);
});

test('the human signs in with a one-time code; a code works once and expires', () => {
  const { app, clock } = rig();
  const code = app.store.human.signinCode('boss', clock.t);
  const s = app.store.human.redeem(code, clock.t + MIN);
  assert.deepEqual(app.store.human.verify(s.session, clock.t + 2 * MIN), { name: 'boss', role: 'human' });
  assert.equal(app.store.human.redeem(code, clock.t + 3 * MIN), null);
  const late = app.store.human.signinCode('boss', clock.t);
  assert.equal(app.store.human.redeem(late, clock.t + 16 * MIN), null);
  assert.equal(app.store.human.verify(code), null); // a code is not a session
  assert.equal(app.store.tokens.verify(s.session), null); // and a session is not a seat token
});

test('the whole loop: open, claim, ask, page, decide, wake, done, review, checked', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship the thing', project: 'alpha', check: { kind: 'review' }, reviewer: 'bob', worker: 'ann' }));
  await app.tick();
  assert.equal(sent.dm.length, 1); // ann is told it is assigned
  assert.equal(sent.dm[0].to, 'ann');
  assert.equal(sent.dm[0].from, 'board-bot');
  assert.deepEqual(ok(app.api(as('ann'), 'GET', '/api/me')).claimable.map((t) => t.id), ['T1']);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/request-approval', { what: 'publish to the public site?', options: ['Yes', 'No'], recommend: 'Yes' }));
  assert.equal(app.api(as('ann'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }).status, 403);
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }).status, 409); // no grant
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  assert.equal(sent.ntfy[0].headers.Title, '1 decision is waiting for you');
  assert.equal(sent.ntfy[0].body, 'alpha'); // the project only: no seat, no ticket text
  assert.ok(!JSON.stringify(sent.ntfy[0]).includes('ann') && !JSON.stringify(sent.ntfy[0]).includes('publish'));
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).waiting.length, 1);
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/exceptions')).waiting.length, 1);
  assert.equal(app.api(as('ann'), 'GET', '/api/exceptions').status, 403); // not a seat's view
  clock.t += 10 * MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes', note: 'go, but watch the logs' }));
  await app.tick();
  const wake = sent.dm.at(-1);
  assert.equal(wake.to, 'ann');
  assert.match(wake.text, /boss decided "publish to the public site\?": "Yes"\. Note: "go, but watch the logs"/);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc' }));
  assert.equal(app.api(as('ann'), 'POST', '/api/tickets/T1/check-result', { pass: true }).status, 403);
  clock.t += 10 * MIN;
  await app.tick();
  assert.equal(sent.dm.at(-1).to, 'bob'); // the reviewer is told
  assert.deepEqual(ok(app.api(as('bob'), 'GET', '/api/me')).toReview.map((t) => t.id), ['T1']);
  assert.equal(ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'ran it: green' })).ticket.state, 'checked_done');
  const got = ok(app.api(as('ann'), 'GET', '/api/tickets/T1'));
  assert.deepEqual(got.events.map((e) => e.kind), ['open', 'claim', 'request_approval', 'decide_approval', 'done', 'check_result']);
});

test('wakes: one message per seat per gap, carrying everything; nothing is sent to the seat that acted', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'ann' }));
  await app.tick();
  assert.equal(sent.dm.length, 1);
  assert.match(sent.dm[0].text, /2 things for you/);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', worker: 'ann' }));
  clock.t += 1 * MIN;
  await app.tick();
  assert.equal(sent.dm.length, 1); // inside the gap: held
  clock.t += 3 * MIN;
  await app.tick();
  assert.equal(sent.dm.length, 2);
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 0);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'mine', worker: 'lead' })); // assigned to the one who opened it
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/inbox')).items.length, 0);
  const inbox = ok(app.api(as('ann'), 'GET', '/api/inbox')).items;
  assert.equal(inbox.length, 3);
  ok(app.api(as('ann'), 'POST', '/api/inbox/ack', { upTo: inbox.at(-1).id }));
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.length, 0);
});

test('pages: several waiting approvals become one notification; a decided one is not paged', async () => {
  const { app, as, sent, clock } = rig();
  for (const p of ['alpha', 'beta']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 't-' + p, project: p, worker: 'ann' }));
  for (const id of ['T1', 'T2']) {
    ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
    ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/request-approval`, { what: 'ok?', options: ['y', 'n'] }));
  }
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  assert.equal(sent.ntfy[0].headers.Title, '2 decisions are waiting for you');
  assert.equal(sent.ntfy[0].body, 'alpha, beta');
  assert.equal(sent.ntfy[0].headers.Click, 'http://board.example:8150');
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 't3', project: 'gamma', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/request-approval', { what: 'ok?', options: ['y', 'n'] }));
  for (const id of ['T1', 'T2', 'T3']) ok(app.api(H, 'POST', `/api/tickets/${id}/decide`, { approval: 'A' + id.slice(1), choice: 'y' }));
  clock.t += 6 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // all decided before the gap passed: nothing to say
});

test('grants through the API: the foreman calls under a grant, the human sees it and can overturn', async () => {
  const { app, as, sent } = rig();
  assert.equal(app.api(as('lead'), 'POST', '/api/grants', { kind: 'releases', scope: 'green-gate releases' }).status, 403);
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green-gate releases' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'tag 1.0', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/request-approval', { what: 'tag it?', options: ['Tag', 'Hold'], grantKind: 'releases' }));
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'lead' && /yours under grant G1/.test(m.text)));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Tag', grant: 'G1', note: 'gates green' }));
  const ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.equal(ex.calls.length, 1);
  assert.equal(ex.calls[0].under, 'G1');
  ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A1', note: 'hold it a day' }));
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).calls[0].overturned, true);
});

test('the board verifies commit and ci checks itself, and never from a seat', async () => {
  const { app, as, forge, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'land it', worker: 'ann', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'pass ci', worker: 'ann', check: { kind: 'ci', repo: 'o/r', workflow: 'ci', commit: 'abc1234' } }));
  for (const id of ['T1', 'T2']) { ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/done`)); }
  assert.equal(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true }).status, 403);
  forge.answer = (url) => (url.includes('/compare/') ? { status: 200, body: { status: 'behind' } }
    : { status: 200, body: { workflow_runs: [{ id: 7, name: 'ci', head_sha: 'abc1234ffff', status: 'in_progress', created_at: '1' }] } });
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'claimed_done');
  assert.equal(app.S.tickets.get('T2').state, 'claimed_done');
  forge.answer = (url) => (url.includes('/compare/') ? { status: 200, body: { status: 'ahead' } }
    : { status: 200, body: { workflow_runs: [{ id: 7, name: 'ci', head_sha: 'abc1234ffff', status: 'completed', conclusion: 'failure', created_at: '1' }] } });
  clock.t += MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
  assert.equal(app.S.tickets.get('T2').state, 'claimed'); // a failed run sends it back
  assert.match(app.S.tickets.get('T2').lastCheck.evidence, /ended failure/);
});

test('the clock: approvals expire, stale leases reach the foreman once', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/request-approval', { what: 'ok?', options: ['y', 'n'], expiresAt: clock.t + 30 * MIN }));
  clock.t += 31 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'claimed');
  clock.t += 61 * MIN;
  await app.tick();
  clock.t += 5 * MIN;
  await app.tick();
  const stale = sent.dm.filter((m) => m.to === 'lead' && /is stale/.test(m.text));
  assert.equal(stale.length, 1);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).stale.length, 1);
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', { vendor: 'x', box: 'b1' }));
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).stale.length, 0);
});

test('backup: the nightly file verifies, a damaged one does not, and a restore rebuilds the same state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-bk-'));
  const { app, as, clock, tok } = rig({ backupDir: dir, backupHourUtc: 0 });
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'x' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'a note that is in the log and not in the state' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/block', { reason: 'waiting' }));
  let ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.ok(ex.backup.problems.includes('no backup has been written yet'));
  await app.tick();
  const files = readdirSync(dir);
  assert.deepEqual(files, ['muster-2030-01-01.jsonl']);
  const text = readFileSync(join(dir, files[0]), 'utf8');
  const v = verifyBackup(text);
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.events, app.store.eventCount());
  assert.equal(verifyBackup(text.replace('"waiting"', '"waitinG"')).ok, false); // one byte changed
  // a note's text is in the log but not in the folded state: only the log hash can see this change
  const noteChanged = verifyBackup(text.replace('in the log and not', 'in the log and NOT'));
  assert.equal(noteChanged.ok, false);
  assert.match(noteChanged.reason, /event log does not match/);
  // a trailer whose count is wrong is named as such
  assert.match(verifyBackup(text.replace(/"trailer":\{"events":\d+/, '"trailer":{"events":999')).reason, /trailer says 999 events/);
  assert.equal(verifyBackup(text.split('\n').slice(0, -2).join('\n')).ok, false); // cut off
  const lines = text.split('\n'); lines.splice(2, 1);
  assert.equal(verifyBackup(lines.join('\n')).ok, false); // an event missing
  const fresh = openStore(':memory:');
  const r = restoreBackup(text, fresh);
  assert.equal(r.ok, true, r.reason);
  assert.equal(stateHash(fresh.S), stateHash(app.S));
  assert.deepEqual(fresh.tokens.verify(tok.ann), { name: 'ann', role: 'seat' }); // seats keep working after a restore
  assert.equal(restoreBackup(text, fresh).ok === true, false); // not into a database that already holds events
  ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual(ex.backup.problems, ['no restore drill has ever passed']);
  const pulled = app.api(as('drill'), 'GET', '/api/backup');
  assert.equal(pulled.status, 200);
  assert.equal(verifyBackup(pulled.text).state_sha256, v.state_sha256); // what the second machine pulls is the same record
  assert.equal(app.api(as('ann'), 'GET', '/api/backup').status, 403);
  assert.equal(app.api(as('lead'), 'GET', '/api/backup').status, 403);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true, detail: { state_sha256: v.state_sha256 } }));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).backup.problems, []);
  clock.t += 9 * 24 * 60 * MIN;
  assert.ok(ok(app.api(H, 'GET', '/api/exceptions')).backup.problems.includes('no restore drill in the last 8 days'));
  writeFileSync(join(dir, 'muster-2029-01-01.jsonl'), 'old');
  assert.equal(exportBackup(app.store).trailer.events, app.store.eventCount());
});

test('a store reopened from disk folds to the same state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-db-'));
  const path = join(dir, 'm.db');
  const a = openStore(path);
  a.submit({ name: 'lead', role: 'foreman' }, { kind: 'open', title: 'x', check: { kind: 'human' } }, 1);
  a.submit({ name: 'ann', role: 'seat' }, { kind: 'claim', ticket: 'T1' }, 2);
  const h = stateHash(a.S);
  a.close();
  const b = openStore(path);
  assert.equal(stateHash(b.S), h);
  assert.equal(b.S.tickets.get('T1').worker, 'ann');
  b.close();
});

test('a ticket whose check is the human pages him when the worker says done, and only he can pass it', async () => {
  const { app, as, sent } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'look at it', project: 'alpha', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  await app.tick();
  assert.equal(sent.ntfy.length, 0);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  assert.equal(app.api(as('lead'), 'POST', '/api/tickets/T1/check-result', { pass: true }).status, 403);
  assert.equal(ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true })).ticket.state, 'checked_done');
});
