import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { openStore, sha256 } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup, stateHash } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { handle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const HOUR = 60 * MIN;
const ASK = { what: 'publish to the public site?', options: ['Yes', 'No'], recommend: 'Yes', against: 'it cannot be unpublished' };

/* a board with fakes for the hub, the pager and the forge. The foreman's token is named `lead` here; project
 * beta has a project lead, the seat bob. A ticket opened with no project goes into alpha. */
function rig(cfg = {}, { foreman = true, fresh = true } = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = { dm: [], ntfy: [], forge: 0, tries: [] };
  const forge = { answer: null };
  const net = { delay: 0, ntfyDown: false, hubDown: false };
  const fetchFake = async (url, init = {}) => {
    if (net.delay) await new Promise((r) => setTimeout(r, net.delay));
    if (url.includes('/send')) {
      sent.tries.push(JSON.parse(init.body).to);
      if (net.hubDown) return { ok: false, status: 400 };
      sent.dm.push(JSON.parse(init.body)); return { ok: true, status: 200 };
    }
    if (url.startsWith('https://ntfy.example')) {
      if (net.ntfyDown) return { ok: false, status: 503 };
      sent.ntfy.push({ url, headers: init.headers, body: init.body }); return { ok: true, status: 200 };
    }
    if (url.startsWith('https://forge.example')) {
      sent.forge += 1;
      const a = forge.answer ? await forge.answer(url) : { status: 404, body: null };
      return { ok: a.status === 200, status: a.status, json: async () => a.body };
    }
    throw new Error('unexpected fetch ' + url);
  };
  const logs = [];
  const app = makeApp({
    ntfy: { url: 'https://ntfy.example', topic: 'top', token: 'tk' },
    chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' },
    forge: { api: 'https://forge.example', token: 'ft' },
    publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, ...cfg,
  }, { now: () => clock.t, fetch: fetchFake, log: (m) => logs.push(m) });
  const tok = {};
  if (fresh) {
    app.store.human.signinCode(H.name, clock.t); // he has signed in once, so the board knows his name
    const who = [['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['drill', 'reporter']];
    if (foreman) who.unshift(['lead', 'foreman']);
    for (const [n, r] of who) tok[n] = app.store.tokens.mint(n, r, clock.t);
    for (const [name, lead] of [['alpha', null], ['beta', 'bob'], ['gamma', null], ['zeta', null], ['solo', null]]) {
      assert.equal(app.api(H, 'POST', '/api/projects', { name, lead }).status, 200);
    }
  }
  const api0 = app.api;
  app.api = (actor, method, path, body) => api0(actor, method, path,
    method === 'POST' && path === '/api/tickets' && body && !Array.isArray(body) && body.project === undefined ? { ...body, project: 'alpha' } : body);
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, sent, forge, net, as, tok, logs };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); };

test('tokens: only hashes are stored; one name, one role; reserved and human names are refused; reporters only pull backups and record drills', () => {
  const { app, as, tok } = rig();
  const rows = app.store.db.prepare('SELECT hash FROM tokens').all();
  assert.ok(rows.every((r) => !Object.values(tok).includes(r.hash)));
  assert.deepEqual(as('ann'), { name: 'ann', role: 'seat' });
  assert.equal(app.store.tokens.verify('mst_wrong'), null);
  assert.throws(() => app.store.tokens.mint('x', 'human'));
  assert.throws(() => app.store.tokens.mint('x', 'service'));
  assert.throws(() => app.store.tokens.mint('board', 'seat'), /reserves/); // the board's own name
  assert.throws(() => app.store.tokens.mint('Board', 'seat'), /reserves/);
  assert.throws(() => app.store.tokens.mint('ann', 'foreman'), /one name, one role/); // a second role under a seat's name
  assert.throws(() => app.store.tokens.mint('has space', 'seat'));
  app.store.human.signinCode('boss');
  assert.throws(() => app.store.tokens.mint('boss', 'seat'), /human's name/);
  assert.throws(() => app.store.human.signinCode('ann'), /token's name/);
  assert.throws(() => app.store.human.signinCode('<b>x</b>'));
  // a token row written by hand with a role no token may hold is not honored
  app.store.db.prepare('INSERT INTO tokens (hash, name, role, created) VALUES (?, ?, ?, ?)').run(sha256('mst_forged'), 'ghost', 'human', 1);
  assert.equal(app.store.tokens.verify('mst_forged'), null);
  refused(app.api(as('drill'), 'GET', '/api/tickets'), 403);
  refused(app.api(as('drill'), 'POST', '/api/tickets/T1/claim'), 403);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true, detail: { events: 3 } }));
  refused(app.api(as('lead'), 'POST', '/api/drills', { kind: 'restore', pass: true }), 403); // a drill is the second machine's word
  refused(app.api(as('ann'), 'POST', '/api/drills', { kind: 'restore', pass: true }), 403);
  app.store.tokens.revoke('ann');
  assert.equal(app.store.tokens.verify(tok.ann), null);
  refused(app.api(null, 'GET', '/api/me'), 401);
});

test('the human signs in with a one-time code; a code works once and expires; a session ends after 90 days', () => {
  const { app, clock } = rig();
  const code = app.store.human.signinCode('boss', clock.t);
  const s = app.store.human.redeem(code, clock.t + MIN);
  assert.deepEqual(app.store.human.verify(s.session, clock.t + 2 * MIN), { name: 'boss', role: 'human' });
  assert.deepEqual(app.store.human.verify(s.session, clock.t + 89 * DAY), { name: 'boss', role: 'human' });
  assert.equal(app.store.human.verify(s.session, clock.t + 91 * DAY), null);
  assert.equal(app.store.human.redeem(code, clock.t + 3 * MIN), null);
  const late = app.store.human.signinCode('boss', clock.t);
  assert.equal(app.store.human.redeem(late, clock.t + 16 * MIN), null);
  assert.equal(app.store.human.verify(code), null); // a code is not a session
  assert.equal(app.store.tokens.verify(s.session), null); // and a session is not a seat token
  assert.equal(app.store.human.redeem({ toString: 1 }, clock.t), null);
});

test('projects: made by the foreman or the human; a ticket cannot be opened outside one', () => {
  const { app, as } = rig();
  refused(app.api(as('ann'), 'POST', '/api/projects', { name: 'mine' }), 403);
  refused(app.api(as('lead'), 'POST', '/api/projects', { name: '' }), 400);
  ok(app.api(as('lead'), 'POST', '/api/projects', { name: 'delta', lead: 'cat' }));
  assert.deepEqual(ok(app.api(as('ann'), 'GET', '/api/projects')).projects.find((p) => p.name === 'delta'), { name: 'delta', lead: 'cat' });
  const r = app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'nowhere' });
  refused(r, 400); assert.match(r.body.message, /alpha, beta, gamma, zeta, solo, delta/);
  assert.equal(ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'delta' })).ticket.lead, 'cat');
  assert.deepEqual(ok(app.api(as('cat'), 'GET', '/api/me')).leads, ['delta']);
  assert.ok(ok(app.api(as('cat'), 'GET', '/api/inbox')).items.some((i) => i.kind === 'lead' && /You lead the project "delta"/.test(i.text))); // a new lead is told
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).projects.find((p) => p.name === 'delta').lead, 'cat');
});

test('the whole loop: open, claim, ask the foreman, promote, page, decide, wake, done, review, checked', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship the thing', project: 'alpha', check: { kind: 'review' }, reviewer: 'bob', worker: 'ann' }));
  await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1); // ann is told it is assigned
  const first = sent.dm.find((m) => m.to === 'ann');
  assert.equal(first.from, 'board-bot');
  assert.match(first.text, /a nudge from the board, not a ruling/);
  assert.deepEqual(ok(app.api(as('ann'), 'GET', '/api/me')).claimable.map((t) => t.id), ['T1']);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  const asked = ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: ASK.what, options: ASK.options }));
  assert.equal(asked.ticket.state, 'needs_foreman'); // alpha has no lead: the foreman first, never straight to the human
  clock.t += 4 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 0); // his phone stays quiet
  assert.ok(sent.dm.some((m) => m.to === 'lead' && /ann asks "publish to the public site\?"/.test(m.text)));
  assert.deepEqual(ok(app.api(as('lead'), 'GET', '/api/me')).toTriage.map((t) => t.id), ['T1']);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).waitingTotal, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).withForeman, 1);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }), 403);
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }), 403, 'no_grant');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A1', recommend: 'Yes' }), 400); // no case against
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { recommend: 'Yes', against: ASK.against }), 409, 'no_approval'); // names no ask
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A1', recommend: 'Yes', against: ASK.against }));
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  assert.equal(sent.ntfy[0].headers.Title, '1 decision is waiting for you');
  assert.equal(sent.ntfy[0].body, 'alpha'); // the project only: no seat, no ticket text
  assert.ok(!JSON.stringify(sent.ntfy[0]).includes('ann') && !JSON.stringify(sent.ntfy[0]).includes('publish'));
  const ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.equal(ex.waiting.length, 1);
  assert.equal(ex.waiting[0].approval.against, ASK.against);
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/exceptions')).waiting.length, 1);
  refused(app.api(as('ann'), 'GET', '/api/exceptions'), 403); // not a seat's view
  refused(app.api(as('ann'), 'GET', '/api/stats'), 403);
  clock.t += 10 * MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes', note: 'go, but watch the logs' }));
  await app.tick();
  const wake = sent.dm.at(-1);
  assert.equal(wake.to, 'ann');
  assert.match(wake.text, /boss decided "publish to the public site\?": "Yes"\. Note: "go, but watch the logs"/);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc', skipped: 'the slow suite' }));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'x' }), 403);
  clock.t += 10 * MIN;
  await app.tick();
  assert.equal(sent.dm.at(-1).to, 'bob'); // the reviewer is told
  assert.deepEqual(ok(app.api(as('bob'), 'GET', '/api/me')).toReview.map((t) => t.id), ['T1']);
  const closed = ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, method: 'ran', evidence: 'ran it: green' })).ticket;
  assert.equal(closed.state, 'checked_done'); assert.equal(closed.closedHow, 'peer');
  assert.deepEqual(closed.doneNote, { evidence: 'commit abc', skipped: 'the slow suite', by: 'ann', at: closed.doneNote.at });
  clock.t += 4 * MIN; await app.tick();
  assert.match(sent.dm.at(-1).text, /"ship the thing" passed its check \(bob\)\. It is closed\./); // the worker hears the yes
  assert.equal(sent.dm.at(-1).to, 'ann');
  const got = ok(app.api(as('ann'), 'GET', '/api/tickets/T1'));
  assert.deepEqual(got.events.map((e) => e.kind), ['open', 'claim', 'request_approval', 'promote', 'decide_approval', 'done', 'check_result']);
  const x = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.equal(x.reviews.passed, 1);
  assert.ok(x.pulse.lastSeatWrite > 0 && x.pulse.lastHumanAct > 0); assert.equal(x.pulse.quiet, false);
  // the numbers a trial is judged by come from the log
  const st = ok(app.api(H, 'GET', '/api/stats?days=1'));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'work the foreman does itself', worker: 'lead', check: { kind: 'human' } }));
  assert.equal(ok(app.api(H, 'GET', '/api/stats?days=1')).tickets.bySeatForItself, 0); // the foreman's own ticket is not counted as a seat's
  assert.deepEqual([st.tickets.opened, st.tickets.bySteerer, st.closed.peer, st.asks.made, st.asks.reachedHuman, st.asks.decidedByHuman, st.reviews.passed], [1, 1, 1, 1, 1, 1, 1]);
  assert.deepEqual(st.bySeat.ann, { opened: 0, claimed: 1, done: 1 });
  clock.t += 4 * DAY;
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).pulse.quiet, true); // a board nobody writes to says so
});

test('a project\'s lead hears its crew first: it answers what is theirs to do and passes up the rest', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'beta work', project: 'beta', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } })); // the lead assigns
  refused(app.api(as('bob'), 'POST', '/api/tickets', { title: 'not mine', project: 'alpha', worker: 'ann' }), 403);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  assert.equal(ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'rename the file?', options: ['Yes', 'No'] })).ticket.state, 'needs_lead');
  clock.t += 4 * MIN;
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /ann asks "rename the file\?"/.test(m.text)));
  assert.ok(!sent.dm.some((m) => m.to === 'lead')); // the foreman is not woken for a lane's own question
  assert.equal(sent.ntfy.length, 0);
  assert.deepEqual(ok(app.api(as('bob'), 'GET', '/api/me')).toTriage.map((t) => t.id), ['T1']);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).withLead, 1);
  const flight = ok(app.api(H, 'GET', '/api/exceptions')).inFlight; // he can see what is on its way and who holds it
  assert.deepEqual([flight[0].id, flight[0].holder, flight[0].climbsAt - flight[0].approval.stageAt], ['T1', 'bob', 60 * MIN]);
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'sure' }), 403);
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours: it is inside the ticket' }));
  const ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.equal(ex.calls.length, 1); assert.equal(ex.calls[0].by, 'bob'); assert.equal(ex.calls[0].answered, true); // he sees a lead's answers too
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'publish it?', options: ['Yes', 'No'] }));
  // lead promotes straight to human (with recommend + against, T446); auto-promote still climbs lead -> foreman
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A2', recommend: 'Yes', against: 'cannot unpublish' }));
  assert.equal(app.S.tickets.get('T1').state, 'needs_human');
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes' }));
  // left alone for an hour, a lane's ask climbs to the foreman by itself, and the foreman can answer it
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'and this?', options: ['Yes', 'No'] }));
  clock.t += 61 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'needs_foreman');
  assert.ok(sent.dm.some((m) => m.to === 'lead' && /an ask came up to you.*and this\?/.test(m.text)));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A3', note: 'yours' }));
  const st = ok(app.api(H, 'GET', '/api/stats'));
  assert.deepEqual([st.asks.made, st.asks.answeredByLead, st.asks.answeredByForeman, st.asks.autoPromoted, st.asks.reachedHuman], [3, 1, 1, 1, 1]);
  // a stale ticket in a lane goes to its lead, not to the foreman
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'second', project: 'beta', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  clock.t += 61 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'cat' && /T2 \(beta\) "second": your lease ran out/.test(m.text))); // the worker hears first
  assert.ok(!sent.dm.some((m) => m.to === 'bob' && /is stale/.test(m.text)));
  clock.t += 60 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick(); // an hour on and still lapsed: its lead
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /T2 \(beta\) "second" is stale/.test(m.text)));
  assert.ok(!sent.dm.some((m) => m.to === 'lead' && /is stale/.test(m.text)));
});

test('wakes: one message per seat per gap, carrying everything; nothing is sent to the seat that acted', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'ann' }));
  await app.tick();
  const toAnn = () => sent.dm.filter((m) => m.to === 'ann');
  assert.equal(toAnn().length, 1);
  assert.match(toAnn()[0].text, /2 things for you/);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', worker: 'ann' }));
  clock.t += 1 * MIN;
  await app.tick();
  assert.equal(toAnn().length, 1); // inside the gap: held
  clock.t += 3 * MIN;
  await app.tick();
  assert.equal(toAnn().length, 2);
  assert.equal(sent.dm.filter((m) => m.to === 'lead').length, 0);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'mine', worker: 'lead' })); // assigned to the one who opened it
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/inbox')).items.length, 0);
  const inbox = ok(app.api(as('ann'), 'GET', '/api/inbox')).items;
  assert.equal(inbox.length, 3);
  ok(app.api(as('ann'), 'POST', '/api/inbox/ack', { upTo: inbox.at(-1).id }));
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.length, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).seats.find((s) => s.name === 'ann').wakes, 3); // the wake census
});

test('wakes: a failed check, a freed blocker, a cancel and an overturn each reach the seat they concern', async () => {
  const { app, as, sent, clock } = rig();
  const told = (to, re) => sent.dm.some((m) => m.to === to && re.test(m.text));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', worker: 'cat', blockedBy: ['T1'] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'third', worker: 'cat' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'ok?', options: ['y', 'n'] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A1', note: 'wait for me' }));
  clock.t += 4 * MIN; await app.tick();
  assert.ok(told('ann', /boss overturned the decision on "ok\?".*held until he says go on/));
  assert.ok(told('lead', /boss overturned the decision/));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/unblock'), 403, 'held'); // the stop holds over the API too
  ok(app.api(H, 'POST', '/api/tickets/T1/unblock'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'test 4 fails' }));
  clock.t += 4 * MIN; await app.tick();
  assert.ok(told('ann', /boss lifted the hold/));
  assert.ok(told('ann', /its check failed: test 4 fails/));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, method: 'ran', evidence: 'green' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'not needed' }));
  clock.t += 4 * MIN; await app.tick();
  assert.ok(told('cat', /"second" can start: T1 is done and checked/));
  assert.ok(told('cat', /"third" was canceled by lead: not needed/));
});

test('a slow hub cannot make ticks pile up and send a wake twice', async () => {
  const { app, as, sent, net } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  net.delay = 30;
  await Promise.all([app.tick(), app.tick(), app.tick()]);
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1);
});

test('a seat the hub will not take is tried five times, then left to its inbox', async () => {
  const { app, as, sent, net, clock, logs } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  net.hubDown = true;
  for (let i = 0; i < 9; i++) { await app.tick(); clock.t += 4 * MIN; }
  assert.equal(sent.tries.filter((to) => to === 'ann').length, 5);
  assert.ok(logs.some((m) => /gave up waking ann after 5 tries/.test(m)));
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.length, 1); // still there for the seat to pull
});

test('an event stays down even when telling people about it fails', () => {
  const { app, as, logs } = rig();
  const n = app.store.eventCount();
  const push = app.store.inbox.push;
  app.store.inbox.push = () => { throw new Error('disk full'); };
  const r = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  app.store.inbox.push = push;
  assert.equal(r.ticket.id, 'T1');
  assert.equal(app.S.tickets.get('T1').worker, 'ann');
  assert.equal(app.store.eventCount(), n + 1);
  assert.ok(logs.some((m) => /wakes failed after open/.test(m)));
});

test('his page shows three asks at a time, his projects first, with the rest counted behind them', async () => {
  const { app, as, sent } = rig({ projects: ['zeta', 'alpha'] });
  for (const p of ['alpha', 'beta', 'zeta', 'gamma', 'alpha']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 't-' + p, project: p, worker: 'ann' }));
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) {
    ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
    ok(app.api(as('lead'), 'POST', `/api/tickets/${id}/ask`, { ...ASK, what: 'ok ' + id + '?' }));
  }
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // five asks, one notification
  assert.equal(sent.ntfy[0].headers.Title, '5 decisions are waiting for you');
  assert.equal(sent.ntfy[0].body, 'zeta, alpha, beta, gamma');
  assert.equal(sent.ntfy[0].headers.Click, 'http://board.example:8150');
  const ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual(ex.waiting.map((t) => t.id), ['T3', 'T1', 'T5']);
  assert.deepEqual(ex.afterThese.map((t) => t.id), ['T2', 'T4']); // the rest are listed by name, never a hidden pile
  assert.equal(ex.waiting[0].eventCount, 3);
  ok(app.api(H, 'POST', '/api/tickets/T3/decide', { approval: 'A3', choice: 'No', note: 'not this week' }));
  const after = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual(after.justDecided.map((d) => [d.ticket.id, d.choice, d.note]), [['T3', 'No', 'not this week']]); // his decision stays in sight
  assert.deepEqual(after.waiting.map((t) => t.id), ['T1', 'T5', 'T2']);
  assert.equal(ex.waitingBehind, 2); assert.equal(ex.waitingTotal, 5);
  assert.equal(ok(app.api(H, 'GET', '/api/approvals')).waiting.length, 4); // one was just decided
});

test('pages: an ask decided before the gap passes is not paged again', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'No' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes' }));
  clock.t += 6 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // all decided before the gap passed: nothing to say
});

test('an ask still with the foreman never pages him, even while another ask waits on him', async () => {
  const { app, as, sent, clock } = rig();
  for (const p of ['alpha', 'gamma']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 't-' + p, project: p, worker: 'ann' }));
  for (const id of ['T1', 'T2']) ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  clock.t += 6 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { what: 'ok?', options: ['y', 'n'] }));
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // the old ask is not paged again on the strength of one that is not his yet
});

test('a page that is owed survives a restart, and a ticket handed to him for checking pages him', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-pg-'));
  const db = join(dir, 'm.db');
  const one = rig({ db });
  ok(one.app.api(one.as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  ok(one.app.api(one.as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(one.app.api(one.as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  one.app.store.close(); // the board stops before it ever ticks
  const two = rig({ db }, { fresh: false });
  assert.equal(two.app.S.tickets.get('T1').state, 'needs_human');
  await two.app.tick();
  assert.equal(two.sent.ntfy.length, 1);
  assert.equal(two.sent.ntfy[0].headers.Title, '1 decision is waiting for you');
  // a done ticket whose check becomes "the human" has reached him too
  ok(two.app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  const ann = two.app.store.tokens.names('seat').includes('ann') ? { name: 'ann', role: 'seat' } : null;
  ok(two.app.api(ann, 'POST', '/api/tickets/T1/done'));
  two.clock.t += 6 * MIN; await two.app.tick();
  assert.equal(two.sent.ntfy.length, 1);
  ok(two.app.api(H, 'POST', '/api/tickets/T1/set', { fields: { check: { kind: 'human' } } }));
  two.clock.t += 6 * MIN; await two.app.tick();
  assert.equal(two.sent.ntfy.length, 2);
  two.app.store.close();
});

test('grants through the API: the foreman calls under a grant, never its own ask; the human sees each call and answer for a week and can overturn', async () => {
  const { app, as, sent, clock } = rig();
  refused(app.api(as('lead'), 'POST', '/api/grants', { kind: 'releases', scope: 'green-gate releases' }), 403);
  refused(app.api(H, 'POST', '/api/grants', { kind: { a: 1 }, scope: 'x' }), 400);
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green-gate releases' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'tag 1.0', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'tag it?', options: ['Tag', 'Hold'], grantKind: 'releases' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Tag', grant: 'G1', note: 'gates green' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'may I also fix the typo?', options: ['Yes', 'No'] }));
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours' }), 409, 'no_approval'); // the ask he read is not the ask that is open
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A2', note: 'yours: it is inside the ticket' }));
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /lead answered your ask/.test(m.text)));
  // the foreman asks something itself, calls it a release, and tries to decide it
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'drop the old tags?', grantKind: 'releases' }));
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A3', choice: 'Yes', grant: 'G1' }), 403, 'own_ask');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'never mind' }), 403); // nor make it vanish from his page
  const ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.equal(ex.calls.length, 2);
  assert.deepEqual(ex.calls.map((c) => c.under || 'answered').sort(), ['G1', 'answered']);
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A3', choice: 'No' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A1', note: 'hold it a day' }));
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).calls.find((c) => c.approval === 'A1').overturned, true);
  clock.t += 6 * DAY;
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).calls.length, 2);
  clock.t += 2 * DAY;
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).calls.length, 0); // listed for a week, then off the page (still in the log)
});

