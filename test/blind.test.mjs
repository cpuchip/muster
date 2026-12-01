import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { verifyBackup, exportBackup } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { handle } from '../src/mcp.mjs';

const H = { name: 'boss', role: 'human' };
const HOUR = 3600 * 1000;

/* the router `lead`; ann works, bob reviews, cat and dan read, eve is a bystander, pl leads project beta */
function rig() {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const app = makeApp({ publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0 },
    { now: () => clock.t, fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['dan', 'seat'], ['eve', 'seat'], ['pl', 'seat']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'beta', lead: 'pl' }).status, 200);
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, as };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); };
const get = (app, who, id = 'T1') => ok(app.api(who, 'GET', `/api/tickets/${id}`));
const notes = (app, who, id = 'T1') => get(app, who, id).events.filter((e) => e.kind === 'note');
const words = (app, who, id = 'T1') => notes(app, who, id).map((e) => e.text);
const blindOne = (app, as, extra = {}) => {
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'ship it', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat', 'dan'], blind: true, check: { kind: 'review' }, ...extra }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'commit abc' }));
};

test('blind is a choice: readers alone seal nothing; only the lead, the router or he makes a ticket blind', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'an open read', read: true }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'an open review note' }));
  assert.deepEqual(words(app, as('eve')), ['an open read', 'an open review note']);
  assert.ok(app.store.eventsOf('T1').every((e) => !e.sealed), 'nothing is recorded as sealed on a ticket that is not blind');
  assert.equal(get(app, as('eve')).readsOpen, null);
  refused(app.api(as('ann'), 'POST', '/api/tickets', { title: 'mine', project: 'alpha', blind: true }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { blind: 'yes' } }), 400);
  refused(app.api(H, 'POST', '/api/tickets/T1/open-reads'), 400, 'bad_request');
});

test('on a blind ticket: reads first, sealed from one another; the verdict comes only after they open', async () => {
  const { app, as } = rig();
  blindOne(app, as);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'SECRET-CAT read', read: true }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat: a plain note, not its read' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'SECRET-BOB working note' }));
  assert.deepEqual(words(app, as('cat')), ['SECRET-CAT read', 'cat: a plain note, not its read', null]);
  assert.deepEqual(words(app, as('dan')), [null, 'cat: a plain note, not its read', null]);
  assert.deepEqual(words(app, as('bob')), [null, 'cat: a plain note, not its read', 'SECRET-BOB working note']);
  assert.deepEqual(words(app, as('ann')), [null, 'cat: a plain note, not its read', 'SECRET-BOB working note'], 'the worker keeps the reviewer\'s word');
  assert.deepEqual(words(app, H), ['SECRET-CAT read', 'cat: a plain note, not its read', 'SECRET-BOB working note']);
  assert.ok(!JSON.stringify(app.exceptions()).includes('SECRET-'), 'nothing sealed on the overview');
  // while sealed: no files from a reader or the reviewer, no link from the reviewer, and no verdict yet
  const file = { name: 'r.md', type: 'text/markdown', data: Buffer.from('my read as a file').toString('base64') };
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/attach', file), 409, 'blind');
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/attach', file), 409, 'blind');
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/link', { url: 'https://example.com/my-findings' }), 409, 'blind');
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/attach', file)); // the worker's files are not a read
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'too soon' }), 409, 'blind');
  // the reviewer marks its read; dan reads; all are in
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'SECRET-BOB review: the zero case', read: true }));
  assert.equal(words(app, as('ann'))[3], 'SECRET-BOB review: the zero case', 'a reviewer\'s read is sealed from readers only... ');
  assert.equal(words(app, as('dan'))[3], null);
  ok(app.api(as('dan'), 'POST', '/api/tickets/T1/note', { text: 'dan read', read: true }));
  assert.equal(get(app, as('eve')).readsOpen, true);
  await app.tick();
  assert.equal(app.S.tickets.get('T1').readsOpened, true);
  assert.deepEqual(app.store.eventsOf('T1').filter((e) => e.kind === 'reads_open').map((e) => e.why), ['all in']);
  assert.ok(words(app, as('eve')).every((x) => x !== null));
  // now the verdict, which everyone may read
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'the zero case' }));
  assert.equal(get(app, as('cat')).ticket.lastCheck.evidence, 'the zero case');
  // opened stays open: a new reader named seals nothing again
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat', 'dan', 'eve'] } }));
  await app.tick();
  assert.ok(words(app, as('ann')).every((x) => x !== null));
});

