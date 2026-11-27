import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeApp } from '../src/app.mjs';
import * as views from '../src/views.mjs';
import { openStore } from '../src/store.mjs';
import { exportBackup, restoreBackup } from '../src/backup.mjs';
import { handle } from '../src/mcp.mjs';
import { summarize, checkSnapshot, hubView, metaOf, HOUR, DAY, SPAN } from '../src/hub.mjs';

const T0 = Date.UTC(2030, 0, 8, 12, 30, 0); // the counting time in these tests: 12:30Z
const iso = (ms) => new Date(ms).toISOString();
let nid = 0;
const dm = (from, to, at, extra = {}) => ({ id: ++nid, from, to, channel: null, text: 'SECRET-WORDS ' + nid, ts: iso(at), ...extra });
const ack = (from, ref, to, at) => ({ id: ++nid, from, to, kind: 'ack', ref, text: 'ack #' + ref, ts: iso(at) });
const say = (from, channel, at) => ({ id: ++nid, from, to: null, channel, text: 'SECRET-WORDS ' + nid, ts: iso(at) });
const names = (s, e) => [s.names[e[0]], s.names[e[1]], ['dm', 'ack', 'ch'][e[2]], e[3]];
const countsOf = (s) => s.hours.flatMap((h) => h.e.map((e) => [h.h, ...names(s, e)]));

test('hub counts: each kind lands in its hour, and what is not talk is left out and counted as left out', () => {
  nid = 0;
  const h = Math.floor(T0 / HOUR) * HOUR;
  const recs = [
    dm('ann', 'bob', h - HOUR + 1000), // 11:00:01
    dm('ann', 'bob', h - 1), // 11:59:59.999, still the 11:00 hour
    dm('ann', 'bob', h), // 12:00:00.000, the 12:00 hour
    say('cat', null, h + 1000), // #all
    say('cat', 'ops', h + 2000), // a channel
    { id: ++nid, from: 'ann', to: 'workspace-basecamp', kind: 'claim', resource: 'gpu', text: 'claim', ts: iso(h + 3000) },
    { id: ++nid, from: 'ann', to: null, kind: 'status', text: 'deploy green', ts: iso(h + 3000) },
    dm('ann', 'ann', h + 4000), // a self-test
    null, { id: ++nid, from: 'ann', to: 'bob', text: 'no time' }, { id: ++nid, from: '<b>', to: 'bob', ts: iso(h + 5000) },
    dm('ann', 'bob', h - SPAN - HOUR), // older than the span
    dm('ann', 'bob', T0 + 60000), // after the counting time
  ];
  const s = summarize(recs, T0);
  assert.equal(s.since, h - SPAN + HOUR);
  assert.deepEqual(countsOf(s).sort(), [
    [h - HOUR, 'ann', 'bob', 'dm', 2], [h, 'ann', 'bob', 'dm', 1], [h, 'cat', '#all', 'ch', 1], [h, 'cat', '#ops', 'ch', 1],
  ].sort());
  assert.deepEqual(s.skipped, { claim: 1, status: 1, 'to itself': 1, unreadable: 3 });
  assert.deepEqual(s.archive, { lines: recs.length, lastId: nid, lastAt: T0 + 60000 });
  assert.ok(!JSON.stringify(s).includes('SECRET'), 'no message text in a snapshot');
  assert.deepEqual(metaOf({ id: 1, from: 'a', to: 'b', kind: 'digest', ts: iso(T0) }).skip, 'digest');
});

