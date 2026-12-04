/* tracker.test.mjs: the board read like an issue tracker (epic T242): the ask on every card (T243 to T247 are its
 * children). Each rule here was written as a test and seen to fail before it was built. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  assert.match(p, /href="\/t\/T2">T2<\/a> first child[\s\S]*?with cat|href="\/t\/T2">T2<\/a> first child/);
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