test('the board verifies commit and ci checks itself, never from a seat, and does not hammer the forge', async () => {
  const { app, as, forge, clock, sent } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'land it', worker: 'ann', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'pass ci', worker: 'ann', check: { kind: 'ci', repo: 'o/r', workflow: 'ci', commit: 'abc1234' } }));
  for (const id of ['T1', 'T2']) { ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/done`)); }
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'x' }), 403);
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'x' }), 403);
  forge.answer = (url) => (url.includes('/compare/') ? { status: 200, body: { status: 'behind' } }
    : { status: 200, body: { workflow_runs: [{ id: 7, name: 'ci', head_sha: 'abc1234ffff', status: 'in_progress', created_at: '1' }] } });
  await app.tick();
  assert.equal(sent.forge, 2);
  assert.equal(app.S.tickets.get('T1').state, 'claimed_done');
  assert.equal(app.S.tickets.get('T2').state, 'claimed_done');
  clock.t += 20 * 1000;
  await app.tick();
  assert.equal(sent.forge, 2); // not again inside a minute
  forge.answer = (url) => (url.includes('/compare/') ? { status: 200, body: { status: 'ahead' } }
    : { status: 200, body: { workflow_runs: [{ id: 7, name: 'ci', head_sha: 'abc1234ffff', status: 'completed', conclusion: 'failure', created_at: '1' }] } });
  clock.t += MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
  assert.equal(app.S.tickets.get('T1').closedHow, 'forge');
  assert.equal(app.S.tickets.get('T2').state, 'claimed'); // a failed run sends it back
  assert.match(app.S.tickets.get('T2').lastCheck.evidence, /ended failure/);
});

test('a forge answer counts only for the check that was asked about; a board may name only its own repositories', async () => {
  const { app, as, forge } = rig({ forge: { api: 'https://forge.example', token: 'ft', repos: ['o/*'] } });
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', check: { kind: 'commit', repo: 'torvalds/linux', branch: 'master', commit: 'abc1234' } }), 400);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'land it', worker: 'ann', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim')); ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  let asked = 0;
  forge.answer = async () => { // while the forge is being asked about one commit, the check is pointed at another
    if (asked++ === 0) ok(app.api(H, 'POST', '/api/tickets/T1/set', { fields: { check: { kind: 'commit', repo: 'o/other', branch: 'main', commit: 'def5678' } } }));
    return asked === 1 ? { status: 200, body: { status: 'ahead' } } : { status: 200, body: { status: 'behind' } };
  };
  await app.tick();
  const t = app.S.tickets.get('T1');
  assert.equal(t.state, 'claimed_done'); assert.equal(t.check.repo, 'o/other'); assert.equal(t.lastCheck, null); // the old answer did not close it
});

test('the clock: an expired ask holds the ticket and tells only its worker; an untriaged ask reaches him after four hours', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'b', project: 'gamma' }));
  for (const id of ['T1', 'T2']) ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'ok?', options: ['y', 'n'], expiresInMinutes: 30 }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { what: 'and this?', options: ['y', 'n'] }));
  clock.t += 31 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'blocked'); // silence is not a yes
  assert.match(app.S.tickets.get('T1').blocked, /expired with no decision/);
  const told = sent.dm.filter((m) => /expired with no decision/.test(m.text));
  assert.deepEqual(told.map((m) => m.to), ['ann']);
  assert.equal(sent.ntfy.length, 0);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/unblock'), 403, 'held');
  assert.equal(app.S.tickets.get('T2').state, 'needs_foreman');
  clock.t += 3 * 60 * MIN + 30 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T2').state, 'needs_human'); // the foreman sat on it: it is his now
  assert.equal(app.S.tickets.get('T2').approval.auto, true);
  assert.equal(sent.ntfy.length, 1);
  assert.equal(sent.ntfy[0].body, 'gamma');
});

test('the clock: a stale lease reaches the foreman once; reassigning tells both seats; nobody takes a ticket', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 61 * MIN;
  await app.tick();
  clock.t += 5 * MIN;
  await app.tick();
  // the worker hears first, once; the router an hour later, once, and only because it is still lapsed (T57)
  assert.equal(sent.dm.filter((m) => m.to === 'ann' && /T1 \(alpha\) "a": your lease ran out/.test(m.text)).length, 1);
  assert.equal(sent.dm.filter((m) => m.to === 'lead' && /is stale/.test(m.text)).length, 0);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).stale.length, 1); // his page shows it from the lapse
  clock.t += 60 * MIN; await app.tick(); clock.t += 5 * MIN; await app.tick();
  assert.equal(sent.dm.filter((m) => m.to === 'ann' && /your lease ran out/.test(m.text)).length, 1);
  assert.equal(sent.dm.filter((m) => m.to === 'lead' && /is stale: ann's lease ran out, the board queued a nudge to ann 6\d min ago, and it is still lapsed/.test(m.text)).length, 1);
  assert.deepEqual(ok(app.api(as('lead'), 'GET', '/api/me')).stale.map((t) => t.id), ['T1']);
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/claim'), 409, 'not_claimable');
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' }), 403);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' }));
  clock.t += 5 * MIN;
  await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /is assigned to you \(it was ann's\)/.test(m.text)));
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /no longer yours/.test(m.text)));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', { vendor: 'x', box: 'b1' }));
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', { vendor: { a: 1 }, box: 7 })); // nonsense is dropped, not stored
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).seats.find((s) => s.name === 'bob').vendor, 'x');
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).stale.length, 0);
});

test('he can reopen a closed ticket; the worker and the foreman are told, and it is done when he says so', async () => {
  const { app, as, sent, clock, forge } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', worker: 'ann', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  forge.answer = () => ({ status: 200, body: { status: 'ahead' } });
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/reopen', { note: 'x' }), 403);
  const r = ok(app.api(H, 'POST', '/api/tickets/T1/reopen', { note: 'it is wrong on my phone' })).ticket;
  assert.equal(r.state, 'queued'); assert.equal(r.reopened, 1); assert.deepEqual(r.check, { kind: 'human' });
  clock.t += 5 * MIN;
  await app.tick();
  for (const who of ['ann', 'lead']) assert.ok(sent.dm.some((m) => m.to === who && /boss reopened it \(it was checked done\)/.test(m.text)), who);
  // nothing changed on the forge, and the worker says done again: the old check cannot pass it a second time
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  clock.t += 5 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'claimed_done');
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).waitingTotal, 1); // it waits on him
});

test('a seat opens a ticket in its own sphere; hostile values are refused whole and nothing is wedged', () => {
  const { app, as } = rig();
  const mine = ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'tidy my notes', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } })).ticket;
  assert.equal(mine.worker, 'ann'); assert.equal(mine.selfOpened, true);
  refused(app.api(as('ann'), 'POST', '/api/tickets', { title: 'for bob', worker: 'bob' }), 403);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  let deep = 'x'; for (let i = 0; i < 5000; i++) deep = [deep];
  let deeper = 'x'; for (let i = 0; i < 30000; i++) deeper = [deeper];
  for (const body of [{ ...ASK, what: deep }, { ...ASK, options: ['Yes', { toString: 1 }] }, { ...ASK, recommend: deep }, { ...ASK, grantKind: deep }, { ...ASK, why: 7 }]) {
    refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', body), 400, 'bad_request');
  }
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: deep }), 400);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: deep }), 400);
  refused(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: deeper, choice: 'Yes' }), 409, 'no_approval'); // refused, not a fault
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: { toString: 1 } }), 400);
  refused(app.api(as('lead'), 'POST', '/api/tickets', []), 400);
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { labels: 'a' } }), 400);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, expiresInMinutes: 1e999 }), 400);
  // the ticket still moves, and the whole record still exports and verifies
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'still fine' }));
  assert.equal(verifyBackup(exportBackup(app.store).text).ok, true);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'abc' }));
});

test('a setting that is not a number falls back to its default, so a typo cannot make a lease that never ends', () => {
  const { app, as, clock } = rig({ leaseMinutes: 'abc', triageHours: -1 });
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a' }));
  const t = ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim')).ticket;
  assert.equal(t.lease.expires, clock.t + 60 * MIN);
  assert.equal(app.S.triageMs, 4 * 60 * MIN);
});

test('backup: the nightly file verifies, a damaged one does not, and a restore rebuilds the same state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-bk-'));
  const { app, as, clock, tok } = rig({ backupDir: dir, backupHourUtc: 0, leaseMinutes: 30 }); // a lease setting the verifier will not know
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'x' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'a note that is in the log and not in the state' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/block', { reason: 'waiting' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/unblock'));
  let ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.ok(ex.backup.problems.includes('no backup has been written yet'));
  for (let d = 1; d <= 20; d++) writeFileSync(join(dir, `muster-2029-12-${String(d).padStart(2, '0')}.jsonl`), 'old');
  writeFileSync(join(dir, 'notes.txt'), 'not a backup');
  await app.tick();
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  assert.equal(files.length, 14); // today's and the thirteen newest before it; the rest are pruned
  assert.equal(files.at(-1), 'muster-2030-01-01.jsonl'); assert.equal(files[0], 'muster-2029-12-08.jsonl');
  assert.ok(readdirSync(dir).includes('notes.txt')); // and nothing else is touched
  const text = readFileSync(join(dir, files.at(-1)), 'utf8');
  const v = verifyBackup(text); // no settings given: a good backup verifies on any machine
  assert.equal(v.ok, true, v.reason);
  assert.equal(v.events, app.store.eventCount());
  assert.equal(verifyBackup(text.replace('"waiting"', '"waitinG"')).ok, false); // one byte changed
  // a note's text is in the log but not in the folded state: only the log hash can see this change
  const noteChanged = verifyBackup(text.replace('in the log and not', 'in the log and NOT'));
  assert.equal(noteChanged.ok, false);
  assert.match(noteChanged.reason, /event log does not match/);
  // a token line is in neither the log nor the state: its own hash sees a change to it, whatever the header claims
  const tokenChanged = text.replace('"name":"ann","role":"seat"', '"name":"ann","role":"foreman"');
  assert.match(verifyBackup(tokenChanged).reason, /token and drill lines/);
  assert.equal(verifyBackup(tokenChanged.replace('"muster_backup":3', '"muster_backup":1')).ok, false);
  assert.match(verifyBackup(text.replace(`"rules":${RULES}`, '"rules":1')).reason, new RegExp(`written under rules 1; this muster reads rules 2 to ${RULES}`));
  assert.match(verifyBackup(text.replace(`"rules":${RULES}`, `"rules":${RULES + 1}`)).reason, new RegExp(`written under rules ${RULES + 1}; .*Update this copy`)); // an older copy says so plainly
  // a trailer whose count is wrong is named as such
  assert.match(verifyBackup(text.replace(/"trailer":\{"events":\d+/, '"trailer":{"events":999')).reason, /trailer says 999 events/);
  // a log that is whole but folds to another state (a board of another version wrote it) is named as such
  assert.match(verifyBackup(text.replace(v.state_sha256, '0'.repeat(64))).reason, /replayed state does not match/);
  assert.equal(verifyBackup(text.split('\n').slice(0, -2).join('\n')).ok, false); // cut off
  const lines = text.split('\n'); lines.splice(2, 1);
  assert.equal(verifyBackup(lines.join('\n')).ok, false); // an event missing
  for (const junk of ['', 'null\n', '[]\n', '{"muster_backup":3,"rules":3}\n{"trailer":7}\n', 7]) assert.equal(verifyBackup(junk).ok, false); // never a throw
  const fresh = openStore(':memory:');
  const r = restoreBackup(text, fresh);
  assert.equal(r.ok, true, r.reason);
  assert.equal(stateHash(fresh.S), stateHash(app.S));
  assert.equal(fresh.S.projects.get('beta').lead, 'bob'); // projects and their leads come back too
  assert.deepEqual(fresh.tokens.verify(tok.ann), { name: 'ann', role: 'seat' }); // seats keep working after a restore
  assert.equal(restoreBackup(text, fresh).ok === true, false); // not into a database that already holds events
  ex = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual(ex.backup.problems, ['no restore drill has ever passed']);
  const pulled = app.api(as('drill'), 'GET', '/api/backup');
  assert.equal(pulled.status, 200);
  assert.equal(verifyBackup(pulled.text).state_sha256, v.state_sha256); // what the second machine pulls is the same record
  refused(app.api(as('ann'), 'GET', '/api/backup'), 403);
  refused(app.api(as('lead'), 'GET', '/api/backup'), 403);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true, detail: { state_sha256: v.state_sha256 } }));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).backup.problems, []);
  clock.t += 9 * DAY;
  assert.ok(ok(app.api(H, 'GET', '/api/exceptions')).backup.problems.includes('no restore drill in the last 8 days'));
  assert.equal(exportBackup(app.store).trailer.events, app.store.eventCount());
});

test('a backup cannot smuggle in a token the board never mints, and a restore is all or nothing', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a' }));
  const good = exportBackup(app.store);
  const parsed = verifyBackup(good.text).parsed;
  for (const row of [{ hash: sha256('mst_evil'), name: 'boss', role: 'human', created: 1, revoked: null },
    { hash: sha256('mst_evil'), name: 'board', role: 'service', created: 1, revoked: null },
    { hash: sha256('mst_evil'), name: 'counter', role: 'collector', created: 1, revoked: null }, // never backed up, so never restored
    { hash: 'short', name: 'x', role: 'seat', created: 1, revoked: null }]) {
    // the forger rewrites the fingerprint too, so only the role check stands in the way
    const fake = { ...app.store, tokens: { ...app.store.tokens, dump: () => [...parsed.tokens, row] } };
    const forged = exportBackup(fake).text;
    assert.equal(verifyBackup(forged).ok, true);
    const fresh = openStore(':memory:');
    const r = restoreBackup(forged, fresh);
    assert.equal(r.ok, false);
    assert.match(r.reason, /not a seat, foreman or reporter token/);
    assert.equal(fresh.eventCount(), 0);
    assert.equal(fresh.tokens.list().length, 0); // the good token lines in the same file did not land either
    assert.equal(fresh.tokens.verify('mst_evil'), null);
  }
  // a drill line whose detail is not JSON is dropped to an empty one, and the board still reads its drills
  const odd = { ...app.store, drills: { ...app.store.drills, dump: () => [{ at: 5, kind: 'restore', pass: 1, detail: '{not json' }] } };
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(exportBackup(odd).text, fresh).ok, true);
  assert.deepEqual(fresh.drills.last('restore'), { at: 5, pass: true, detail: {} });
});

test('a backup that fails is tried again hourly, not every tick, and his decisions still reach his phone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-bad-'));
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const { app, as, sent, clock } = rig({ backupDir: join(blocker, 'backups'), backupHourUtc: 0 });
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  const fails = () => app.store.db.prepare("SELECT COUNT(*) c FROM drills WHERE kind = 'backup' AND pass = 0").get().c;
  await app.tick();
  assert.equal(fails(), 1);
  assert.deepEqual(sent.ntfy.map((n) => n.headers.Title), ['The nightly backup failed', '1 decision is waiting for you']); // both, neither swallowed
  for (let i = 0; i < 5; i++) { clock.t += MIN; await app.tick(); }
  assert.equal(fails(), 1); // not once a tick
  assert.equal(sent.ntfy.length, 2); // and not a page a tick
  clock.t += 60 * MIN;
  await app.tick();
  assert.equal(fails(), 2);
  assert.equal(sent.ntfy.length, 2); // one page per problem per day
});

test('backups that nobody drills, and a drill that fails, each page him once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-dr-'));
  const { app, as, sent, clock } = rig({ backupDir: dir, backupHourUtc: 0 });
  const titles = () => sent.ntfy.map((n) => n.headers.Title);
  await app.tick();
  clock.t += DAY; await app.tick();
  assert.deepEqual(titles(), []); // one day in: a drill that has not run yet is on the page, not on his phone
  clock.t += 2 * DAY; await app.tick();
  assert.deepEqual(titles(), ['Backups need a look: no restore drill has ever passed']);
  clock.t += 10 * MIN; await app.tick();
  assert.equal(titles().length, 1);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: false, detail: { reason: 'the event log does not match its hash' } }));
  clock.t += 10 * MIN; await app.tick();
  assert.deepEqual(titles().slice(1), ['A backup restore drill failed']);
  assert.ok(ok(app.api(H, 'GET', '/api/exceptions')).backup.problems.includes('the last restore drill failed'));
});

test('each copy says how often it runs, and one that stops is named while another still reports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-cp-'));
  const { app, as, sent, clock } = rig({ backupDir: dir, backupHourUtc: 0 });
  const hourly = app.store.tokens.verify(app.store.tokens.mint('hourly', 'reporter', clock.t));
  const titles = () => sent.ntfy.map((n) => n.headers.Title);
  const problems = () => ok(app.api(H, 'GET', '/api/exceptions')).backup.problems;
  await app.tick();
  for (const every of [0, 169, 1.5, '1']) refused(app.api(hourly, 'POST', '/api/drills', { kind: 'restore', pass: true, every }), 400);
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true, detail: { every: 1 } })); // only the top level says it
  ok(app.api(hourly, 'POST', '/api/drills', { kind: 'restore', pass: true, every: 1 }));
  const copies = ok(app.api(H, 'GET', '/api/exceptions')).backup.copies;
  assert.deepEqual(copies.map((c) => [c.name, c.every, c.pass]), [['drill', 24, true], ['hourly', 1, true]]);
  assert.match(views.home(ok(app.api(H, 'GET', '/api/exceptions')), H), /Copies: drill [^,]+, hourly [^.]+\(every 1 h\)/);
  clock.t += 2 * HOUR; await app.tick();
  assert.deepEqual(problems(), []);
  clock.t += 2 * HOUR; await app.tick();
  // the daily copy reported four hours ago and is fine; the hourly one has missed three runs, and he is paged once
  assert.deepEqual(problems(), ['the copy hourly has reported no restore drill in 3 hours']);
  assert.deepEqual(titles(), ['Backups need a look: the copy hourly has reported no restore drill in 3 hours']);
  clock.t += 10 * MIN; await app.tick();
  assert.equal(titles().length, 1);
  // a copy that fails while another passes after it is still named
  ok(app.api(hourly, 'POST', '/api/drills', { kind: 'restore', pass: false, every: 1 }));
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true }));
  assert.deepEqual(problems(), ['the copy hourly\'s last restore drill failed']);
  // a copy set up and never run is named after two days, and a copy whose token is taken away is no copy
  const third = app.store.tokens.mint('third', 'reporter', clock.t);
  ok(app.api(hourly, 'POST', '/api/drills', { kind: 'restore', pass: true, every: 1 }));
  assert.deepEqual(problems(), []);
  clock.t += 2 * DAY + HOUR;
  ok(app.api(as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: true }));
  ok(app.api(hourly, 'POST', '/api/drills', { kind: 'restore', pass: true, every: 1 }));
  await app.tick();
  assert.deepEqual(problems(), ['the copy third has never reported a restore drill']);
  assert.match(sent.ntfy.at(-1).body, /Backups need a look: the copy third has never reported a restore drill/); // with the failed drill, in one page
  app.store.db.prepare('UPDATE tokens SET revoked = 1 WHERE name = ?').run('third');
  assert.deepEqual(problems(), []);
  assert.ok(third.startsWith('mst_'));
});

test('a store reopened from disk folds to the same state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-db-'));
  const path = join(dir, 'm.db');
  const a = openStore(path, { leaseMs: 5 * MIN });
  a.submit(H, { kind: 'project_set', name: 'alpha', lead: 'ann' }, 1);
  a.submit({ name: 'lead', role: 'foreman' }, { kind: 'open', title: 'x', project: 'alpha', check: { kind: 'human' } }, 1);
  a.submit({ name: 'ann', role: 'seat' }, { kind: 'claim', ticket: 'T1' }, 2);
  const h = stateHash(a.S);
  a.close();
  const b = openStore(path); // opened with another lease setting: the same state all the same
  assert.equal(stateHash(b.S), h);
  assert.equal(b.S.tickets.get('T1').worker, 'ann');
  assert.equal(b.S.projects.get('alpha').lead, 'ann');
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
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'x' }), 403);
  const t = ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true })).ticket;
  assert.equal(t.state, 'checked_done'); assert.equal(t.closedHow, 'human');
});

test('with no foreman on the board, a seat\'s ask goes straight to the human and must carry both sides', async () => {
  const { app, as, sent } = rig({}, { foreman: false });
  ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'solo work', project: 'solo', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'ok?', options: ['y', 'n'] }), 400);
  assert.equal(ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)).ticket.state, 'needs_human');
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  // and a ticket closed on a check its own worker chose says so
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  ok(app.api({ name: 'board', role: 'service' }, 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'on main' }));
  assert.equal(app.S.tickets.get('T1').closedSelf, true);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).reviews.selfChecked, 1);
  assert.equal(ok(app.api(H, 'GET', '/api/stats')).closed.onItsOwnCheck, 1);
  assert.equal(ok(app.api(H, 'GET', '/api/stats')).tickets.bySeatForItself, 1); // the number the trial watches: a seat opening its own work
});

test('the API refuses what it does not know, plainly', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  refused(app.api(as('ann'), 'GET', '/api/tickets/T99'), 404, 'no_ticket');
  refused(app.api(as('ann'), 'GET', '/api/nope'), 404, 'not_found');
  refused(app.api(H, 'POST', '/api/heartbeat', {}), 403, 'role'); // seats heartbeat; he does not
  assert.ok(!ok(app.api(H, 'GET', '/api/exceptions')).seats.some((s) => s.name === 'boss'));
  refused(app.api(as('drill'), 'POST', '/api/drills', { kind: 'backup', pass: true }), 400);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, expiresInMinutes: 50000 }), 400); // more than thirty days
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, expiresInMinutes: 'soon' }), 400);
});

test('an ask passed up from a lead to the foreman does not page him again for an older ask', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'b', project: 'beta', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/ask', { what: 'ok?', options: ['y', 'n'] }));
  clock.t += 61 * MIN;
  await app.tick();
  assert.equal(app.S.tickets.get('T2').state, 'needs_foreman');
  clock.t += 6 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // it has not reached him, so his phone stays quiet
});

test('the state fingerprint covers projects and their leads', () => {
  const S = (lead) => ({ tickets: new Map(), grants: new Map(), projects: new Map([['alpha', { name: 'alpha', lead }]]) });
  assert.notEqual(stateHash(S('ann')), stateHash(S('bob')));
  assert.equal(stateHash(S('ann')), stateHash(S('ann')));
});

test('skip-level: what he says on a ticket reaches the seat in his words, and decides nothing', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'beta work', project: 'beta', worker: 'ann' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'nobody has it yet', project: 'beta' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'no lane lead here', project: 'alpha' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 4 * MIN; await app.tick();
  const n = sent.dm.length;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'a seat thinking aloud' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'a lead thinking aloud' }));
  clock.t += 4 * MIN; await app.tick();
  assert.equal(sent.dm.length, n); // seats' notes wake no one
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'which test did you skip?' }));
  ok(app.api(H, 'POST', '/api/tickets/T2/note', { text: 'who should take this?' }));
  ok(app.api(H, 'POST', '/api/tickets/T3/note', { text: 'is this still wanted?' }));
  clock.t += 4 * MIN; await app.tick();
  const said = (to) => sent.dm.filter((m) => m.to === to && /boss says, on the ticket/.test(m.text)).map((m) => m.text).join(' ');
  assert.match(said('ann'), /T1 \(beta\) "beta work": boss says, on the ticket \(not a decision; nothing on it changed\): "which test did you skip\?"\. If he asked something, answer with a note on T1\./);
  assert.match(said('bob'), /"who should take this\?"/); // no worker: its lead
  assert.match(said('lead'), /"is this still wanted\?"/); // no worker and no lead: the foreman
  assert.equal(app.S.tickets.get('T1').state, 'claimed');
  // stepping in: he decides an ask that had not reached him, and whoever held it is told it is off their list
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'rename it?', options: ['Yes', 'No'] }));
  assert.equal(app.S.tickets.get('T1').state, 'needs_lead');
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'No', note: 'leave the name' }));
  clock.t += 4 * MIN; await app.tick();
  assert.ok(sent.dm.some((m) => m.to === 'bob' && /boss stepped in and decided "rename it\?": "No"\. It is off your list\./.test(m.text)));
  assert.ok(sent.dm.some((m) => m.to === 'ann' && /boss decided "rename it\?": "No"\. Note: "leave the name" Your lease is fresh; carry on\./.test(m.text)));
  // a ticket keeps what its seat linked, for the context row
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.com/c/1', label: 'the commit' }));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/tickets/T1')).ticket.links.map((l) => [l.url, l.label, l.by]), [['https://example.com/c/1', 'the commit', 'ann']]);
});

test('a project and a seat can each be opened as a page of their own', () => {
  const { app, as } = rig();
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'one', project: 'beta', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done'));
  const p = app.projectView('beta');
  assert.deepEqual([p.name, p.lead, p.tickets.map((t) => t.id)], ['beta', 'bob', ['T1']]);
  assert.equal(app.projectView('nowhere'), null);
  const ann = app.seatView('ann');
  assert.deepEqual([ann.holds.map((t) => t.id).sort(), ann.reviews.length, ann.leads], [['T1', 'T2'], 0, []]);
  const cat = app.seatView('cat');
  assert.deepEqual([cat.holds.length, cat.reviews.map((t) => t.id)], [0, ['T1']]);
  assert.deepEqual(app.seatView('bob').leads, ['beta']);
  assert.equal(app.seatView('nobody'), null);
});

test('a seat walled off by its own rule holds a token that reads only its own tickets', () => {
  const { app, as } = rig();
  const tok = app.store.tokens.mint('sol', 'seat', 1, { scope: 'own' });
  const sol = app.store.tokens.verify(tok);
  assert.deepEqual(sol, { name: 'sol', role: 'seat', scope: 'own' });
  assert.throws(() => app.store.tokens.mint('lead2', 'foreman', 1, { scope: 'own' }), /only a seat token/);
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'for sol', project: 'beta', worker: 'sol' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'SECRET title of another lane', project: 'alpha', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'SECRET open pool ticket', project: 'alpha' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/note', { text: 'SECRET text that must not reach it' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/ask', { ...ASK, what: 'SECRET ask?' }));
  const seen = [];
  const read = (r) => { seen.push(JSON.stringify(r.body)); return r; };
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/me'))).claimable.map((t) => t.id), ['T1']); // only what was assigned to it
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/tickets'))).tickets.map((t) => t.id), ['T1']);
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/tickets?open=1'))).tickets.map((t) => t.id), ['T1']);
  for (const [m, p] of [['GET', '/api/tickets/T2'], ['POST', '/api/tickets/T2/note'], ['POST', '/api/tickets/T3/claim'], ['GET', '/api/tickets/T3']]) {
    refused(read(app.api(sol, m, p, { text: 'x' })), 404, 'no_ticket'); // to it, they do not exist
  }
  refused(app.api(sol, 'GET', '/api/tickets/T99'), 404, 'no_ticket'); // and that looks the same as one that truly does not
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/approvals'))).waiting, []);
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/seats'))).seats.map((s) => s.name), ['sol']);
  ok(read(app.api(sol, 'GET', '/api/inbox')));
  ok(read(app.api(sol, 'POST', '/api/tickets/T1/claim')));
  ok(read(app.api(sol, 'POST', '/api/tickets/T1/note', { text: 'my own work' })));
  assert.equal(ok(read(app.api(sol, 'POST', '/api/tickets/T1/ask', { what: 'ok?', options: ['y', 'n'] }))).ticket.state, 'needs_lead');
  ok(read(app.api(sol, 'POST', '/api/tickets', { title: 'its own idea', project: 'beta' }))); // it can still open its own work
  assert.deepEqual(ok(read(app.api(sol, 'GET', '/api/tickets'))).tickets.map((t) => t.id), ['T1', 'T4']);
  assert.ok(!seen.join('\n').includes('SECRET'), 'nothing from another ticket reached it');
  // an ordinary seat still sees the whole board
  assert.equal(ok(app.api(as('cat'), 'GET', '/api/tickets')).tickets.length, 4);
  assert.equal(ok(app.api(as('cat'), 'GET', '/api/tickets/T2')).ticket.title, 'SECRET title of another lane');
  // the limit travels with the token through a backup and a restore
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(exportBackup(app.store).text, fresh).ok, true);
  assert.deepEqual(fresh.tokens.verify(tok), { name: 'sol', role: 'seat', scope: 'own' });
  // and a database made before the limit existed gains the column when it is opened
  const dir = mkdtempSync(join(tmpdir(), 'muster-old-'));
  const old = openStore(join(dir, 'm.db')); old.db.exec('ALTER TABLE tokens DROP COLUMN scope'); old.close();
  const again = openStore(join(dir, 'm.db'));
  assert.deepEqual(again.tokens.verify(again.tokens.mint('sol', 'seat', 1, { scope: 'own' })), { name: 'sol', role: 'seat', scope: 'own' });
  again.close();
});

test('a ticket he marks as having nothing to judge closes when its worker marks it done: no tap, no page, listed as finished, his to reopen', async () => {
  const { app, as, sent, clock } = rig();
  const ACK = { kind: 'human', mode: 'ack' };
  ok(app.api(H, 'POST', '/api/tickets', { title: 'for him to see', worker: 'ann', check: ACK }));                       // T1: he chose it
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for him to judge', worker: 'ann', check: { kind: 'human' } }));   // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'judged, then only to see', worker: 'cat', check: { kind: 'human' } }));   // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on the first', worker: 'cat', blockedBy: ['T1'] }));   // T4
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the router says see it', worker: 'cat', check: ACK }));      // T5: the router chose it
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  const done = ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'restarted it' })).ticket;
  assert.equal(done.state, 'checked_done');                                       // closed in the same act
  assert.deepEqual([done.closedHow, done.closedSelf, done.lastCheck.by, done.lastCheck.pass], ['none', false, 'ann', true]);   // and the record says nobody checked it
  assert.deepEqual(app.store.eventsOf('T1').slice(-2).map((e) => [e.kind, e.by, e.how]), [['done', 'ann', undefined], ['check_result', 'ann', 'none']]);
  clock.t += 6 * MIN; await app.tick();
  assert.equal(sent.ntfy.length, 0);                                              // nothing is pushed at him
  const x = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual(x.waiting.map((t) => t.id), []);                               // and nothing waits for a tap
  assert.deepEqual(x.finished.map((t) => [t.id, t.result]), [['T1', 'restarted it']]);   // it is on his page as finished, with the worker's own line
  assert.match(views.home(x, H), /for him to see.*<span class="pill ok">done · not checked, on its worker&#39;s word<\/span>/s);
  assert.match(views.home(x, H), /<p class="small muted">1 closed this week on its worker's word, on a ticket you marked as having nothing to judge\. Nobody checked it\.<\/p>/);
  assert.ok(!ok(app.api(as('ann'), 'GET', '/api/inbox')).items.some((i) => i.kind === 'passed'), 'the worker is not told its own word passed');
  assert.deepEqual(ok(app.api(as('cat'), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'unblocked').map((i) => i.ticket), ['T4'], 'work that waited on it is released');
  const t1Page = ticketPage(app, 'T1', clock.t);
  assert.match(t1Page, /closed on its worker&#39;s word: nobody was asked to check it/);         // the ticket's own page says how it closed
  assert.match(t1Page, /<dt>Closed<\/dt><dd>not checked, on its worker&#39;s word \(ann\)<\/dd>/);
  // an open ticket says which it will be: his mark, or the router's
  const mine = ok(app.api(H, 'POST', '/api/tickets', { title: 'another to see', worker: 'ann', check: ACK })).ticket.id;
  assert.match(ticketPage(app, mine, clock.t), /<dt>Done when<\/dt><dd>its worker says so; nobody is asked to check it<\/dd>/);
  assert.match(ticketPage(app, 'T5', clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);
  assert.match(views.project(app.projectView('alpha'), H), /<option value="ack">the seat says it is done \(nothing for me to judge or tap\)<\/option>/);
  // a judgment still waits for him and still pages
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim')); ok(app.api(as('ann'), 'POST', '/api/tickets/T2/done'));
  clock.t += 6 * MIN; await app.tick();
  assert.equal(sent.ntfy.length, 1);
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).waiting.map((t) => t.id), ['T2']);
  // what the router marked "see it" is not his word: it waits for his tap, as it always did, after what needs deciding
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/claim'));
  assert.equal(ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done', { evidence: 'did the thing' })).ticket.state, 'claimed_done');
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).waiting.map((t) => t.id), ['T2', 'T5']);
  // a ticket already done when he makes it "only to see" keeps waiting for his tap
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/claim')); ok(app.api(as('cat'), 'POST', '/api/tickets/T3/done'));
  ok(app.api(H, 'POST', '/api/tickets/T3/set', { fields: { check: ACK } }));
  const waits = ok(app.api(H, 'GET', '/api/exceptions')).waiting.map((t) => t.id);
  assert.equal(waits[0], 'T2'); assert.deepEqual([...waits].sort(), ['T2', 'T3', 'T5']);
  const tapped = ok(app.api(H, 'POST', '/api/tickets/T3/check-result', { pass: true })).ticket;
  assert.deepEqual([tapped.state, tapped.closedHow], ['checked_done', 'human']);
  const t3Page = ticketPage(app, 'T3', clock.t);
  assert.match(t3Page, /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);         // closed by his tap: the page does not say nobody checked it
  assert.match(t3Page, /<dt>Closed<\/dt><dd>checked by you/);
  // what closed on its worker's word is his to reopen, and is then his to judge
  const again = ok(app.api(H, 'POST', '/api/tickets/T1/reopen', { note: 'it is still down' })).ticket;
  assert.deepEqual([again.state, again.check], ['queued', { kind: 'human' }]);
  // the week's numbers count it apart from what was checked
  assert.equal(app.stats(clock.t - DAY).closed.none, 1);
});

test('intake: he hands in text and files for a seat, a box or nobody named, and the receiver is told where to fetch them', async () => {
  const { app, as, sent, clock } = rig({ boxes: { desk: 'cat' } });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const b64 = (buf) => buf.toString('base64');
  refused(app.api(as('ann'), 'POST', '/api/intake', { text: 'x' }), 403); // a seat opens a ticket instead
  refused(app.api(H, 'POST', '/api/intake', {}), 400);
  refused(app.api(H, 'POST', '/api/intake', { text: '   ' }), 400);
  const unknown = app.api(H, 'POST', '/api/intake', { text: 'x', to: 'nobody' });
  refused(unknown, 400); assert.match(unknown.body.message, /Known: ann, bob, cat, desk, lead/); // reporters are not offered
  refused(app.api(H, 'POST', '/api/intake', { text: 'x', files: [{ name: 'a.bin', type: 'x/y', data: '' }] }), 400);
  refused(app.api(H, 'POST', '/api/intake', { text: 'x', files: Array.from({ length: 11 }, () => ({ name: 'a', data: 'eA==' })) }), 400);
  assert.equal(app.store.eventCount(), 5); // nothing landed from any of those (five projects only)
  // nobody named: the foreman, in the intake project, which is made on first use
  const one = ok(app.api(H, 'POST', '/api/intake', { text: 'The clock on the home screen is wrong\nIt shows UTC.', files: [{ name: 'shot one.png', type: 'image/png', data: b64(png) }] }));
  assert.deepEqual([one.to, one.ticket.worker, one.ticket.project, one.ticket.title, one.ticket.labels, one.ticket.check], ['lead', 'lead', 'Intake', 'The clock on the home screen is wrong', ['intake'], { kind: 'human', mode: 'ack' }]);
  assert.deepEqual(one.ticket.files.map((f) => [f.name, f.type, f.size, f.by]), [['shot one.png', 'image/png', 16, 'boss']]);
  // a seat that leads a project gets it in that project; a box name reaches its seat
  const two = ok(app.api(H, 'POST', '/api/intake', { text: 'look at this log', to: 'bob', files: [{ name: 'run.log', data: b64(Buffer.from('line one\n')) }] }));
  assert.deepEqual([two.ticket.worker, two.ticket.project, two.ticket.files[0].type], ['bob', 'beta', 'application/octet-stream']);
  const three = ok(app.api(H, 'POST', '/api/intake', { to: 'desk', files: [{ name: 'photo.jpg', type: 'image/jpeg', data: b64(png) }] }));
  assert.deepEqual([three.ticket.worker, three.ticket.title], ['cat', 'From you: photo.jpg']);
  // long text is kept whole as a file
  const long = ok(app.api(H, 'POST', '/api/intake', { text: 'A long one\n' + 'x'.repeat(3000) }));
  assert.deepEqual(long.ticket.files.map((f) => [f.name, f.size]), [['what-you-wrote.txt', 3011]]);
  assert.equal(long.ticket.why.length, 2000);
  // the bytes come back exactly, to those who may read the ticket
  const sha = one.ticket.files[0].sha256;
  const got = app.api(as('lead'), 'GET', `/api/tickets/${one.ticket.id}/files/${sha}`);
  assert.equal(got.status, 200); assert.ok(got.bytes.equals(png)); assert.equal(got.type, 'image/png');
  refused(app.api(as('lead'), 'GET', `/api/tickets/${one.ticket.id}/files/${'0'.repeat(64)}`), 404, 'no_file');
  refused(app.api(as('lead'), 'GET', `/api/tickets/${two.ticket.id}/files/${sha}`), 404, 'no_file'); // a file belongs to its ticket
  const own = app.store.tokens.verify(app.store.tokens.mint('sol', 'seat', 1, { scope: 'own' }));
  refused(app.api(own, 'GET', `/api/tickets/${one.ticket.id}/files/${sha}`), 404, 'no_ticket'); // a walled seat cannot reach another ticket's file
  // the receiver is woken once, with the ticket and where each file is
  clock.t += 4 * MIN; await app.tick();
  const toLead = sent.dm.filter((m) => m.to === 'lead').map((m) => m.text).join('\n');
  assert.match(toLead, /"The clock on the home screen is wrong" is assigned to you by boss/);
  assert.match(toLead, new RegExp(`boss attached "shot one\\.png" \\(image/png, 16 bytes\\)\\. Fetch it: GET /api/tickets/${one.ticket.id}/files/${sha}`));
  // a seat attaches to its own ticket; not to one it has nothing to do with; and it comes back to him as something to see
  ok(app.api(as('lead'), 'POST', `/api/tickets/${one.ticket.id}/claim`));
  const att = ok(app.api(as('lead'), 'POST', `/api/tickets/${one.ticket.id}/attach`, { name: 'fixed.png', type: 'image/png', data: b64(png) }));
  assert.equal(att.ticket.files.length, 2);
  refused(app.api(as('ann'), 'POST', `/api/tickets/${one.ticket.id}/attach`, { name: 'x.png', type: 'image/png', data: b64(png) }), 403);
  refused(app.api(as('lead'), 'POST', `/api/tickets/${one.ticket.id}/attach`, { name: 'x', data: '' }), 400);
  refused(app.api(as('lead'), 'POST', `/api/tickets/${one.ticket.id}/attach`, { name: 'big', data: 'A'.repeat(12 * 1024 * 1024 + 4) }), 400);
  ok(app.api(as('lead'), 'POST', `/api/tickets/${one.ticket.id}/done`, { evidence: 'the clock reads local time now' }));
  const afterDone = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.ok(!afterDone.waiting.some((t) => t.id === one.ticket.id));   // what he handed in closes on the seat's word: no tap is asked of him
  assert.ok(afterDone.finished.some((t) => t.id === one.ticket.id && t.result === 'the clock reads local time now'));   // and it is listed on his page as finished
  // the record of a file survives a backup of the log (its name, size and hash; the bytes travel with the database)
  const v = verifyBackup(exportBackup(app.store).text);
  assert.equal(v.ok, true, v.reason);
});

test('a backup from earlier rules still verifies and restores (found by the drill machine with a real one)', () => {
  // a rules-2 board: its events carry v 2, and its tickets were fingerprinted before a ticket kept files
  const store = openStore(':memory:');
  const at = 1_900_000_000_000;
  const v2 = (e) => ({ ...e, v: 2 });
  store.restoreAll({ tokens: [], drills: [], events: [
    v2({ kind: 'project_set', project: { name: 'p', lead: null }, by: 'boss', role: 'human', at }),
    v2({ kind: 'open', ticket: 'T1', seq: 0, by: 'lead', role: 'foreman', at, selfOpened: false,
      fields: { title: 'x', why: '', project: 'p', labels: [], owner: 'lead', worker: null, reviewer: null, check: { kind: 'human' }, blockedBy: [], parent: null } }),
    v2({ kind: 'claim', ticket: 'T1', seq: 1, by: 'ann', role: 'seat', at, lease: { holder: 'ann', n: 1, expires: at + 3600000 } }),
  ] });
  assert.notEqual(stateHash(store.S, 2), stateHash(store.S, 3)); // the field rules 3 added is in one and not the other
  assert.notEqual(stateHash(store.S, 3), stateHash(store.S, 4)); // and the one rules 4 added (asks taken back)
  assert.equal(stateHash(store.S, 4), stateHash(store.S, 6)); // rules 5 and 6 added holdings and days, which hash only when there are some
  assert.equal(stateHash(store.S, 6), stateHash(store.S, 7)); // and rules 7 a goal, which a ticket holds only when it was given one
  assert.equal(stateHash(store.S, 7), stateHash(store.S, 8)); // and rules 8 who took a goal off, held only when someone did
  // the file as a rules-2 muster wrote it: its header says 2 and its state fingerprint has no files in it
  const now = exportBackup(store, at);
  // a rules-3 file, as the board wrote them until asks could be taken back: header 3, no withdrawn list in the fingerprint
  const three = now.text.replace(`"rules":${RULES}`, '"rules":3').replace(now.trailer.state_sha256, stateHash(store.S, 3));
  assert.equal(verifyBackup(three).ok, true, verifyBackup(three).reason);
  assert.match(verifyBackup(now.text.replace(`"rules":${RULES}`, '"rules":3')).reason, /replayed state does not match/);
  const old = now.text.replace(`"rules":${RULES}`, '"rules":2').replace(now.trailer.state_sha256, stateHash(store.S, 2));
  const v = verifyBackup(old);
  assert.equal(v.ok, true, v.reason);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(old, fresh).ok, true);
  assert.equal(fresh.S.tickets.get('T1').worker, 'ann');
  // and a rules-2 file whose fingerprint was taken the new way is still caught
  assert.match(verifyBackup(now.text.replace(`"rules":${RULES}`, '"rules":2')).reason, /replayed state does not match/);
});

test('a goal taken off under rules 7 bars nobody when replayed under rules 8, and its backup still verifies (T157)', () => {
  const at = 1_900_000_000_000;
  const goal = { text: 'g', limits: [{ name: 'L1', text: 'a' }], out: '', budget: { hours: 1 }, issued: 1 };
  const log = (v) => [
    { kind: 'project_set', project: { name: 'p', lead: 'lee' }, by: 'boss', role: 'human', at, v },
    { kind: 'open', ticket: 'T1', seq: 0, by: 'fore', role: 'foreman', at, selfOpened: false, v,
      fields: { title: 'x', why: '', project: 'p', labels: [], owner: 'fore', worker: null, reviewer: null, check: { kind: 'review' }, blockedBy: [], parent: null, goal } },
    { kind: 'set', ticket: 'T1', seq: 1, by: 'lee', role: 'seat', at, fields: { goal: null }, v },
  ];
  // a lift written under rules 7 barred nobody then, and folds the same now
  const old = openStore(':memory:');
  old.restoreAll({ tokens: [], drills: [], events: log(7) });
  assert.equal(old.S.tickets.get('T1').goalLiftedBy, undefined);
  assert.equal(stateHash(old.S, 7), stateHash(old.S, 8));
  const now = exportBackup(old, at);
  const seven = now.text.replace(`"rules":${RULES}`, '"rules":7');
  assert.equal(verifyBackup(seven).ok, true, verifyBackup(seven).reason);
  // the same lift under rules 8 bars the lead, and a fingerprint taken the rules-7 way leaves that out
  const fresh = openStore(':memory:');
  fresh.restoreAll({ tokens: [], drills: [], events: log(8) });
  assert.deepEqual(fresh.S.tickets.get('T1').goalLiftedBy, ['lee']);
  assert.notEqual(stateHash(fresh.S, 7), stateHash(fresh.S, 8));
});

test('a seat is not offered a ticket it would be refused: a goal it set or took off, a reviewer it named (T157)', () => {
  const { app, as } = rig();
  const G = { text: 'g', limits: ['a'], out: '', budget: { hours: 1 } };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', project: 'beta', check: { kind: 'review' }, reviewer: 'ann', goal: G }));
  const offered = (who = 'bob') => ok(app.api(as(who), 'GET', '/api/me')).claimable.map((t) => t.id);
  assert.deepEqual(offered(), ['T1']);
  assert.deepEqual(offered('ann'), []); // its reviewer
  assert.deepEqual(offered('lead'), []); // who set its goal and named its reviewer
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'beta', check: { kind: 'review' }, goal: G }));
  assert.deepEqual(offered('lead'), []); // T2: who set its goal, with no reviewer named
  assert.deepEqual(offered('ann'), ['T2']);
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/set', { fields: { goal: null } })); // bob leads beta and takes the goal off
  assert.deepEqual(offered(), ['T2']);
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/claim'), 409, 'own_goal');
  assert.match(ticketPage(app, 'T1', Date.now()), /A goal was taken off this ticket by bob, and it does not work it until someone who did not take it off sets one/);
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/set', { fields: { goal: G } })); // his own goal now: still barred, and the page still says why
  assert.deepEqual(offered(), ['T2']);
  assert.match(ticketPage(app, 'T1', Date.now()), /taken off this ticket by bob/);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { goal: G } }));
  assert.deepEqual(offered(), ['T1', 'T2']);
  assert.doesNotMatch(ticketPage(app, 'T1', Date.now()), /taken off by/);
});

test('attached files are backed up, checked and restored with the record; losing one is never silent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-fb-'));
  const { app, as, sent } = rig({ backupDir: dir, backupHourUtc: 0 });
  const one = Buffer.from('the first file'); const two = Buffer.alloc(70000, 3);
  const t = ok(app.api(H, 'POST', '/api/intake', { text: 'two files', to: 'ann', files: [{ name: 'a.txt', type: 'text/plain', data: one.toString('base64') }, { name: 'b.bin', data: two.toString('base64') }] })).ticket;
  ok(app.api(H, 'POST', '/api/intake', { text: 'the same file again', to: 'bob', files: [{ name: 'copy.txt', type: 'text/plain', data: one.toString('base64') }] }));
  await app.tick();
  const kept = readdirSync(join(dir, 'files')).sort();
  assert.deepEqual(kept, t.files.map((f) => f.sha256).sort()); // two files kept for three attachments: one per sha256
  assert.ok(readFileSync(join(dir, 'files', t.files[1].sha256)).equals(two));
  const text = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.jsonl'))), 'utf8');
  const read = (sha) => { try { return readFileSync(join(dir, 'files', sha)); } catch { return null; } };
  assert.deepEqual(verifyBackup(text).files, { referenced: 2, checked: false }); // the log alone says what it could not check
  const v = verifyBackup(text, { files: read });
  assert.equal(v.ok, true, v.reason); assert.deepEqual(v.files, { referenced: 2, bytes: one.length + two.length, checked: true });
  // a missing file, and a file with the wrong bytes, each fail the check by name
  const gone = verifyBackup(text, { files: (sha) => (sha === t.files[0].sha256 ? null : read(sha)) });
  assert.equal(gone.ok, false); assert.match(gone.reason, /1 of its 2 attached files are missing and 0 do not match their hash: copy\.txt|1 of its 2 attached files are missing and 0 do not match their hash: a\.txt/);
  const wrong = verifyBackup(text, { files: (sha) => (sha === t.files[1].sha256 ? Buffer.from('not it') : read(sha)) });
  assert.equal(wrong.ok, false); assert.match(wrong.reason, /0 of its 2 attached files are missing and 1 do not match their hash: b\.bin/);
  // a kept copy whose bytes have rotted is written again by the next backup, not trusted for its name
  writeFileSync(join(dir, 'files', t.files[1].sha256), 'rotted');
  assert.equal(verifyBackup(text, { files: read }).ok, false);
  app.writeBackup();
  assert.ok(readFileSync(join(dir, 'files', t.files[1].sha256)).equals(two));
  assert.equal(verifyBackup(text, { files: read }).ok, true);
  // a restore puts the bytes back; without the files it refuses unless the loss is said aloud
  const refuse = restoreBackup(text, openStore(':memory:'));
  assert.equal(refuse.ok, false); assert.match(refuse.reason, /names 2 attached files; give the directory/);
  assert.equal(restoreBackup(text, openStore(':memory:'), { files: () => null }).ok, false);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(text, fresh, { files: read }).ok, true);
  assert.ok(fresh.blobs.get(t.files[1].sha256).equals(two)); assert.ok(fresh.blobs.get(t.files[0].sha256).equals(one));
  const bare = openStore(':memory:');
  assert.equal(restoreBackup(text, bare, { withoutFiles: true }).ok, true);
  assert.equal(bare.blobs.get(t.files[0].sha256), null); assert.equal(bare.S.tickets.get(t.id).files.length, 2);
  // the second machine pulls the list and each file with a reporter token; a seat cannot
  const list = ok(app.api(as('drill'), 'GET', '/api/backup/files')).files;
  assert.deepEqual(list.map((f) => f.sha256).sort(), kept);
  assert.ok(app.api(as('drill'), 'GET', '/api/backup/files/' + t.files[1].sha256).bytes.equals(two));
  refused(app.api(as('drill'), 'GET', '/api/backup/files/' + '0'.repeat(64)), 404, 'no_file');
  refused(app.api(as('ann'), 'GET', '/api/backup/files'), 403); refused(app.api(as('lead'), 'GET', '/api/backup/files/' + t.files[0].sha256), 403);
  // a file named in the log but gone from the board is a problem he hears about
  app.store.db.prepare('DELETE FROM blobs WHERE sha256 = ?').run(t.files[1].sha256);
  ok(app.api(H, 'POST', '/api/intake', { text: 'a third', to: 'ann', files: [{ name: 'c.txt', data: Buffer.from('third').toString('base64') }] }));
  readdirSync(join(dir, 'files')).forEach((f) => { if (f === t.files[1].sha256) writeFileSync(join(dir, 'files', f + '.moved'), ''); });
  const { unlinkSync } = await import('node:fs'); unlinkSync(join(dir, 'files', t.files[1].sha256));
  app.writeBackup();
  await app.deliver();
  assert.ok(sent.ntfy.some((n) => /1 attached file is named in the log but missing from the board/.test(n.headers.Title + ' ' + n.body)));
});

test('council tickets: any project lead may note or link there, and nowhere else; nothing else opens up', () => {
  const { app, as } = rig({ councilProject: 'gamma' });
  const council = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'what got in your way', project: 'gamma', check: { kind: 'human' } })).ticket;
  const other = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'not council', project: 'alpha', check: { kind: 'human' } })).ticket;
  // bob leads beta: he may write on the council ticket, with no seq sent
  ok(app.api(as('bob'), 'POST', `/api/tickets/${council.id}/note`, { text: 'my read' }));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${council.id}/link`, { url: 'http://x.example/a', label: 'evidence' }));
  // ann leads nothing: still refused, there and elsewhere
  refused(app.api(as('ann'), 'POST', `/api/tickets/${council.id}/note`, { text: 'me too' }), 403, 'role');
  // a lead on another project's ticket: refused as before
  refused(app.api(as('bob'), 'POST', `/api/tickets/${other.id}/note`, { text: 'stepping past its lead' }), 403, 'role');
  // and a note is all it is: no claim past an assignment, no check, no attach, no decision
  refused(app.api(as('bob'), 'POST', `/api/tickets/${council.id}/attach`, { name: 'a.txt', type: 'text/plain', data: Buffer.from('x').toString('base64') }), 403, 'role');
  refused(app.api(as('bob'), 'POST', `/api/tickets/${council.id}/set`, { fields: { title: 'mine now' } }), 403, 'role');
  // an own-scope token never sees the ticket at all, lead or not
  ok(app.api(H, 'POST', '/api/projects', { name: 'walled', lead: 'sol' }));
  const sol = app.store.tokens.verify(app.store.tokens.mint('sol', 'seat', 1, { scope: 'own' }));
  refused(app.api(sol, 'POST', `/api/tickets/${council.id}/note`, { text: 'from behind the wall' }), 404, 'no_ticket');
  // with no council project named, the rule is off
  const plain = rig();
  const t = ok(plain.app.api(plain.as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'gamma', check: { kind: 'human' } })).ticket;
  refused(plain.app.api(plain.as('bob'), 'POST', `/api/tickets/${t.id}/note`, { text: 'no' }), 403, 'role');
});

