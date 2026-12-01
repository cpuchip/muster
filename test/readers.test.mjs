import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { openStore } from '../src/store.mjs';
import { verifyBackup, exportBackup, stateHash } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';

const H = { name: 'boss', role: 'human' };

/* a small board: the router `lead`, seats ann (works), bob (reviews), cat (reads); project alpha has no lead */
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
const inbox = (app, as, n) => ok(app.api(as(n), 'GET', '/api/inbox')).items;

test('a second reader writes on the ticket, is told when named and when the work is done, and never passes its check', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship it', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  const t1 = ok(app.api(as('cat'), 'GET', '/api/tickets/T1')).ticket;
  assert.deepEqual(t1.readers, ['cat']);
  assert.ok(inbox(app, as, 'cat').some((i) => i.kind === 'read' && /second read/.test(i.text)), 'named, so told');
  assert.deepEqual(ok(app.api(as('cat'), 'GET', '/api/me')).toRead.map((t) => t.id), ['T1']);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'my read: the edge case at zero is not handled' }));
  refused(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'not asked' }), 403, 'role');
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/set', { fields: { title: 'mine now' } }), 403, 'role');
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc' }));
  assert.ok(inbox(app, as, 'cat').some((i) => i.kind === 'read' && /done and ready for your second read/.test(i.text)), 'told when it is done');
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'looks fine' }), 403);
  assert.equal(ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'green' })).ticket.state, 'checked_done');
  // the ticket page names the reader
  const t = app.S.tickets.get('T1');
  const page = views.ticket({ ...app.card(t), told: app.toldOf('T1') }, app.store.eventsOf('T1'), Date.now(), H);
  assert.match(page, /<dt>Second readers<\/dt><dd><a href="\/s\/cat">cat<\/a><\/dd>/);
});

test('only the lead, the router or the human names readers, each a seat with a token, five at most; taking one off ends its say', () => {
  const { app, as } = rig();
  // a seat opening a ticket for itself names nobody to read it
  refused(app.api(as('ann'), 'POST', '/api/tickets', { title: 'mine', project: 'alpha', readers: ['cat'] }), 403, 'role');
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', worker: 'ann' }));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat'] } }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['ghost'] } }), 409, 'no_seat');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: 'cat' } }), 400);
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['ann', 'bob', 'cat', 'dan', 'lead', 'eve'] } }), 400); // six seats: one past the limit
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat', 'cat', 'dan'] } }));
  assert.deepEqual(app.S.tickets.get('T1').readers, ['cat', 'dan'], 'each name once');
  ok(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'a read' }));
  // naming the same readers again tells nobody twice
  const before = inbox(app, as, 'cat').filter((i) => i.kind === 'read').length;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat', 'dan'] } }));
  assert.equal(inbox(app, as, 'cat').filter((i) => i.kind === 'read').length, before);
  ok(app.api(H, 'POST', '/api/tickets/T1/set', { fields: { readers: [] } }));
  refused(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'too late' }), 403, 'role');
});

test('readers are rules 9: a record with them verifies, and a fingerprint taken the rules-8 way leaves them out', () => {
  const at = 1_900_000_000_000;
  const log = [
    { kind: 'project_set', project: { name: 'p', lead: null }, by: 'boss', role: 'human', at, v: 9 },
    { kind: 'open', ticket: 'T1', seq: 0, by: 'fore', role: 'foreman', at, selfOpened: false, v: 9,
      fields: { title: 'x', why: '', project: 'p', labels: [], owner: 'fore', worker: null, reviewer: null, readers: ['cat'], check: null, blockedBy: [], parent: null } },
  ];
  const s = openStore(':memory:');
  s.restoreAll({ tokens: [], drills: [], events: log });
  assert.deepEqual(s.S.tickets.get('T1').readers, ['cat']);
  assert.equal(RULES, 9);
  assert.notEqual(stateHash(s.S, 8), stateHash(s.S, 9));
  const b = exportBackup(s, at);
  assert.equal(verifyBackup(b.text).ok, true, verifyBackup(b.text).reason);
  // a ticket with no readers folds the same under both, so every record from before still verifies
  const plain = openStore(':memory:');
  plain.restoreAll({ tokens: [], drills: [], events: [log[0], { ...log[1], v: 8, fields: { ...log[1].fields, readers: undefined } }] });
  assert.equal(stateHash(plain.S, 8), stateHash(plain.S, 9));
});
