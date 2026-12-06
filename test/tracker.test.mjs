/* tracker.test.mjs: the board read like an issue tracker (epic T242): the ask on every card (T243 to T247 are its
 * children). Each rule here was written as a test and seen to fail before it was built. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openStore } from '../src/store.mjs';
import { verifyBackup, restoreBackup, exportBackup, stateHash, canonical } from '../src/backup.mjs';
import { RULES } from '../src/state.mjs';
import { makeApp } from '../src/app.mjs';
import { makeServer } from '../src/server.mjs';
import * as views from '../src/views.mjs';

const H = { name: 'boss', role: 'human' };
const ASK = { what: 'publish to the public site?', options: ['Yes', 'No'], recommend: 'Yes', against: 'it cannot be unpublished' };

/* a board with no pager and no room; the foreman's token is named lead; project beta's lead is bob */
function rig(cfg = {}) {
  const clock = { t: Date.UTC(2030, 0, 1, 12, 0, 0) };
  const forge = { calls: 0, answer: { status: 404, body: null } }; // the forge, asked by the board's commit and ci checks
  const app = makeApp({ publicUrl: 'http://board.example:8150', wakeSettleSeconds: 0, forge: { api: 'https://forge.example' }, ...cfg },
    { now: () => clock.t, fetch: async (url) => { if (String(url).startsWith('https://forge.example')) forge.calls += 1; const a = forge.answer; return { ok: a.status === 200, status: a.status, json: async () => a.body }; }, log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r] of [['lead', 'foreman'], ['ann', 'seat'], ['bob', 'seat'], ['cat', 'seat'], ['drill', 'reporter']]) tok[n] = app.store.tokens.mint(n, r, clock.t);
  for (const [name, lead] of [['alpha', null], ['beta', 'bob']]) assert.equal(app.api(H, 'POST', '/api/projects', { name, lead }).status, 200);
  const as = (n) => app.store.tokens.verify(tok[n]);
  views.setRefs(app.refHref);
  return { app, clock, as, tok, forge };
}
const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const refused = (r, status, code) => { assert.equal(r.status, status, JSON.stringify(r.body)); if (code) assert.equal(r.body.code, code); return r.body; };
const home = (app) => { views.setRefs(app.refHref); views.setForge?.(app.forgeWeb); return views.home(app.exceptions(), H); };
const page = (app, id) => { views.setRefs(app.refHref); views.setForge?.(app.forgeWeb); return views.ticket({ ...app.card(app.S.tickets.get(id)), told: app.toldOf(id) }, app.store.eventsOf(id), app.exceptions().at, H); };

/* --- T243: epics -------------------------------------------------------------------------------- */

test('T243: an epic is opened or set by those who set fields, and is named E with its own number; T stays its id', () => {
  const { app, as } = rig();
  const e = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'tracker', project: 'alpha', epic: true, check: { kind: 'human' } })).ticket;
  assert.equal(e.id, 'T1'); assert.equal(e.epic, true);
  const plain = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', project: 'alpha' })).ticket;
  assert.equal(plain.epic, false);
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', epic: 'yes' }), 400, 'bad_request');
  // set by the lead, the router or the human, as any field; never by a seat that only works it
  refused(app.api(as('ann'), 'POST', '/api/tickets/T2/set', { fields: { epic: true } }), 403, 'role');
  ok(app.api(as('bob'), 'POST', '/api/tickets', { title: 'beta work', project: 'beta' })); // T3, bob leads beta
  ok(app.api(as('bob'), 'POST', '/api/tickets/T3/set', { fields: { epic: true } }));
  // E1 reads T1 wherever a ticket is named; the record keeps the T id
  assert.equal(ok(app.api(as('ann'), 'GET', '/api/tickets/E1')).ticket.id, 'T1');
  const c = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child', project: 'alpha', parent: 'E1', blockedBy: ['E3'] })).ticket;
  assert.equal(c.parent, 'T1'); assert.deepEqual(c.blockedBy, ['T3']);
  assert.deepEqual(app.store.eventsOf(c.id)[0].fields.parent, 'T1');
  ok(app.api(as('lead'), 'POST', `/api/tickets/${c.id}/set`, { fields: { parent: 'E3' } }));
  assert.equal(app.S.tickets.get(c.id).parent, 'T3');
  ok(app.api(as('lead'), 'POST', '/api/tickets/E1/note', { text: 'a note through its E name' }));
  // an E naming a ticket that is not an epic is refused plainly, wherever it is given
  assert.match(refused(app.api(as('ann'), 'GET', '/api/tickets/E2'), 404, 'not_epic').message, /T2 is not an epic/);
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', parent: 'E2' }), 400, 'bad_request').message, /T2 is not an epic/);
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', blockedBy: ['T1', 'E2'] }), 400, 'bad_request').message, /T2 is not an epic/);
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', parent: 'E99' }), 400, 'bad_request');
  refused(app.api(as('ann'), 'GET', '/api/tickets/E99'), 404, 'no_ticket');
  // a token limited to its own tickets learns nothing from an E of a ticket it cannot see
  const own = app.store.tokens.mint('dan', 'seat', Date.now(), { scope: 'own' });
  refused(app.api(app.store.tokens.verify(own), 'GET', '/api/tickets/E2'), 404, 'no_ticket');
  // a day's journal names its tickets by either name
  ok(app.api(as('ann'), 'PUT', '/api/days/2030-01-01', { journals: [{ title: 'j', text: 'worked the epic', tickets: ['E1'] }] }));
  assert.deepEqual(app.S.days.get('ann/2030-01-01').journals[0].tickets, ['T1']);
});

test('T243: done on an epic is refused while a child is open, by every door that closes it', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic', project: 'alpha', epic: true, worker: 'ann', check: { kind: 'review' }, reviewer: 'bob' })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child one', project: 'alpha', parent: 'E1', worker: 'cat', check: { kind: 'human' } })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child two', project: 'alpha', parent: 'T1', check: { kind: 'human' } })); // T3
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  const r = refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'all of it' }), 409, 'open_children');
  assert.match(r.message, /T2, T3/);
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/done', { evidence: 'one' }));
  assert.match(refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', {}), 409, 'open_children').message, /T2, T3/); // done, not yet checked: still open
  ok(app.api(H, 'POST', '/api/tickets/T2/check-result', { pass: true }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'not needed' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'all of it' }));
  // a child opened while the epic waits on its check: the check cannot pass it until that child closes
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'late child', project: 'alpha', parent: 'E1', check: { kind: 'human' } })); // T4
  assert.match(refused(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'fine' }), 409, 'open_children').message, /T4/);
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: false, evidence: 'T4 is open' })); // sending it back is never refused
  ok(app.api(as('lead'), 'POST', '/api/tickets/T4/cancel', { reason: 'folded in' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'all of it' }));
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/check-result', { pass: true, evidence: 'fine' }));
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
  // no open child is put under a closed epic, and a done ticket with open children is not made an epic
  refused(app.api(as('lead'), 'POST', '/api/tickets', { title: 'after', project: 'alpha', parent: 'E1' }), 400, 'bad_request');
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'parent', project: 'alpha', worker: 'cat', check: { kind: 'human' } })); // T5
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'its child', project: 'alpha', parent: 'T5' })); // T6
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T5/done', { evidence: 'x' }));
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T5/set', { fields: { epic: true } }), 409, 'open_children').message, /T6/);
  // the other doors: an epic is not unmade over open children, a child is not reopened under it while it is closed,
  // and cancel, fail and a decision that ends it close it over them only by naming them
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic two', project: 'alpha', epic: true, worker: 'ann', check: { kind: 'human' } })); // T7
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'its child', project: 'alpha', parent: 'E7' })); // T8
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T7/set', { fields: { epic: false } }), 409, 'open_children').message, /T8/);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T7/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T7/ask', ASK));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T7/promote', { approval: 'A1' }));
  assert.deepEqual(ok(app.api(H, 'POST', '/api/tickets/T7/decide', { approval: 'A1', choice: 'No', ends: true })).ticket.leftOpen, ['T8']);
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic three', project: 'alpha', epic: true })); // T9
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'its child', project: 'alpha', parent: 'E9' })); // T10
  assert.deepEqual(ok(app.api(as('lead'), 'POST', '/api/tickets/T9/fail', { reason: 'no' })).ticket.leftOpen, ['T10']);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T10/cancel', { reason: 'with it' }));
  assert.equal(refused(app.api(H, 'POST', '/api/tickets/T10/reopen', {}), 409, 'parent_closed').code, 'parent_closed');
});