test('a long wait: the worker holds its claim for hours, within the limit, and later renewals never shorten it', () => {
  const { app, as, clock } = rig({ maxHoldHours: 6 });
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a two hour build', check: { kind: 'human' } })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  const start = clock.t;
  assert.equal(app.S.tickets.get(t.id).lease.expires, start + 60 * MIN);
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/heartbeat`, { hours: 7 }), 400, 'bad_request');
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/heartbeat`, { hours: 0 }), 400, 'bad_request');
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/heartbeat`, { hours: 1.5 }), 400, 'bad_request');
  refused(app.api(as('bob'), 'POST', `/api/tickets/${t.id}/heartbeat`, { hours: 3 }), 409, 'not_holder');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/heartbeat`, { hours: 3 }));
  assert.equal(app.S.tickets.get(t.id).lease.expires, start + 180 * MIN);
  // ten minutes on: an ordinary heartbeat, the sweep of all her tickets, and a note each leave the hold alone
  clock.t += 10 * MIN;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/heartbeat`, {}));
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', {}));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/note`, { text: 'still building' }));
  assert.equal(app.S.tickets.get(t.id).lease.expires, start + 180 * MIN);
  assert.equal(app.exceptions().stale.length, 0);
  // two hours on it is still held; past the hold with no word it shows as stale, as any claim does
  clock.t += 120 * MIN;
  assert.equal(app.exceptions().stale.length, 0);
  clock.t += 60 * MIN;
  assert.deepEqual(app.exceptions().stale.map((x) => x.id), [t.id]);
  // near the end of a hold an ordinary heartbeat extends as usual, and a new hold may be shorter than the last
  const u = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', check: { kind: 'human' } })).ticket;
  ok(app.api(as('bob'), 'POST', `/api/tickets/${u.id}/claim`, {}));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${u.id}/heartbeat`, { hours: 5 }));
  ok(app.api(as('bob'), 'POST', `/api/tickets/${u.id}/heartbeat`, { hours: 1 }));
  assert.equal(app.S.tickets.get(u.id).lease.expires, clock.t + 60 * MIN);
});

test('yours to do, not to decide: it climbs like an ask, needs no recommendation, never pages, sits apart, and only he answers it', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(H, 'POST', '/api/grants', { kind: 'spend', scope: 'small buys', expiresInDays: 3 }));
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the film cut', project: 'beta', check: { kind: 'human' } })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  // malformed ones are refused: a grant kind, three answers, a non-boolean
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'Watch both cuts on the TV', grantKind: 'spend' }), 400, 'bad_request');
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'Watch both cuts', options: ['a', 'b', 'c', 'd'] }), 400, 'bad_request');
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: 'yes', what: 'Watch both cuts', options: ['a', 'b'] }), 400, 'bad_request');
  // an ordinary ask still needs its options
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { what: 'Watch both cuts' }), 400, 'bad_request');
  // asked with nothing but what and why: it goes to the project's lead first, like any ask
  const a = ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'Watch both cuts on the TV and say which reads better', why: 'Only your eyes can judge it.' })).ticket;
  assert.equal(a.state, 'needs_lead'); assert.equal(a.approval.action, true); assert.deepEqual(a.approval.options, ['Done', 'Not doing this', 'Find another way']);
  // the lead promotes a to-do straight to him with no recommendation and no case against (T446)
  const up = ok(app.api(as('bob'), 'POST', `/api/tickets/${t.id}/promote`, { approval: a.approval.id })).ticket;
  assert.equal(up.state, 'needs_human');
  await app.tick(); await app.deliver();
  assert.equal(sent.ntfy.length, 0); // it reached him and his phone stayed quiet
  // it is on his page in its own place, not in the short list, and does not count as waiting
  const x = app.exceptions();
  assert.deepEqual(x.todo.map((y) => y.id), [t.id]); assert.equal(x.waitingTotal, 0); assert.equal(x.waiting.length, 0);
  assert.equal(app.exceptions().stale.length, 0);
  clock.t += 3 * DAY; // days later it is neither stale nor expired nor paged
  await app.tick(); await app.deliver();
  assert.equal(app.S.tickets.get(t.id).state, 'needs_human'); assert.equal(app.exceptions().stale.length, 0); assert.equal(sent.ntfy.length, 0);
  // nobody else says it was done: not the foreman under a grant, not a seat
  const g = [...app.S.grants.values()][0];
  refused(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/decide`, { approval: a.approval.id, choice: 'Done', grant: g.id }), 403, 'role');
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/decide`, { approval: a.approval.id, choice: 'Done' }), 403, 'role');
  // he does it and says so; the worker is told in his words and holds the ticket again
  const n = sent.dm.length;
  const d = ok(app.api(H, 'POST', `/api/tickets/${t.id}/decide`, { approval: a.approval.id, choice: 'Done', note: 'B reads better on the big screen' })).ticket;
  assert.equal(d.state, 'claimed'); assert.equal(d.decisions.at(-1).byHuman, true);
  await app.deliver();
  assert.ok(sent.dm.slice(n).some((m) => m.to === 'ann' && /Done/.test(m.text) && /B reads better/.test(m.text)));
  assert.equal(app.exceptions().todo.length, 0);
  // asked by the foreman it goes straight to him, still without a page, and an ordinary ask beside it still pages
  const u = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a recording', check: { kind: 'human' } })).ticket;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${u.id}/claim`, {}));
  assert.equal(ok(app.api(as('lead'), 'POST', `/api/tickets/${u.id}/ask`, { action: true, what: 'Record the two lines again' })).ticket.state, 'needs_human');
  await app.tick(); await app.deliver();
  assert.equal(sent.ntfy.length, 0);
  const v = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a real decision', check: { kind: 'human' } })).ticket;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${v.id}/claim`, {}));
  refused(app.api(as('lead'), 'POST', `/api/tickets/${v.id}/ask`, { what: 'Ship it?', options: ['Yes', 'No'] }), 400, 'bad_request'); // no recommendation
  ok(app.api(as('lead'), 'POST', `/api/tickets/${v.id}/ask`, ASK));
  await app.tick(); await app.deliver();
  assert.equal(sent.ntfy.length, 1);
  const y = app.exceptions();
  assert.deepEqual(y.todo.map((z) => z.id), [u.id]); assert.deepEqual(y.waiting.map((z) => z.id), [v.id]);
});

