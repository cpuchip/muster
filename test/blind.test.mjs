import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';

import { verifyBackup, exportBackup } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { handle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const HOUR = 3600 * 1000;

/* the router `lead`; ann works, bob reviews, cat and dan read, eve is a bystander */
function rig() {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp({ publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0 },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['dan', 'seat'], ['eve', 'seat']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, as };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); };
const notes = (app, who, id = 'T1') => ok(app.api(who, 'GET', `/api/tickets/${id}`)).events.filter((e) => e.kind === 'note');
const texts = (app, who, id) => notes(app, who, id).map((e) => [e.by, e.text]);
const started = (app, as) => {
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship it', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat', 'dan'], check: { kind: 'review' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'worker: built it' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc' }));
};

test('blind reads: each reader and the reviewer sees only its own sealed note until all are in, then everyone sees all', () => {
  const { app, as } = rig();
  started(app, as);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat: SECRET-CAT the edge at zero', read: true }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'bob: SECRET-BOB looking at it' }));
  // cat sees its own, not bob's; bob sees its own, not cat's; dan, ann and eve see that both are there, never the words
  assert.deepEqual(texts(app, as('cat')), [['ann', 'worker: built it'], ['cat', 'cat: SECRET-CAT the edge at zero'], ['bob', null]]);
  assert.deepEqual(texts(app, as('bob')), [['ann', 'worker: built it'], ['cat', null], ['bob', 'bob: SECRET-BOB looking at it']]);
  for (const n of ['dan', 'ann', 'eve', 'lead']) assert.deepEqual(texts(app, as(n)).map(([b, x]) => [b, x === null]), [['ann', false], ['cat', true], ['bob', true]], n);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/tickets/T1')).readsOpen, false);
  // he sees everything, always
  assert.deepEqual(texts(app, H).map(([, x]) => x === null), [false, false, false]);
  // nothing sealed reaches his cards or the router's summaries
  const seen = JSON.stringify(app.exceptions());
  assert.ok(!seen.includes('SECRET-'), 'no sealed words in the overview');
  // dan reads; the reviewer reports; then all open at once
  ok(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'dan: SECRET-DAN fine', read: true }));
  assert.deepEqual(texts(app, as('dan')).map(([, x]) => x === null), [false, true, true, false], 'still sealed: the reviewer has not reported');
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'the zero case' }));
  for (const n of ['ann', 'cat', 'dan', 'eve']) assert.ok(texts(app, as(n)).every(([, x]) => x !== null), n);
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/tickets/T1')).readsOpen, true);
});

test('the reads open when the ticket closes, 48 hours after done, or when he opens them; only a reader marks a read', () => {
  const { app, as, clock } = rig();
  started(app, as);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat read' }));
  assert.equal(notes(app, as('dan'))[1].text, null);
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'x', read: true }), 403, 'role');
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'x', read: 'yes' }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/open-reads'), 403, 'role');
  clock.t += 47 * HOUR;
  assert.equal(notes(app, as('dan'))[1].text, null, 'not yet at 47 hours');
  clock.t += 1 * HOUR;
  assert.equal(notes(app, as('dan'))[1].text, 'cat read', 'open at 48 hours');
  // a second ticket, opened by him
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/note', { text: 'early read' }));
  assert.equal(notes(app, as('eve'), 'T2')[0].text, null);
  ok(app.api(H, 'POST', '/api/tickets/T2/open-reads'));
  assert.equal(notes(app, as('eve'), 'T2')[0].text, 'early read');
  // a third, closed by its reviewer before any read: open, since it is closed
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/claim'));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T3/note', { text: 'reviewer, sealed while open' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/done', { evidence: 'x' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T3/check-result', { pass: true, evidence: 'ok' }));
  assert.equal(notes(app, as('eve'), 'T3')[0].text, 'reviewer, sealed while open');
  // the reviewer writes after the close (rules 10), and so does the reader; neither is sealed then
  ok(app.api(as('bob'), 'POST', '/api/tickets/T3/note', { text: 'a reviewer note after the close' }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/note', { text: 'a late read', read: true }));
  assert.deepEqual(notes(app, as('eve'), 'T3').map((e) => [e.text, !!e.sealed]), [['reviewer, sealed while open', true], ['a reviewer note after the close', false], ['a late read', false]]);
  refused(app.api(as('ann'), 'POST', '/api/tickets/T3/note', { text: 'the worker after the close' }), 409, 'closed');
});

test('a ticket with no readers seals nothing; the MCP carries read and the filter; rules 10 records verify', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', project: 'alpha', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'an open review note' }));
  assert.equal(notes(app, as('eve'))[0].text, 'an open review note');
  assert.equal(notes(app, as('eve'))[0].sealed, undefined);
  assert.equal(ok(app.api(as('eve'), 'GET', '/api/tickets/T1')).readsOpen, null);
  // through the MCP: a reader's read, and another seat's view of it
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  const call = (who, name, args) => handle(app, as(who), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const r = call('cat', 'muster_note', { id: 'T2', text: 'via mcp SECRET-MCP', read: true });
  assert.ok(!r.result.isError, JSON.stringify(r.result));
  const ev = JSON.parse(app.store.eventsOf('T2').filter((e) => e.kind === 'note').map((e) => JSON.stringify(e))[0]);
  assert.equal(ev.read, true); assert.equal(ev.sealed, true);
  const seen = call('eve', 'muster_ticket', { id: 'T2' });
  assert.ok(!JSON.stringify(seen).includes('SECRET-MCP'), 'the MCP view is sealed too');
  // the record
  assert.ok(RULES >= 10);
  const b = exportBackup(app.store, Date.now());
  assert.equal(verifyBackup(b.text).ok, true, verifyBackup(b.text).reason);
});

test('his ticket page marks the reads and offers to open them', async () => {
  const views = await import('../src/views.mjs');
  const { app, as } = rig();
  started(app, as);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'my read', read: true }));
  const page = () => views.ticket({ ...app.card(app.S.tickets.get('T1')), told: app.toldOf('T1') }, app.store.eventsOf('T1'), Date.now(), H);
  assert.match(page(), /its read, sealed from the others until the reads open · my read/);
  assert.match(page(), /Open the sealed reads now/);
  ok(app.api(H, 'POST', '/api/tickets/T1/open-reads'));
  assert.doesNotMatch(page(), /Open the sealed reads now/);
  assert.match(page(), /opened the sealed reads/);
});