test('hub counts: a direct message is answered by its own ack, or by anything its recipient sends back within a day', () => {
  nid = 0;
  const t = T0 - 10 * HOUR;
  // made in time order, so ids and times agree as they do on the hub
  const a1 = dm('ann', 'bob', t); // acked by its recipient a day and an hour later: answered
  const a2 = dm('ann', 'cat', t + 1); // cat writes back within the day: answered
  const a3 = dm('ann', 'dan', t + 2); // dan acks a different message of ann's within the day: answered
  const u1 = dm('ann', 'eve', t + 3); // eve writes back only after the day (in late): unanswered
  const u2 = dm('ann', 'fay', t + 4); // gus acks it, but gus is not its recipient: unanswered
  const planted = dm('ann', 'ivy', t + 5); // nobody answers at all
  const svc = dm('muster', 'ann', t + 6); // the board's own nudge asks for no reply
  const h1 = dm('hal', 'ann', t + 1000); // answered by u3
  const u3 = dm('ann', 'hal', t + 2000); // a reply to h1 that hal never answers back
  const d2 = dm('ann', 'dan', t + 3000);
  const c1 = dm('cat', 'ann', t + HOUR); // answers a2; a reply nobody answers back
  const g = ack('gus', u2.id, 'ann', t + HOUR + 1);
  const dk = ack('dan', d2.id, 'ann', t + 2 * HOUR);
  const bk = ack('bob', a1.id, 'ann', t + DAY + HOUR);
  const recs = [a1, a2, a3, u1, u2, planted, svc, h1, u3, d2, c1, g, dk, bk];
  const at = t + DAY + 3 * HOUR;
  const s = summarize(recs, at);
  const ids = (x) => x.open.map((o) => [o[0], o[4]]).sort((p, q) => p[0] - q[0]);
  assert.deepEqual(ids(s), [[u1.id, 0], [u2.id, 0], [planted.id, 0], [u3.id, 1], [c1.id, 1]]);
  const o = s.open.find((x) => x[0] === planted.id);
  assert.deepEqual([s.names[o[1]], s.names[o[2]], o[3]], ['ann', 'ivy', t + 5]);
  // eve writes back a minute after the day: u1 stays unanswered, and eve's message, a day late, opens a new exchange
  const e1 = dm('eve', 'ann', t + 3 + DAY + 60000);
  assert.deepEqual(ids(summarize([...recs, e1], at)), [[u1.id, 0], [u2.id, 0], [planted.id, 0], [u3.id, 1], [c1.id, 1], [e1.id, 0]]);
  // inside the day it is an answer, and eve's own message is then the last word
  const e2 = dm('eve', 'ann', t + 3 + DAY - 60000);
  assert.deepEqual(ids(summarize([u1, e2], at)), [[e2.id, 1]]);
});