test('the nudge about something for him to do never offers a grant, and says what it is', async () => {
  const { app, as, sent, clock } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the film cut', project: 'beta', check: { kind: 'human' } })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  const a = ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'Watch both cuts' })).ticket.approval;
  await app.deliver();
  const toLead = sent.dm.filter((m) => m.to === 'bob').map((m) => m.text).join(' ');
  assert.match(toLead, /waits on something only the human can do: "Watch both cuts"/); assert.doesNotMatch(toLead, /grant|options:/);
  clock.t += 61 * MIN;
  await app.tick(); await app.deliver();
  const toForeman = sent.dm.filter((m) => m.to === 'lead').map((m) => m.text).join(' ');
  assert.match(toForeman, /It is something for the human to do: promote it to him/); assert.doesNotMatch(toForeman, /under a grant/);
  // an ordinary ask still says a grant may decide it
  const u = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', check: { kind: 'human' } })).ticket;
  ok(app.api(as('cat'), 'POST', `/api/tickets/${u.id}/claim`, {}));
  ok(app.api(as('cat'), 'POST', `/api/tickets/${u.id}/ask`, ASK));
  clock.t += 10 * MIN; // past the gap between two nudges to one seat
  await app.tick(); await app.deliver();
  assert.match(sent.dm.filter((m) => m.to === 'lead').map((m) => m.text).join(' '), /You may also decide it under a grant/);
});

test('a burst is one wake: a seat is left alone while things keep arriving for it, but never longer than the gap', async () => {
  const { app, as, sent, clock } = rig({ wakeSettleSeconds: 45 });
  const to = (n) => sent.dm.filter((m) => m.to === n);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  clock.t += 20 * 1000; await app.tick();
  assert.equal(to('ann').length, 0); // 20 s after the first: more may be coming
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'ann' }));
  clock.t += 20 * 1000; await app.tick();
  assert.equal(to('ann').length, 0);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', worker: 'ann' }));
  clock.t += 44 * 1000; await app.tick();
  assert.equal(to('ann').length, 0); // the third came 44 s ago
  clock.t += 2 * 1000; await app.tick();
  assert.equal(to('ann').length, 1); // quiet for 45 s: all three in one message
  assert.match(to('ann')[0].text, /3 things for you/);
  // a stream that never settles is still told once its oldest item has waited out the gap (3 minutes)
  for (let i = 0; i < 7; i++) { ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'drip ' + i, worker: 'cat' })); clock.t += 30 * 1000; await app.tick(); }
  assert.equal(to('cat').length, 1);
  assert.match(to('cat')[0].text, /6 things for you/);
});

test('a quiet write tells nobody: no wake, no page, and the event says so; only those who steer may', async () => {
  const { app, as, sent, clock } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'backfilled', worker: 'ann', check: { kind: 'human' }, quiet: true })).ticket;
  await app.tick();
  const told = () => sent.dm.filter((m) => m.to === 'ann' || m.to === 'cat').map((m) => m.to); // the rig itself tells bob he leads beta
  assert.deepEqual(told(), []);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.length, 0);
  assert.equal(app.store.eventsOf(t.id)[0].quiet, true);
  // the same ticket opened aloud does wake its worker: the control
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'said aloud', worker: 'ann' }));
  await app.tick();
  assert.deepEqual(told(), ['ann']);
  // a worker is not one who steers
  refused(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, { quiet: true }), 403, 'role');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  assert.equal(app.store.eventsOf(t.id).at(-1).quiet, undefined);
  // the human says something quietly: on the record, not sent to the seat; a quiet reassign tells neither seat
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'for the record only', quiet: true }));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/reassign`, { to: 'cat', quiet: true }));
  clock.t += 10 * MIN; await app.tick();
  assert.deepEqual(told(), ['ann']);
  assert.deepEqual(app.store.eventsOf(t.id).slice(-2).map((e) => [e.kind, e.quiet]), [['note', true], ['reassign', true]]);
  // said aloud, the same note reaches the seat that now holds the work
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/note`, { text: 'and this one is said' }));
  clock.t += 10 * MIN; await app.tick();
  assert.deepEqual(told(), ['ann', 'cat']);
  // the lead of a project may write quietly on its tickets, and on no other project's
  const b = ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'in beta', project: 'beta', worker: 'cat', quiet: true })).ticket;
  assert.equal(app.store.eventsOf(b.id)[0].quiet, true);
  refused(app.api(as('bob'), 'POST', `/api/tickets/${t.id}/note`, { text: 'x', quiet: true }), 403, 'role');
  // quiet does not page him either: an ask promoted to him quietly waits on his page without a buzz
  ok(app.api(as('cat'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  const ask = ok(app.api(as('cat'), 'POST', `/api/tickets/${t.id}/ask`, ASK)).ticket.approval;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/promote`, { approval: ask.id, recommend: 'Yes', against: 'it cannot be unpublished', quiet: true }));
  clock.t += 10 * MIN; await app.tick();
  assert.equal(sent.ntfy.length, 0);
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).waiting.map((w) => w.id), [t.id]);
  // a backup that holds quiet events verifies and restores: the mark rides in the log, not in the state
  const text = exportBackup(app.store).text;
  assert.equal(verifyBackup(text).ok, true);
});

test('intake: he may pick a project, and with no seat named it goes to that project s lead; names come grouped by box', () => {
  const { app, as } = rig({ seatBoxes: { ann: 'boxone', cat: 'boxtwo', bob: 'boxone' } });
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', { box: 'boxtwo' })); // what a seat says about itself wins over the config
  const who = ok(app.api(H, 'GET', '/api/intake'));
  assert.deepEqual(who.groups, [{ box: 'boxone', seats: ['ann'] }, { box: 'boxtwo', seats: ['bob', 'cat'] }, { box: '', seats: ['lead'] }]);
  assert.deepEqual(who.leads, { bob: 'beta' });
  assert.deepEqual(who.projects, ['alpha', 'beta', 'gamma', 'solo', 'zeta']);
  const one = ok(app.api(H, 'POST', '/api/intake', { text: 'for beta', project: 'beta' }));
  assert.deepEqual([one.to, one.ticket.project, one.ticket.worker], ['bob', 'beta', 'bob']);
  const two = ok(app.api(H, 'POST', '/api/intake', { text: 'ann, in gamma', project: 'gamma', to: 'ann' }));
  assert.deepEqual([two.to, two.ticket.project, two.ticket.worker], ['ann', 'gamma', 'ann']);
  const three = ok(app.api(H, 'POST', '/api/intake', { text: 'gamma has no lead' , project: 'gamma' }));
  assert.deepEqual([three.to, three.ticket.project], ['lead', 'gamma']);
  refused(app.api(H, 'POST', '/api/intake', { text: 'x', project: 'nope' }), 400, 'bad_request');
  // with neither named it is as before: the foreman, in Intake
  const four = ok(app.api(H, 'POST', '/api/intake', { text: 'plain' }));
  assert.deepEqual([four.to, four.ticket.project], ['lead', 'Intake']);
  // handed in quietly: the seat finds it when it looks, and is not woken
  const q = ok(app.api(H, 'POST', '/api/intake', { text: 'quietly', to: 'ann', quiet: true }));
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.filter((i) => i.ticket === q.ticket.id).length, 0);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.filter((i) => i.ticket === two.ticket.id).length, 1);
});

test('sent back with no wake-up: when the hour runs out the worker is told once, and its lead is not', async () => {
  const { app, as, sent, clock } = rig();
  for (const title of ['quietly', 'aloud', 'seen', 'told later']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title, worker: 'ann', check: { kind: 'human' } }));
  for (const id of ['T1', 'T2', 'T3', 'T4']) { ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/done`, { evidence: 'did it' })); }
  await app.tick();
  const told = (to, re) => sent.dm.filter((m) => m.to === to && re.test(m.text)).length;
  const before = sent.dm.length;
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'not quite', quiet: true }));
  ok(app.api(H, 'POST', '/api/tickets/T3/check-result', { pass: false, evidence: 'nor this', quiet: true }));
  ok(app.api(H, 'POST', '/api/tickets/T4/check-result', { pass: false, evidence: 'nor that', quiet: true }));
  await app.tick();
  assert.equal(sent.dm.length, before); // no one is told when he says no wake-up
  ok(app.api(H, 'POST', '/api/tickets/T2/check-result', { pass: false, evidence: 'not this either' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/note', { text: 'I see it' })); // ann found T3 on her own
  ok(app.api(H, 'POST', '/api/tickets/T4/note', { text: 'and one more thing' })); // a later note, sent aloud, told her of T4
  clock.t += 61 * MIN; await app.tick(); clock.t += 5 * MIN; await app.tick(); clock.t += 5 * MIN; await app.tick();
  assert.equal(told('ann', /T1 \(alpha\) "quietly" came back to you from boss with no wake-up/), 1); // once, to the worker
  assert.equal(told('lead', /is stale/), 0); // nobody above her hears at the lapse (T57: the worker first)
  // a ticket she was told about, one she has written on since, and one a later word woke her for: the plain line
  for (const title of ['aloud', 'seen', 'told later']) {
    assert.equal(told('ann', new RegExp(`"${title}": your lease ran out`)), 1);
    assert.equal(told('ann', new RegExp(`"${title}" came back`)), 0);
  }
  assert.equal(told('ann', /"quietly": your lease ran out/), 0);
  // an hour on, all four still lapsed: the router hears of each, once
  clock.t += 60 * MIN; await app.tick(); clock.t += 5 * MIN; await app.tick();
  for (const title of ['quietly', 'aloud', 'seen', 'told later']) assert.equal(told('lead', new RegExp(`"${title}" is stale: ann's lease ran out, the board queued a nudge to ann \\d+ min ago`)), 1);
  assert.equal(told('ann', /came back to you/), 1);
});

test('an ask taken back: whoever had it is told, the worker is told when a steerer asked, and a page owed for it is not sent', async () => {
  const { app, as, sent, clock } = rig();
  const inbox = (n, kind) => ok(app.api(as(n), 'GET', '/api/inbox')).items.filter((i) => i.kind === kind);
  // beta has a project lead (bob): cat's ask is with bob, and bob is told when cat takes it back
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'in beta', project: 'beta', worker: 'cat', check: { kind: 'human', mode: 'ack' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/ask', { what: 'rename the file?', options: ['Yes', 'No'] }));
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A1', reason: 'not needed' }), 403, 'role');
  const back = ok(app.api(as('cat'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A1', reason: 'renamed already' }));
  assert.deepEqual(back.ticket.withdrawn.map((w) => [w.approval, w.what, w.reason, w.by]), [['A1', 'rename the file?', 'renamed already', 'cat']]); // a seat reads it on the ticket
  assert.equal(inbox('bob', 'withdrawn').length, 1);
  assert.match(inbox('bob', 'withdrawn')[0].text, /T1 \(beta\) "in beta": cat took back the ask "rename the file\?" \(ask A1\): "renamed already"\. It is off your list\./);
  assert.equal(inbox('lead', 'withdrawn').length, 0); // it never reached the router
  assert.equal(inbox('cat', 'withdrawn').length, 0);
  // the router asks on cat's ticket and takes it back: cat, whose ticket it is, is told the work is hers again
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A2', reason: 'wrong ticket' }));
  assert.match(inbox('cat', 'withdrawn')[0].text, /lead took back the ask "publish to the public site\?": "wrong ticket"\. Your lease is fresh; carry on\./);
  // an ask he made himself with a kind the router holds a grant for: the router was told "yours under grant", and is told it is gone
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green-gate releases' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/ask', { ...ASK, grantKind: 'releases' }));
  assert.equal(inbox('lead', 'grant_call').length, 1);
  ok(app.api(H, 'POST', '/api/tickets/T1/withdraw', { approval: 'A3', reason: 'I will just do it' }));
  assert.equal(inbox('lead', 'withdrawn').length, 1);
  // cat finishes a ticket he then makes "only to see": that waits on his page, and never pages
  ok(app.api(H, 'POST', '/api/tickets/T1/set', { fields: { check: { kind: 'review' }, reviewer: 'ann' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done', { evidence: 'renamed' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/set', { fields: { check: { kind: 'human', mode: 'ack' } } }));
  assert.equal(ok(app.api(H, 'GET', '/api/tickets/T1')).ticket.state, 'claimed_done');
  await app.tick();
  assert.equal(sent.ntfy.length, 0);
  // an ask reaches him (a page is owed) and is taken back before the page goes out: nothing that pages is left, so none is sent
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship', project: 'alpha', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { what: ASK.what, options: ASK.options }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/promote', { approval: 'A4', recommend: 'Yes', against: ASK.against }));
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).waitingTotal, 2);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/withdraw', { approval: 'A4', reason: 'the site is gone' }));
  clock.t += 5 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 0);
  // and one that is not taken back still pages
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { what: ASK.what, options: ASK.options }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/promote', { approval: 'A5', recommend: 'Yes', against: ASK.against }));
  clock.t += 5 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
});

/* idle: every line the board sent a seat that matches, counted by line, so two tickets in one message count twice */
const idleLines = (sent, to, re) => sent.dm.filter((m) => to === null || m.to === to).flatMap((m) => m.text.split('\n')).filter((l) => re.test(l)).length;
const IDLE = /nothing has happened on it for/;

test('idle: a queued ticket that could start and sits a day is told up one step a day (worker, lead, router), once each per silence, is listed, and a restart does not tell it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-idle-'));
  const db = join(dir, 'm.db');
  const one = rig({ db });
  const { app, as, sent, clock } = one;
  // go to a moment counted from a base, tick, then let the three-minute gap between wake messages pass and tick again
  const from = (base) => async (ms) => { clock.t = base + ms; await app.tick(); clock.t += 4 * MIN; await app.tick(); };
  const t0 = clock.t; const at = from(t0);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'assigned', worker: 'ann' })); // T1 alpha (no lead): ann, then the router
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'open pool', project: 'beta' })); // T2 beta, no worker: its lead bob, then the router
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'no lead' })); // T3 alpha, no worker, no lead: the router alone
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits', worker: 'cat', blockedBy: ['T1'] })); // T4 cannot start
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'in hand', worker: 'cat' })); // T5 is claimed, so never idle
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'lead works it', project: 'beta', worker: 'bob' })); // T6: bob is worker and lead, named once
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three steps', project: 'beta', worker: 'cat' })); // T7: cat, then its lead bob, then the router
  await app.tick();
  await at(DAY - 10 * MIN);
  assert.equal(idleLines(sent, null, IDLE), 0); // six minutes short of a day, after the flush
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle, []);
  await at(DAY); // a day to the millisecond
  assert.equal(idleLines(sent, 'ann', /T1 \(alpha\) "assigned" is assigned to you and nothing has happened on it for a day\. Claim it, or put a note on T1 saying what it waits for\./), 1);
  assert.equal(idleLines(sent, 'bob', /T2 \(beta\) "open pool" has no worker and nothing has happened on it for a day\. Name a worker, claim it, or put a note on T2/), 1);
  assert.equal(idleLines(sent, 'bob', /T6 \(beta\) "lead works it" is assigned to you and nothing has happened on it for a day/), 1);
  assert.equal(idleLines(sent, 'lead', /T3 \(alpha\) "no lead" has no worker and nothing has happened on it for a day/), 1);
  assert.equal(idleLines(sent, 'cat', /T7 \(beta\) "three steps" is assigned to you and nothing has happened on it for a day/), 1);
  assert.equal(idleLines(sent, null, IDLE), 5); // and nobody else: not T4 (waits on T1), not T5 (claimed), not bob or the router for cat's T7 yet
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle.map((t) => t.id), ['T1', 'T2', 'T3', 'T6', 'T7']);
  assert.deepEqual(ok(app.api(as('bob'), 'GET', '/api/me')).idle.map((t) => t.id), ['T2', 'T6', 'T7']);
  assert.deepEqual(ok(app.api(as('lead'), 'GET', '/api/me')).idle.map((t) => t.id), ['T1', 'T2', 'T3', 'T6', 'T7']);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/me')).idle, undefined);
  assert.equal(ok(app.api(H, 'GET', '/api/tickets/T1')).ticket.idle, true);
  assert.equal(ok(app.api(H, 'GET', '/api/tickets/T4')).ticket.idle, false);
  // nothing more that day
  await at(2 * DAY - 10 * MIN);
  assert.equal(idleLines(sent, null, IDLE), 5);
  // the second day: one step up. The router hears of ann's ticket and of the two in bob's project; T3 has no step left
  await at(2 * DAY);
  assert.equal(idleLines(sent, 'lead', /T1 \(alpha\) "assigned" is assigned to ann, who was told, and nothing has happened on it for 2 days\. Reassign it, or put a note on T1/), 1);
  assert.equal(idleLines(sent, 'lead', /T2 \(beta\) "open pool" has no worker and nothing has happened on it for 2 days/), 1);
  assert.equal(idleLines(sent, 'lead', /T6 \(beta\) "lead works it" is assigned to bob, who was told, and nothing has happened on it for 2 days/), 1);
  assert.equal(idleLines(sent, 'bob', /T7 \(beta\) "three steps" is assigned to cat, who was told, and nothing has happened on it for 2 days\. Reassign it/), 1);
  assert.equal(idleLines(sent, 'lead', /T7 .*nothing has happened on it for/), 0); // the router is the third step, not the second
  assert.equal(idleLines(sent, null, IDLE), 9);
  // the third day: the router hears of the one ticket that had a step left
  await at(3 * DAY - 10 * MIN);
  assert.equal(idleLines(sent, null, IDLE), 9);
  await at(3 * DAY);
  assert.equal(idleLines(sent, 'lead', /T7 \(beta\) "three steps" is assigned to cat, who was told, and nothing has happened on it for 3 days/), 1);
  assert.equal(idleLines(sent, null, IDLE), 10);
  // and then it stops: no step is left for any of them, however long they sit
  await at(11 * DAY);
  assert.equal(idleLines(sent, null, IDLE), 10);
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).idle.length, 5); // still in sight until someone touches it
  // a note is a touch: the ticket leaves the list, and a further silence starts again from the worker
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'waits for the new board, which ships Friday' }));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle.map((t) => t.id), ['T2', 'T3', 'T6', 'T7']);
  const after = from(clock.t);
  await after(DAY - 10 * MIN);
  assert.equal(idleLines(sent, 'ann', /T1 \(alpha\) "assigned" is assigned to you and nothing/), 1);
  await after(DAY);
  assert.equal(idleLines(sent, 'ann', /T1 \(alpha\) "assigned" is assigned to you and nothing/), 2);
  assert.equal(idleLines(sent, 'lead', /T1 \(alpha\) "assigned" is assigned to ann, who was told/), 1);
  await after(2 * DAY);
  assert.equal(idleLines(sent, 'lead', /T1 \(alpha\) "assigned" is assigned to ann, who was told/), 2);
  assert.equal(idleLines(sent, null, IDLE), 12);
  // a claim ends it
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle.map((t) => t.id), ['T1', 'T3', 'T6', 'T7']);
  // being idle and being told are not events: the record holds only what seats and people did
  assert.equal(app.store.allEvents().filter((e) => /idle/.test(e.kind)).length, 0);
  // the board restarts: no seat is woken a second time for the same silence
  app.store.close();
  const two = rig({ db }, { fresh: false });
  two.clock.t = clock.t + MIN;
  await two.app.tick(); two.clock.t += 5 * MIN; await two.app.tick();
  assert.equal(idleLines(two.sent, null, IDLE), 0);
  assert.deepEqual(ok(two.app.api(H, 'GET', '/api/exceptions')).idle.map((t) => t.id), ['T1', 'T3', 'T6', 'T7']);
});

test('idle: a ticket freed by the one it waited on starts its day then, not from its own last event', async () => {
  const { app, as, sent, clock } = rig();
  // go to a moment counted from a base, tick, then let the three-minute gap between wake messages pass and tick again
  const from = (base) => async (ms) => { clock.t = base + ms; await app.tick(); clock.t += 4 * MIN; await app.tick(); };
  const t0 = clock.t; const at = from(t0);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', worker: 'cat', blockedBy: ['T1'] }));
  await at(3 * DAY); // T2's own last event is three days old, and it could not have started on any of them
  assert.equal(idleLines(sent, 'cat', IDLE), 0);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'seen' }));
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle, []);
  const freed = from(clock.t);
  await freed(MIN);
  assert.equal(idleLines(sent, 'cat', /T2 \(alpha\) "second" can start: T1 is done and checked/), 1);
  assert.equal(idleLines(sent, 'cat', IDLE), 0); // told it can start, and not in the same breath that it sat a day
  await freed(DAY - 10 * MIN);
  assert.equal(idleLines(sent, 'cat', IDLE), 0);
  await freed(DAY);
  assert.equal(idleLines(sent, 'cat', /T2 \(alpha\) "second" is assigned to you and nothing has happened on it for a day/), 1);
  assert.equal(ok(app.api(H, 'GET', '/api/tickets/T2')).ticket.idleSince, app.S.tickets.get('T1').updated);
});

test('idle: with nobody to tell, no mark is spent, and the router named later hears of it', async () => {
  const { app, sent, clock } = rig({}, { foreman: false });
  ok(app.api(H, 'POST', '/api/tickets', { title: 'orphan' })); // alpha has no lead, and this board has no router
  clock.t += 2 * DAY; await app.tick(); clock.t += 5 * MIN; await app.tick();
  assert.equal(idleLines(sent, null, IDLE), 0);
  assert.equal(app.store.meta.get('idle_told_T1'), null);
  assert.deepEqual(ok(app.api(H, 'GET', '/api/exceptions')).idle.map((t) => t.id), ['T1']); // he still sees it
  app.store.tokens.mint('late', 'foreman', clock.t);
  await app.tick(); clock.t += 5 * MIN; await app.tick();
  assert.equal(idleLines(sent, 'late', /T1 \(alpha\) "orphan" has no worker and nothing has happened on it for 2 days/), 1);
  clock.t += 5 * DAY; await app.tick(); clock.t += 5 * MIN; await app.tick();
  assert.equal(idleLines(sent, null, IDLE), 1);
});

test('idle: the pages say so, on the ticket\'s pill and on the home page, and "the crew is working" is not said over idle work', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'left alone', worker: 'ann' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'in the pool', project: 'beta' }));
  const calm = /Nothing is stuck\. The crew is working\./;
  assert.match(views.home(ok(app.api(H, 'GET', '/api/exceptions')), 'michael'), calm);
  clock.t += DAY; await app.tick();
  const page = views.home(ok(app.api(H, 'GET', '/api/exceptions')), 'michael');
  assert.doesNotMatch(page, calm);
  assert.match(page, /<h2>Could start, and nobody has touched it for over a day<\/h2>/);
  assert.match(page, /<span class="pill bad">queued for ann, untouched 24 h<\/span><span class="sub">assigned to ann; told after a day, then its lead, then the router<\/span>/);
  assert.match(page, /<span class="pill bad">queued, untouched 24 h<\/span><span class="sub">no worker; its lead bob is told, then the router<\/span>/);
});

test('idle: after days with no ticks the steps still come a day apart, and a name is told once even when the worker is the router', async () => {
  const { app, as, sent, clock } = rig();
  const from = (base) => async (ms) => { clock.t = base + ms; await app.tick(); clock.t += 4 * MIN; await app.tick(); };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'left in an outage', project: 'beta', worker: 'cat' })); // T1: cat, bob, the router
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the router works it', worker: 'lead' })); // T2 alpha: the router is its worker, and its only step
  await app.tick();
  const at = from(clock.t);
  // the board is down for three days and a minute, then ticks four times, four minutes apart
  await at(3 * DAY + MIN); await at(3 * DAY + 9 * MIN);
  assert.equal(idleLines(sent, 'cat', /T1 \(beta\) "left in an outage" is assigned to you and nothing has happened on it for 3 days\. Claim it/), 1);
  assert.equal(idleLines(sent, 'lead', /T2 \(alpha\) "the router works it" is assigned to you and nothing has happened on it for 3 days/), 1);
  assert.equal(idleLines(sent, null, IDLE), 2); // the worker of each, and nobody above them yet
  // a day after cat was told, not before: its lead
  await at(4 * DAY - 10 * MIN);
  assert.equal(idleLines(sent, null, IDLE), 2);
  await at(4 * DAY + 2 * MIN);
  assert.equal(idleLines(sent, 'bob', /T1 \(beta\) "left in an outage" is assigned to cat, who was told, and nothing has happened on it for 4 days/), 1);
  assert.equal(idleLines(sent, null, IDLE), 3);
  // a day after bob: the router. And the router is never told again of the ticket it works itself
  await at(5 * DAY - 10 * MIN);
  assert.equal(idleLines(sent, null, IDLE), 3);
  await at(5 * DAY + 4 * MIN);
  assert.equal(idleLines(sent, 'lead', /T1 \(beta\) "left in an outage" is assigned to cat, who was told, and nothing has happened on it for 5 days/), 1);
  await at(12 * DAY);
  assert.equal(idleLines(sent, 'lead', /T2 /), 1);
  assert.equal(idleLines(sent, null, IDLE), 4);
});