test('T243: an epic on a commit check whose pass waits on an open child does not have the forge asked every tick', async () => {
  const { app, as, clock, forge } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic', project: 'alpha', epic: true, worker: 'ann', check: { kind: 'commit', repo: 'o/r', branch: 'main', commit: 'abc1234' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'pushed' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'late child', project: 'alpha', parent: 'E1' }));
  forge.answer = { status: 200, body: { status: 'ahead' } };
  for (let i = 0; i < 4; i++) { await app.tick(); clock.t += 10 * 1000; }
  assert.equal(app.S.tickets.get('T1').state, 'claimed_done'); // refused: the child is open
  assert.equal(forge.calls, 1); // and asked again on its gap, not every tick
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/cancel', { reason: 'not needed' }));
  clock.t += 5 * 60 * 1000; await app.tick();
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
});

test('T243: an epic reads as E on cards and pages, links as E in text, and its page shows its goal, its children and progress', () => {
  const { app, as } = rig();
  const G = { text: 'every ticket reads like an issue', limits: ['old refs still work'], out: '', budget: { hours: 10 } };
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the tracker', project: 'alpha', epic: true, goal: G, check: { kind: 'human' }, worker: 'ann' })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'first child', project: 'alpha', parent: 'E1', worker: 'cat', check: { kind: 'human' } })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'second child', project: 'alpha', parent: 'E1' })); // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'dropped' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'not an epic', project: 'alpha', why: 'see E1, and E4 is no epic, T2 too' })); // T4
  const p = page(app, 'T1');
  assert.match(p, /<span class="num">E1<\/span>/);
  assert.match(p, /every ticket reads like an issue/); // its goal
  assert.match(p, /Children \(1 of 2 closed\)/);
  assert.match(p, /href="\/t\/T2">T2<\/a> first child<\/span><span class="pill[^"]*">queued, with cat<\/span>/);
  assert.match(p, /href="\/t\/T3">T3<\/a> second child[\s\S]*?canceled/);
  const four = page(app, 'T4');
  assert.match(four, /see <a class="ref" href="\/t\/T1">E1<\/a>, and E4 is no epic, <a class="ref" href="\/t\/T2">T2<\/a> too/);
  assert.match(page(app, 'T2'), /Parent<\/dt><dd><a href="\/t\/T1">E1<\/a> the tracker/);
  // the card on his page and a row in a list say E1
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK));
  ok(app.api(as('lead'), 'POST', '/api/tickets/E1/promote', { approval: 'A1' }));
  assert.match(home(app), />E1 · ask A1<\/a>/);
  assert.match(views.tickets([...app.S.tickets.values()].map((t) => app.brief(t)), app.exceptions().at, { q: 'e1', s: '', project: '', seat: '' }, H), /<a href="\/t\/T1">E1<\/a> the tracker/);
});