test('the round: made blind before readers is not opened early; dropping a reader keeps the reads; an old round stays open', async () => {
  const { app, as, clock } = rig();
  // blind first, readers later: nothing sealed yet, so the board opens nothing
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', worker: 'ann', reviewer: 'bob', blind: true, check: { kind: 'review' } }));
  clock.t += 60_000; await app.tick();
  assert.equal(app.S.tickets.get('T1').readsOpened, undefined);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat', 'dan'] } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat read', read: true }));
  clock.t += 60_000; await app.tick();
  assert.equal(words(app, as('dan'))[0], null, 'sealed: readers named after blind still read blind');
  // dan never answers and is taken off: cat's read still counts
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/note', { text: 'bob read', read: true }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { readers: ['cat'] } }));
  clock.t += 60_000; await app.tick();
  assert.equal(app.store.eventsOf('T1').find((e) => e.kind === 'reads_open').why, 'all in');
  // a new round: what round one showed is never sealed again; round two's read is
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { blind: false } }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { blind: true } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat, round two', read: true }));
  assert.deepEqual(words(app, as('eve')), ['cat read', 'bob read', null]);
});

test('the reads open at the close, 48 hours after done (or after a round that began on done work), with no reader left, or by his hand', async () => {
  const { app, as, clock } = rig();
  blindOne(app, as);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T1/note', { text: 'cat read', read: true }));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'x', read: true }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/open-reads'), 403, 'role');
  clock.t += 47 * HOUR; await app.tick();
  assert.equal(words(app, as('dan'))[0], null, 'not yet at 47 hours');
  clock.t += HOUR; await app.tick();
  assert.equal(words(app, as('dan'))[0], 'cat read');
  assert.equal(app.store.eventsOf('T1').find((e) => e.kind === 'reads_open').why, '48 hours after done');
  // a ticket done first and made blind after: 48 hours from the round's start
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', worker: 'ann', reviewer: 'bob', check: { kind: 'review' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/done', { evidence: 'x' }));
  clock.t += 10 * HOUR;
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { readers: ['cat'], blind: true } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/note', { text: 'late read', read: true }));
  clock.t += 47 * HOUR; await app.tick();
  assert.equal(words(app, as('eve'), 'T2')[0], null);
  clock.t += HOUR; await app.tick();
  assert.equal(words(app, as('eve'), 'T2')[0], 'late read');
  // he opens them, with his reason kept
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], blind: true, check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/note', { text: 'early read', read: true }));
  ok(app.api(H, 'POST', '/api/tickets/T3/open-reads', { why: 'I want them now' }));
  assert.equal(words(app, as('eve'), 'T3')[0], 'early read');
  assert.equal(app.store.eventsOf('T3').find((e) => e.kind === 'reads_open').why, 'I want them now');
  // no reader left: the tick opens what was sealed
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'four', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], blind: true, check: { kind: 'review' } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T4/note', { text: 'a read', read: true }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T4/set', { fields: { readers: null } }));
  await app.tick();
  assert.equal(words(app, as('eve'), 'T4')[0], 'a read');
  // closed (by the human, since the reviewer waits): open, and the reviewer may still write on it
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'five', project: 'alpha', worker: 'ann', reviewer: 'bob', readers: ['cat'], blind: true, check: { kind: 'review' } }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T5/note', { text: 'review, sealed while open' }));
  ok(app.api(H, 'POST', '/api/tickets/T5/cancel', { reason: 'not needed' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T5/note', { text: 'a reviewer note after the close' }));
  assert.deepEqual(words(app, as('cat'), 'T5'), ['review, sealed while open', 'a reviewer note after the close']);
});

test('a lead who reads still steers in the open; the MCP carries read and the seal; his page; rules 10 records verify', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'beta work', project: 'beta', worker: 'ann', reviewer: 'bob', readers: ['pl'], blind: true, check: { kind: 'review' } }));
  ok(app.api(as('pl'), 'POST', '/api/tickets/T1/note', { text: 'use the v2 api' }));
  assert.deepEqual(words(app, as('ann')), ['use the v2 api'], 'steering is not a read, so it is not sealed');
  const call = (who, name, args) => handle(app, as(who), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.ok(!call('pl', 'muster_note', { id: 'T1', text: 'SECRET-MCP my read', read: true }).result.isError);
  assert.equal(app.store.eventsOf('T1').filter((e) => e.kind === 'note').at(-1).sealed, true);
  assert.ok(!JSON.stringify(call('eve', 'muster_ticket', { id: 'T1' })).includes('SECRET-MCP'));
  const page = () => views.ticket({ ...app.card(app.S.tickets.get('T1')), told: app.toldOf('T1') }, app.store.eventsOf('T1'), Date.now(), H);
  assert.match(page(), /its read, sealed from the others until the reads open · SECRET-MCP my read/);
  assert.match(page(), /\(blind reads\)/);
  assert.match(page(), /Open the sealed reads now/);
  ok(app.api(H, 'POST', '/api/tickets/T1/open-reads'));
  assert.doesNotMatch(page(), /Open the sealed reads now/);
  assert.ok(RULES >= 10);
  const b = exportBackup(app.store, Date.now());
  assert.equal(verifyBackup(b.text).ok, true, verifyBackup(b.text).reason);
});