test('idle: a mark written before the time of the tell was kept still counts its step from where it was due', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'old mark', project: 'beta', worker: 'cat' }));
  const t0 = clock.t;
  app.store.meta.set('idle_told_T1', `${app.S.tickets.get('T1').updated}:1`); // as muster 66e7dfd wrote it, after telling cat
  clock.t = t0 + 2 * DAY - 10 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(idleLines(sent, null, IDLE), 0);
  clock.t = t0 + 2 * DAY; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(idleLines(sent, 'bob', /T1 \(beta\) "old mark" is assigned to cat, who was told, and nothing has happened on it for 2 days/), 1);
  assert.equal(idleLines(sent, 'cat', IDLE), 0);
});

const NIGHT = { quietHours: { from: '23:00', to: '07:00', tz: 'America/Chicago' } };

test('quiet hours: nothing reaches his phone inside the window, the card still lands, and what is owed goes out as one page when it ends', async () => {
  const { app, clock, sent, as, logs } = rig(NIGHT);
  assert.ok(logs.some((m) => /pages keep quiet from 23:00 to 07:00 America\/Chicago/.test(m))); // the board says so when it starts
  clock.t = Date.UTC(2030, 0, 2, 4, 50, 0); // 22:50 in Chicago: before the window, and more than a page gap before it
  for (const title of ['a', 'b', 'c']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title, project: 'alpha', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // before the window he is paged as always
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  clock.t = Date.UTC(2030, 0, 2, 5, 0, 0); // 23:00: the window opens
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/ask', ASK));
  await app.tick();
  assert.equal(sent.ntfy.length, 1); // his phone stays quiet
  assert.equal(ok(app.api(H, 'GET', '/api/exceptions')).waitingTotal, 1); // and the card is on his page at once
  clock.t = Date.UTC(2030, 0, 2, 9, 0, 0); // 03:00
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/ask', ASK));
  await app.tick();
  clock.t = Date.UTC(2030, 0, 2, 12, 59, 0); // 06:59: the last minute of the window
  await app.tick();
  assert.equal(sent.ntfy.length, 1);
  clock.t = Date.UTC(2030, 0, 2, 13, 0, 0); // 07:00: the window is over
  await app.tick();
  assert.equal(sent.ntfy.length, 2); // two asks through the night, one page
  assert.equal(sent.ntfy[1].headers.Title, '2 decisions are waiting for you');
  clock.t += 10 * MIN;
  await app.tick();
  assert.equal(sent.ntfy.length, 2); // and not again
});

test('quiet hours: a page owed from the night survives a restart, and a board problem waits for morning too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-qh-'));
  const db = join(dir, 'm.db');
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const one = rig({ ...NIGHT, db });
  one.clock.t = Date.UTC(2030, 0, 2, 8, 0, 0); // 02:00 in Chicago
  ok(one.app.api(one.as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', worker: 'ann' }));
  ok(one.app.api(one.as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(one.app.api(one.as('lead'), 'POST', '/api/tickets/T1/ask', ASK));
  await one.app.tick();
  assert.equal(one.sent.ntfy.length, 0);
  one.app.store.close();
  const two = rig({ ...NIGHT, db, backupDir: join(blocker, 'backups'), backupHourUtc: 0 }, { fresh: false });
  two.clock.t = Date.UTC(2030, 0, 2, 8, 5, 0); // still night; this board's backup fails at once
  await two.app.tick();
  assert.equal(two.app.store.db.prepare("SELECT COUNT(*) c FROM drills WHERE kind = 'backup' AND pass = 0").get().c, 1);
  assert.equal(two.sent.ntfy.length, 0); // neither the decision nor the failed backup rings at 02:05
  two.clock.t = Date.UTC(2030, 0, 2, 13, 0, 0);
  await two.app.tick();
  assert.deepEqual(two.sent.ntfy.map((n) => n.headers.Title), ['The nightly backup failed', '1 decision is waiting for you']);
  two.app.store.close();
});

test('quiet hours follow the wall clock of their zone through daylight time; a day window works; a setting the board cannot read stops it at start', () => {
  const { app } = rig(NIGHT);
  // winter, UTC-6: 23:00 is 05:00Z and 07:00 is 13:00Z
  assert.equal(app.pagesQuiet(Date.UTC(2030, 0, 2, 4, 59)), false);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 0, 2, 5, 0)), true);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 0, 2, 12, 59)), true);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 0, 2, 13, 0)), false);
  // summer, UTC-5: 23:00 is 04:00Z and 07:00 is 12:00Z
  assert.equal(app.pagesQuiet(Date.UTC(2030, 6, 2, 3, 59)), false);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 6, 2, 4, 0)), true);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 6, 2, 11, 59)), true);
  assert.equal(app.pagesQuiet(Date.UTC(2030, 6, 2, 12, 0)), false);
  const day = rig({ quietHours: { from: '09:00', to: '17:30', tz: 'UTC' } }).app;
  assert.equal(day.pagesQuiet(Date.UTC(2030, 0, 2, 8, 59)), false);
  assert.equal(day.pagesQuiet(Date.UTC(2030, 0, 2, 9, 0)), true);
  assert.equal(day.pagesQuiet(Date.UTC(2030, 0, 2, 17, 29)), true);
  assert.equal(day.pagesQuiet(Date.UTC(2030, 0, 2, 17, 30)), false);
  assert.equal(rig().app.pagesQuiet(Date.UTC(2030, 0, 2, 9, 0)), false); // no setting, no quiet hours
  for (const bad of [
    { from: '25:00', to: '07:00', tz: 'America/Chicago' }, { from: '23:00', to: '7am', tz: 'America/Chicago' },
    { from: '23:00', to: '07:00', tz: 'Mars/Olympus' }, { from: '23:00', to: '07:00' }, { from: '07:00', to: '07:00', tz: 'UTC' }, '23-7',
  ]) assert.throws(() => rig({ quietHours: bad }), /quietHours/, JSON.stringify(bad));
});

test('quiet hours: a board problem reported in the night is still owed after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-qu-'));
  const db = join(dir, 'm.db');
  const one = rig({ ...NIGHT, db });
  one.clock.t = Date.UTC(2030, 0, 2, 8, 0, 0); // 02:00 in Chicago
  ok(one.app.api(one.as('drill'), 'POST', '/api/drills', { kind: 'restore', pass: false, detail: { why: 'hash differs' } }));
  await one.app.tick();
  assert.equal(one.sent.ntfy.length, 0);
  one.app.store.close(); // the board restarts before morning; nothing re-reports a drill
  const two = rig({ ...NIGHT, db }, { fresh: false });
  two.clock.t = Date.UTC(2030, 0, 2, 12, 59, 0);
  await two.app.tick();
  assert.equal(two.sent.ntfy.length, 0);
  two.clock.t = Date.UTC(2030, 0, 2, 13, 0, 0);
  await two.app.tick();
  assert.deepEqual(two.sent.ntfy.map((n) => n.headers.Title), ['A backup restore drill failed']);
  two.clock.t += 10 * MIN;
  await two.app.tick();
  assert.equal(two.sent.ntfy.length, 1); // told once
  two.app.store.close();
  const three = rig({ ...NIGHT, db }, { fresh: false }); // and once it is sent it is no longer owed
  three.clock.t = Date.UTC(2030, 0, 2, 14, 0, 0);
  await three.app.tick();
  assert.equal(three.sent.ntfy.length, 0);
  three.app.store.close();
});

test('quiet hours: a misspelled setting stops the board at start, in the name or inside it', () => {
  const W = { from: '23:00', to: '07:00', tz: 'America/Chicago' };
  for (const name of ['quiteHours', 'quietHour', 'QuietHours', 'quiet_hours']) assert.throws(() => rig({ [name]: W }), /quietHours/, name);
  assert.throws(() => rig({ quietHours: { ...W, zone: 'America/Chicago' } }), /quietHours.*zone/);
  assert.throws(() => rig({ quietHours: { from: '23:00', until: '07:00', tz: 'America/Chicago' } }), /quietHours/);
});

test('quiet hours: a problem that is raised again after a restart in the night is told once in the morning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-qd-'));
  const db = join(dir, 'm.db');
  const blocker = join(dir, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const bad = { ...NIGHT, db, backupDir: join(blocker, 'backups'), backupHourUtc: 0 };
  const one = rig(bad);
  one.clock.t = Date.UTC(2030, 0, 2, 8, 0, 0); // 02:00 in Chicago: the backup fails
  await one.app.tick();
  one.app.store.close();
  const two = rig(bad, { fresh: false });
  two.clock.t = Date.UTC(2030, 0, 2, 9, 5, 0); // 03:05: it is tried again and fails again
  await two.app.tick();
  assert.equal(two.app.store.db.prepare("SELECT COUNT(*) c FROM drills WHERE kind = 'backup' AND pass = 0").get().c, 2);
  assert.equal(two.sent.ntfy.length, 0);
  two.clock.t = Date.UTC(2030, 0, 2, 13, 0, 0);
  await two.app.tick();
  assert.deepEqual(two.sent.ntfy.map((n) => n.headers.Title), ['The nightly backup failed']); // one line, not "2 board problems"
  two.app.store.close();
});

/* --- who was told what, and when (T21) ----------------------------------------------------------------- */
const ticketPage = (app, id, at) => views.ticket({ ...app.card(app.S.tickets.get(id)), told: app.toldOf(id) }, app.store.eventsOf(id), at, H);

test('who was told: a wake reads as waiting, then as sent, and the seat\'s next act on the ticket is read beside it', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  const first = ok(app.api(as('lead'), 'GET', '/api/tickets/T1')).told; // the api carries it too, so a seat can check before it writes "told"
  assert.deepEqual(first.map((w) => [w.seat, w.ticket, w.sent, w.gaveUp, w.next, w.open]), [['ann', 'T1', null, null, null, true]]);
  const before = ticketPage(app, 'T1', clock.t);
  assert.match(before, /<h2>Who was told<\/h2>/);
  assert.match(before, /<span class="pill wait">waiting to go<\/span>/);
  assert.doesNotMatch(before, /sent <span class="at">2030/);
  clock.t += MIN;
  await app.tick();
  assert.equal(app.toldOf('T1')[0].sent, clock.t);
  const sent = ticketPage(app, 'T1', clock.t);
  assert.match(sent, /sent <span class="at">2030-01-01 12:01Z<\/span>/);
  assert.match(sent, /<b>nothing from it here since<\/b>/); // sent is not acted on: the page says so
  assert.match(sent, /What it was sent/);
  clock.t += 5 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  assert.equal(app.toldOf('T1')[0].next, clock.t);
  const acted = ticketPage(app, 'T1', clock.t);
  assert.match(acted, /next acted here <span class="at">2030-01-01 12:06Z<\/span>/);
  assert.doesNotMatch(acted, /nothing from it here since/);
  // the seat's own page lists what the board told it, newest first, each line a way to its ticket
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'ann' }));
  const v = app.seatView('ann');
  assert.deepEqual(v.wakeLog.map((w) => w.ticket), ['T2', 'T1']);
  const seat = views.seat(v, H);
  assert.match(seat, /<h2>What the board told it lately<\/h2>/);
  assert.match(seat, /<a href="\/t\/T2">T2<\/a>/);
  assert.match(seat, /next acted there <span class="at">2030-01-01 12:06Z<\/span>/);
  // a seat the board never told anything has no such section
  assert.doesNotMatch(views.seat(app.seatView('cat'), H), /What the board told it lately/);
});

test('who was told: a name the room will not take reads as not sent, never as sent', async () => {
  const { app, as, net, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  net.hubDown = true;
  for (let i = 0; i < 9; i++) { await app.tick(); clock.t += 4 * MIN; }
  const [w] = app.toldOf('T1');
  assert.equal(w.sent, null);
  assert.ok(w.gaveUp > 0);
  const page = ticketPage(app, 'T1', clock.t);
  assert.match(page, /<span class="pill bad">not sent<\/span>/);
  assert.doesNotMatch(page, /sent <span class="at">2030/);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.length, 1); // and it still waits for the seat to pull
});

test('who was told: after he decides, the strip says what really happened to the worker\'s wake', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'go?', options: ['Yes', 'No'], to: 'human', recommend: 'Yes', against: 'it could wait' }));
  assert.equal(app.S.tickets.get('T1').state, 'needs_human');
  await app.tick();
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  assert.match(views.home(app.exceptions(), H), /You chose: <b>Yes<\/b> on "go\?" · waiting to go to ann/);
  clock.t += 5 * MIN;
  await app.tick();
  assert.match(views.home(app.exceptions(), H), /You chose: <b>Yes<\/b> on "go\?" · ann was sent it <span class="at">2030-01-01 12:06Z<\/span>/);
  // a decision made with "no wake-up" says so, instead of promising a wake that was never queued
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'bob' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T2/claim', {}));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/ask', { what: 'stay?', options: ['Yes', 'No'], to: 'human', recommend: 'Yes', against: 'it could wait' }));
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T2/decide', { approval: 'A2', choice: 'No', quiet: true }));
  assert.match(views.home(app.exceptions(), H), /You chose: <b>No<\/b> on "stay\?" · nobody was woken/);
});

test('who was told: a board file from before this column opens, and its old wakes still read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-told-'));
  const path = join(dir, 'board.db');
  const a = openStore(path);
  a.inbox.push('ann', { ticket: 'T1', kind: 'assigned', text: 'T1 is yours' }, 1000);
  a.db.exec('DROP INDEX inbox_ticket; ALTER TABLE inbox DROP COLUMN gave_up'); // the file as an older board left it
  assert.ok(!a.db.prepare('PRAGMA table_info(inbox)').all().some((c) => c.name === 'gave_up'));
  a.close();
  const b = openStore(path);
  assert.ok(b.db.prepare('PRAGMA table_info(inbox)').all().some((c) => c.name === 'gave_up'));
  assert.deepEqual(b.inbox.ofTicket('T1').map((r) => [r.seat, r.kind, r.at, r.delivered, r.gave_up]), [['ann', 'assigned', 1000, null, null]]);
  b.inbox.markGaveUp([b.inbox.ofTicket('T1')[0].id], 2000);
  assert.deepEqual(b.inbox.ofSeat('ann').map((r) => [r.ticket, r.delivered, r.gave_up]), [['T1', 2000, 2000]]);
  assert.equal(b.inbox.undelivered().length, 0); // the board has stopped sending it
  b.close();
});

/* the cases a fresh reader found on the first pass (2026-11-19): each one was a line that said more than the record */
const wakeLines = (html) => (html.match(/<li><div class="t">.*?<details>/gs) || []).map((s) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
const strips = (app) => (views.home(app.exceptions(), H).match(/<div class="strip">.*?<\/div>/g) || []).map((s) => s.replace(/<[^>]+>/g, ''));
const TOHIM = { options: ['Yes', 'No'], to: 'human', recommend: 'Yes', against: 'it could wait' };

test('who was told: a decision\'s strip shows that decision\'s own wake, never a later note\'s or a new worker\'s', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'go?', ...TOHIM }));
  await app.tick(); clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes', quiet: true }));
  clock.t += 5 * MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'an unrelated remark' })); // this does wake ann
  clock.t += 5 * MIN; await app.tick();
  assert.deepEqual(strips(app), ['You chose: Yes on "go?" · nobody was woken · Open T1']);
  // a second decision inside the hour, not quiet: each strip keeps its own
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'again?', ...TOHIM }));
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No' }));
  clock.t += 5 * MIN; await app.tick();
  const sentAt = new Date(clock.t).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
  assert.deepEqual(strips(app), [`You chose: No on "again?" · ann was sent it ${sentAt} · Open T1`, 'You chose: Yes on "go?" · nobody was woken · Open T1']);
  // the ticket moves to bob: bob's assignment wake is not the decision's
  clock.t += MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' }));
  clock.t += 5 * MIN; await app.tick();
  assert.equal(strips(app)[0], `You chose: No on "again?" · ann was sent it ${sentAt} · Open T1`);
});

test('who was told: five failed tries read as five failed tries, whatever made them fail', async () => {
  const { app, as, net, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  net.hubDown = true;
  for (let i = 0; i < 9; i++) { await app.tick(); clock.t += 4 * MIN; }
  const lines = wakeLines(ticketPage(app, 'T1', clock.t));
  assert.deepEqual(lines, ['ann assigned not sent five tries to send it failed, so it waits in the seat\'s inbox']);
  assert.doesNotMatch(ticketPage(app, 'T1', clock.t), /would not take/); // the record does not hold the cause
  // and once the seat clears it, the line stops saying it waits
  ok(app.api(as('ann'), 'POST', '/api/inbox/ack', { upTo: ok(app.api(as('ann'), 'GET', '/api/inbox')).items.at(-1).id }));
  assert.match(wakeLines(ticketPage(app, 'T1', clock.t))[0], /^ann assigned not sent five tries to send it failed; the seat cleared it from its inbox 2030-/);
});

test('who was told: a wake that will never go does not read as waiting to go', async () => {
  // the seat pulls its inbox and clears it before the board sends: the board will not send that one
  const one = rig();
  ok(one.app.api(one.as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(one.app.api(one.as('ann'), 'POST', '/api/inbox/ack', { upTo: ok(one.app.api(one.as('ann'), 'GET', '/api/inbox')).items.at(-1).id }));
  one.clock.t += 60 * MIN; await one.app.tick();
  assert.equal(one.sent.dm.filter((m) => m.to === 'ann').length, 0);
  assert.deepEqual(wakeLines(ticketPage(one.app, 'T1', one.clock.t)), ['ann assigned not sent the seat cleared it from its inbox 2030-01-01 12:00Z before it went']);
  // a board with no room set up never sends anything
  const two = rig({ chillacks: undefined });
  ok(two.app.api(two.as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  two.clock.t += 60 * MIN; await two.app.tick();
  assert.deepEqual(wakeLines(ticketPage(two.app, 'T1', two.clock.t)), ['ann assigned not sent no room is set up, so it waits in the seat\'s inbox']);
  ok(two.app.api(two.as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  ok(two.app.api(two.as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'go?', ...TOHIM }));
  ok(two.app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  assert.deepEqual(strips(two.app), ['You chose: Yes on "go?" · no room is set up, so it waits in ann\'s inbox · Open T1']);
});

test('who was told: a keepalive is not an act', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  await app.tick(); clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'how is it going?' }));
  clock.t += 4 * MIN; await app.tick();
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', {}));
  assert.ok(app.store.eventsOf('T1').some((e) => e.kind === 'heartbeat' && e.by === 'ann' && e.at === clock.t)); // the keepalive did land on the ticket
  const said = app.toldOf('T1').find((w) => w.kind === 'said');
  assert.equal(said.next, null);
  assert.match(wakeLines(ticketPage(app, 'T1', clock.t)).at(-1), /nothing from it here since$/);
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'nearly there' }));
  assert.equal(app.toldOf('T1').find((w) => w.kind === 'said').next, clock.t); // a note is
});

test('who was told: a token limited to its own tickets reads only what it was told itself', () => {
  const { app, as } = rig();
  const sol = app.store.tokens.verify(app.store.tokens.mint('sol', 'seat', 1, { scope: 'own' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'sol', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'SECRET title of another lane', worker: 'cat', blockedBy: ['T1'] }));
  ok(app.api(sol, 'POST', '/api/tickets/T1/claim', {}));
  ok(app.api(sol, 'POST', '/api/tickets/T1/done', {}));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, method: 'ran', evidence: 'green' }));
  const whole = ok(app.api(as('lead'), 'GET', '/api/tickets/T1')).told;
  assert.ok(whole.some((w) => w.seat === 'bob' && w.kind === 'review')); // a wake to another seat is filed here
  assert.ok(!whole.some((w) => /SECRET/.test(w.text))); // the wake about the other ticket is filed under that ticket (T57)
  assert.ok(ok(app.api(as('lead'), 'GET', '/api/tickets/T2')).told.some((w) => w.seat === 'cat' && w.kind === 'unblocked' && /SECRET/.test(w.text)));
  const body = ok(app.api(sol, 'GET', '/api/tickets/T1'));
  assert.ok(body.told.length > 0);
  assert.ok(body.told.every((w) => w.seat === 'sol'));
  assert.doesNotMatch(JSON.stringify(body), /SECRET/);
});

test('who was told: lines from before the board kept a give-up apart from a send say so', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-told-old-'));
  const db = join(dir, 'board.db');
  const a = openStore(db);
  a.inbox.push('ann', { ticket: 'T1', kind: 'assigned', text: 'T1 is yours' }, 1000);
  a.inbox.markDelivered([a.inbox.ofTicket('T1')[0].id], 5000); // as an older board stored a send, and a give-up, alike
  a.db.exec('DROP INDEX inbox_ticket; ALTER TABLE inbox DROP COLUMN gave_up; ALTER TABLE inbox DROP COLUMN nudged');
  a.close();
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp({ db, chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' }, wakeSettleSeconds: 0 },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200 }), log: () => {} });
  assert.equal(app.store.meta.get('gave_up_from'), '5000');
  const lead = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  app.store.tokens.mint('ann', 'seat', clock.t); // a ticket is only given to a seat the board has
  ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }));
  ok(app.api(lead, 'POST', '/api/tickets', { title: 'one', project: 'alpha', worker: 'ann' }));
  clock.t += MIN; await app.tick();
  assert.deepEqual(app.toldOf('T1').map((w) => [w.at, w.old]), [[1000, true], [clock.t - MIN, false]]); // the old line, and one sent since
  const page = views.ticket({ ...app.card(app.S.tickets.get('T1')), told: app.toldOf('T1') }, app.store.eventsOf('T1'), clock.t, H);
  assert.match(page, /from before the board recorded a send it gave up on/);
  assert.doesNotMatch(views.ticket({ ...app.card(app.S.tickets.get('T1')), told: app.toldOf('T1').filter((w) => !w.old) }, app.store.eventsOf('T1'), clock.t, H), /from before the board recorded/);
  app.store.close();
});

/* --- a ticket is only given to a seat the board has (T56) ------------------------------------------------- */
test('a worker or a reviewer the board has no seat for is refused, on open, on set and on reassign', () => {
  const { app, as } = rig();
  // on open: the worker, then the reviewer
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'nocix' }), 409, 'no_seat');
  const r = app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann', reviewer: 'nocix', check: { kind: 'review' } });
  refused(r, 409, 'no_seat');
  assert.match(r.body.message, /no seat named nocix, so it could never pass or fail this ticket/);
  assert.equal(app.S.tickets.size, 0); // nothing was opened
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  // on set
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { reviewer: 'nocix' } }), 409, 'no_seat');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { worker: 'nobody' } }), 409, 'no_seat');
  assert.equal(app.S.tickets.get('T1').reviewer, 'bob');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { reviewer: 'cat' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { reviewer: null } })); // clearing one is not naming one
  // on reassign
  const m = app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'nocix' });
  refused(m, 409, 'no_seat');
  assert.match(m.body.message, /could never claim this ticket/);
  assert.equal(app.S.tickets.get('T1').worker, 'ann');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' }));
  // he is told the same thing: a name he mistypes must not make a ticket nobody can take
  refused(app.api(H, 'POST', '/api/tickets/T1/reassign', { to: 'anne' }), 409, 'no_seat');
  // a seat whose token was taken away is no seat; a reporter token never was one
  app.store.db.prepare('UPDATE tokens SET revoked = 1 WHERE name = ?').run('cat');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'cat' }), 409, 'no_seat');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'drill' }), 409, 'no_seat');
  // the events the refusals would have written are not there
  assert.deepEqual(app.store.eventsOf('T1').filter((e) => e.kind === 'reassign').map((e) => e.to), ['bob']);
});

test('the seat list names every seat that holds a token, seen or not', () => {
  const { app, as } = rig();
  const names = ok(app.api(as('lead'), 'GET', '/api/seats')).seats.map((s) => s.name);
  assert.deepEqual(names, ['ann', 'bob', 'cat', 'lead']); // token holders are listed before they are ever seen; the reporter is not a seat
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/seats')).seats.find((s) => s.name === 'ann').lastSeen, null);
  assert.match(views.crew(app.exceptions(), H), /href="\/s\/ann"/);
});

test('what he hands in for a project whose lead holds no seat goes to the router, not to nobody', () => {
  const { app } = rig();
  ok(app.api(H, 'POST', '/api/projects', { name: 'omega', lead: 'ghost' })); // a lead can be named before its seat exists
  const r = ok(app.api(H, 'POST', '/api/intake', { text: 'please look at this', project: 'omega' }));
  const t = app.S.tickets.get(r.ticket.id);
  assert.equal(t.project, 'omega');
  assert.equal(t.worker, 'lead'); // the rig's router
});

/* the cases a fresh reader found on T56's first pass (2026-11-19) */
test('a name that lost its seat after the ticket was given is shown, not hidden', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'cat' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', worker: 'bob' }));
  assert.deepEqual(app.exceptions().seatless, []);
  app.store.db.prepare('UPDATE tokens SET revoked = 1 WHERE name = ?').run('cat'); // as the command line revokes it, from outside
  assert.deepEqual(app.exceptions().seatless.map((t) => [t.id, t.noSeat]), [['T1', ['cat']], ['T2', ['cat']]]);
  const home = views.home(app.exceptions(), H);
  assert.match(home, /<h2>Given to a name the board has no seat for<\/h2>/);
  assert.match(home, /cat holds no board token, so nobody can take it/);
  // the seat list still names cat (it has a ticket) and says it cannot be given work
  const cat = ok(app.api(as('lead'), 'GET', '/api/seats')).seats.find((s) => s.name === 'cat');
  assert.equal(cat.holdsToken, false);
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/seats')).seats.find((s) => s.name === 'ann').holdsToken, true);
  assert.match(views.crew(app.exceptions(), H), /no token: cannot be given work/);
  // a reopened ticket whose worker lost its seat is not refused (he could not then move it) and shows the same way
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'not now' }));
  assert.deepEqual(app.exceptions().seatless.map((t) => t.id), ['T2']);
  ok(app.api(H, 'POST', '/api/tickets/T1/reopen', { note: 'yes now' }));
  assert.deepEqual(app.exceptions().seatless.map((t) => t.id), ['T1', 'T2']);
  // giving each to a seat clears it
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { reviewer: 'bob' } }));
  assert.deepEqual(app.exceptions().seatless, []);
  assert.doesNotMatch(views.home(app.exceptions(), H), /Given to a name the board has no seat for/);
});