test('a posted snapshot is checked whole: what summarize writes passes, and each bad shape is refused for its own reason', () => {
  nid = 0;
  const recs = [dm('ann', 'bob', T0 - HOUR), say('cat', 'ops', T0 - 2 * HOUR), dm('ann', 'cat', T0 - 3 * HOUR)];
  const good = summarize(recs, T0);
  const c = checkSnapshot(JSON.parse(JSON.stringify(good)), T0);
  assert.equal(c.ok, true, c.message);
  assert.deepEqual(c.snap, good);
  assert.equal(checkSnapshot({ ...good, extra: 'x', names: good.names }, T0).snap.extra, undefined, 'unknown fields are not kept');
  const refusal = (f) => { const s = JSON.parse(JSON.stringify(good)); f(s); return checkSnapshot(s, T0); };
  const at = (n) => good.names.indexOf(n);
  const firstOf = (s, k) => s.hours.flatMap((h) => h.e).find((x) => x[2] === k);
  for (const [why, f, says] of [
    ['not v1', (s) => { s.v = 2; }, /v: 1/],
    ['from the future', (s) => { s.at = T0 + HOUR; }, /not in the future/],
    ['a span over 7 days', (s) => { s.since = s.at - SPAN - HOUR; }, /since starts on the hour/],
    ['since off the hour', (s) => { s.since += 1; }, /since starts on the hour/],
    ['a name with markup', (s) => { s.names[0] = '<img>'; }, /different hub names/],
    ['two names alike', (s) => { s.names.push(s.names[0]); }, /different hub names/],
    ['an hour off the hour', (s) => { s.hours[0].h += 1; }, /starts on the hour, once/],
    ['an hour twice', (s) => { s.hours.push(s.hours[0]); }, /starts on the hour, once/],
    ['an hour before since', (s) => { s.hours[0].h = s.since - HOUR; }, /starts on the hour, once/],
    ['a name out of range', (s) => { s.hours[0].e[0][1] = 99; }, /two places in names/],
    ['a kind out of range', (s) => { s.hours[0].e[0][2] = 3; }, /two places in names/],
    ['a count of 0', (s) => { s.hours[0].e[0][3] = 0; }, /two places in names/],
    ['a count that is not whole', (s) => { s.hours[0].e[0][3] = 1.5; }, /two places in names/],
    ['a direct message to a channel', (s) => { firstOf(s, 0)[1] = at('#ops'); }, /only a channel count goes to a #channel/],
    ['a channel count to a name', (s) => { firstOf(s, 2)[1] = at('bob'); }, /only a channel count goes to a #channel/],
    ['a channel as a sender', (s) => { firstOf(s, 2)[0] = at('#ops'); }, /a sender is a name/],
    ['a count from a name to itself', (s) => { const e = firstOf(s, 0); e[1] = e[0]; }, /from one name to another/],
    ['an open message to a channel', (s) => { s.open.push([1, at('ann'), at('#ops'), T0 - HOUR, 0]); }, /between two names/],
    ['an open message to its own sender', (s) => { s.open.push([1, at('ann'), at('ann'), T0 - HOUR, 0]); }, /between two names/],
    ['an open message from before since', (s) => { s.open.push([1, at('ann'), at('bob'), s.since - 1, 0]); }, /between two names/],
    ['an open message whose reply mark is not 0 or 1', (s) => { s.open.push([1, at('ann'), at('bob'), T0 - HOUR, 2]); }, /reply 0 or 1/],
    ['an open message with no reply mark', (s) => { s.open.push([1, at('ann'), at('bob'), T0 - HOUR]); }, /reply 0 or 1/],
    ['an open message that is not a list', (s) => { s.open.push({ id: 1 }); }, /reply 0 or 1/],
    ['no archive line count', (s) => { delete s.archive.lines; }, /how many lines were read/],
    ['a left-out count that is not a number', (s) => { s.skipped.claim = 'many'; }, /a kind is a short word/],
    ['a left-out kind that is a sentence', (s) => { s.skipped['<b>said this</b>'] = 1; }, /a kind is a short word/],
    ['an answer window under an hour', (s) => { s.answerMs = 60000; }, /answerMs/],
    ['no services', (s) => { s.services = []; }, /services is a short list/],
  ]) {
    const r = refusal(f);
    assert.equal(r.ok, false, why);
    assert.match(r.message, says, why);
  }
});

test('hub counts at the edges: the day before the window still shows a reply, an ack alone does not, the board is neither asked nor answers, and order follows the id', () => {
  nid = 0;
  const since = Math.floor(T0 / HOUR) * HOUR - (SPAN - HOUR);
  // bob wrote ann an hour before the window; ann answers inside it, and bob never writes back: the last word
  const b0 = dm('bob', 'ann', since - HOUR);
  const a0 = dm('ann', 'bob', since + HOUR);
  // cat acks ann's first question, and ignores the second: the second opened nothing new but is no reply either
  const q1 = dm('ann', 'cat', T0 - 5 * HOUR);
  const k1 = ack('cat', q1.id, 'ann', T0 - 5 * HOUR + 60000);
  const q2 = dm('ann', 'cat', T0 - 4 * HOUR);
  // a message from the board's own name is never marked, and nor is ann's to it, which nothing answers after
  const fb = dm('muster', 'ann', T0 - 3 * HOUR);
  const tb = dm('ann', 'muster', T0 - 3 * HOUR + 1);
  const s = summarize([b0, a0, q1, k1, q2, fb, tb], T0);
  assert.deepEqual(s.open.map((o) => [o[0], o[4]]), [[a0.id, 1], [q2.id, 0]]);
  assert.deepEqual(countsOf(s).filter((c) => c[1] === 'bob'), [], 'the line before the window is read, not counted');
  // the hub numbers in order: where an id says later and the clock says earlier, the id wins
  nid = 0;
  const x1 = dm('dan', 'eve', T0 - 2 * HOUR);
  const x2 = dm('eve', 'dan', T0 - 2 * HOUR - 1000); // later by id, a second earlier by the clock
  assert.deepEqual(summarize([x1, x2], T0).open.map((o) => [o[0], o[4]]), [[x2.id, 1]], 'x2 answers x1');
  // with no ids, time decides
  const y1 = { ...dm('dan', 'eve', T0 - 2 * HOUR), id: undefined };
  const y2 = { ...dm('eve', 'dan', T0 - 2 * HOUR + 1000), id: undefined };
  assert.deepEqual(summarize([y1, y2], T0).open.map((o) => [o[0], o[4]]), [[null, 1]]);
  // an archive kind named like an Object method is a count, and an odd one is named as other
  const odd = summarize([{ id: 1, from: 'a', to: 'b', kind: 'constructor', ts: iso(T0 - HOUR) }, { id: 2, from: 'a', to: 'b', kind: '<x>', ts: iso(T0 - HOUR) }], T0);
  assert.deepEqual(odd.skipped, { constructor: 1, 'other kind': 1 });
  assert.equal(checkSnapshot(JSON.parse(JSON.stringify(odd)), T0).ok, true);
});

test('a message still in flight marks nothing: an hour without an answer is when amber starts', () => {
  nid = 0;
  const s = summarize([dm('ann', 'bob', T0 - 20 * 60000), dm('cat', 'dan', T0 - 2 * HOUR)], T0);
  const v = hubView(s, DAY, T0);
  assert.deepEqual(v.open.map((o) => [o.from, o.fresh]), [['ann', true], ['cat', false]]);
  assert.equal(v.pairs.find((p) => p.a === 'ann').open, 0);
  assert.equal(v.nodes.find((n) => n.name === 'bob').open, 0);
  assert.equal(v.pairs.find((p) => p.a === 'cat').open, 1);
  assert.equal(v.nodes.find((n) => n.name === 'dan').open, 1);
});

test('one window of the counts: both directions of a pair add up, the unanswered are marked, and old counts say they are old', () => {
  nid = 0;
  const h = Math.floor(T0 / HOUR) * HOUR;
  const recs = [dm('ann', 'bob', h - 10 * HOUR), dm('bob', 'ann', h - 10 * HOUR + 5000), dm('ann', 'bob', h - HOUR), ack('bob', nid, 'ann', h - HOUR + 9000),
    dm('cat', 'ann', h - 2 * HOUR), say('cat', 'ops', h - 30 * HOUR), dm('ann', 'dan', h - 40 * HOUR)];
  const s = summarize(recs, T0);
  const six = hubView(s, 6 * HOUR, T0);
  assert.equal(six.since, h - 5 * HOUR);
  assert.deepEqual(six.totals, { dm: 2, ack: 1, ch: 0 });
  const ab = six.pairs.find((p) => p.a === 'ann' && p.b === 'bob');
  assert.deepEqual([ab.ab, ab.ba, ab.total, ab.open], [{ dm: 1, ack: 0, ch: 0 }, { dm: 0, ack: 1, ch: 0 }, 2, 0]);
  const ac = six.pairs.find((p) => p.a === 'ann' && p.b === 'cat');
  assert.deepEqual([ac.ba.dm, ac.open], [1, 1], 'cat wrote ann and ann has not answered');
  assert.deepEqual(six.open.map((o) => [o.from, o.to, o.pastWindow]), [['cat', 'ann', false]]);
  assert.equal(six.nodes.find((n) => n.name === 'ann').open, 1);
  const week = hubView(s, SPAN, T0);
  assert.deepEqual(week.totals, { dm: 5, ack: 1, ch: 1 });
  assert.deepEqual(week.open.map((o) => [o.from, o.to, o.pastWindow]), [['cat', 'ann', false], ['ann', 'dan', true]]);
  assert.equal(week.staleMs, null);
  assert.equal(hubView(s, SPAN, T0 + 3 * HOUR).staleMs, 3 * HOUR);
  assert.equal(hubView(null, SPAN, T0).at, null);
});

/* --- through the board ------------------------------------------------------------------------------------ */
const H = { name: 'boss', role: 'human' };
function rig() {
  const clock = { t: T0 + 60000 };
  const app = makeApp({ publicUrl: 'http://board.example:8150' }, { now: () => clock.t, fetch: async (u) => { throw new Error('unexpected fetch ' + u); }, log: () => {} });
  app.store.human.signinCode(H.name, clock.t);
  const tok = {};
  for (const [n, r, o] of [['lead', 'foreman'], ['ann', 'seat'], ['walled', 'seat', 'own'], ['drill', 'reporter'], ['counter', 'collector']]) tok[n] = app.store.tokens.mint(n, r, clock.t, { scope: o || null });
  const as = (n) => app.store.tokens.verify(tok[n]);
  return { app, clock, as, tok };
}
const snapOf = () => { nid = 0; return summarize([dm('ann', 'bob', T0 - HOUR), dm('cat', 'ann', T0 - 2 * HOUR), say('cat', 'ops', T0 - 3 * HOUR)], T0); };

test('a collector token posts the hub counts and nothing else, by any road', () => {
  const { app, as } = rig();
  const c = as('counter');
  assert.deepEqual(c, { name: 'counter', role: 'collector' });
  const r = app.api(c, 'POST', '/api/hub', snapOf());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.at, T0);
  // every other road is closed to it
  for (const [m, p, b] of [['GET', '/api/hub'], ['GET', '/api/me'], ['GET', '/api/tickets'], ['POST', '/api/tickets', { title: 'x' }], ['GET', '/api/holdings'],
    ['POST', '/api/holdings', { resource: 'gpu', holder: 'ann', terms: 'x', until: T0 + HOUR }], ['POST', '/api/days/2030-01-08', {}], ['GET', '/api/backup'], ['GET', '/api/backup/files'],
    ['POST', '/api/drills', { kind: 'restore', pass: true, detail: {} }], ['POST', '/api/heartbeat', {}], ['GET', '/api/inbox'], ['GET', '/api/seats'], ['GET', '/api/stats'],
    ['POST', '/api/intake', { text: 'x' }], ['GET', '/api/projects'], ['POST', '/api/hub/x', {}]]) {
    const x = app.api(c, m, p, b || {});
    assert.equal(x.status, 403, `${m} ${p}: ${JSON.stringify(x.body)}`);
  }
  assert.equal(app.mayUpload(c, 'T1', 10).status, 403);
  const rpc = handle(app, c, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'muster_me', arguments: {} } });
  assert.equal(rpc.result.isError, true);
  assert.ok(!app.intakeNames().seats.includes('counter'), 'a collector is not a seat anyone hands work to');
  assert.equal(app.seatView('counter'), null);
  // nobody else posts the counts
  for (const n of ['lead', 'ann', 'drill']) assert.equal(app.api(as(n), 'POST', '/api/hub', snapOf()).status, 403, n);
  assert.equal(app.api(H, 'POST', '/api/hub', snapOf()).status, 403);
});

