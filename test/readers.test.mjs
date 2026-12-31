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
  assert.equal(ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, method: 'ran', evidence: 'green' })).ticket.state, 'checked_done');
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
  assert.ok(RULES >= 9, "readers arrived in rules 9");
  assert.notEqual(stateHash(s.S, 8), stateHash(s.S, 9));
  const b = exportBackup(s, at);
  assert.equal(verifyBackup(b.text).ok, true, verifyBackup(b.text).reason);
  // a ticket with no readers folds the same under both, so every record from before still verifies
  const plain = openStore(':memory:');
  plain.restoreAll({ tokens: [], drills: [], events: [log[0], { ...log[1], v: 8, fields: { ...log[1].fields, readers: undefined } }] });
  assert.equal(stateHash(plain.S, 8), stateHash(plain.S, 9));
});

test('the fresh reader\'s findings: a read after the check passed, no links, a reader never works it, a reviewer-reader told, null clears', () => {
  const { app, as } = rig();
  // 1: the read comes after the reviewer passed it, and after a close on the worker's word
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, method: 'ran', evidence: 'green' }));
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'my read, after the close' }));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'the worker after the close' }), 409, 'closed');
  refused(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'not a reader' }), 409, 'closed');
  // 2: a reader named on a closed ticket can then write its read
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat', 'dan'] } }));
  ok(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'named late, read late' }));
  // 4: notes, never links
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/link', { url: 'https://example.com/x' }), 409, 'closed');
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', readers: ['cat'] }));
  refused(app.api(as('cat'), 'POST', '/api/tickets/T2/link', { url: 'https://example.com/x' }), 403, 'role');
  // 3: a reader never works what it reads, and a seat that worked it is never its reader
  refused(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'), 409, 'reader_is_worker');
  assert.ok(!ok(app.api(as('cat'), 'GET', '/api/me')).claimable.some((t) => t.id === 'T2'), 'not offered to it either');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T2/reassign', { to: 'cat' }), 409, 'reader_is_worker');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { worker: 'cat' } }), 409, 'reader_is_worker');
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', project: 'alpha', worker: 'dan', readers: ['dan'] }), 409, 'reader_is_worker');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['ann'] } }), 409, 'reader_is_worker');
  // a seat that worked a ticket and was moved off it is still not its reader
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'moved', project: 'alpha', worker: 'eve' }));
  ok(app.api(as('eve'), 'POST', '/api/tickets/T3/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/reassign', { to: 'dan' }));
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { readers: ['eve'] } }), 409, 'reader_is_worker');
  // 5: a reviewer who is also a reader is told at done when the check is not a review
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'four', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['bob'], check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T4/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T4/done', { evidence: 'x' }));
  assert.ok(inbox(app, as, 'bob').some((i) => i.ticket === 'T4' && i.kind === 'read' && /done and ready/.test(i.text)));
  // 7: null clears readers, as it clears a reviewer; the seat page lists a seat's reads
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { readers: null } }));
  assert.deepEqual(app.S.tickets.get('T2').readers, []);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { readers: ['dan'] } }));
  assert.deepEqual(app.seatView('dan').reads.map((t) => t.id), ['T2']);
});