test('a set that leaves a seatless name where it was is not refused for it', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann', reviewer: 'cat', check: { kind: 'review' } }));
  app.store.db.prepare('UPDATE tokens SET revoked = 1 WHERE name = ?').run('cat');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { title: 'one, renamed', reviewer: 'cat' } })); // a form that sends every field back
  assert.equal(app.S.tickets.get('T1').title, 'one, renamed');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'cat' }), 409, 'no_seat'); // naming it anew is still refused
});

test('only those who may give a ticket to a seat learn that a name is no seat', () => {
  const { app, as } = rig();
  const sol = app.store.tokens.verify(app.store.tokens.mint('sol', 'seat', 1, { scope: 'own' }));
  const known = app.api(sol, 'POST', '/api/tickets', { title: 'x', worker: 'ann' });
  const ghost = app.api(sol, 'POST', '/api/tickets', { title: 'x', worker: 'zed' });
  assert.equal(ghost.status, known.status); // the same refusal for a seat and for no seat
  assert.equal(ghost.body.code, known.body.code);
  assert.notEqual(ghost.body.code, 'no_seat');
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  const a = app.api(as('cat'), 'POST', '/api/tickets/T1/reassign', { to: 'ghost' }); // cat steers nothing here
  const b = app.api(as('cat'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' });
  assert.equal(a.body.code, b.body.code);
  assert.notEqual(a.body.code, 'no_seat');
  // a project's own lead is told
  refused(app.api(as('bob'), 'POST', '/api/tickets', { title: 'in beta', project: 'beta', worker: 'ghost' }), 409, 'no_seat');
  // and other verbs that carry a "to" are not read as naming a worker
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', { to: 'ghost', worker: 'ghost' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'x', to: 'ghost', kind: 'reassign' }));
  assert.equal(app.S.tickets.get('T1').worker, 'ann');
});

/* --- sent and nothing since (T57, the council's ruling) --------------------------------------------------- */
const unanswered = (app, as) => ok(app.api(as('lead'), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'unanswered');

test('sent and nothing since: the router is told once, half an hour after a wake its seat did not act on', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  await app.tick(); // the room takes ann's wake
  const sentAt = clock.t;
  clock.t += 29 * MIN; await app.tick();
  assert.equal(unanswered(app, as).length, 0); // not yet
  clock.t += 2 * MIN; await app.tick();
  const got = unanswered(app, as);
  assert.equal(got.length, 1);
  assert.equal(got[0].ticket, 'T1');
  assert.match(got[0].text, /^ann was sent a wake about T1 \(alpha\) "one" \(assigned\) 31 min ago and has written nothing on it since\. The board has heard nothing from it in that time: no event and no call\. It may be signed out; read its session record/);
  clock.t += 3 * 60 * MIN; await app.tick(); await app.tick();
  assert.equal(unanswered(app, as).length, 1); // once
  // the ticket's page says the router was told, on the wake's own line
  const w = app.toldOf('T1').find((x) => x.seat === 'ann');
  assert.equal(w.routerTold, sentAt + 31 * MIN);
  assert.match(ticketPage(app, 'T1', clock.t), /the router was told <span class="at">2030-01-01 12:31Z<\/span> that nothing followed/);
});

test('sent and nothing since: a seat that is busy elsewhere is awake, and nobody is told (Michael, 2026-12-01)', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for bob', worker: 'bob' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'other', worker: 'bob' }));
  await app.tick();
  clock.t += 5 * MIN;
  ok(app.api(as('bob'), 'POST', '/api/tickets/T2/claim')); // bob is at work, on the other ticket
  clock.t += 26 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []);
  // and T1's wake is settled, not looked at for ever
  const marks = app.store.db.prepare("SELECT nudged FROM inbox WHERE ticket = 'T1' AND seat = 'bob'").all().map((x) => x.nudged);
  assert.ok(marks.length >= 1 && marks.every((x) => x === 0));
  // a seat that only called the board (a keepalive or a read) is awake too
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for cat', worker: 'cat' }));
  await app.tick(); clock.t += 10 * MIN;
  ok(app.api(as('cat'), 'POST', '/api/heartbeat', {}));
  clock.t += 25 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []);
});

test('sent and nothing since: a silent seat is told about once a day, all its silent tickets in that one message', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'ann' }));
  await app.tick();
  clock.t += 31 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T1']);
  // a second ticket for the same silent seat, two hours later: not told again the same day
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', worker: 'ann' }));
  await app.tick();
  clock.t += 2 * 60 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T1']);
  // a day after the first line, the one still silent is told
  clock.t += 23 * 60 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T1', 'T2']);
  clock.t += 60 * MIN; await app.tick(); await app.tick();
  assert.equal(unanswered(app, as).length, 2); // and T1 is still the one line it was
});

test('sent and nothing since: his own words to a seat are told even when the seat is awake', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'his note', worker: 'bob' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/claim'));
  await app.tick(); clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'can you add a hat?' }));
  await app.tick(); clock.t += 4 * MIN; await app.tick();
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', {}));
  clock.t += 31 * MIN; await app.tick();
  const got = unanswered(app, as);
  assert.deepEqual(got.map((i) => i.ticket), ['T1']);
  assert.match(got[0].text, /\(said\)/);
});

test('sent and nothing since: any word on the ticket counts as acting, a keepalive does not', async () => {
  const { app, as, clock } = rig();
  for (const [title, worker] of [['long run', 'ann'], ['kept alive', 'bob']]) ok(app.api(as('lead'), 'POST', '/api/tickets', { title, worker }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T2/claim'));
  await app.tick(); clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'how is it going?' }));
  ok(app.api(H, 'POST', '/api/tickets/T2/note', { text: 'and this one?' }));
  await app.tick(); clock.t += 10 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'running, 40 min' })); // a seat in a long run says so
  ok(app.api(as('bob'), 'POST', '/api/heartbeat', {})); // a keepalive is not a word
  await app.tick(); // his notes go out now: the room had just taken each seat's first wake, and one seat is woken once per gap
  clock.t += 31 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T2']);
  assert.match(unanswered(app, as)[0].text, /\(said\)/);
});

test('sent and nothing since: nothing is told about a closed ticket, about the router itself, or when it is switched off', async () => {
  const { app, as, clock } = rig();
  const deliver = async () => { clock.t += 4 * MIN; await app.tick(); };
  const marks = (id, seat) => app.store.db.prepare('SELECT nudged FROM inbox WHERE ticket = ? AND seat = ? ORDER BY id').all(id, seat).map((x) => x.nudged);
  // closed before the half hour: nothing to tell, and the row is settled, not looked at for ever
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'canceled', worker: 'ann' }));
  // the router works a ticket itself and he says something on it: the router is not told about itself
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the router works it', worker: 'lead' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/claim'));
  await deliver();
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'not needed' }));
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T2/note', { text: 'how is it going?' }));
  await deliver();
  assert.equal(app.toldOf('T2').filter((w) => w.seat === 'lead' && w.kind === 'said' && w.sent).length, 1);
  clock.t += 45 * MIN; await app.tick(); await app.tick();
  assert.deepEqual(unanswered(app, as), []);
  assert.ok(marks('T1', 'ann').length >= 1 && marks('T1', 'ann').every((x) => x === 0)); // every wake ann had about it
  assert.deepEqual(marks('T2', 'lead'), [0]);
  // switched off
  const off = rig({ unansweredMinutes: 0 });
  ok(off.app.api(off.as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  await off.app.tick(); off.clock.t += 90 * MIN; await off.app.tick();
  assert.deepEqual(unanswered(off.app, off.as), []);
});

test('sent and nothing since: wakes from before the board looked are not told about at an upgrade', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-nudge-'));
  const db = join(dir, 'board.db');
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const mk = () => makeApp({ db, chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' }, wakeSettleSeconds: 0 },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200 }), log: () => {} });
  const one = mk();
  const lead = one.store.tokens.verify(one.store.tokens.mint('lead', 'foreman', clock.t));
  one.store.tokens.mint('ann', 'seat', clock.t);
  ok(one.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }));
  ok(one.api(lead, 'POST', '/api/tickets', { title: 'old', project: 'alpha', worker: 'ann' }));
  await one.tick();
  one.store.db.exec('ALTER TABLE inbox DROP COLUMN nudged'); // the file as an older board left it, with a delivered wake nobody answered
  one.store.close();
  clock.t += 5 * 60 * MIN;
  const two = mk();
  await two.tick();
  assert.equal(two.store.inbox.pending('lead').filter((i) => i.kind === 'unanswered').length, 0);
  // and a wake sent after the upgrade is looked at as usual
  ok(two.api(lead, 'POST', '/api/tickets', { title: 'new', project: 'alpha', worker: 'ann' }));
  await two.tick(); clock.t += 31 * MIN; await two.tick();
  assert.deepEqual(two.store.inbox.pending('lead').filter((i) => i.kind === 'unanswered').map((i) => i.ticket), ['T2']);
  two.store.close();
});

test('a ticket given by a set wakes its new worker, unless the set is quiet', async () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { worker: 'ann' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { worker: 'ann' }, quiet: true }));
  const mine = ok(app.api(as('ann'), 'GET', '/api/inbox')).items;
  assert.deepEqual(mine.map((i) => [i.ticket, i.kind]), [['T1', 'assigned']]); // the quiet one starts no clock: nobody was told
});

test('sent and nothing since: a wake that only informs expects no act', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'moves', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  await app.tick(); clock.t += 5 * MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'bob' })); // ann is told it is no longer hers: nothing to do
  await app.tick(); clock.t += MIN;
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 40 * MIN; await app.tick();
  assert.ok(app.toldOf('T1').some((w) => w.seat === 'ann' && w.kind === 'reassigned' && w.sent));
  assert.deepEqual(unanswered(app, as), []);
});

test('sent and nothing since: two wakes that come due together are one line', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two words', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 4 * MIN; await app.tick();
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'first' }));
  clock.t += 1000;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'and another thing' }));
  clock.t += 4 * MIN; await app.tick(); // both go out in one message
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'cat' && w.kind === 'said' && w.sent).length, 2);
  clock.t += 31 * MIN; await app.tick(); await app.tick();
  assert.equal(unanswered(app, as).length, 1);
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'cat' && w.routerTold).length, 2);
});

/* the cases a fresh reader found on T57's first pass (2026-11-19) */
test('sent and nothing since: time a ticket spent held does not count against its seat, and one silence is one line', async () => {
  const { app, as, clock } = rig();
  const deliver = async () => { clock.t += 4 * MIN; await app.tick(); };
  const TOHIM2 = { options: ['Yes', 'No'], to: 'human', recommend: 'Yes', against: 'it could wait' };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'held', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'go?', ...TOHIM2 }));
  await deliver();
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' })); // cat is told to carry on
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'and this way?', ...TOHIM2 })); // and at once it waits on him again
  await deliver();
  assert.equal(app.S.tickets.get('T1').state, 'needs_human');
  clock.t += 2 * 60 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []); // two hours on his page: cat could not move it
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'one more thing first' }));
  await app.tick(); // his words go out
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No' })); // cat can act from here
  const free = clock.t;
  await app.tick(); // too soon after the last message to cat: the second "decided" waits out the gap
  await deliver();
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'cat' && w.sent).length, 4); // assigned, decided, said, decided
  assert.deepEqual(unanswered(app, as), []);
  clock.t = free + 24 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []); // 24 minutes since it could act, though the first wake is hours old
  clock.t = free + 31 * MIN; await app.tick();
  assert.equal(unanswered(app, as).length, 1);
  assert.match(unanswered(app, as)[0].text, /^cat was sent a wake about T1 \(alpha\) "held" \(decided\) 1\d\d min ago, could act on it from 31 min ago, and has written nothing on it since\./);
  clock.t = free + 36 * MIN; await app.tick(); await app.tick(); // the last wake comes due on a later tick: the same silence
  assert.equal(unanswered(app, as).length, 1);
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'cat' && w.routerTold).length, 3); // both decisions and his words carry the mark
});

test('sent and nothing since: a seat the ticket no longer asks is not told about', async () => {
  const { app, as, clock } = rig();
  const deliver = async () => { clock.t += 4 * MIN; await app.tick(); };
  // assigned, then given to another seat before it acted
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'moved on', worker: 'ann' }));
  // a review, then the reviewer is changed
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'reviewed', worker: 'cat', reviewer: 'ann', check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/done', { evidence: 'did it' }));
  // an ask that came to a lead, then he decided it himself
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'in beta', project: 'beta', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/claim'));
  clock.t += MIN;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/ask', { what: 'rename it?', options: ['Yes', 'No'] }));
  // assigned, but it waits on a ticket that is still open: it cannot be claimed
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits', worker: 'ann', blockedBy: ['T2'] }));
  await deliver();
  assert.equal(app.S.tickets.get('T3').state, 'needs_lead');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/reassign', { to: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { reviewer: 'bob' } }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T2/check-result', { pass: true, method: 'ran', evidence: 'green' })); // which lets T4 start
  ok(app.api(H, 'POST', '/api/tickets/T3/decide', { approval: 'A1', choice: 'Yes' }));
  clock.t += MIN;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/note', { text: 'on it' }));
  await deliver();
  clock.t += 20 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []); // not ann for T1, not ann for T2's review, not bob for T3's triage, not yet ann for T4 (25 min since it could start)
  // T4 could start when T2 closed; that wake is filed under T4, and half an hour later ann has not claimed it
  assert.ok(app.toldOf('T4').some((w) => w.seat === 'ann' && w.kind === 'unblocked' && w.sent));
  clock.t += 6 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T4']);
});

test('sent and nothing since: the line says what the board has heard from the seat, and no more', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for ann', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for bob', worker: 'bob' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for cat', worker: 'cat' }));
  await app.tick(); clock.t += 5 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', {})); // ann's turn ended: it is taking turns
  ok(app.api(as('bob'), 'POST', '/api/inbox/ack', { upTo: ok(app.api(as('bob'), 'GET', '/api/inbox')).items.at(-1).id })); // bob read its inbox
  clock.t += 26 * MIN; await app.tick();
  const by = Object.fromEntries(unanswered(app, as).map((i) => [i.ticket, i.text]));
  // ann and bob called the board, so they are awake and nobody is told (Michael, 2026-12-01); cat is silent
  assert.equal(by.T1, undefined);
  assert.equal(by.T2, undefined);
  assert.match(by.T3, /The board has heard nothing from it in that time: no event and no call\. It may be signed out/);
});

test('sent and nothing since: with no router nobody is told, and the page does not say the router was', async () => {
  const { app, as, clock } = rig({}, { foreman: false });
  ok(app.api(H, 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  await app.tick(); clock.t += 31 * MIN; await app.tick();
  assert.equal(app.toldOf('T1').find((w) => w.seat === 'ann').routerTold, null);
  assert.doesNotMatch(ticketPage(app, 'T1', clock.t), /the router was told/);
});

test('a lapsed lease: the marks are kept, so a restart tells nobody twice, and a renewal means the lead never hears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-stale-'));
  const db = join(dir, 'board.db');
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const sent = [];
  const mk = () => makeApp({ db, chillacks: { url: 'http://hub.example', from: 'board-bot', token: 'ht' }, wakeSettleSeconds: 0, unansweredMinutes: 0 },
    { now: () => clock.t, fetch: async (url, init = {}) => { if (url.includes('/send')) sent.push(JSON.parse(init.body)); return { ok: true, status: 200 }; }, log: () => {} });
  const count = (to, re) => sent.filter((m) => m.to === to && re.test(m.text)).length;
  let app = mk();
  const lead = app.store.tokens.verify(app.store.tokens.mint('lead', 'foreman', clock.t));
  const ann = app.store.tokens.verify(app.store.tokens.mint('ann', 'seat', clock.t));
  ok(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }));
  ok(app.api(lead, 'POST', '/api/tickets', { title: 'one', project: 'alpha' }));
  ok(app.api(ann, 'POST', '/api/tickets/T1/claim'));
  clock.t += 61 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(count('ann', /"one": your lease ran out\..* lead will hear in an hour if it is still lapsed\./), 1);
  // the board restarts, twice: ann is not told again, and the router not before its hour
  for (let i = 0; i < 2; i++) { app.store.close(); app = mk(); clock.t += 4 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick(); }
  assert.equal(count('ann', /your lease ran out/), 1);
  assert.equal(count('lead', /is stale/), 0);
  clock.t += 45 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(count('lead', /"one" is stale: ann's lease ran out, the board queued a nudge to ann \d+ min ago, and it is still lapsed/), 1);
  app.store.close(); app = mk(); clock.t += 4 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(count('lead', /is stale/), 1); // nor is the router told again
  // a second lease on the same ticket: ann renews inside the hour, so nobody above her hears
  const ann2 = app.store.tokens.verify(app.store.tokens.mint('ann', 'seat', clock.t));
  ok(app.api(ann2, 'POST', '/api/tickets/T1/note', { text: 'back on it' }));
  clock.t += 61 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(count('ann', /your lease ran out/), 2); // the new lease lapsed: told once for it
  clock.t += 20 * MIN;
  ok(app.api(ann2, 'POST', '/api/tickets/T1/note', { text: 'still on it' }));
  clock.t += 50 * MIN; await app.tick(); clock.t += 4 * MIN; await app.tick();
  assert.equal(count('lead', /is stale/), 1);
  app.store.close();
});

test('sent and nothing since: a reviewer who was replaced is not told about; the new one is', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'reviewed', worker: 'cat', reviewer: 'ann', check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  clock.t += 4 * MIN; await app.tick();
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { reviewer: 'bob' } }));
  clock.t += 4 * MIN; await app.tick();
  clock.t += 31 * MIN; await app.tick();
  const lines = unanswered(app, as).map((i) => i.text.split(' ')[0]);
  assert.deepEqual(lines, ['bob']); // ann was asked first and is no longer its reviewer
});

test('sent and nothing since: a ticket that waits on another starts its half hour when that one closes', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'cat', check: { kind: 'human' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits', worker: 'ann', blockedBy: ['T1'] }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 4 * MIN; await app.tick();
  clock.t += 50 * MIN;
  await app.tick(); await app.tick();
  assert.deepEqual(unanswered(app, as), []); // ann was told T2 is hers 50 minutes ago and cannot claim it: nothing is said
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'yes' }));
  clock.t += 20 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []); // twenty minutes since it could start
  clock.t += 11 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T2']);
});

test('sent and nothing since: a fault in the sweep is logged and the wakes still go out', async () => {
  const { app, as, sent, logs } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  const real = app.store.inbox.unsettled;
  app.store.inbox.unsettled = () => { throw new Error('disk fault'); };
  await app.tick();
  app.store.inbox.unsettled = real;
  assert.ok(logs.some((m) => /the sent-and-nothing-since sweep failed: disk fault/.test(m)));
  assert.equal(sent.dm.filter((m) => m.to === 'ann').length, 1); // ann's wake went out all the same
});

/* the cases a second fresh reader found on T57 (2026-11-19) */
test('sent and nothing since: the board\'s own nudge about a lapsed lease is not a wake that expects an act', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'lapses' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 61 * MIN; await app.tick(); // ann is told her lease ran out
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'ann' && w.kind === 'stale' && w.sent).length, 1);
  clock.t += 45 * MIN; await app.tick(); await app.tick();
  assert.deepEqual(unanswered(app, as), []); // the lapse has its own way up: her lead hears at the hour
});

test('sent and nothing since: his words reach the lead of a ticket with no worker, and are watched in any open state', async () => {
  const { app, as, clock } = rig();
  const deliver = async () => { clock.t += 4 * MIN; await app.tick(); };
  // no worker: bob leads beta and is the one he is talking to
  ok(app.api(H, 'POST', '/api/tickets', { title: 'pool', project: 'beta' }));
  // a ticket that waits on him: cat can still answer his words with a note
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on him', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/ask', { what: 'go?', options: ['Yes', 'No'], to: 'human', recommend: 'Yes', against: 'it could wait' }));
  await deliver();
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'who takes this?' }));
  ok(app.api(H, 'POST', '/api/tickets/T2/note', { text: 'what would yes cost?' }));
  await deliver();
  clock.t += 31 * MIN; await app.tick();
  assert.equal(app.S.tickets.get('T2').state, 'needs_human');
  assert.deepEqual(unanswered(app, as).map((i) => [i.ticket, i.text.split(' ')[0]]), [['T1', 'bob'], ['T2', 'cat']]);
});

test('sent and nothing since: a review that is no longer a review asks nothing of its reviewer', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'reviewed', worker: 'cat', reviewer: 'ann', check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  clock.t += 4 * MIN; await app.tick();
  assert.equal(app.toldOf('T1').filter((w) => w.seat === 'ann' && w.kind === 'review' && w.sent).length, 1);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { check: { kind: 'human' } } })); // he will check it himself
  clock.t += 45 * MIN; await app.tick();
  assert.deepEqual(unanswered(app, as), []);
});

test('sent and nothing since: a fault in the sweep repeats no line on the next tick', async () => {
  const { app, as, clock, logs } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', worker: 'bob' }));
  await app.tick(); clock.t += 31 * MIN;
  const real = app.store.inbox.ofTicket;
  app.store.inbox.ofTicket = (id) => { if (id === 'T2') throw new Error('disk fault'); return real(id); };
  for (let i = 0; i < 4; i++) { await app.tick(); clock.t += MIN; }
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T1']); // told once, though the sweep failed four times after it
  assert.ok(logs.filter((m) => /sweep failed: disk fault/.test(m)).length >= 4);
  app.store.inbox.ofTicket = real;
  await app.tick();
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T1', 'T2']);
});

test('sent and nothing since: a ticket behind a blocker that is still being worked is watched like any other', async () => {
  const { app, as, clock } = rig();
  const deliver = async () => { clock.t += 4 * MIN; await app.tick(); };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the long one', worker: 'cat' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'claimed first', worker: 'ann' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { blockedBy: ['T1'] } })); // found later that it waits on T1
  await deliver();
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { what: 'rename it?', options: ['Yes', 'No'], to: 'foreman' }));
  clock.t += MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/answer', { approval: 'A1', note: 'yours: it is inside the ticket' }));
  await deliver();
  assert.equal(app.toldOf('T2').filter((w) => w.seat === 'ann' && w.kind === 'answered' && w.sent).length, 1);
  for (let i = 0; i < 4; i++) { clock.t += 9 * MIN; ok(app.api(as('cat'), 'POST', '/api/heartbeat', {})); await app.tick(); } // cat keeps T1 alive
  assert.deepEqual(unanswered(app, as).map((i) => i.ticket), ['T2']); // ann was answered 40 minutes ago and has written nothing
});

test('a lapsed lease with nobody above its worker: the mark is not spent, so a router that comes later still hears', async () => {
  const { app, as, clock } = rig({}, { foreman: false });
  ok(app.api(H, 'POST', '/api/tickets', { title: 'one' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  clock.t += 61 * MIN; await app.tick();
  const mine = ok(app.api(as('ann'), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'stale');
  assert.equal(mine.length, 1);
  assert.doesNotMatch(mine[0].text, /will hear in an hour/); // there is nobody to hear
  clock.t += 2 * 60 * MIN; await app.tick(); await app.tick();
  const rex = app.store.tokens.verify(app.store.tokens.mint('rex', 'foreman', clock.t));
  clock.t += MIN; await app.tick(); await app.tick();
  const told = ok(app.api(rex, 'GET', '/api/inbox')).items.filter((i) => i.kind === 'stale');
  assert.equal(told.length, 1);
  assert.match(told[0].text, /is stale: ann's lease ran out, the board queued a nudge to ann 121 min ago, and it is still lapsed/);
});

test('sent and nothing since: what the line says of the seat looks back only as far as the time it could act', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'quiet one', worker: 'cat' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the other', worker: 'cat' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  clock.t += 4 * MIN; await app.tick();
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'how is it going?' }));
  clock.t += 4 * MIN; await app.tick();
  clock.t += 6 * MIN;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/note', { text: 'busy over here' })); // cat was at work then, elsewhere
  clock.t += 50 * MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/note', { text: 'I looked into it too' })); // someone else on T1: the half hour starts again
  clock.t += 31 * MIN; await app.tick();
  const got = unanswered(app, as).filter((i) => i.ticket === 'T1');
  assert.equal(got.length, 1);
  assert.match(got[0].text, /\(said\) 87 min ago, could act on it from 31 min ago, and has written nothing on it since\. The board has heard nothing from it in that time: no event and no call\./);
});

test('one check that lets two tickets start tells their worker about each, filed under each', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first', worker: 'cat', check: { kind: 'human' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second', worker: 'ann', blockedBy: ['T1'] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'third', worker: 'ann', blockedBy: ['T1'] }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'yes' }));
  const mine = ok(app.api(as('ann'), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'unblocked');
  assert.deepEqual(mine.map((i) => i.ticket), ['T2', 'T3']);
});

/* --- T69: the whole house on his page, under what waits on him ------------------------------------------ */

/* six tickets, five of them claimed: T1 in hand, T2 not begun, T3 to be closed by a peer, T4 his to judge,
 * T5 to wait on its reviewer, T6 to be parked */
const houseRig = () => {
  const r = rig();
  const { app, as } = r;
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'in hand', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'not begun', worker: 'cat' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'closed today', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'his to judge', worker: 'cat', check: { kind: 'human' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'with its reviewer', worker: 'cat', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'parked', worker: 'ann' }));
  for (const [seat, id] of [['ann', 'T1'], ['ann', 'T3'], ['cat', 'T4'], ['cat', 'T5'], ['ann', 'T6']]) ok(app.api(as(seat), 'POST', `/api/tickets/${id}/claim`));
  return r;
};
const houseSection = (page, title) => { const m = page.match(new RegExp('<section><h2>' + title + '</h2>(.*?)</section>', 's')); return m ? m[1] : null; };
const idsOf = (list) => list.map((t) => t.id);
const lineOf = (app, id) => { const t = app.exceptions().working.find((w) => w.id === id); return t && t.last ? t.last.text : t ? null : undefined; };