test('T243: his browser opens an epic at /t/E1, and the E of a ticket that is not an epic says so', async () => {
  const s = makeServer({ db: ':memory:', backupDir: null }, { log: () => {} });
  const app = s.app;
  app.store.tokens.mint('lead', 'foreman');
  assert.equal(app.api(H, 'POST', '/api/projects', { name: 'alpha', lead: null }).status, 200);
  ok(app.api(H, 'POST', '/api/tickets', { title: 'the epic', project: 'alpha', epic: true }));
  ok(app.api(H, 'POST', '/api/tickets', { title: 'not one', project: 'alpha' }));
  const code = app.store.human.signinCode(H.name);
  const a = await s.listen(0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${a.port}`;
    const si = await fetch(base + '/signin', { method: 'POST', body: 'code=' + code, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
    const cookie = si.headers.get('set-cookie').split(';')[0];
    const get = async (p) => { const r = await fetch(base + p, { headers: { Cookie: cookie } }); return { status: r.status, text: await r.text() }; };
    const e1 = await get('/t/E1');
    assert.equal(e1.status, 200); assert.match(e1.text, /<title>E1 the epic<\/title>/);
    assert.equal((await get('/t/T1')).status, 200);
    const e2 = await get('/t/E2');
    assert.equal(e2.status, 404); assert.match(e2.text, /T2 is not an epic/);
  } finally { await s.close(); }
});

/* --- T246: typed links between tickets --------------------------------------------------------- */

test('T246: a ticket relates to others and may duplicate one, named by T or E, set by those who set fields', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', project: 'alpha' })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the epic', project: 'alpha', epic: true })); // T2
  const t3 = ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', project: 'alpha', relates: ['T1', 'E2', 'T1'], duplicates: 'E2' })).ticket;
  assert.deepEqual(t3.relates, ['T1', 'T2']); assert.equal(t3.duplicates, 'T2');
  assert.deepEqual(app.store.eventsOf('T3')[0].fields.relates, ['T1', 'T2']); // the record keeps the T ids
  // a seat opening for itself may name them, as it may name what blocks it
  assert.deepEqual(ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'mine', project: 'alpha', relates: ['T1'] })).ticket.relates, ['T1']); // T4
  // refused plainly: itself, the E of a ticket that is not an epic, one that does not exist, a malformed list
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: ['T3'] } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { duplicates: 'T3' } }), 400, 'bad_request');
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: ['E1'] } }), 400, 'bad_request').message, /T1 is not an epic/);
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { duplicates: 'E1' } }), 400, 'bad_request').message, /T1 is not an epic/);
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: ['T99'] } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: 'T1' } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: Array.from({ length: 21 }, () => 'T1') } }), 400, 'bad_request');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { duplicates: ['T1'] } }), 400, 'bad_request');
  // set as any field: the lead, the router or the human; not the worker of it
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { worker: 'ann' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T3/claim'));
  refused(app.api(as('ann'), 'POST', '/api/tickets/T3/set', { fields: { relates: ['T1'] } }), 403, 'role');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { relates: [], duplicates: null } }));
  assert.deepEqual(app.S.tickets.get('T3').relates, []); assert.equal(app.S.tickets.get('T3').duplicates, null);
});

test('T246: the ticket page shows every link both ways (blocks is blockedBy read from the blocker), and a card shows them in short', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the blocker', project: 'alpha', worker: 'ann', check: { kind: 'human' } })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the epic', project: 'alpha', epic: true })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'waits on it', project: 'alpha', blockedBy: ['T1'], parent: 'E2' })); // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a cousin', project: 'alpha', relates: ['T1'] })); // T4
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a copy', project: 'alpha', duplicates: 'T1' })); // T5
  const p1 = page(app, 'T1');
  assert.match(p1, /<dt>Blocks<\/dt><dd><a href="\/t\/T3">T3<\/a> waits on it/);
  assert.match(p1, /<dt>Relates to<\/dt><dd><a href="\/t\/T4">T4<\/a> a cousin/); // T4 named T1: it shows on T1 too
  assert.match(p1, /<dt>Duplicated by<\/dt><dd><a href="\/t\/T5">T5<\/a> a copy/);
  const p3 = page(app, 'T3');
  assert.match(p3, /<dt>Blocked by<\/dt><dd><a href="\/t\/T1">T1<\/a> the blocker/);
  assert.match(page(app, 'T4'), /<dt>Relates to<\/dt><dd><a href="\/t\/T1">T1<\/a> the blocker/);
  assert.match(page(app, 'T5'), /<dt>Duplicates<\/dt><dd><a href="\/t\/T1">T1<\/a> the blocker/);
  // his card for T1, in short: what it blocks, what it relates to, what duplicates it
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  const card = home(app).match(/<article class="card yours"[^>]*data-path="\/api\/tickets\/T1\/check-result">[\s\S]*?<\/article>/)[0];
  assert.match(card, /<span class="tlinks[^"]*">blocks <a href="\/t\/T3">T3<\/a> · relates <a href="\/t\/T4">T4<\/a> · duplicated by <a href="\/t\/T5">T5<\/a><\/span>/);
  // and the card of a child names its epic
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { blockedBy: [], worker: 'cat', check: { kind: 'human' } } }));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/claim'));
  ok(app.api(as('cat'), 'POST', '/api/tickets/T3/done', { evidence: 'x' }));
  assert.match(home(app).match(/<article class="card yours"[^>]*data-path="\/api\/tickets\/T3\/check-result">[\s\S]*?<\/article>/)[0], /<span class="tlinks[^"]*">part of <a href="\/t\/T2">E2<\/a><\/span>/);
});

/* --- T247: repo links -------------------------------------------------------------------------- */

test('T247: a ticket names its repo as owner/name, set as any field is; a bad name is refused', () => {
  const { app, as } = rig();
  assert.equal(ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', repo: 'cpuchip/muster' })).ticket.repo, 'cpuchip/muster');
  assert.equal(ok(app.api(as('ann'), 'POST', '/api/tickets', { title: 'mine', project: 'alpha', repo: 'o/r.js' })).ticket.repo, 'o/r.js'); // T2: a seat names it on its own
  for (const bad of ['muster', 'a/b/c', '../x', 'o/r x', '-o/r', 'o/' + 'r'.repeat(140), 7]) refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { repo: bad } }), 400, 'bad_request');
  refused(app.api(as('ann'), 'POST', '/api/tickets/T2/set', { fields: { repo: 'o/other' } }), 403, 'role');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { repo: null } }));
  assert.equal(ok(app.api(as('lead'), 'GET', '/api/tickets/T1')).ticket.repo, null);
});

test('T247: commit SHAs and PR numbers on a ticket with a repo link to its forge; with no forge address they stay text', () => {
  const run = (forge) => {
    const { app, as } = rig({ forge });
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', repo: 'cpuchip/muster', why: 'Fix from abc1234f, see PR #12 and PR 7 and #9; pull 3 files is not one.' }));
    ok(app.api(as('lead'), 'POST', '/api/tickets/T1/note', { text: 'Landed `0123abcd`; also 5628f90 on main. Not 1234567 (a number), not deadbeef0x, not a sha256 ' + 'ab12'.repeat(16) + ', not https://x.example/commit/abc1234f, and it\'s fine.' }));
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'no repo', project: 'alpha', why: 'abc1234f and PR #12' }));
    return { p1: page(app, 'T1'), p2: page(app, 'T2'), forgeWeb: app.forgeWeb };
  };
  const gh = run({}); // a forge set with GitHub's own API: its web address is GitHub's
  assert.equal(gh.forgeWeb, 'https://github.com');
  assert.match(gh.p1, /Fix from <a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/commit\/abc1234f" rel="noreferrer noopener">abc1234f<\/a>/);
  assert.match(gh.p1, /see <a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/pull\/12" rel="noreferrer noopener">PR #12<\/a> and <a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/pull\/7" rel="noreferrer noopener">PR 7<\/a> and <a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/pull\/9" rel="noreferrer noopener">#9<\/a>; pull 3 files is not one\./);
  assert.match(gh.p1, /Landed <code><a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/commit\/0123abcd" rel="noreferrer noopener">0123abcd<\/a><\/code>; also <a class="ref" href="https:\/\/github\.com\/cpuchip\/muster\/commit\/5628f90"/);
  assert.match(gh.p1, /Not 1234567 \(a number\), not deadbeef0x, not a sha256 (ab12){16}, not https:\/\/x\.example\/commit\/abc1234f, and it&#39;s fine\./);
  assert.match(gh.p1, /<dt>Repo<\/dt><dd><a href="https:\/\/github\.com\/cpuchip\/muster" rel="noreferrer noopener">cpuchip\/muster<\/a><\/dd>/);
  assert.doesNotMatch(gh.p2, /github\.com\/[^"]*\/(commit|pull)\//); // a ticket with no repo links nothing
  const own = run({ api: 'https://forge.example', web: 'https://git.example/' }); // an operator's own forge, its address given
  assert.match(own.p1, /href="https:\/\/git\.example\/cpuchip\/muster\/commit\/abc1234f"/);
  const none = run({ api: 'https://forge.example' }); // its API given and no web address: text, never a guess
  assert.equal(none.forgeWeb, null);
  assert.doesNotMatch(none.p1, /\/commit\/abc1234f"/);
  assert.match(none.p1, /Fix from abc1234f, see PR #12/);
  assert.match(none.p1, /<dt>Repo<\/dt><dd>cpuchip\/muster<\/dd>/);
  const nothing = run(undefined); // no forge set at all
  assert.equal(nothing.forgeWeb, null);
  assert.doesNotMatch(nothing.p1, /href="[^"]*\/(commit|pull)\//);
  // a web address that is not one stops the board at start, as a bad quietHours does
  assert.throws(() => rig({ forge: { web: 'javascript:alert(1)' } }), /forge\.web/);
});

/* --- T245: several open asks on one ticket ----------------------------------------------------- */

const FIX = new URL('./fixtures/', import.meta.url);
test('T245: an old single-ask history (a rules-10 backup written by 5628f90) verifies, restores, and every ticket reads as it did', () => {
  const text = readFileSync(new URL('rules10-asks.jsonl', FIX), 'utf8');
  const was = JSON.parse(readFileSync(new URL('rules10-asks.read.json', FIX), 'utf8'));
  const v = verifyBackup(text);
  assert.equal(v.ok, true, v.reason);
  const store = openStore(':memory:');
  assert.equal(restoreBackup(text, store).ok, true);
  const app = makeApp({ db: ':memory:' }, { now: () => Date.UTC(2030, 0, 1, 14), log: () => {} });
  for (const [id, before] of Object.entries(was)) {
    const t = store.S.tickets.get(id);
    const f = { state: t.state, approval: t.approval, decisions: t.decisions, withdrawn: t.withdrawn, hold: t.hold, blocked: t.blocked };
    assert.deepEqual(f, { state: before.state, approval: before.approval, decisions: before.decisions, withdrawn: before.withdrawn, hold: before.hold, blocked: before.blocked }, id);
    assert.deepEqual(t.lease && { n: t.lease.n, holder: t.lease.holder, expires: t.lease.expires }, before.lease, id + ' lease');
    // in the new shape: the one open ask is the one ask in asks, and a ticket with none holds no asks at all
    assert.deepEqual(t.asks, t.approval ? [t.approval] : undefined, id + ' asks');
    assert.equal(t.heldAfter, undefined, id + ' heldAfter');
    assert.equal(t.dropped, undefined, id + ' dropped'); assert.equal(t.leftOpen, undefined, id + ' leftOpen');
  }
  void app;
});

test('rules 10: a history that closes and reopens tickets over open asks (cancel, fail, ends, reopen) folds as it did', () => {
  // written by 5628f90: every ticket here is as that code folded it, field for field
  const text = readFileSync(new URL('rules10-closing.jsonl', FIX), 'utf8');
  const was = JSON.parse(readFileSync(new URL('rules10-closing.tickets.json', FIX), 'utf8'));
  const kinds = new Set(text.split('\n').filter(Boolean).map((l) => JSON.parse(l).e?.kind));
  for (const k of ['cancel', 'fail', 'reopen', 'decide_approval']) assert.ok(kinds.has(k), k);
  assert.ok(text.includes('"ends":true'));
  assert.equal(verifyBackup(text).ok, true);
  const store = openStore(':memory:');
  assert.equal(restoreBackup(text, store).ok, true);
  assert.equal(store.S.tickets.size, Object.keys(was).length);
  for (const [id, before] of Object.entries(was)) {
    const t = store.S.tickets.get(id);
    // no ask is open on any of them now, so the ticket holds what it held, and nothing it was not given
    assert.equal(canonical(t), canonical(before), id);
    assert.equal(t.dropped, undefined, id + ' dropped'); assert.equal(t.leftOpen, undefined, id + ' leftOpen');
    assert.equal(t.asks, undefined, id + ' asks'); assert.equal(t.heldAfter, undefined, id + ' heldAfter');
  }
});

test('T245: a ticket holds several open asks, each with its own id, options and stage; deciding one leaves the others open', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two questions', project: 'beta', worker: 'ann', check: { kind: 'human' } })); // T1, bob leads beta
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  const shape = Object.keys(app.S.tickets.get('T1')).join(); // the fields a ticket holds, open or not, before any ask
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'first?', options: ['x', 'y'], recommend: 'x', against: 'a' })); // A1, to bob
  const two = ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'second?', options: ['p', 'q', 'r'], recommend: 'p', against: 'b' })).ticket; // A2, while A1 waits
  assert.deepEqual(two.asks.map((a) => [a.id, a.to]), [['A1', 'lead'], ['A2', 'lead']]);
  assert.equal(two.state, 'needs_lead'); assert.equal(two.approval.id, 'A1');
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A2' }));
  assert.equal(app.S.tickets.get('T1').state, 'needs_foreman'); // the stage nearest him
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A2', recommend: 'q', against: 'c' }));
  const t = app.S.tickets.get('T1');
  assert.equal(t.state, 'needs_human'); assert.deepEqual(t.asks.map((a) => [a.id, a.to]), [['A1', 'lead'], ['A2', 'human']]);
  refused(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'x' }), 409, 'bad_choice'); // A1's option, not A2's
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'q', note: 'q it is' }));
  assert.equal(t.state, 'needs_lead'); assert.deepEqual(t.asks.map((a) => a.id), ['A1']);
  assert.equal(t.lease.expires, null); // the worker waits while any ask is open
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'x' }), 409, 'not_holder');
  assert.deepEqual(t.decisions.map((d) => [d.approval, d.what, d.choice]), [['A2', 'second?', 'q']]);
  assert.match(app.store.inbox.pending('ann').at(-1).text, /decided "second\?": "q"\..*still waits on A1/);
  const n = t.lease.n;
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours' }));
  assert.equal(t.state, 'claimed'); assert.equal(t.lease.n, n + 1); assert.ok(t.lease.expires > 0); assert.equal(t.approval, null); assert.equal(t.asks, undefined);
  // asks come and go without changing what fields a ticket has (a field deleted makes every ticket read slower on his page)
  assert.equal(Object.keys(t).join(), shape);
  // no more than five open at once
  for (let i = 0; i < 5; i++) ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'q' + i + '?', options: ['a', 'b'] }));
  assert.match(refused(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'sixth?', options: ['a', 'b'] }), 400, 'bad_request').message, /5 open asks/);
});

test('T245: an ask that expires, or a re-ask taken back, while others are open holds the ticket when the last one closes', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'later?', options: ['a', 'b'] })); // A1
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'soon?', options: ['a', 'b'], expiresInMinutes: 10 })); // A2, not the first
  clock.t += 11 * 60 * 1000; await app.tick();
  const t = app.S.tickets.get('T1');
  assert.deepEqual(t.asks.map((a) => a.id), ['A1']); assert.equal(t.state, 'needs_lead');
  assert.equal(t.heldAfter.kind, 'expired');
  assert.match(page(app, 'T1'), /Held once its asks close<\/dt><dd>an ask expired with no decision: the ask &quot;soon\?&quot; expired/);
  assert.match(app.store.inbox.pending('ann').at(-1).text, /A2 expired with no decision.*held once the other asks close/);
  // an ask the lead adds does not lift it: only the worker asking again is the way on
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { what: 'router adds?', options: ['a', 'b'], recommend: 'a', against: 'x' })); // A3
  assert.equal(t.heldAfter.kind, 'expired'); assert.equal(t.asks.at(-1).reask, undefined);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A3', reason: 'not needed' }));
  // asking again is the way on, as it is from the hold itself; taking that back puts the hold back
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'soon, again?', options: ['a', 'b'] })); // A4
  assert.equal(t.heldAfter, undefined); assert.equal(t.asks.at(-1).reask, true);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A4', reason: 'moot' }));
  assert.equal(t.heldAfter.kind, 'expired'); assert.equal(t.state, 'needs_lead');
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'yours' }));
  assert.equal(t.state, 'blocked'); assert.equal(t.hold.kind, 'expired'); assert.equal(t.heldAfter, undefined); // silence is never a yes
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/unblock'), 403, 'held');
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'once more?', options: ['a', 'b'] })); // A5, from the hold
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A5', choice: 'a' }));
  assert.equal(t.state, 'claimed');
  // the last open ask expiring holds it at once, as it always did
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { what: 'last?', options: ['a', 'b'], expiresInMinutes: 5 }));
  clock.t += 6 * 60 * 1000; await app.tick();
  assert.equal(t.state, 'blocked'); assert.equal(t.hold.kind, 'expired');
});

test('T245: every verb that reaches an ask checks that ask: its stage, its asker, its grant; no door is shared', () => {
  const { app, as, clock } = rig();
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green releases' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'other', project: 'beta', worker: 'cat', check: { kind: 'human' } })); // T2
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1 to bob
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' })); // A1 with him
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'release?', grantKind: 'releases' })); // A2 with bob
  // the lead reaches only what is at its stage: not the ask with him, through either verb
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'mine' }), 409, 'wrong_state');
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }), 409, 'wrong_state');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'mine' }), 409, 'wrong_state');
  // while one ask is with him, only he closes the ticket, whatever stage the others are at
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/fail', { reason: 'x' }), 403, 'role');
  // the router decides under a grant only the ask of that kind, and only when it is not its own
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes', grant: 'G1' }), 403, 'outside_grant');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'router asks', grantKind: 'releases' })); // A3, the router's own, to him
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A3', choice: 'Yes', grant: 'G1' }), 403, 'own_ask');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/answer', { approval: 'A3', note: 'x' }), 409, 'wrong_state'); // with him: decided, not answered
  // only its asker takes an ask back
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A3', reason: 'x' }), 403, 'role');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A1', reason: 'x' }), 403, 'role');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/withdraw', { approval: 'A3', reason: 'settled' }));
  // an ask is named by its id on its own ticket
  refused(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A99', choice: 'Yes' }), 409, 'no_approval');
  ok(app.api(as('cat'), 'POST', '/api/tickets/T2/claim')); ok(app.api(as('cat'), 'POST', '/api/tickets/T2/ask', ASK)); // A4 on T2
  refused(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A4', choice: 'Yes' }), 409, 'no_approval');
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A4', note: 'x' }), 409, 'no_approval');
  // a lead answers only at its own stage: bob's own ask went to the router, past him (the asker never answering its
  // own is reached by the lead changing while an ask waits: "review 8: the asker never answers its own ask")
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'bob asks' })); // A5, bob's own, to the router
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/answer', { approval: 'A5', note: 'x' }), 403, 'role');
  // he steps in on an ask at the lead's stage while another is with him: the lead is told it is off its list
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes' }));
  assert.match(app.store.inbox.pending('bob').map((w) => w.text).join('\n'), /stepped in and decided "release\?": "Yes"/);
  // a seat that is not the worker, a reviewer or a steerer asks nothing; the worker's lease still fences it
  refused(app.api(as('cat'), 'POST', '/api/tickets/T1/ask', ASK), 403, 'role');
  // the lead promotes only an ask at its own stage: A5 is with the router
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A5' }), 403, 'role');
  // what decides an ask is that ask's: a grant of its kind when it is not the first one open, and a to-do only he says he did
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'tag it?', grantKind: 'releases' })); // A6, behind A1
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'press the button' })); // D7
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'D7', choice: 'Done', grant: 'G1' }), 403, 'role');
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A6', choice: 'Yes', grant: 'G1' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'D7', choice: 'Done' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  clock.t += 1000;
  assert.equal(app.S.tickets.get('T1').state, 'needs_foreman'); // A5 is still open
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'x' }), 409, 'not_holder');
});

test('T245: his page has a card per ask that reached him, his to-dos apart; the rest show where they wait; each climbs on its own clock', async () => {
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'many asks', project: 'alpha', worker: 'ann', check: { kind: 'human' } })); // T1, alpha has no lead
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'first for him?' })); // A1, the router asks: to him
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'said about the first' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'second for him?' })); // A2
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/note', { text: 'said about the second' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'record the voice' })); // D3, to the router
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'D3' }));
  let h = home(app);
  assert.match(h, /2 things wait on you/);
  const cards = [...h.matchAll(/<article class="card yours" id="([AD]\d+)" data-card data-kind="approval" data-approval="([AD]\d+)" data-path="([^"]+)">/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(cards, [['A1', 'A1', '/api/tickets/T1/decide'], ['A2', 'A2', '/api/tickets/T1/decide'], ['D3', 'D3', '/api/tickets/T1/decide']]);
  assert.match(h, /id="todo"[\s\S]*data-approval="D3"/); // the to-do is with his to-dos, not his short list
  assert.match(h, /<h3>first for him\?<\/h3>[\s\S]*<h3>second for him\?<\/h3>/);
  // what was said on a card since its own ask came: the first card hears both, the second only what came after it
  const cardText = (id) => h.match(new RegExp(`<article class="card yours" id="${id}"[\\s\\S]*?</article>`))[0];
  assert.match(cardText('A1'), /said about the first[\s\S]*said about the second/);
  assert.doesNotMatch(cardText('A2'), /said about the first/); assert.match(cardText('A2'), /said about the second/);
  assert.deepEqual(ok(app.api(H, 'GET', '/api/approvals')).waiting.map((w) => [w.id, w.approval.id]), [['T1', 'A1'], ['T1', 'A2'], ['T1', 'D3']]);
  // an ask still with the router shows where it waits, and climbs on its own clock
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'with the router?' })); // A4
  assert.match(home(app), /ann asks: with the router\? · with the router · climbs in 4 h/);
  assert.deepEqual(ok(app.api(as('lead'), 'GET', '/api/me')).toTriage.map((t) => [t.id, t.approval.id]), [['T1', 'A4']]);
  const p = page(app, 'T1');
  assert.match(p, /<article class="card yours" id="A1"[\s\S]*<article class="card yours" id="A2"/); // each of his, whole
  assert.match(p, /Step in: decide this now \(it is with the router, who will be told\)<\/summary><article class="card yours" id="A4"/);
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  h = home(app);
  assert.doesNotMatch(h, /data-approval="A1"/); assert.match(h, /data-approval="A2"/); assert.match(h, /1 thing waits on you/);
  clock.t += 4 * 60 * 60 * 1000 + 1000; await app.tick();
  const t = app.S.tickets.get('T1');
  assert.deepEqual(t.asks.map((a) => [a.id, a.to]), [['A2', 'human'], ['D3', 'human'], ['A4', 'human']]);
  assert.match(home(app), /2 things wait on you/);
});

test('T245: a to-do that climbs to him behind an ask does not buzz his phone; the ask that climbs does', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1, first, a decision
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { action: true, what: 'plug it in' })); // D2
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'D2' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'D2' }));
  assert.notEqual(app.store.meta.get('page_wanted'), '1');
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }));
  assert.equal(app.store.meta.get('page_wanted'), '1');
});

/* --- the one rules change (11) and the restore drill on it ------------------------------------- */

test('rules 11: a backup written under the new rules, every addition in it, verifies, restores on a fresh board and reads back the same', async () => {
  assert.ok(RULES >= 11);
  const { app, as, clock } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the epic', project: 'beta', epic: true, repo: 'cpuchip/muster', why: 'from abc1234f' })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child', project: 'beta', parent: 'E1', worker: 'ann', check: { kind: 'human' }, relates: ['E1'] })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'copy', project: 'beta', duplicates: 'T2', blockedBy: ['T2'] })); // T3
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { ...ASK, what: 'one?' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { ...ASK, what: 'two?', expiresInMinutes: 10 }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T2/ask', { action: true, what: 'three' }));
  clock.t += 11 * 60 * 1000; await app.tick(); // two? expires behind one?: a hold waits
  assert.ok(app.S.tickets.get('T2').heldAfter);
  const T = (id) => app.S.tickets.get(id);
  assert.deepEqual([T('T1').epic, T('T1').repo, T('T2').parent, T('T2').relates, T('T3').duplicates, T('T2').asks.length], [true, 'cpuchip/muster', 'T1', ['T1'], 'T2', 2]);
  // a ticket never asked about holds what it held under rules 10: nothing in its fingerprint or its reads
  assert.equal(T('T3').asks, undefined); assert.equal(canonical(T('T3')).includes('"asks"'), false); assert.equal(JSON.stringify(T('T3')).includes('"asks"'), false);
  const b = exportBackup(app.store, clock.t);
  assert.ok(b.text.startsWith(`{"muster_backup":3,"rules":${RULES},`));
  assert.ok(app.store.allEvents().filter((e) => e.kind !== 'project_set').every((e) => e.v === RULES));
  const v = verifyBackup(b.text);
  assert.equal(v.ok, true, v.reason);
  const fresh = openStore(':memory:');
  assert.equal(restoreBackup(b.text, fresh).ok, true);
  for (const [id, t] of app.S.tickets) assert.deepEqual(fresh.S.tickets.get(id), t, id);
  // it is fingerprinted with what rules 11 added; the same file labelled rules 10 is caught
  assert.notEqual(stateHash(app.S, 10), stateHash(app.S, 11));
  assert.match(verifyBackup(b.text.replace(`"rules":${RULES}`, '"rules":10')).reason, /replayed state does not match/);
  // and code that reads rules at most RULES refuses newer rules plainly, as the drill machine will until it is updated
  const next = RULES + 1;
  assert.match(verifyBackup(b.text.replace(`"rules":${RULES}`, `"rules":${next}`)).reason, new RegExp(`written under rules ${next}; this muster reads rules 2 to ${RULES}\\. Update this copy of muster\\.`));
});

/* --- T244: the ask on every card --------------------------------------------------------------- */

test('T244: a card for his check says which ask the work answered, the latest one decided; none, nothing', () => {
  const { app, as } = rig();
  const open = (title) => ok(app.api(as('lead'), 'POST', '/api/tickets', { title, project: 'alpha', worker: 'ann', check: { kind: 'human' } })).ticket.id;
  const t1 = open('asked and done');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, ASK));
  ok(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: 'A1', choice: 'Yes' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/ask`, { ...ASK, what: 'and the second?' }));
  ok(app.api(H, 'POST', `/api/tickets/${t1}/decide`, { approval: 'A2', choice: 'No' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t1}/done`, { evidence: 'published' }));
  const t2 = open('never asked');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t2}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t2}/done`, { evidence: 'did it' }));
  const h = home(app);
  const cardOf = (id) => h.match(new RegExp(`<article class="card yours"[^>]*data-path="/api/tickets/${id}/check-result">[\\s\\S]*?</article>`))[0];
  assert.match(cardOf(t1), new RegExp(`>${t1} · on A2</a>`)); // the latest decided ask, not the first
  assert.doesNotMatch(cardOf(t2), / · on A/); // no ask, nothing said
  // an ask that was taken back answered nothing, so it is not the one named
  const t3 = open('asked then withdrew');
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/claim`));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/ask`, ASK));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/withdraw`, { approval: 'A3', reason: 'settled elsewhere' }));
  ok(app.api(as('ann'), 'POST', `/api/tickets/${t3}/done`, { evidence: 'did it' }));
  assert.doesNotMatch(home(app).match(new RegExp(`<article class="card yours"[^>]*data-path="/api/tickets/${t3}/check-result">[\\s\\S]*?</article>`))[0], / · on A/);
});

/* --- the outside reader's findings on 81ddb75 ---------------------------------------------------- */

// a ticket in beta (bob leads it) with A1 promoted to him, then A2 of kind releases at bob, and a live grant G1
function twoAsks() {
  const r = rig();
  const { app, as } = r;
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green releases' })); // G1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } })); // T1
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1, to bob
  ok(app.api(as('bob'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/promote', { approval: 'A1' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'tag the release?', grantKind: 'releases' })); // A2, to bob
  assert.equal(app.S.tickets.get('T1').state, 'needs_human');
  return r;
}

test('review 1: a decision that ends the ticket is made only by one who could close it as it stands', () => {
  const { app, as } = twoAsks();
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'role'); // the door that held
  // the second door to the same state: A1 is with him, so only he ends the ticket
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No', grant: 'G1', ends: true }), 403, 'role').message, /A1 .*with the human/);
  const t = app.S.tickets.get('T1');
  assert.equal(t.state, 'needs_human'); assert.deepEqual(t.asks.map((a) => a.id), ['A1', 'A2']);
  // deciding it without ending the ticket stays the router's, under its grant
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes', grant: 'G1' }));
  assert.deepEqual(t.asks.map((a) => a.id), ['A1']);
});

test('review 1: every verb that closes a ticket over open asks records each one it drops, by whom and why, and tells its asker', () => {
  // he ends it by a decision: A1, with him and outside any grant, is recorded, shown and its asker told
  {
    const { app, as } = twoAsks();
    ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No', ends: true }));
    const t = app.S.tickets.get('T1');
    assert.equal(t.state, 'canceled');
    assert.deepEqual(t.dropped.map((d) => [d.approval, d.what, d.asker, d.by]), [['A1', ASK.what, 'ann', 'boss']]);
    assert.match(t.dropped[0].reason, /decided "tag the release\?": "No", which ended the ticket/);
    assert.match(page(app, 'T1'), /Asks closed unanswered<\/dt><dd>A1 &quot;publish to the public site\?&quot; \(asked by ann\), by boss: boss decided/);
    assert.match(app.store.inbox.pending('ann').map((w) => w.text).join('\n'), /your ask A1 "publish to the public site\?" was closed unanswered by boss/);
  }
  // the router ends it by a decision while the other ask is still with the lead: allowed, and recorded the same way
  {
    const { app, as } = rig();
    ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green releases' }));
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1, to bob
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'tag?', grantKind: 'releases' })); // A2
    ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No', grant: 'G1', ends: true }));
    assert.deepEqual(app.S.tickets.get('T1').dropped.map((d) => [d.approval, d.by]), [['A1', 'lead']]);
    assert.match(app.store.inbox.pending('ann').map((w) => w.text).join('\n'), /your ask A1 .* was closed unanswered by lead/);
  }
  // cancel, fail and an overturn that stops the work: each records what it drops
  for (const [verb, who, body] of [['cancel', 'bob', { reason: 'not needed' }], ['fail', 'bob', { reason: 'cannot be done' }]]) {
    const { app, as } = rig();
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'and this?' })); // A2
    ok(app.api(as(who), 'POST', `/api/tickets/T1/${verb}`, body));
    const t = app.S.tickets.get('T1');
    assert.deepEqual(t.dropped.map((d) => [d.approval, d.asker, d.by, d.reason]), [['A1', 'ann', who, body.reason], ['A2', 'ann', who, body.reason]], verb);
    assert.match(app.store.inbox.pending('ann').map((w) => w.text).join('\n'), /your asks A1 "publish to the public site\?", A2 "and this\?" were closed unanswered by bob/, verb);
  }
  {
    const { app, as } = rig();
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1
    ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'next?' })); // A2
    ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A1', note: 'no' }));
    const t = app.S.tickets.get('T1');
    assert.equal(t.state, 'blocked'); assert.deepEqual(t.dropped.map((d) => [d.approval, d.by]), [['A2', 'boss']]);
    assert.match(app.store.inbox.pending('ann').map((w) => w.text).join('\n'), /your ask A2 "next\?" was closed unanswered by boss/);
  }
});

test('second reader: a hold waiting behind open asks binds as the hold itself does: no lead or router closes past it', async () => {
  // the shape before several asks: the router's ask expires alone, the ticket is held, and only he closes it
  const single = rig();
  {
    const { app, as, clock } = single;
    ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
    ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, expiresInMinutes: 10 })); // A1, the router's, to him
    clock.t += 11 * 60 * 1000; await app.tick();
    assert.equal(app.S.tickets.get('T1').state, 'blocked');
    refused(app.api(as('bob'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'held');
    refused(app.api(as('bob'), 'POST', '/api/tickets/T1/fail', { reason: 'x' }), 403, 'held');
    refused(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'held');
  }
  // the same history with the worker's A2 open beside it: the hold waits for A2, and binds the same way meanwhile
  const { app, as, clock } = rig();
  ok(app.api(H, 'POST', '/api/grants', { kind: 'releases', scope: 'green releases' })); // G1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/ask', { ...ASK, expiresInMinutes: 10 })); // A1, the router's, to him
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'tag it?', grantKind: 'releases' })); // A2, to bob
  clock.t += 11 * 60 * 1000; await app.tick();
  const t = app.S.tickets.get('T1');
  assert.equal(t.state, 'needs_lead'); assert.equal(t.heldAfter.kind, 'expired');
  const a = refused(app.api(as('bob'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'held');
  const b = refused(single.app.api(single.as('bob'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'held');
  assert.equal(a.code, b.code);
  refused(app.api(as('bob'), 'POST', '/api/tickets/T1/fail', { reason: 'x' }), 403, 'held');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'x' }), 403, 'held');
  refused(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'No', grant: 'G1', ends: true }), 403, 'held');
  assert.equal(t.state, 'needs_lead');
  // deciding A2 without ending the ticket stays the router's under its grant, and the hold lands when it closes
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes', grant: 'G1' }));
  assert.equal(t.state, 'blocked'); assert.equal(t.hold.kind, 'expired');
  // he closes it either way
  ok(app.api(H, 'POST', '/api/tickets/T1/cancel', { reason: 'he closes it' }));
});

test('review 2: a child is not reopened under a closed epic; the epic is reopened first', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic', project: 'alpha', epic: true })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child', project: 'alpha', parent: 'E1' })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/cancel', { reason: 'later' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'later' }));
  assert.match(refused(app.api(H, 'POST', '/api/tickets/T2/reopen', {}), 409, 'parent_closed').message, /E1 is canceled; reopen it first/);
  ok(app.api(H, 'POST', '/api/tickets/T1/reopen', {}));
  ok(app.api(H, 'POST', '/api/tickets/T2/reopen', {}));
});

test('review 3: an epic is not closed around its children by setting epic, and closing one over them names them', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic', project: 'alpha', epic: true })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'child', project: 'alpha', parent: 'E1' })); // T2
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { epic: false } }), 409, 'open_children').message, /T2/);
  // a closed ticket with open children is not made an epic: that would be an epic closed before its children
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain', project: 'alpha' })); // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'under plain', project: 'alpha', parent: 'T3' })); // T4
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'x' }));
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { epic: true } }), 409, 'open_children').message, /T4/);
  // cancel on an epic with open children stays allowed, and names them in the reply and on the ticket
  const r = ok(app.api(as('lead'), 'POST', '/api/tickets/T1/cancel', { reason: 'dropped' }));
  assert.deepEqual(r.ticket.leftOpen, ['T2']);
  assert.match(page(app, 'T1'), /Closed with children open<\/dt><dd><a href="\/t\/T2">T2<\/a>/);
  // once that child closes it is not named as open: the record keeps what the epic was closed over, the reads show
  // only what is still open
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/cancel', { reason: 'with it' }));
  assert.doesNotMatch(page(app, 'T1'), /Closed with children open/);
  assert.equal(ok(app.api(H, 'GET', '/api/tickets/T1')).ticket.leftOpen, null);
  assert.deepEqual(app.S.tickets.get('T1').leftOpen, ['T2']);
  ok(app.api(H, 'POST', '/api/tickets/T1/reopen', {}));
  assert.equal(app.S.tickets.get('T1').leftOpen, undefined); // open again: nothing is left open by it
});

test('review 4: no parent makes a cycle', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'one', project: 'alpha', epic: true })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'two', project: 'alpha', epic: true, parent: 'E1' })); // T2 under T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'three', project: 'alpha', parent: 'E2' })); // T3 under T2
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { parent: 'E2' } }), 400, 'bad_request').message, /cycle/);
  assert.match(refused(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { parent: 'T3' } }), 400, 'bad_request').message, /cycle/);
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/set', { fields: { parent: 'E1' } })); // a move that makes none
});

test('review 5: a file is attached through an epic E name', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'epic', project: 'alpha', epic: true })); // T1
  assert.equal(app.mayUpload(as('lead'), 'E1', 10).ok, true);
  assert.equal(app.mayUpload(as('lead'), 'E2', 10).status, 404);
  const sha = app.store.blobs.put(Buffer.from('hello'));
  assert.equal(app.attachUpload(as('lead'), 'E1', { name: 'a.txt', type: 'text/plain', size: 5, sha256: sha }).status, 200);
  assert.equal(app.S.tickets.get('T1').files.length, 1);
  assert.equal(app.store.eventsOf('T1').at(-1).ticket, 'T1');
});

test('review 6: a card names the ask the work went on: not an overturned one, nor one from before a reopen', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'alpha', worker: 'ann', check: { kind: 'human' } })); // T1
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A1', choice: 'Yes' }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', { ...ASK, what: 'second?' })); // A2
  ok(app.api(H, 'POST', '/api/tickets/T1/decide', { approval: 'A2', choice: 'Yes' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/overturn', { approval: 'A2', note: 'no' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/unblock', {}));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'did it' }));
  const cardOf = () => home(app).match(/<article class="card yours"[^>]*data-path="\/api\/tickets\/T1\/check-result">[\s\S]*?<\/article>/)[0];
  assert.match(cardOf(), />T1 · on A1<\/a>/); // A2 was overturned
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true }));
  ok(app.api(H, 'POST', '/api/tickets/T1/reopen', {})); // queued again for ann
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'again' }));
  assert.doesNotMatch(cardOf(), / · on A/); // nothing decided since it was reopened
});

test('review 7: a token that is both an ask name and commit-shaped is one link, never a link inside a link', () => {
  views.setForge('https://github.com');
  views.setRefs((id) => (id === 'D123456' ? '/t/T1#D123456' : null));
  try {
    const known = views.rich('see D123456 here', 'o/r');
    assert.doesNotMatch(known, /<a[^>]*>[^<]*<a/);
    assert.match(known, /<a class="ref" href="\/t\/T1#D123456">D123456<\/a>/);
    // one the board does not know is a commit on the repo, as any other hex word
    assert.match(views.rich('see D654321 here', 'o/r'), /href="https:\/\/github.com\/o\/r\/commit\/D654321"/);
  } finally { views.setForge(null); views.setRefs(null); }
});

test('review 8: the asker never answers its own ask, reached by the lead changing while it waits', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'x', project: 'beta', worker: 'ann', check: { kind: 'human' } }));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK)); // A1, to bob
  ok(app.api(H, 'POST', '/api/projects', { name: 'beta', lead: 'ann' })); // ann leads beta now
  assert.equal(app.S.tickets.get('T1').asks[0].to, 'lead');
  refused(app.api(as('ann'), 'POST', '/api/tickets/T1/answer', { approval: 'A1', note: 'mine to do' }), 403, 'own_ask');
});

test('review 8: the ticket search finds an E only for an epic', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'the epic', project: 'alpha', epic: true })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain one', project: 'alpha' })); // T2
  const find = (q) => views.tickets([...app.S.tickets.values()].map((t) => app.brief(t)), app.exceptions().at, { q, s: '', project: '', seat: '' }, H);
  assert.match(find('e1'), /<a href="\/t\/T1">E1<\/a> the epic/);
  assert.doesNotMatch(find('e2'), /plain one/);
  assert.match(find('t2'), /plain one/); assert.match(find('2'), /plain one/);
});

test('epic rollup: an epic counts every ticket under it at any depth, names what it counts, and leaves the Children list unchanged', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'outer epic', project: 'alpha', epic: true })); // T1 (E1)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'inner epic', project: 'alpha', epic: true, parent: 'E1' })); // T2 (E2)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'direct done', project: 'alpha', parent: 'E1' })); // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'dropped' }));
  // while E2 has no tickets of its own, E1's count stays flat with no extra wording
  const flat = page(app, 'T1');
  assert.match(flat, /<h2>Children \(1 of 2 closed\)<\/h2><progress max="2" value="1" aria-label="1 of 2 closed"/);
  assert.doesNotMatch(flat, /counting the tickets under/);
  // put five tickets under E2: two closed (one checked_done, one canceled), three open
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'deep one', project: 'alpha', parent: 'E2', worker: 'ann', check: { kind: 'human' } })); // T4
  ok(app.api(as('ann'), 'POST', '/api/tickets/T4/claim'));
  ok(app.api(as('ann'), 'POST', '/api/tickets/T4/done', { evidence: 'shipped' }));
  ok(app.api(H, 'POST', '/api/tickets/T4/check-result', { pass: true }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'deep two', project: 'alpha', parent: 'E2' })); // T5
  ok(app.api(as('lead'), 'POST', '/api/tickets/T5/cancel', { reason: 'not needed' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'deep three', project: 'alpha', parent: 'E2', worker: 'cat' })); // T6
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'deep four', project: 'alpha', parent: 'E2', worker: 'ann' })); // T7
  ok(app.api(as('ann'), 'POST', '/api/tickets/T7/claim'));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'deep five', project: 'alpha', parent: 'E2' })); // T8

  // API card carries the deeper count in one added field
  assert.deepEqual(app.card(app.S.tickets.get('T1')).childrenAll, { total: 7, closed: 3, under: ['E2'] });

  const p = page(app, 'T1');
  assert.match(p, /<h2>Children \(3 of 7 closed, counting the tickets under E2\)<\/h2>/);
  assert.match(p, /<progress max="7" value="3" aria-label="3 of 7 closed, counting the tickets under E2" style="width:100%"><\/progress>/);
  // L4: the Children list itself has only the direct children, same order (open first, then number) and same words
  const list = p.match(/<section class="stack" id="children">[\s\S]*?<ul class="rows">([\s\S]*?)<\/ul><\/section>/)[1];
  const expected = '<li><span class="t"><a href="/t/T2">E2</a> inner epic</span><span class="pill">queued</span></li>'
    + '<li><span class="t"><a href="/t/T3">T3</a> direct done</span><span class="pill bad">canceled</span></li>';
  assert.equal(list, expected);
  for (const id of ['T4', 'T5', 'T6', 'T7', 'T8']) assert.doesNotMatch(list, new RegExp(id));

  // E2's own page has only direct children, so its heading and bar stay plain
  const p2 = page(app, 'T2');
  assert.match(p2, /<h2>Children \(2 of 5 closed\)<\/h2><progress max="5" value="2" aria-label="2 of 5 closed"/);
  assert.doesNotMatch(p2, /counting the tickets under/);
});

test('epic rollup: three levels deep and multiple branches name each direct child that carries deeper tickets', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'top', project: 'alpha', epic: true })); // T1 (E1)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'mid', project: 'alpha', epic: true, parent: 'E1' })); // T2 (E2)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'low', project: 'alpha', epic: true, parent: 'E2' })); // T3 (E3)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'leaf done', project: 'alpha', parent: 'E3' })); // T4
  ok(app.api(as('lead'), 'POST', '/api/tickets/T4/cancel', { reason: 'done' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'leaf open', project: 'alpha', parent: 'E3' })); // T5

  assert.deepEqual(app.card(app.S.tickets.get('T1')).childrenAll, { total: 4, closed: 1, under: ['E2'] });
  assert.match(page(app, 'T1'), /<h2>Children \(1 of 4 closed, counting the tickets under E2\)<\/h2><progress max="4" value="1"/);
  assert.deepEqual(app.card(app.S.tickets.get('T2')).childrenAll, { total: 3, closed: 1, under: ['E3'] });
  assert.match(page(app, 'T2'), /<h2>Children \(1 of 3 closed, counting the tickets under E3\)<\/h2><progress max="3" value="1"/);
  assert.deepEqual(app.card(app.S.tickets.get('T3')).childrenAll, { total: 2, closed: 1, under: [] });
  assert.match(page(app, 'T3'), /<h2>Children \(1 of 2 closed\)<\/h2><progress max="2" value="1"/);

  // second direct branch (E6 -> T7) and a plain direct child (T8) without children yet
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'side epic', project: 'alpha', epic: true, parent: 'E1' })); // T6 (E6)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'side leaf', project: 'alpha', parent: 'E6' })); // T7
  ok(app.api(as('lead'), 'POST', '/api/tickets/T7/cancel', { reason: 'done' }));
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain child', project: 'alpha', parent: 'E1' })); // T8
  assert.deepEqual(app.card(app.S.tickets.get('T1')).childrenAll, { total: 7, closed: 2, under: ['E2', 'E6'] });
  assert.match(page(app, 'T1'), /<h2>Children \(2 of 7 closed, counting the tickets under E2 and E6\)<\/h2>/);

  // third direct branch under plain child T8 -> T9
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'under plain', project: 'alpha', parent: 'T8' })); // T9
  assert.deepEqual(app.card(app.S.tickets.get('T1')).childrenAll, { total: 8, closed: 2, under: ['E2', 'E6', 'T8'] });
  assert.match(page(app, 'T1'), /<h2>Children \(2 of 8 closed, counting the tickets under E2, E6 and T8\)<\/h2>/);
});

test('epic rollup: closing an epic still checks only its direct children', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'outer', project: 'alpha', epic: true, worker: 'ann', check: { kind: 'human' } })); // T1 (E1)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'inner', project: 'alpha', epic: true, parent: 'E1' })); // T2 (E2)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'grandchild', project: 'alpha', parent: 'E2' })); // T3
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
  const r = refused(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'done' }), 409, 'open_children');
  assert.match(r.message, /T2/);
  assert.doesNotMatch(r.message, /T3/);
  // canceling E2 leaves T3 open; E1's page still shows 1 of 2 closed, yet E1 closes because its direct child E2 is closed
  ok(app.api(as('lead'), 'POST', '/api/tickets/T2/cancel', { reason: 'dropped' }));
  assert.match(page(app, 'T1'), /<h2>Children \(1 of 2 closed, counting the tickets under E2\)<\/h2><progress max="2" value="1"/);
  ok(app.api(as('ann'), 'POST', '/api/tickets/T1/done', { evidence: 'direct child closed' }));
  ok(app.api(H, 'POST', '/api/tickets/T1/check-result', { pass: true }));
  assert.equal(app.S.tickets.get('T1').state, 'checked_done');
});

test('epic rollup: the walk reads the link index once per ticket read and stops at the board ticket count on a synthetic cycle', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'top', project: 'alpha', epic: true })); // T1 (E1)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'mid', project: 'alpha', epic: true, parent: 'E1' })); // T2 (E2)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'low', project: 'alpha', epic: true, parent: 'E2' })); // T3 (E3)
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'a', project: 'alpha', parent: 'E3' })); // T4
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'b', project: 'alpha', parent: 'E3' })); // T5
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'c', project: 'alpha', parent: 'E2' })); // T6

  let scans = 0;
  const orig = app.S.tickets.values.bind(app.S.tickets);
  app.S.tickets.values = () => { scans += 1; return orig(); };
  try {
    const c = app.card(app.S.tickets.get('T1'));
    assert.equal(scans, 1);
    assert.deepEqual(c.childrenAll, { total: 5, closed: 0, under: ['E2'] });

    // inject a synthetic parent cycle bypassing state.mjs: T1 -> T2 -> T3 -> T1
    app.S.tickets.get('T1').parent = 'T3';
    scans = 0;
    const cyc = app.card(app.S.tickets.get('T1'));
    assert.equal(scans, 1);
    assert.ok(cyc.childrenAll.total <= app.S.tickets.size);
    assert.deepEqual(cyc.childrenAll, { total: 5, closed: 0, under: ['E2'] });
    // restore parent and check exceptions() builds the link index once regardless of how many nested epics are on it
    app.S.tickets.get('T1').parent = null;
    ok(app.api(as('lead'), 'POST', '/api/tickets/T1/set', { fields: { worker: 'ann', check: { kind: 'human' } } }));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/claim'));
    ok(app.api(as('ann'), 'POST', '/api/tickets/T1/ask', ASK));
    ok(app.api(as('lead'), 'POST', '/api/tickets/E1/promote', { approval: 'A1' }));
    scans = 0;
    const ex1 = app.exceptions();
    const withOne = scans;
    assert.deepEqual(ex1.waiting[0].childrenAll, { total: 5, closed: 0, under: ['E2'] });
    // a second waiting epic (E2, which also has deeper children) adds zero extra board scans
    ok(app.api(as('lead'), 'POST', '/api/tickets/T2/set', { fields: { worker: 'bob', check: { kind: 'human' } } }));
    ok(app.api(as('bob'), 'POST', '/api/tickets/T2/claim'));
    ok(app.api(as('bob'), 'POST', '/api/tickets/T2/ask', ASK));
    ok(app.api(as('lead'), 'POST', '/api/tickets/E2/promote', { approval: 'A2' }));
    scans = 0;
    const ex2 = app.exceptions();
    assert.equal(scans, withOne);
    assert.equal(ex2.waiting.length, 2);
  } finally {
    app.S.tickets.values = orig;
  }
});

test('epic rollup: a ticket that is not an epic counts only its direct children', () => {
  const { app, as } = rig();
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain parent', project: 'alpha' })); // T1
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'plain child', project: 'alpha', parent: 'T1' })); // T2
  ok(app.api(as('lead'), 'POST', '/api/tickets', { title: 'grandchild', project: 'alpha', parent: 'T2' })); // T3
  ok(app.api(as('lead'), 'POST', '/api/tickets/T3/cancel', { reason: 'dropped' }));
  const p = page(app, 'T1');
  assert.match(p, /<h2>Children \(0 of 1 closed\)<\/h2>/);
  assert.doesNotMatch(p, /counting the tickets under/);
  assert.doesNotMatch(p, /<progress/);
});