test('the counts read back by window; a walled seat and a reporter do not read them; an older snapshot never replaces a newer one', () => {
  const { app, as, clock } = rig();
  assert.equal(app.api(as('ann'), 'GET', '/api/hub').body.at, null, 'nothing posted yet');
  assert.equal(app.api(as('counter'), 'POST', '/api/hub', snapOf()).status, 200);
  const day = app.api(as('ann'), 'GET', '/api/hub?window=24h').body;
  assert.deepEqual(day.totals, { dm: 2, ack: 0, ch: 1 });
  assert.deepEqual(day.open.map((o) => [o.from, o.to]), [['ann', 'bob'], ['cat', 'ann']]);
  assert.equal(app.api(as('lead'), 'GET', '/api/hub?window=6h').status, 200);
  assert.equal(app.api(H, 'GET', '/api/hub?window=7d').status, 200);
  assert.equal(app.api(as('ann'), 'GET', '/api/hub?window=2d').status, 400);
  assert.equal(app.api(as('walled'), 'GET', '/api/hub').status, 403);
  assert.equal(app.api(as('drill'), 'GET', '/api/hub').status, 403);
  const older = { ...snapOf(), at: T0 - 60000 };
  const r = app.api(as('counter'), 'POST', '/api/hub', older);
  assert.equal(r.status, 409);
  assert.equal(app.store.hub.get().at, T0);
  const bad = snapOf();
  bad.names[0] = '<b>'; // the only thing wrong with it
  const br = app.api(as('counter'), 'POST', '/api/hub', bad);
  assert.equal(br.status, 400);
  assert.match(br.body.message, /different hub names/);
  // a window named like an Object method is refused, and the page falls back to a day
  for (const w of ['toString', 'constructor', '__proto__']) assert.equal(app.api(as('ann'), 'GET', '/api/hub?window=' + w).status, 400, w);
  assert.equal(app.hubOf('constructor').window, DAY);
  clock.t = T0 + 4 * HOUR;
  assert.equal(app.api(as('ann'), 'GET', '/api/hub').body.staleMs, 4 * HOUR);
});