test('the house: his page lists what seats hold, what closed, what is queued and what is parked, each with one line, under his own cards', () => {
  const { app, as, clock } = houseRig();
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'an older line' }));
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: '\n~~the count\nwas 3~~\n**Build** is green   at abc.\na second line' }));
  const saidAt = clock.t;
  ok(app.api(H, 'POST', '/api/tickets/T1/note', { text: 'his own words are not the news' }));
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/done', { evidence: 'ran the suite: 12 of 12\nmore detail' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T3/check-result', { pass: true, method: 'ran', evidence: 'saw it' }));
  const closedAt = clock.t;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T4/done', { evidence: 'for him' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done', { evidence: 'tests pass at def' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/block', { reason: 'waiting on a part' }));
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', {}));   // a keepalive touches T1 last of all, and must not make it the newest news
  const x = app.exceptions();
  assert.deepEqual(idsOf(x.working), ['T5', 'T1']);   // by when a seat last said something. T4 is done and his to judge: a card, not house news
  assert.deepEqual(x.working[1].last, { by: 'ann', you: false, text: 'Build is green at abc.', at: saidAt });
  assert.deepEqual(x.working[0].last, { by: 'cat', you: false, text: 'done: tests pass at def', at: closedAt });
  assert.deepEqual(idsOf(x.queuedUp), ['T2']);
  assert.deepEqual(x.finished.map((t) => [t.id, t.result, t.closedAt]), [['T3', 'ran the suite: 12 of 12', closedAt]]);
  assert.deepEqual(x.blocked.map((t) => [t.id, t.his, t.reason]), [['T6', false, 'waiting on a part']]);
  const viaApi = ok(app.api(H, 'GET', '/api/exceptions'));
  assert.deepEqual([idsOf(viaApi.working), idsOf(viaApi.queuedUp), idsOf(viaApi.finished)], [['T5', 'T1'], ['T2'], ['T3']]);
  const page = views.home(x, H);
  const work = houseSection(page, 'In work now \\(2\\)');
  assert.ok(work.indexOf('with its reviewer') < work.indexOf('in hand'), 'newest news first');
  assert.match(work, /<span class="sub">ann: Build is green at abc\.<\/span>/);
  assert.match(work, /<span class="sub">cat: done: tests pass at def<\/span>/);
  assert.match(work, /in hand<\/span>\s*<span class="small muted">[^\n]*· 2 min ago<\/span>/);   // a row's age is the age of its line, not of the keepalive just now
  assert.doesNotMatch(work, /the count|was 3|his own words|his to judge|an older line/);
  assert.match(houseSection(page, 'Finished in the last two days \\(1\\)'), /closed today.*<span class="sub">ran the suite: 12 of 12<\/span>/s);
  const queuedPart = houseSection(page, 'Queued \\(1\\)');
  assert.match(queuedPart, /not begun.*<span class="pill">queued for cat<\/span><\/li>/s);   // the pill names who it is for; no line repeats it
  const parked = houseSection(page, 'Parked \\(1\\)');
  assert.match(parked, /^<ul class="rows">(?:(?!<details).)*$/s);                                     // a reason may be addressed to him: it is shown, not folded
  assert.match(parked, /<span class="sub">waiting on a part<\/span>/);                               // the pill names the holder; the line is the reason alone
  const card = page.indexOf('his to judge');
  assert.ok(card > 0 && card < page.indexOf('<h2>Everything else</h2>'), 'his own card is on the page, and first');
  assert.match(page, /<h2>Everything else<\/h2><p class="small muted">What the seats are doing\.<\/p>/);
  assert.doesNotMatch(page, /href="#todo"/);   // he has no chores: no pointer to them
  assert.doesNotMatch(page, /Held, and only you can lift it/);
});

test('the house: it sits under what he decided and what is stuck, a to-do of his sits above it, and an empty board draws none', async () => {
  const empty = rig();
  assert.doesNotMatch(views.home(empty.app.exceptions(), H), /Everything else/);
  const { app, as, clock } = houseRig();
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.org/context', label: 'the context' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'press the key', why: 'w'.repeat(400), options: ['Done', 'Not doing this'], action: true }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'D1', to: 'human' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/ask', { what: 'go?', options: ['Yes', 'No'] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T5/promote', { approval: 'A2', to: 'human', recommend: 'Yes', against: 'it cannot be undone' }));
  ok(app.api(H, 'POST', '/api/tickets/T5/decide', { approval: 'A2', choice: 'Yes' }));
  ok(app.api(H, 'POST', '/api/tickets/T6/block', { reason: 'not this week' }));
  const x = app.exceptions();
  assert.equal(x.todo.length, 1);
  assert.deepEqual(x.blocked.map((t) => [t.id, t.his]), [['T6', true]]);
  const page = views.home(x, H);
  const at = (s) => { const i = page.indexOf(s); assert.ok(i > 0, s + ' is on the page'); return i; };
  const order = [at('<h2>New today (1)</h2>'), at('<h2>Decided in the last hour</h2>'), at('<h2>Held, and only you can lift it</h2>'), at('<h2>Everything else</h2>')];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'what is new, then decided, then what only he can lift, then the house');
  assert.ok(page.indexOf('<a class="tap" href="#new">1 to do, when you can</a>') > 0 && page.indexOf('href="#new"') < order[0], 'his chores are named at the top, with a way down');
  assert.match(page, /<section class="stack" id="new" aria-label="New today">/);
  assert.match(page, /<details class="note-more" data-k="why-D1"><summary><span class="more-open">Show all<\/span><span class="more-close">Show less<\/span><\/summary>/);      // every fold on his page has a name
  assert.match(page, /<details data-k="links-T1"><summary>1 link<\/summary>/);
  assert.deepEqual(x.working.find((t) => t.id === 'T5').last, { by: 'boss', you: true, text: 'decided: Yes', at: clock.t });   // his decision is where T5 stands
  assert.match(houseSection(page, 'In work now \\(\\d\\)'), /<span class="sub">you: decided: Yes<\/span>/);   // and the page calls him "you", as everywhere else
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script), 'the page script parses: a slip in it would kill every button');
  assert.match(script, /dataset\.k\|\|'#'/);   // folds are restored by name, the un-named ones by their order among themselves
  assert.doesNotMatch(houseSection(page, 'In work now \\(\\d\\)'), /in hand/);   // T1 waits on him now: it is on his own list, not in the house
  const his = houseSection(page, 'Held, and only you can lift it');
  assert.match(his, /parked.*<span class="sub">held by boss: not this week<\/span>/s);
  assert.doesNotMatch(his, /<details/);                                            // a hold only he can lift is never folded away
  assert.doesNotMatch(page, /<h2>Parked/);                                         // and it is not counted among what seats parked
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/block', { reason: '**wait** for the part' }));
  const second = views.home(app.exceptions(), H);
  assert.match(houseSection(second, 'Parked \\(1\\)'), /<span class="sub">held by lead: \*\*wait\*\* for the part<\/span>/);   // a lead's or the router's hold is parked work, with its holder named and its reason as written
  clock.t += 3 * 60 * MIN; await app.tick();
  const late = app.exceptions();
  assert.ok(late.stale.some((t) => t.id === 'T4'));
  assert.ok(!late.working.some((t) => t.id === 'T4'), 'a ticket whose worker went quiet is stale, not in work');
});

test('the house: finished work is counted from its close, lines are cut whole, and each list folds at its own length', () => {
  const { app, as, clock } = houseRig();
  clock.t += MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on one', worker: 'cat', blockedBy: ['T1'] }));   // T7
  clock.t += MIN;
  for (let i = 0; i < 3; i++) ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'queued ' + i, worker: 'cat' }));   // T8 to T10
  assert.deepEqual(idsOf(app.exceptions().queuedUp), ['T8', 'T9', 'T10', 'T7', 'T2']);   // newest opened first, and a tie by number
  const first = views.home(app.exceptions(), H);
  assert.match(houseSection(first, 'In work now \\(5\\)'), /^<ul class="rows">(?:(?!<details).)*$/s);   // five fit under six: no fold
  const queued = houseSection(first, 'Queued \\(5\\)');
  assert.match(queued, /<details class="more" data-k="house-queued"><summary>2 more<\/summary>/);
  assert.equal(queued.split('<details')[0].split('<li>').length - 1, 3);
  assert.match(queued, /<span class="sub">waits on <a [^>]*>T1<\/a><\/span>/);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one more', worker: 'bob' })); ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'and another', worker: 'bob' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T11/claim')); ok(app.api(as('bob'), 'POST', '/api/tickets/T12/claim'));
  const work = houseSection(views.home(app.exceptions(), H), 'In work now \\(7\\)');
  assert.match(work, /<details class="more" data-k="house-work"><summary>1 more<\/summary>/);
  assert.equal(work.split('<details')[0].split('<li>').length - 1, 6);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'y'.repeat(300) }));
  const cut = app.exceptions().working.find((t) => t.id === 'T1').last.text;
  assert.equal(cut.length, 140); assert.ok(cut.endsWith('...'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: '\u{1F600}'.repeat(200) }));
  const faces = app.exceptions().working.find((t) => t.id === 'T1').last.text;
  assert.equal(Array.from(faces).length, 140); assert.ok(faces.isWellFormed(), 'the cut never splits a character');
  // five closed tickets: four show, one folds
  for (const id of ['T3', 'T5']) { ok(app.api(as(id === 'T3' ? 'ann' : 'cat'), 'POST', `/api/tickets/${id}/done`, { evidence: 'x'.repeat(300) })); clock.t += MIN; ok(app.api(as('bob'), 'POST', `/api/tickets/${id}/check-result`, { pass: true, method: 'ran', evidence: 'saw it' })); }
  const closedLast = clock.t;
  assert.deepEqual(idsOf(app.exceptions().finished), ['T5', 'T3']);   // newest close first
  assert.equal(app.exceptions().finished[0].result.length, 140);
  for (let i = 13; i <= 15; i++) {
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'small ' + i, worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
    ok(app.api(as('ann'), 'POST', `/api/tickets/T${i}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/T${i}/done`, i === 15 ? undefined : { evidence: 'did ' + i }));
    ok(app.api(as('bob'), 'POST', `/api/tickets/T${i}/check-result`, { pass: true, method: 'ran', evidence: 'ok' }));
  }
  const done = houseSection(views.home(app.exceptions(), H), 'Finished in the last two days \\(5\\)');
  assert.match(done, /<details class="more" data-k="house-done"><summary>1 more<\/summary>/);
  assert.equal(done.split('<details')[0].split('<li>').length - 1, 4);
  assert.match(done, /<span class="sub">closed with no evidence line<\/span>/);
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'in the pool', project: 'beta' }));
  assert.match(houseSection(views.home(app.exceptions(), H), 'Queued \\(6\\)'), /in the pool.*<span class="sub">no worker yet<\/span>/s);
  clock.t = closedLast + 2 * DAY - MIN;
  ok(app.api(H, 'POST', '/api/tickets/T5/note', { text: 'filed for later' }));   // a note on a closed ticket is not a new close
  assert.ok(idsOf(app.exceptions().finished).includes('T5'));
  assert.doesNotMatch(houseSection(views.home(app.exceptions(), H), 'Finished in the last two days \\(\\d\\)'), /just now/);   // its age is the age of its close
  clock.t = closedLast + 2 * DAY + MIN;
  assert.ok(!idsOf(app.exceptions().finished).includes('T5'), 'two days after its check it leaves, whatever was written on it since');
});

test('the house: the line is plain, is never the opposite of where the ticket stands, and every word a seat wrote is escaped', () => {
  const { app, as, clock } = houseRig();
  assert.equal(lineOf(app, 'T1'), 'took it up');   // nothing written yet: the claim is where it stands
  assert.match(houseSection(views.home(app.exceptions(), H), 'In work now \\(5\\)'), /<span class="sub">ann: took it up<\/span>/);
  const says = (text) => { clock.t += MIN; ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text })); return lineOf(app, 'T1'); };
  assert.equal(says('the real line'), 'the real line');
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.org/x', label: 'a link' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { labels: ['later'] } }));
  ok(app.api(as('ann'), 'POST', '/api/heartbeat', {}));
  assert.equal(lineOf(app, 'T1'), 'the real line');                                        // a link, a field edit and a keepalive move nothing
  assert.equal(says('~~all of this was wrong~~'), 'the real line');                       // only struck text: passed over
  assert.equal(says('took ~~5~~ 7 min on fermion'), 'took 7 min on fermion');               // a strike inside a line goes
  assert.equal(says('took ~~5 min on fermion, ~~40 min on lepton'), 'took ~~5 min on fermion, ~~40 min on lepton');   // two "about" marks are not a strike
  assert.equal(says('ran 2**10 cases, 2**3 failed in src/**/*.mjs'), 'ran 2**10 cases, 2**3 failed in src/**/*.mjs'); // nor is a power or a glob bold
  assert.equal(says('## Status\nall green on **both** boxes'), 'all green on both boxes');  // a heading is a label; the words under it are the line
  assert.equal(says('## Status'), 'Status');
  assert.equal(says('```\nnpm test\n```'), 'npm test');                                     // only a fenced block: its first line
  assert.equal(says('```\nFAIL 3 failed\n```\nThat was before the fix; all pass now.'), 'That was before the fix; all pass now.');   // a fenced block before words is dropped whole
  assert.equal(says('~~~\nold log\n~~~\nBuild takes ~~5 min now.'), 'Build takes ~~5 min now.');
  assert.equal(says('~~3 files changed.\nTests pass.\nNot ~~done~~ merged yet'), '~~3 files changed.');   // an "about" mark does not open a strike across lines
  assert.equal(says('- a list item with `code` and a [link](http://x.example/y)'), 'a list item with code and a link');
  assert.equal(says('> Michael: is this done?\nNot yet, two tests still fail.'), 'Not yet, two tests still fail.');   // a quoted line is somebody else's words
  assert.equal(says('> only a quote'), '> only a quote');                                    // and keeps its mark when it is all there is
  assert.equal(says('  ```\n  FAIL 3 failed\n  ```\nAll pass after the fix.'), 'All pass after the fix.');   // an indented fence is still a fence
  assert.equal(says('~~old plan~~ New plan: ship Friday.\nThe flaky one is ~~skipped~~\nThanks'), 'New plan: ship Friday.');   // two strikes are two strikes, not one block
  assert.equal(says('* * *\nafter the rule'), 'after the rule');
  for (const rule of ['---', '***', '- - -', '** *', '-- -']) assert.equal(says(rule + '\nafter the rule'), 'after the rule', 'a rule line written as ' + rule);
  assert.ok(says(('a' + '́'.repeat(30)).repeat(100)).length <= 603, 'a line of stacked marks is cut by length too');
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'before the file' }));
  clock.t += 10 * MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/attach', { name: 'log.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') }));
  const filed = app.exceptions().working.find((t) => t.id === 'T1');
  assert.deepEqual([filed.last.text, filed.touched - filed.last.at], ['before the file', 10 * MIN]);   // a file is not the line, but it did touch the ticket
  assert.match(houseSection(views.home(app.exceptions(), H), 'In work now \\(5\\)'), /in hand<\/span>\s*<span class="small muted">[^\n]*· just now · 1 file<\/span>.*<span class="sub">ann, 10 min ago: before the file<\/span>/s);
  assert.equal(Array.from(says('\u{1F44D}\u{1F3FD}'.repeat(150))).length, 137 * 2 + 3);     // cut between whole characters: a thumb keeps its skin tone
  // a review that sent the work back is the line, not the "done" before it
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done', { evidence: 'all 12 tests pass, shipped at abc' }));
  clock.t += MIN;
  ok(app.api(as('bob'), 'POST', '/api/tickets/T5/check-result', { pass: false, evidence: 'tests 3 and 7 fail on a clean checkout' }));
  assert.deepEqual(app.exceptions().working.find((t) => t.id === 'T5').last, { by: 'bob', you: false, text: 'sent back: tests 3 and 7 fail on a clean checkout', at: clock.t });
  clock.t += MIN;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done'));                                    // marked done again, with no words: that is where it stands now
  assert.deepEqual(app.exceptions().working.find((t) => t.id === 'T5').last, { by: 'cat', you: false, text: 'marked it done', at: clock.t });
  // closed, reopened by him, and taken up again: never the old "done" line
  ok(app.api(as('bob'), 'POST', '/api/tickets/T5/check-result', { pass: true, method: 'ran', evidence: 'fine now' }));
  ok(app.api(H, 'POST', '/api/tickets/T5/reopen', { note: 'it is wrong on my phone' }));
  clock.t += MIN;
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/claim'));
  assert.deepEqual(app.exceptions().working.find((t) => t.id === 'T5').last, { by: 'cat', you: false, text: 'took it up', at: clock.t });
  // a lifted hold is not still the reason it was parked
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/block', { reason: 'the build box is down' }));
  assert.equal(lineOf(app, 'T6'), undefined);                                                // parked: not in work
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/unblock'));
  assert.equal(lineOf(app, 'T6'), 'lifted the hold on it');
  // hostile words reach the page escaped, in every line the house draws
  const bad = '<img src=x onerror=1> & "q"'; const safe = '&lt;img src=x onerror=1&gt; &amp; &quot;q&quot;';
  says(bad);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/block', { reason: bad }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/done', { evidence: bad })); ok(app.api(as('bob'), 'POST', '/api/tickets/T3/check-result', { pass: true, method: 'ran', evidence: 'ok' }));
  const page = views.home(app.exceptions(), H);
  for (const title of ['In work now \\(\\d\\)', 'Finished in the last two days \\(1\\)', 'Parked \\(1\\)']) {
    const part = houseSection(page, title);
    assert.ok(part.includes(safe), title + ' carries the words, escaped'); assert.ok(!part.includes('<img'), title + ' carries no markup from a seat');
  }
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on a dead one', worker: 'cat', blockedBy: ['T2'] }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/cancel', { reason: 'not needed' }));
  assert.deepEqual(idsOf(app.exceptions().queuedUp), []);   // T2 is canceled, and T7 has its own section: it cannot start
});

test('the house: an ask answered or taken back and a check sent back are the line, a hold only he can lift is his, and stuck work is not "in work"', async () => {
  const { app, as, clock } = houseRig();
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'ok?', options: ['y', 'n'] }));
  clock.t += MIN;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours: it is inside the ticket' }));
  assert.deepEqual(app.exceptions().working.find((t) => t.id === 'T1').last, { by: 'lead', you: false, text: 'answered the ask: yours: it is inside the ticket', at: clock.t });
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/ask', { what: 'rename it?', options: ['y', 'n'] }));
  clock.t += MIN;
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/withdraw', { approval: 'A2', reason: 'renamed already' }));
  assert.equal(lineOf(app, 'T3'), 'took back its ask: renamed already');
  ok(app.api(as('cat'), 'POST', '/api/tickets/T4/done', { evidence: 'for him: the totals are in' }));
  clock.t += MIN;
  ok(app.api(H, 'POST', '/api/tickets/T4/check-result', { pass: false, evidence: 'the totals are off' }));
  assert.deepEqual(app.exceptions().working.find((t) => t.id === 'T4').last, { by: 'boss', you: true, text: 'sent back: the totals are off', at: clock.t });   // his own send-back is where it stands
  // parked by its own worker: nothing is stuck, and the calm line stays. A hold only he can lift ends the calm
  const quiet = rig();
  ok(quiet.app.api(quiet.as('lead'), 'POST', '/api/tickets', { title: 'resting', worker: 'ann' })); ok(quiet.app.api(quiet.as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(quiet.app.api(quiet.as('ann'), 'POST', '/api/tickets/T1/block', { reason: 'until Monday' }));
  assert.doesNotMatch(views.home(quiet.app.exceptions(), H), /Nothing is stuck\./);   // as before this change: not said while anything is held
  ok(quiet.app.api(quiet.as('ann'), 'POST', '/api/tickets/T1/unblock'));
  assert.match(views.home(quiet.app.exceptions(), H), /Nothing is stuck\./);
  // he overturns the lead's answer: the ticket is held for him, in his own section, never folded
  ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A1', note: 'wait for me' }));
  const x = app.exceptions();
  assert.deepEqual(x.blocked.map((t) => [t.id, t.his, t.hold.kind]), [['T1', true, 'overturn']]);
  const page = views.home(x, H);
  const his = houseSection(page, 'Held, and only you can lift it');
  assert.match(his, /<span class="sub">you overturned a decision; it waits for you: /);
  assert.doesNotMatch(his, /<details/);
  assert.ok(page.indexOf('<h2>Held, and only you can lift it</h2>') < page.indexOf('<h2>Everything else</h2>'));
  // an ask that ran out: the seat may ask again or he may lift it, so it is neither "only you" nor parked, and never folded
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/ask', { what: 'ship it?', options: ['y', 'n'], expiresInMinutes: 30 }));
  clock.t += 31 * MIN; await app.tick();
  const ran = app.exceptions();
  assert.deepEqual(ran.blocked.filter((t) => t.id === 'T6').map((t) => [t.his, t.ranOut, t.hold.kind]), [[false, true, 'expired']]);
  const ranPage = views.home(ran, H);
  assert.match(houseSection(ranPage, 'An ask ran out with no answer'), /^<ul class="rows">(?:(?!<details).)*expired with no decision/s);
  assert.doesNotMatch(houseSection(ranPage, 'Held, and only you can lift it'), /parked/);
  assert.doesNotMatch(ranPage, /<h2>Parked/);
  // a day on: done and still unchecked, or queued and untouched, each has its own section and is not house news
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done', { evidence: 'ready' }));
  clock.t += DAY + MIN; await app.tick();
  const late = app.exceptions();
  assert.ok(late.unchecked.some((t) => t.id === 'T5')); assert.ok(!late.working.some((t) => t.id === 'T5'), 'unchecked for a day is not in work');
  assert.ok(late.idle.some((t) => t.id === 'T2')); assert.deepEqual(idsOf(late.queuedUp), [], 'untouched for a day is not just queued');
  // a seat whose token is gone: its tickets are in the section that asks him to give them away, and not in the house
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'for the one who left', worker: 'bob' }));                                      // T7
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'its reviewer left', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } })); // T8
  ok(app.api(as('ann'), 'POST', '/api/tickets/T8/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'parked and orphaned', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } })); // T9
  ok(app.api(as('ann'), 'POST', '/api/tickets/T9/claim')); ok(app.api(as('ann'), 'POST', '/api/tickets/T9/block', { reason: 'until the part comes' }));
  assert.match(views.home(app.exceptions(), H).split('<h2>Everything else</h2>')[1], /parked and orphaned/);
  const here = app.exceptions();
  assert.ok(idsOf(here.queuedUp).includes('T7')); assert.ok(idsOf(here.working).includes('T8'));
  app.store.tokens.revoke('bob');
  const gone = app.exceptions();
  assert.ok(gone.seatless.some((t) => t.id === 'T7')); assert.ok(!idsOf(gone.queuedUp).includes('T7'), 'not queued: nobody can take it');
  assert.ok(gone.seatless.some((t) => t.id === 'T8')); assert.ok(!idsOf(gone.working).includes('T8'), 'not in work: its reviewer has no seat');
  const gonePage = views.home(gone, H);
  assert.match(gonePage.split('<h2>Everything else</h2>')[0], /parked and orphaned/);            // drawn once, where he is asked to give it away
  assert.doesNotMatch(gonePage.split('<h2>Everything else</h2>')[1] || '', /parked and orphaned/); // and not again among parked work
  const lone = rig();
  ok(lone.app.api(lone.as('lead'), 'POST', '/api/tickets', { title: 'nobody can take it', worker: 'cat' }));
  assert.match(views.home(lone.app.exceptions(), H), /Nothing is stuck\./);
  lone.app.store.tokens.revoke('cat');
  assert.doesNotMatch(views.home(lone.app.exceptions(), H), /Nothing is stuck\./);                 // a ticket nobody can take is stuck
});

test('the house: parked work is all open with its reason whole, newest first; a row moves with its last touch; the line shows its own age past ninety seconds', () => {
  const { app, as, clock } = houseRig();
  // five parked, a minute apart; the last one's reason is long, has two lines, and its last line is addressed to him
  const long = 'The build box is down and I have tried the two things I know. ' + 'x'.repeat(150) + '\nMichael: please restart docker on fermion, I cannot go on.';
  ok(app.api(as('ann'), 'POST', '/api/tickets/T6/block', { reason: 'waits for part 0' }));
  const ids = ['T6'];
  for (let i = 1; i <= 4; i++) {
    clock.t += MIN;
    const id = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'parked ' + i, worker: 'cat' })).ticket.id; ids.push(id);
    ok(app.api(as('cat'), 'POST', `/api/tickets/${id}/claim`));
    ok(app.api(as('cat'), 'POST', `/api/tickets/${id}/block`, { reason: i === 4 ? long : 'waits for part ' + i }));
  }
  const parked = houseSection(views.home(app.exceptions(), H), 'Parked \\(5\\)');
  assert.doesNotMatch(parked, /<details/);                                             // five, and none of them folded
  assert.equal(parked.split('<li>').length - 1, 5);
  assert.deepEqual([...parked.matchAll(/href="\/t\/(T\d+)"/g)].map((m) => m[1]), [...ids].reverse());   // the newest parked is first
  assert.ok(parked.includes('Michael: please restart docker on fermion, I cannot go on.'), 'the last line of a long reason is on the page');
  assert.ok(parked.includes('x'.repeat(150)), 'and nothing in the middle is cut');
  // a parked ticket whose reviewer loses its seat is drawn once, with the others nobody can take, and keeps its reason
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'orphan with a reason', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  const orphan = 'T' + (Number(ids[4].slice(1)) + 1);
  ok(app.api(as('ann'), 'POST', `/api/tickets/${orphan}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${orphan}/block`, { reason: 'Michael: I need the <b>signing key</b> before I can go on' }));
  app.store.tokens.revoke('bob');
  const gone = views.home(app.exceptions(), H);
  assert.match(houseSection(gone, 'Given to a name the board has no seat for'), /orphan with a reason.*Open it and give it to another seat\. It was parked: Michael: I need the &lt;b&gt;signing key&lt;\/b&gt; before I can go on<\/span>/s);   // whole, and escaped
  assert.equal(gone.split('orphan with a reason').length - 1, 1, 'drawn once');
  const nobody = houseSection(gone, 'Given to a name the board has no seat for');
  assert.ok(nobody.includes('closed today') && nobody.includes('with its reviewer'), 'bob reviewed two more, and they are here too');
  assert.equal(nobody.split('It was parked').length - 1, 1, 'a ticket that is not parked says nothing of parking');

  // place: T1 spoke first and T5 after it, so T5 leads; then a link is put on T1 and T1 leads, though its words are older
  const b = houseRig();
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/note', { text: 'ann wrote this' }));
  b.clock.t += MIN;
  ok(b.app.api(b.as('cat'), 'POST', '/api/tickets/T5/note', { text: 'cat wrote this' }));
  const order = () => idsOf(b.app.exceptions().working).filter((id) => id === 'T1' || id === 'T5');
  assert.deepEqual(order(), ['T5', 'T1']);
  b.clock.t += 80 * 1000;
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.org/a', label: 'a' }));
  assert.deepEqual(order(), ['T1', 'T5'], 'the last touch of any kind sets the place, not the age of the words');
  // 140 s after ann's words (a minute, then 80 s): past ninety, so the line carries its own age
  assert.match(houseSection(views.home(b.app.exceptions(), H), 'In work now \\(\\d\\)'), /<span class="sub">ann, \d+ min ago: ann wrote this<\/span>/);
  // 80 s after new words: under ninety, so the line stands without an age
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/note', { text: 'fresh words' }));
  b.clock.t += 80 * 1000;
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.org/b', label: 'b' }));
  assert.match(houseSection(views.home(b.app.exceptions(), H), 'In work now \\(\\d\\)'), /<span class="sub">ann: fresh words<\/span>/);
  b.clock.t += 11 * 1000;   // 91 s after the words
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/link', { url: 'https://example.org/c', label: 'c' }));
  assert.match(houseSection(views.home(b.app.exceptions(), H), 'In work now \\(\\d\\)'), /<span class="sub">ann, [^:]+: fresh words<\/span>/);
  // a list mark with nothing after it is not the line
  ok(b.app.api(b.as('ann'), 'POST', '/api/tickets/T1/note', { text: '* \nwords after an empty mark' }));
  assert.equal(lineOf(b.app, 'T1'), 'words after an empty mark');
});

test('nothing to judge, on his page: no page for it, what was skipped shows, whoever closed it is told what that released, and a ticket that waits for his tap says so', async () => {
  const { app, as, sent, clock } = rig();
  const ACK = { kind: 'human', mode: 'ack' };
  const unblocked = (n) => ok(app.api(as(n), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'unblocked').map((i) => i.ticket);
  // something already waits on him and has paged
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'his to judge', worker: 'cat', check: { kind: 'human' } }));   // T1
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/claim')); ok(app.api(as('cat'), 'POST', '/api/tickets/T1/done'));
  clock.t += 6 * MIN; await app.tick();
  assert.equal(sent.ntfy.length, 1);
  ok(app.api(H, 'POST', '/api/tickets', { title: 'nothing to judge', worker: 'ann', check: ACK }));                     // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'her next one', worker: 'ann', blockedBy: ['T2'] }));         // T3
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  for (const blank of [undefined, '', '   ', '​', '⁠ㅤ', '---', '- ']) refused(app.api(as('ann'), 'POST', '/api/tickets/T2/done', { evidence: blank }), 400);   // nobody else will look: the line must say something
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/done', { evidence: 'moved the files', skipped: 'the <b>old</b> folder is still there\nand so is its log' }));
  clock.t += 6 * MIN; await app.tick(); clock.t += 6 * MIN; await app.tick();
  assert.equal(sent.ntfy.length, 1, 'closing on a word asks for no page, even while something else waits on him');
  const page = views.home(app.exceptions(), H);
  assert.match(houseSection(page, 'Finished in the last two days \\(1\\)'), /<span class="sub">moved the files · Skipped: the &lt;b&gt;old&lt;\/b&gt; folder is still there<\/span>/);   // what the seat skipped is in front of him, its first line
  assert.deepEqual(ok(app.api(as('ann'), 'GET', '/api/inbox')).items.filter((i) => i.kind === 'unblocked').map((i) => [i.ticket, /T2 is done\.$/.test(i.text)]), [['T3', true]]);   // she is told her own next one can start, and not that T2 was checked
  const t2 = ticketPage(app, 'T2', clock.t);
  assert.doesNotMatch(t2, /Last check/);                                           // no check happened, so none is reported
  assert.match(t2, /<dt>Done when<\/dt><dd>its worker says so; nobody is asked to check it<\/dd>/);
  // the router marks its own work "see it": that is not his word, so it waits for his tap, and the page says so before and after
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the router for itself', worker: 'lead', check: ACK }));      // T4
  assert.match(ticketPage(app, 'T4', clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T4/claim')); ok(app.api(as('lead'), 'POST', '/api/tickets/T4/done', { evidence: 'did it myself' }));
  assert.deepEqual(app.exceptions().waiting.map((t) => t.id), ['T1', 'T4']);
  assert.match(ticketPage(app, 'T4', clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);
  ok(app.api(H, 'POST', '/api/tickets/T4/check-result', { pass: true }));
  assert.match(ticketPage(app, 'T4', clock.t), /<dt>Last check<\/dt><dd>passed/);   // a check that did happen is still reported
  // he gave a ticket a review; a lead swaps that for "see it": not his word, so the reviewer is not skipped silently, he is asked
  ok(app.api(H, 'POST', '/api/tickets', { title: 'he asked for a review', project: 'beta', worker: 'ann', check: { kind: 'review' }, reviewer: 'cat' }));   // T5
  ok(app.api(as('bob'), 'POST', '/api/tickets/T5/set', { fields: { check: ACK } }));   // bob leads beta
  ok(app.api(as('ann'), 'POST', '/api/tickets/T5/claim'));
  assert.equal(ok(app.api(as('ann'), 'POST', '/api/tickets/T5/done', { evidence: 'did it' })).ticket.state, 'claimed_done');
  assert.ok(app.exceptions().waiting.some((t) => t.id === 'T5'));
  // a ticket already done when he marks it "nothing to judge" waits for his tap, and says so
  ok(app.api(H, 'POST', '/api/tickets/T1/set', { fields: { check: ACK } }));
  assert.match(ticketPage(app, 'T1', clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);
  // the router closes a ticket he marked, and a ticket nobody holds in a project with no lead waited on it: the router is told
  const own = ok(app.api(H, 'POST', '/api/tickets', { title: 'for the router', worker: 'lead', check: ACK })).ticket.id;
  const loose = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'nobody holds this', blockedBy: [own] })).ticket.id;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${own}/claim`));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${own}/done`, { evidence: 'tidied', quiet: false }));
  assert.deepEqual(unblocked('lead'), [loose]);
  // a reviewer who passes a ticket is not sent a wake about its own next one: it is in the act, and that did not change
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'reviewed work', worker: 'ann', check: { kind: 'review' }, reviewer: 'cat' }));
  const rv = 'T' + (Number(loose.slice(1)) + 1);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the reviewer\'s own next', worker: 'cat', blockedBy: [rv] }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${rv}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${rv}/done`));
  const before = unblocked('cat').length;
  ok(app.api(as('cat'), 'POST', `/api/tickets/${rv}/check-result`, { pass: true, method: 'read', evidence: 'read it' }));
  assert.equal(unblocked('cat').length, before);
  // a quiet done by a steerer on a ticket he marked: both events are quiet, so the record says nobody was told
  const q = ok(app.api(H, 'POST', '/api/tickets', { title: 'quietly', worker: 'lead', check: ACK })).ticket.id;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${q}/claim`));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${q}/done`, { evidence: 'tidied', quiet: true }));
  assert.deepEqual(app.store.eventsOf(q).slice(-2).map((e) => [e.kind, e.quiet]), [['done', true], ['check_result', true]]);
  // a quiet close on a word wakes nobody, the seat it releases included
  const q2 = ok(app.api(H, 'POST', '/api/tickets', { title: 'quietly again', worker: 'lead', check: ACK })).ticket.id;
  const afterQ = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on the quiet one', worker: 'cat', blockedBy: [q2] })).ticket.id;
  ok(app.api(as('lead'), 'POST', `/api/tickets/${q2}/claim`));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${q2}/done`, { evidence: 'tidied again', quiet: true }));
  assert.ok(!unblocked('cat').includes(afterQ));
  // released work nobody holds, in a project with a lead: the lead is told
  const w1 = ok(app.api(H, 'POST', '/api/tickets', { title: 'for ann in beta', project: 'beta', worker: 'ann', check: ACK })).ticket.id;
  const w2 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'nobody holds this in beta', project: 'beta', blockedBy: [w1] })).ticket.id;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${w1}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${w1}/done`, { evidence: 'beta work done' }));
  assert.ok(unblocked('bob').includes(w2));
  // his page counts what closed on a word this week, and says nobody checked it
  assert.match(views.home(app.exceptions(), H), /<p class="small muted">5 closed this week on their worker's word, on tickets you marked as having nothing to judge\. Nobody checked those\.<\/p>/);
  // a ticket of his that was canceled does not say it will close on a word
  const gone = ok(app.api(H, 'POST', '/api/tickets', { title: 'to cancel', worker: 'ann', check: ACK })).ticket.id;
  ok(app.api(H, 'POST', `/api/tickets/${gone}/cancel`, { reason: 'not needed' }));
  assert.match(ticketPage(app, gone, clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);
  // nobody can become him: a name a token ever carried, live or revoked, is refused as his
  app.store.tokens.revoke('drill');
  assert.throws(() => app.store.human.signinCode('drill'), /token's name/);
  assert.throws(() => app.store.tokens.mint(H.name, 'seat', clock.t), /human's name/);
  // while his marked ticket is parked, and after it changes hands part way, the page says which it will be
  const pk = ok(app.api(H, 'POST', '/api/tickets', { title: 'parked for a while', worker: 'ann', check: ACK })).ticket.id;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${pk}/claim`)); ok(app.api(as('ann'), 'POST', `/api/tickets/${pk}/block`, { reason: 'waiting for a part' }));
  assert.match(ticketPage(app, pk, clock.t), /<dt>Done when<\/dt><dd>its worker says so; nobody is asked to check it<\/dd>/);
  ok(app.api(as('ann'), 'POST', `/api/tickets/${pk}/unblock`));
  ok(app.api(as('lead'), 'POST', `/api/tickets/${pk}/reassign`, { to: 'cat' }));
  assert.match(ticketPage(app, pk, clock.t), /<dt>Done when<\/dt><dd>you have seen it<\/dd>/);   // ann worked on it: cat's word alone will not close it
  // the page he hands work in from says what will happen, both ways
  assert.match(views.intake(app.intakeNames(), H), /it is listed on your short list as finished, with what was done, and asks nothing more of you\. If the work changed hands part way, it comes to you as a card to see instead\. Reopen it if it is not right\./);
});

test('the reply says when a new ticket has no check, and names any field its verb did not read', () => {
  const { app, as } = rig();
  const o = ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'mine', description: 'meant as why' }));
  assert.match(o.warning, /has no check, so done is refused/);
  assert.deepEqual(o.ignored, ['description']);
  const id = o.ticket.id;
  const c = ok(app.api(H, 'POST', '/api/tickets', { title: 'checked', worker: 'ann', check: { kind: 'human', mode: 'judge' } }));
  assert.equal(c.warning, undefined); assert.equal(c.ignored, undefined);
  const t = app.S.tickets.get(id);
  const n = ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`, { seq: t.seq }));
  assert.equal(n.ignored, undefined);
  const r = ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/note`, { seq: t.seq, lease: t.lease.n, text: 'hi', evidence: 'x' }));
  assert.deepEqual(r.ignored, ['evidence']);
});

test('holdings: the router records who holds what; one past its end is listed first, in red, on his page', () => {
  const { app, clock, as } = rig();
  const at = clock.t;
  const HR = 60 * MIN;
  const g = (b) => app.api(as('lead'), 'POST', '/api/holdings', b);
  const no = (r, code) => { assert.ok(r.status >= 400, JSON.stringify(r.body)); assert.equal(r.body.code, code); };
  no(app.api(as('ann'), 'POST', '/api/holdings', { resource: 'card', holder: 'ann', terms: 't', until: at + DAY }), 'role');
  no(g({ resource: 'card', holder: 'ann', terms: 't' }), 'bad_request'); // every holding ends
  no(g({ resource: 'card', holder: 'ann', terms: 't', until: at + DAY, from: at - 15 * DAY }), 'bad_request');
  no(g({ resource: 'card', holder: 'board', terms: 't', until: at + DAY }), 'bad_request'); // a reserved name holds nothing
  const h1 = ok(g({ resource: 'lepton 4090', holder: 'ann', terms: 'its own names only', until: at + 2 * HR, claim: 17000, note: 'x' }));
  assert.deepEqual(h1.ignored, ['note']);
  ok(g({ resource: 'threadchip CPU', holder: 'bob', terms: 'no prune', from: at - 5 * HR, until: at - HR })); // planted: past its end, never closed
  let v = ok(app.api(as('ann'), 'GET', '/api/holdings'));
  assert.deepEqual(v.held.map((h) => [h.id, h.overdue]), [['H2', true], ['H1', false]]);
  const page = views.holdings(app.holdingsView(), H);
  const first = page.split('<h2>Held now</h2>')[1].split('</li>')[0];
  assert.match(first, /threadchip CPU/); assert.match(first, /pill bad">overdue 60 min/);
  assert.match(page, /<p class="warn">1 holding is past its end with no close/);
  // its own token sees only what it holds
  const cat = app.store.tokens.verify(app.store.tokens.mint('dot', 'seat', at, { scope: 'own' }));
  assert.deepEqual(ok(app.api(cat, 'GET', '/api/holdings')).held, []);
  // extended, it is no longer overdue; closed, it moves to the last 7 days with the reading that showed it was let go
  ok(app.api(as('lead'), 'POST', '/api/holdings/H2/extend', { until: at + HR }));
  no(app.api(as('lead'), 'POST', '/api/holdings/H1/close', { released: at }), 'bad_request'); // a close says what was checked
  no(app.api(as('lead'), 'POST', '/api/holdings/H1/close', { released: at - 3 * HR, reading: 'x' }), 'bad_request'); // before it began
  clock.t += 3 * HR;
  ok(app.api(as('lead'), 'POST', '/api/holdings/H1/close', { released: at + 2.5 * HR, reading: '0 containers; 63 GiB free' }));
  no(app.api(as('lead'), 'POST', '/api/holdings/H1/close', { reading: 'again' }), 'closed');
  no(app.api(as('lead'), 'POST', '/api/holdings/H1/extend', { until: clock.t + HR }), 'closed');
  v = ok(app.api(H, 'GET', '/api/holdings'));
  assert.deepEqual(v.held.map((h) => [h.id, h.overdue]), [['H2', true]]); // its extension ran out too
  assert.deepEqual(v.recent.map((h) => [h.id, h.late, h.closed.reading]), [['H1', true, '0 containers; 63 GiB free']]);
  assert.equal(app.S.holdings.get('H2').extended.length, 1);
  // the record replays to the same holdings, and a backup of it verifies
  const bk = exportBackup(app.store, clock.t);
  assert.equal(verifyBackup(bk.text).ok, true, verifyBackup(bk.text).reason);
  assert.notEqual(stateHash(app.S, 5), stateHash({ ...app.S, holdings: new Map() }, 5)); // holdings are in the fingerprint
});

test('days: a seat writes its own day and reads only its own; he reads every seat, asks first, journals with their tickets', () => {
  const { app, clock, as } = rig();
  const today = new Date(clock.t).toISOString().slice(0, 10);
  const back = (n) => new Date(clock.t - n * DAY).toISOString().slice(0, 10);
  const T = ok(app.api(H, 'POST', '/api/tickets', { title: 'worked', worker: 'ann' })).ticket.id;
  const put = (who, date, b) => app.api(as(who), 'PUT', `/api/days/${date}`, b);
  const no = (r, code) => { assert.ok(r.status >= 400, JSON.stringify(r.body)); assert.equal(r.body.code, code); };
  const day = { lines: [{ kind: 'bet', text: `predicted 34 of 34 on ${T}; it landed 28` }, { kind: 'ask', text: 'may I keep the cache?' }],
    journals: [{ title: 'The cache', text: 'we measured **twice**', tickets: [T] }] };
  const w = ok(put('ann', today, { ...day, mood: 'x' }));
  assert.deepEqual(w.ignored, ['mood']);
  assert.equal(w.day.seat, 'ann');
  no(put('ann', back(-1), day), 'bad_request'); // not tomorrow
  no(put('ann', back(4), day), 'bad_request'); // nor further back than 3 days
  ok(put('ann', back(3), { lines: [{ kind: 'choice', text: 'chose serial over parallel because the trial differed' }] }));
  no(put('ann', today, { lines: [{ kind: 'mood', text: 'x' }] }), 'bad_request');
  no(put('ann', today, { journals: [{ title: 't', text: 'x', tickets: ['T999'] }] }), 'bad_request'); // a ticket this board has
  no(put('ann', today, {}), 'bad_request');
  no(put('ann', '2026-02-30', day), 'bad_request');
  ok(put('bob', today, { lines: [{ kind: 'unsure', text: 'the 4231 owner' }] }));
  // each seat sees only its own
  assert.deepEqual(ok(app.api(as('bob'), 'GET', `/api/days/${today}`)).days.map((d) => d.seat), ['bob']);
  assert.deepEqual(ok(app.api(as('lead'), 'GET', `/api/days/${today}`)).days, []); // the router too
  assert.deepEqual(ok(app.api(as('ann'), 'GET', '/api/days')).dates.map((d) => d.date), [today, back(3)]);
  assert.deepEqual(ok(app.api(H, 'GET', `/api/days/${today}`)).days.map((d) => d.seat), ['ann', 'bob']);
  // one call replaces the day
  ok(put('bob', today, { lines: [{ kind: 'unsure', text: 'still the 4231 owner' }] }));
  assert.equal(app.S.days.get('bob/' + today).lines[0].text, 'still the 4231 owner');
  // his page: the asks first, each seat's day after, the journal folded with its ticket
  views.setRefs(app.refHref);
  const page = views.days(app.daysView(today), H);
  assert.ok(page.indexOf('Asks for you') < page.indexOf('id="ann"'));
  assert.match(page, /may I keep the cache\?<\/span><span class="small muted"><a href="\/s\/ann">ann<\/a>/);
  assert.match(page, new RegExp(`predicted 34 of 34 on <a class="ref" href="[^"]*${T}[^"]*">${T}</a>`));
  assert.match(page, new RegExp(`<summary>The cache</summary><p class="small muted">worked <a href="/t/${T}">${T}</a>`));
  assert.match(page, /we measured <b>twice<\/b>/);
  assert.equal((page.match(/may I keep the cache/g) || []).length, 1); // an ask shows once, at the top
  assert.match(views.crew(app.exceptions(), H), new RegExp(`href="/days[?]d=${today}#ann">day ${today}`));
  assert.match(views.seat(app.seatView('ann'), H), /<h2>Its days<\/h2>/);
  const bk = exportBackup(app.store, clock.t);
  assert.equal(verifyBackup(bk.text).ok, true, verifyBackup(bk.text).reason);
});

/* --- goal tickets (T144) --------------------------------------------------------------------------------- */
test('goal tickets on the page: the goal, each limit with its answer, and spent against budget; done by MCP answers by name', () => {
  const { app, as, clock } = rig();
  const goal = { text: 'a copy that stops is named', limits: ['no page in quiet hours', 'no test is deleted'], out: 'the drill script', budget: { hours: 4, tokens: 2000000 } };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'copies', worker: 'ann', check: { kind: 'review' }, reviewer: 'bob', goal }));
  const t = ok(app.api(as('ann'), 'GET', '/api/tickets/T1')).ticket;
  assert.deepEqual(t.goal.limits.map((l) => l.name), ['L1', 'L2']);
  assert.equal(t.goalBy, 'lead');
  let page = ticketPage(app, 'T1', clock.t);
  assert.match(page, /<span class="lab">Goal, set by lead<\/span><p><b>a copy that stops is named<\/b><\/p>/);
  assert.match(page, /<li><b>L1<\/b> no page in quiet hours<\/li><li><b>L2<\/b> no test is deleted<\/li>/);
  assert.match(page, /Out of scope: the drill script/);
  assert.match(page, /Budget: 4 h, 2,000,000 tokens/);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  const rpc = (args) => { const r = handle(app, as('ann'), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'muster_done', arguments: { id: 'T1', ...args } } }); return { isError: r.result.isError, body: JSON.parse(r.result.content[0].text) }; };
  const short = rpc({ evidence: 'named', answers: { L1: 'the quiet test passes' }, spent: { hours: 5 } });
  assert.equal(short.isError, true); assert.equal(short.body.code, 'unanswered'); assert.match(short.body.message, /L2/);
  assert.equal(rpc({ evidence: 'named', answers: { L1: 'the quiet test passes', L2: 'only additions under test/' }, spent: { hours: 5, tokens: 2500000 } }).isError, false);
  page = ticketPage(app, 'T1', clock.t);
  assert.match(page, /<li><b>L2<\/b> no test is deleted<div class="answer"><span class="lab">ann answers:<\/span> only additions under test\/<\/div><\/li>/);
  assert.match(page, /Spent 5 h of 4 h, 2,500,000 tokens of 2,000,000 tokens <span class="pill bad">over budget<\/span>/);
  assert.match(page, /marked done · named · answered 2 limits, spent 5 h/);
  // his own check card carries the same account, so he judges the limits where he decides
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'his', worker: 'ann', check: { kind: 'human' }, goal: { ...goal, budget: { hours: 2 } } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim', {}));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/done', { evidence: 'did it', answers: { L1: 'held', L2: 'held too' }, spent: { hours: 1.25 } }));
  const home = views.home(app.exceptions(), H);
  assert.match(home, /<span class="lab">ann answers:<\/span> held too<\/div>/);
  assert.match(home, /Spent 1\.25 h of 2 h<\/p>/);
  assert.doesNotMatch(home, /over budget/);
  // a goal ticket opened with no check is told who sets one, and of which kind
  const w = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'later', worker: 'ann', goal })).warning;
  assert.match(w, /has a goal and no check, so done is refused until its lead, the router or the human sets a review or human check/);
  const bk = exportBackup(app.store, clock.t);
  assert.equal(verifyBackup(bk.text).ok, true, verifyBackup(bk.text).reason);
});

/* --- his to-dos are numbered D, and a block that waits on him is seen (Michael, 2026-12-02) ------------------------ */
test('a to-do is numbered D and an ask A, from one counter, and he decides a D like an A', async () => {
  const { app, as } = rig();
  const t = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'needs him', worker: 'ann' })).ticket;
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t.id}/claim`, {}));
  const d = ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/ask`, { action: true, what: 'Put the key file in place' })).ticket.approval;
  assert.match(d.id, /^D[0-9]+$/);
  ok(app.api(H, 'POST', `/api/tickets/${t.id}/decide`, { approval: d.id, choice: 'Done' }));
  const a = ok(app.api(as('lead'), 'POST', `/api/tickets/${t.id}/ask`, { what: 'Ship it?', options: ['Yes', 'No'], recommend: 'Yes', against: 'It is not tested on the laptop.' })).ticket.approval;
  assert.match(a.id, /^A[0-9]+$/);
  assert.equal(Number(a.id.slice(1)), Number(d.id.slice(1)) + 1); // one counter
});

test('a block that names him is listed as blocked on him, and the seat is told to ask instead', async () => {
  const { app, as } = rig();
  for (const title of ['photos', 'his go', 'plain', 'not his', 'named only']) ok(app.api(as('lead'), 'POST', '/api/tickets', { title, worker: 'ann' }));
  for (const id of ['T1', 'T2', 'T3', 'T4', 'T5']) ok(app.api(as('ann'), 'POST', `/api/tickets/${id}/claim`, {}));
  const b1 = ok(app.api(as('ann'), 'POST', '/api/tickets/T1/block', { reason: 'Waits on boss: photos of the mount.' }));
  const b2 = ok(app.api(as('ann'), 'POST', '/api/tickets/T2/block', { reason: 'A run needs his go.' }));
  const b3 = ok(app.api(as('ann'), 'POST', '/api/tickets/T3/block', { reason: 'Waits on T9 landing first.' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T4/block', { reason: 'Live. Nothing here waits on you.' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T5/block', { reason: 'Waits on ESA: boss emailed them.' }));
  assert.match(b1.hint, /does not reach his short list/); assert.match(b2.hint, /ask/); assert.equal(b3.hint, undefined);
  const on = app.exceptions().blocked.filter((t) => t.onHim).map((t) => t.id);
  assert.deepEqual(on, ['T1', 'T2']);
  assert.match(views.home(app.exceptions(), H), /Blocked on you: a seat parked it waiting on you/);
});

test('a blocked ticket becomes an ask or a to-do straight from blocked, unless he holds it himself', async () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'key', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/block', { reason: 'Waits on boss making the key.' }));
  const d = ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'Make the upload key', why: 'Steps in note 3.' })).ticket;
  assert.equal(d.state, 'needs_human'); assert.match(d.approval.id, /^D/); assert.equal(d.blocked, null);
  // one he holds himself stays his to lift
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'held', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim', {}));
  ok(app.api(H, 'POST', '/api/tickets/T2/block', { reason: 'wait for me' })); // his own block is a hold only he lifts
  refused(app.api(as('lead'), 'POST', '/api/tickets/T2/ask', { what: 'go?', options: ['Yes', 'No'], recommend: 'Yes', against: 'x' }), 409, 'wrong_state');
  // a hold above the asker is not escaped by asking: the router stops ann's ticket, and ann cannot ask her way out
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'stopped', worker: 'ann' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/claim', {}));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/block', { reason: 'stop: wrong approach' }));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T3/ask', { what: 'may I go on?', options: ['Yes', 'No'] }), 409, 'wrong_state');
  assert.equal(app.S.tickets.get('T3').state, 'blocked');
});

test('a to-do card shows what waits on it, and when he marks it done those tickets hear it at once', async () => {
  const { app, as, sent, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the token file', worker: 'ann' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'needs the token', worker: 'bob', blockedBy: ['T1'] }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim', {}));
  const d = ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'Put the token file in place' })).ticket;
  assert.deepEqual(d.approval.options, ['Done', 'Not doing this', 'Find another way']);
  const c = app.exceptions().todo[0];
  assert.deepEqual(c.waitingOnThis.map((u) => u.id), ['T2']);
  assert.match(views.home(app.exceptions(), H), /Waiting on this: <a href="\/t\/T2">T2<\/a> needs the token/);
  await app.tick(); await app.deliver();
  const n = sent.dm.length;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: d.approval.id, choice: 'Done', note: 'it is in' }));
  clock.t += 10 * MIN; await app.tick(); await app.deliver();
  const got = sent.dm.slice(n);
  assert.ok(got.some((m) => m.to === 'bob' && /T2 .*waits on T1: boss did "Put the token file in place"/.test(m.text) && /it is in/.test(m.text)));
  assert.ok(got.some((m) => m.to === 'ann' && /Done/.test(m.text)));
  // "Find another way" goes back to the worker like any answer, and frees nothing
  const d2 = ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'Make the key' })).ticket;
  const m = sent.dm.length;
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: d2.approval.id, choice: 'Find another way', note: 'use the deploy key' }));
  clock.t += 10 * MIN; await app.tick(); await app.deliver();
  assert.ok(!sent.dm.slice(m).some((x) => x.to === 'bob'));
});