test('the counts and the collector token are not part of the record: a backup holds neither, and a restore needs a new collector token', () => {
  const { app, as, tok } = rig();
  assert.equal(app.api(as('counter'), 'POST', '/api/hub', snapOf()).status, 200);
  const b = exportBackup(app.store);
  const kinds = new Set(b.text.trim().split('\n').map((l) => Object.keys(JSON.parse(l)).join(',')));
  const allowed = new Set(['e', 'muster_backup,rules,at', 'token', 'drill', 'trailer']);
  assert.ok([...kinds].every((k) => allowed.has(k)) && kinds.has('token') && kinds.has('trailer'), 'every line is the header, an event, a token, a drill or the trailer: ' + [...kinds].join(' | '));
  const roles = b.text.trim().split('\n').map((l) => JSON.parse(l)).filter((o) => o.token).map((o) => o.token.role);
  assert.ok(!roles.includes('collector') && roles.includes('reporter'), roles.join());
  const fresh = openStore(':memory:');
  const r = restoreBackup(b.text, fresh);
  assert.equal(r.ok, true, r.reason);
  assert.equal(fresh.hub.get(), null);
  assert.equal(fresh.tokens.verify(tok.counter), null, 'the collector is made again after a restore');
  assert.deepEqual(fresh.tokens.verify(tok.ann), { name: 'ann', role: 'seat' });
});

test('the hub page: the graph and every pair, the planted unanswered message, and plain words when there is nothing or it is old', () => {
  const { app, clock } = rig();
  assert.match(views.hub(app.hubOf('24h'), H), /has not posted any counts yet/);
  nid = 0;
  const planted = dm('ann', 'ivy', T0 - 3 * HOUR);
  const snap = summarize([dm('ann', 'bob', T0 - HOUR), dm('bob', 'ann', T0 - HOUR + 1000), planted, say('cat', 'ops', T0 - 2 * HOUR)], T0);
  app.store.hub.put(snap, T0);
  const page = views.hub(app.hubOf('24h'), H);
  assert.match(page, /<svg[^>]*role="img"/);
  assert.match(page, new RegExp(`#${planted.id}</span> <b>ann</b> to <b>ivy</b>`));
  assert.match(page, /no answer yet/);
  assert.match(page, /1 reply not answered back<\/summary>/, 'bob\'s reply to ann is the last word, listed apart');
  assert.match(page, /<b>ann<\/b> and <b>bob<\/b><\/span><span class="pill">2<\/span><span class="sub">ann to bob: 1 message · bob to ann: 1 message · 1 reply not answered back/);
  assert.match(page, /cat in #ops: 1 message/);
  assert.match(page, /<b>24 hours<\/b>/);
  assert.match(page, /href="\/hub\?w=6h"/);
  assert.doesNotMatch(page, /SECRET/);
  assert.doesNotMatch(page, /may be out of date/);
  clock.t = T0 + 5 * HOUR;
  assert.match(views.hub(app.hubOf('24h'), H), /last posted 5 h ago, so these counts may be out of date/);
  assert.match(views.hub(app.hubOf('7d'), H), /<b>7 days<\/b>/);
  assert.match(views.holdings(app.holdingsView(clock.t), H), /href="\/hub">Hub</, 'the page is on the nav');
  // a long name is shortened in the drawing and whole in its title and the lists; one just sent is not yet amber
  nid = 0;
  const long = 'seat-with-a-very-long-name-indeed';
  app.store.hub.put(summarize([dm(long, 'ann', clock.t - 10 * 60000), dm('ann', long, clock.t - 9 * 60000)], clock.t), clock.t);
  const p2 = views.hub(app.hubOf('6h'), H);
  assert.match(p2, />seat-with-a-very-lo\u2026<\/text>/);
  assert.match(p2, /<title>seat-with-a-very-long-name-indeed: sent 1/);
  assert.match(p2, /just sent/);
  assert.doesNotMatch(p2, /stroke:var\(--wait\)/, 'nothing amber while it is in flight');
  const noSvc = { ...app.hubOf('6h'), services: [] };
  assert.doesNotMatch(views.hub(noSvc, H), /Messages to or from  /);
});

test('the collector script reads an archive and writes a snapshot with names and counts and no message text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-collector-'));
  const arch = join(dir, 'room.jsonl');
  nid = 0;
  const now = Date.now();
  const lines = [dm('ann', 'bob', now - HOUR), dm('cat', 'ann', now - 2 * HOUR), { id: ++nid, from: 'ann', to: 'lead', kind: 'claim', text: 'SECRET-WORDS claim', ts: iso(now - HOUR) }];
  writeFileSync(arch, lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n');
  const out = join(dir, 'snap.json');
  const script = fileURLToPath(new URL('../scripts/hub-collector.mjs', import.meta.url));
  const said = execFileSync(process.execPath, [script, '--out', out], { env: { ...process.env, CHILLACKS_ARCHIVE: arch }, encoding: 'utf8' });
  assert.match(said, /read 4 lines \(last #3\); 3 names, 2 hours, 2 counts, 2 unanswered; left out \{"claim":1,"unreadable":1\}/);
  const text = readFileSync(out, 'utf8');
  assert.doesNotMatch(text + said, /SECRET/);
  const snap = JSON.parse(text);
  assert.equal(checkSnapshot(snap, Date.now()).ok, true);
  // it will not overwrite a file, and with no board named it posts nothing
  assert.throws(() => execFileSync(process.execPath, [script, '--out', out], { env: { ...process.env, CHILLACKS_ARCHIVE: arch }, stdio: 'pipe' }), /EEXIST/);
  assert.equal(readFileSync(out, 'utf8'), text, 'the file it would not overwrite is unchanged');
  assert.throws(() => execFileSync(process.execPath, [script], { env: { ...process.env, CHILLACKS_ARCHIVE: arch, MUSTER_URL: '' }, stdio: 'pipe' }), /set MUSTER_URL/);
});

test('the collector says so when a snapshot is too big for the board, and posts nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-collector-'));
  const arch = join(dir, 'room.jsonl');
  const now = Date.now();
  const lines = [];
  for (let i = 0; i < 6000; i += 1) lines.push(JSON.stringify({ id: i + 1, from: 'sender-with-a-long-name-' + i, to: 'recipient-with-a-long-name-' + i, ts: iso(now - HOUR) }));
  writeFileSync(arch, lines.join('\n') + '\n');
  const script = fileURLToPath(new URL('../scripts/hub-collector.mjs', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [script], { env: { ...process.env, CHILLACKS_ARCHIVE: arch, MUSTER_URL: 'http://board.invalid:1' }, stdio: 'pipe' }), /over what the board takes; nothing was posted/);
});
