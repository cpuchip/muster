import test from 'node:test';
import { CALL_JS, callPageHtml } from '../src/call.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { makeServer } from '../src/server.mjs';
import { DRAFT_TTL_MS, TALK_SEATS, makeCallHub } from '../src/call.mjs';

const PUBLIC = 'http://board.example:8150';
const SEATS = ['ann', 'ben', 'cat', 'dov', 'eve'];

async function start(cfg = { callScreen: { enabled: true } }, made = []) {
  let clock = Date.UTC(2026, 0, 5, 12, 0, 0);
  const logs = [];
  const s = makeServer({ publicUrl: PUBLIC, ...cfg }, { log: (m) => logs.push(String(m)), clientIp: () => '100.64.0.5', now: () => clock });
  made.push(s);
  const { port } = await s.listen(0, '127.0.0.1');
  const tok = Object.fromEntries(SEATS.map((n) => [n, s.app.store.tokens.mint(n, 'seat')]));
  tok.foreman = s.app.store.tokens.mint('foreman', 'foreman');
  tok.desk = s.app.store.tokens.mint('desk-call', 'call_feed');
  async function req(p, { token, cookie, body, method = body === undefined ? 'GET' : 'POST', origin = cookie && PUBLIC } = {}) {
    const h = {};
    if (token) h.Authorization = `Bearer ${token}`;
    if (cookie) h.Cookie = cookie;
    if (origin) h.Origin = origin;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch {}
    return { status: r.status, j, text };
  }
  const form = await fetch(`http://127.0.0.1:${port}/signin`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(s.app.store.human.signinCode('boss'))}`,
  });
  const cookie = form.headers.get('set-cookie').split(';')[0];
  const ok = async (p, o) => { const r = await req(p, o); assert.equal(r.status, 200, `${p}: ${r.text.slice(0, 300)}`); return r.j; };
  await ok('/api/projects', { token: tok.foreman, body: { name: 'alpha', lead: 'dov' } });
  await ok('/api/tickets', { token: tok.dov, body: { title: 'Pick a colour', project: 'alpha', worker: 'ann', readers: ['cat'] } });
  await ok('/api/tickets/T1/claim', { token: tok.ann, body: {} });
  const ask = (await ok('/api/tickets/T1/ask', { token: tok.ann, body: { what: 'Red or blue?', options: ['Red', 'Blue'], recommend: 'Red', why: 'Warm' } })).ticket.approval.id;
  await ok('/api/tickets/T1/promote', { token: tok.dov, body: { approval: ask, recommend: 'Red', against: 'Blue calms' } });
  const desk = (over = {}) => ok('/api/call/ready', { token: tok.desk, body: { seats: SEATS.slice(0, 5), max: 7, ...over } });
  const feed = (over = {}) => ok('/api/call/feed', { token: tok.desk, body: { active: true, callId: 'c1', seats: [{ name: 'ann', state: 'on the call' }], about: [ask], ...over } });
  const view = () => ok('/api/call/desk', { cookie });
  const state = async () => (await ok('/api/call/state', { cookie })).call;
  const notes = () => s.app.store.eventsOf('T1').filter((e) => e.kind === 'note');
  return { s, base: `http://127.0.0.1:${port}`, req, ok, tok, cookie, ask, desk, feed, view, state, notes, logs, on: (ms) => { clock += ms; }, at: () => clock };
}

/* a board that fails half way up is closed again, or its open socket keeps the test run alive */
async function boot(cfg) {
  const made = [];
  try { return await start(cfg, made); } catch (e) { for (const s of made) await s.close(); throw e; }
}

const LINES = (t) => [{ who: 'Boss', text: 'Why not blue?', at: t }, { who: 'ann', text: 'It fades in the sun.', at: t + 1000 }, { who: 'Boss', text: 'My aunt likes blue.', at: t + 2000 }];

test('T476: only the signed-in human calls, keeps and drops; only the desk token speaks for the desk', async () => {
  const b = await boot();
  try {
    await b.desk();
    for (const p of ['/api/call/talk', '/api/call/keep', '/api/call/drop']) {
      assert.equal((await b.req(p, { body: {} })).status, 401, p);
      for (const t of [b.tok.ann, b.tok.foreman, b.tok.desk]) assert.equal((await b.req(p, { token: t, body: {} })).status, 403, p);
      assert.equal((await b.req(p, { cookie: b.cookie, body: {}, origin: 'http://evil.example' })).status, 403, `${p} from another page`);
    }
    for (const t of [b.tok.ann, b.tok.foreman, b.tok.desk]) assert.equal((await b.req('/api/call/desk', { token: t })).status, 403);
    for (const p of ['/api/call/ready', '/api/call/summary']) {
      assert.equal((await b.req(p, { body: {} })).status, 401);
      assert.equal((await b.req(p, { token: b.tok.ann, body: {} })).status, 403);
      assert.equal((await b.req(p, { cookie: b.cookie, body: {} })).status, 403);
    }
    // and a seat cannot dress a note up as a piece of a call
    assert.equal((await b.req('/api/tickets/T1/note', { token: b.tok.ann, body: { text: 'he said yes', call: true } })).j.code, 'role');
  } finally { await b.s.close(); }
});

test('T476: the page offers those who wrote it and work on it, and the button only where calls are on', async () => {
  const b = await boot();
  try {
    const page = await b.req(`/advisors/${b.ask}`, { cookie: b.cookie });
    assert.match(page.text, /id="talk-open"/);
    const crew = JSON.parse(/"crew":(\[.*?\])/.exec(page.text)[1]);
    assert.deepEqual(crew.map((c) => [c.seat, c.first]), [['ann', true], ['dov', true], ['cat', false]]);
  } finally { await b.s.close(); }
  const off = await boot({});
  try {
    const page = await off.req(`/advisors/${off.ask}`, { cookie: off.cookie }).catch(() => null);
    assert.ok(page && page.status === 200 && !page.text.includes('id="talk-open"'));
  } finally { await off.s.close(); }
});

test('T476: a tap is picked up once, and lapses when nobody picks it up', async () => {
  const b = await boot();
  try {
    const talk = (seats, about = b.ask) => b.req('/api/call/talk', { cookie: b.cookie, body: { about, seats } });
    assert.equal((await b.view()).here, false);
    assert.equal((await talk(['ann'])).j.code, 'no_desk');
    assert.equal((await b.desk()).want, null);
    assert.equal((await b.view()).here, true);
    assert.equal((await talk(['ann', 'zed'])).j.code, 'not_callable');
    assert.equal((await talk(SEATS.slice(0, TALK_SEATS + 1))).j.code, 'too_many');
    assert.equal((await talk([])).status, 400);
    assert.equal((await talk(['ann'], 'A999')).j.code, 'not_open');
    const { want } = (await talk(['ann', 'ben'])).j;
    assert.equal((await talk(['cat'])).j.code, 'busy', 'one at a time');
    // offered until it says it took it, so a lost answer is not a lost call
    assert.deepEqual((await b.desk()).want, { id: want.id, about: b.ask, seats: ['ann', 'ben'] });
    assert.equal((await b.desk()).want.id, want.id);
    assert.equal((await b.desk({ took: want.id })).want, null);
    assert.equal((await b.view()).want.state, 'taken');
    assert.equal((await b.desk()).want, null, 'taken once');
    // refused, with a reason he can read
    const second = (await talk(['cat'])).j.want;
    assert.ok(second.id > want.id);
    await b.desk({ refused: { id: second.id, why: 'nobody' } });
    assert.deepEqual([(await b.view()).want.state, (await b.view()).want.why], ['refused', 'nobody']);
    // nobody picks it up: it must not start a call later
    await talk(['cat']);
    b.on(31_000);
    assert.equal((await b.desk()).want, null);
    assert.equal((await b.view()).want.why, 'lapsed');
    // the desk had it already and says so late: they were called, so the page says that
    const late = (await talk(['cat'])).j.want;
    b.on(29_000);
    assert.equal((await b.desk()).want.id, late.id);
    b.on(1_500);
    assert.equal((await b.view()).want.why, 'lapsed');
    assert.equal((await b.desk({ took: late.id })).want, null);
    assert.equal((await b.view()).want.state, 'taken');
    const later = (await talk(['cat'])).j.want;
    b.on(31_000);
    await b.desk({ refused: { id: later.id, why: 'busy' } });
    assert.deepEqual([(await b.view()).want.state, (await b.view()).want.why], ['refused', 'busy']);
    await b.desk({ took: later.id });
    assert.equal((await b.view()).want.state, 'refused', 'only a lapsed one can still be taken');
    b.on(16_000);
    assert.equal((await b.view()).here, false, 'a desk that went quiet is not there');
  } finally { await b.s.close(); }
});

test('T476: bringing seats into a call that is on counts those who are on it', async () => {
  const b = await boot();
  try {
    await b.desk({ max: 3 });
    await b.feed({ about: [], seats: [{ name: 'ann', state: 'x' }, { name: 'ben', state: 'x' }] });
    const talk = (seats) => b.req('/api/call/talk', { cookie: b.cookie, body: { about: b.ask, seats } });
    assert.equal((await talk(['cat', 'dov'])).j.code, 'too_many');
    assert.equal((await talk(['ben', 'cat'])).status, 200);
    assert.deepEqual((await b.view()).call, { seats: ['ann', 'ben'], about: [], talking: false });
    // the same tap again, once they are on and it is about this: nothing starts a second time
    const took = (await b.view()).want.id;
    await b.desk({ max: 3, took });
    await b.feed({ seats: ['ann', 'ben', 'cat'].map((name) => ({ name, state: 'x' })) });
    const again = await talk(['ben', 'cat']);
    assert.deepEqual([again.status, again.j.want], [200, null]);
    assert.deepEqual([(await b.desk({ max: 3 })).want, (await b.view()).want.id], [null, took]);
    await b.feed({ seats: ['ann', 'ben'].map((name) => ({ name, state: 'x' })) });
    assert.ok((await talk(['ben', 'cat'])).j.want, 'somebody new is a new request');
  } finally { await b.s.close(); }
});

test('T476: what waits to be kept is never part of the shared call state, which other pages send whole', () => {
  let t = 1_000_000;
  const hub = makeCallHub({ now: () => t });
  const said = { who: 'Boss', text: 'Words from a call', at: t };
  assert.ok(hub.applyFeed({ active: true, callId: 'c1', seats: [{ name: 'ann', state: 'x' }], about: ['A1'], lines: [] }).ok);
  t += 10;
  assert.ok(hub.applyFeed({ active: true, callId: 'c1', seats: [{ name: 'ann', state: 'x' }], about: ['A1'], lines: [{ ...said, at: t }] }).ok);
  assert.ok(hub.applyFeed({ active: false }).ok);
  assert.equal(hub.waitingDrafts()[0].lines[0].text, said.text, 'it waits');
  assert.ok(!JSON.stringify(hub.snapshot()).includes(said.text));
  assert.ok(!('drafts' in hub.snapshot()));
  t += DRAFT_TTL_MS + 1;
  assert.deepEqual(hub.waitingDrafts(), []);
});

test('T476: an open call page gets the draft the moment the call ends, without a reload', async () => {
  const b = await boot();
  const stop = new AbortController();
  try {
    const res = await fetch(b.base + '/call/events', { headers: { Cookie: b.cookie }, signal: stop.signal });
    let got = '';
    const reading = (async () => { try { for await (const c of res.body) got += Buffer.from(c).toString(); } catch {} })();
    await b.feed({ callId: 'c1', lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    const drafts = () => got.split('\n\n').filter((e) => e.startsWith('event: call\n')).map((e) => JSON.parse(e.split('data: ')[1]).drafts).at(-1);
    for (let i = 0; i < 100 && !(drafts() || []).length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((drafts() || []).map((d) => d.lines.length), [3]);
    stop.abort();
    await reading;
  } finally { stop.abort(); await b.s.close(); }
});

test('T476: after a call its words are on his own /call only: not in the ship board, not on a shared station, not once a screen becomes one', async () => {
  const b = await boot();
  const stop = new AbortController();
  const SAID = /My aunt likes blue/;
  try {
    const signIn = async (station) => (await fetch(b.base + '/signin', {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(b.s.app.store.human.signinCode('boss', b.at(), undefined, { station }))}`,
    })).headers.get('set-cookie').split(';')[0];
    const station = await signIn(true), later = await signIn(false);
    const open = async (path, cookie) => {
      const got = { text: '', status: 0 };
      const res = await fetch(b.base + path, { headers: { Cookie: cookie }, signal: stop.signal });
      got.status = res.status;
      (async () => { try { for await (const c of res.body) got.text += Buffer.from(c).toString(); } catch {} })();
      return got;
    };
    const drafts = (g) => g.text.split('\n\n').map((e) => /event: (?:call|snapshot)\ndata: (.*)$/s.exec(e)).filter(Boolean).map((x) => { const d = JSON.parse(x[1]); return (d.call || d).drafts; }).at(-1);
    const until = async (ok, what) => { for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(ok(), what); };
    await b.feed({ callId: 'c1', lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    // opened after the call, so what a page gets on opening is looked at too
    const live = { ownShip: await open('/ship/events', b.cookie), stationShip: await open('/ship/events', station), stationCall: await open('/call/events', station), own: await open('/call/events', b.cookie), later: await open('/call/events', later) };
    for (const [k, g] of Object.entries(live)) assert.equal(g.status, 200, k);
    await until(() => (drafts(live.own) || []).length === 1 && (drafts(live.later) || []).length === 1, 'his own screens have it');
    await until(() => drafts(live.stationCall), 'the station has its first picture');
    assert.deepEqual(drafts(live.stationCall), [], 'what a station gets on opening');
    // a second call ends while they are open
    await b.feed({ callId: 'c2', lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    await until(() => (drafts(live.own) || []).length === 2 && (drafts(live.later) || []).length === 2, 'and the next one');
    assert.deepEqual(drafts(live.stationCall), []);
    // while a call is on, his own ship board has its lines; what counts here is what is sent once it is over
    const afterEnd = (g) => { const e = g.text.split('\n\n').filter((x) => /^(?:retry: \d+\n)?event:/.test(x)); const i = e.findLastIndex((x) => x.includes('"active":true')); return e.slice(i + 1).join('\n'); };
    for (const k of ['ownShip', 'stationShip', 'stationCall']) { assert.ok(afterEnd(live[k]).length > 10, k); assert.doesNotMatch(afterEnd(live[k]), SAID, k); }
    for (const [path, cookie] of [['/api/ship/state', b.cookie], ['/api/ship/state', station], ['/api/call/state', station], ['/call', station], ['/ship', station]]) {
      const r = await b.req(path, { cookie });
      assert.equal(r.status, 200, path);
      assert.doesNotMatch(r.text, SAID, path);
    }
    assert.match((await b.req('/api/call/state', { cookie: b.cookie })).text, SAID);
    // a station can't keep or drop one either, by its number
    const id = (await b.state()).drafts[0].id;
    for (const [path, body] of [['/api/call/keep', { draft: id, about: b.ask, lines: [1] }], ['/api/call/drop', { draft: id }], ['/api/call/talk', { about: b.ask, seats: ['ann'] }], ['/api/call/say', { callId: 'c2', text: 'hi' }], ['/api/call/desk', undefined]]) {
      const r = await b.req(path, { cookie: station, body });
      assert.deepEqual([r.status, r.j.code], [403, 'station'], path);
    }
    assert.equal((await b.state()).drafts.length, 2);
    // his own screen made a station: the /call page it has open lets go of them
    await b.ok('/api/ship/station', { cookie: later, body: {} });
    await until(() => (drafts(live.later) || [1]).length === 0, 'let go');
    assert.equal(drafts(live.own).length, 2);
  } finally { stop.abort(); await b.s.close(); }
});

test('T476: while a call is on, a shared station is told only that; a screen that becomes one during the call lets go of it', async () => {
  let drawn = 1;
  const canvas = createServer((q, a) => { a.setHeader('Content-Type', 'application/json'); a.end(JSON.stringify({ panels: [{ panel: 'p', title: 'PANELWORD ' + drawn }] })); });
  await new Promise((ok) => canvas.listen(0, '127.0.0.1', ok));
  const b = await boot({ callScreen: { enabled: true, canvasPollMs: 200 }, canvasUrl: `http://127.0.0.1:${canvas.address().port}` });
  const stop = new AbortController();
  // every kind of thing a call says of itself
  const WORDS = /LINEWORD|SHOWWORD|PENDWORD|PANELWORD|ROOMWORD|c-secret|"ann"\s*,\s*"state"|"pinned":true|"about":\["/;
  try {
    const signIn = async (station) => (await fetch(b.base + '/signin', {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(b.s.app.store.human.signinCode('boss', b.at(), undefined, { station }))}`,
    })).headers.get('set-cookie').split(';')[0];
    const station = await signIn(true), later = await signIn(false);
    const open = async (path, cookie) => {
      const got = { text: '' };
      const res = await fetch(b.base + path, { headers: { Cookie: cookie }, signal: stop.signal });
      assert.equal(res.status, 200, path);
      (async () => { try { for await (const c of res.body) got.text += Buffer.from(c).toString(); } catch {} })();
      return got;
    };
    const until = async (ok, what) => { for (let i = 0; i < 150 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(ok(), what); };
    const say = (n) => b.ok('/api/call/feed', { token: b.tok.desk, body: {
      active: true, callId: 'c-secret', seats: [{ name: 'ann', state: 'speaking' }], talking: false, speaking: 'ann', about: [b.ask], cards: [b.ask],
      lines: [{ who: 'boss', text: 'LINEWORD ' + n, at: b.at() }], show: [{ who: 'ann', text: 'SHOWWORD' }], pending: { text: 'PENDWORD', mode: 'held', why: 'key' },
    } });
    const before = { ship: await open('/ship/events', station), call: await open('/call/events', station) }; // open when it starts
    await say(1);
    const during = { ship: await open('/ship/events', station), call: await open('/call/events', station) }; // opened while it is on
    const own = { ship: await open('/ship/events', later), call: await open('/call/events', later) };
    await say(2);
    for (const k of ['ship', 'call']) {
      await until(() => /LINEWORD 2/.test(own[k].text) && /SHOWWORD/.test(own[k].text) && /"pinned":true/.test(own[k].text), 'his own ' + k + ' has it all');
      for (const g of [before, during]) await until(() => /"station":true,"active":true/.test(g[k].text), 'a station knows a call is on: ' + k);
    }
    drawn = 2;
    await until(() => /PANELWORD 1/.test(own.call.text) && /PANELWORD 2/.test(own.call.text), 'and the room screen, as it changes');
    await b.ok('/api/tickets', { token: b.tok.dov, body: { title: 'Another job', project: 'alpha' } }); // the board changes, everything is sent again
    await until(() => /Another job|event: update/.test(before.ship.text), 'sent again');
    // a seat puts something private in its room meanwhile: that is sent by the room, to every open ship page
    const preview = await open('/ship/events?view=house', later);
    const updates = (g) => g.text.split('event: update').length;
    const had = { station: updates(before.ship), preview: updates(preview) };
    await b.ok('/api/crew-rooms/ann/items', { token: b.tok.ann, body: { kind: 'log', title: 'ROOMWORD', body: 'mine' } });
    await until(() => /ROOMWORD/.test(own.ship.text) && updates(before.ship) > had.station && updates(preview) > had.preview, 'sent to all three');
    const last = (g) => g.text.slice(g.text.lastIndexOf('event: update'));
    assert.match(last(own.ship), /LINEWORD 2/);
    assert.match(last(preview), /LINEWORD 2/, 'his own preview of the house still shows him his call');
    assert.doesNotMatch(preview.text, /ROOMWORD/, 'but nothing of a room that has no yes');
    await new Promise((r) => setTimeout(r, 300));
    for (const [n, g] of [['before', before], ['during', during]]) for (const k of ['ship', 'call']) assert.doesNotMatch(g[k].text, WORDS, n + ' ' + k);
    for (const path of ['/api/ship/state', '/api/call/state']) {
      assert.doesNotMatch((await b.req(path, { cookie: station })).text, WORDS, path);
      assert.match((await b.req(path, { cookie: later })).text, /LINEWORD 2/, path);
    }
    // the page of a question offers no call there
    assert.match((await b.req('/advisors/' + b.ask, { cookie: later })).text, /id="talk-open"/);
    assert.doesNotMatch((await b.req('/advisors/' + b.ask, { cookie: station })).text, /id="talk-open"/);

    // one of his own screens becomes a station in the middle of it
    const cut = { ship: own.ship.text.length, call: own.call.text.length };
    await b.ok('/api/ship/station', { cookie: later, body: {} });
    for (const k of ['ship', 'call']) await until(() => /"station":true,"active":true/.test(own[k].text.slice(cut[k])), 'told at once, before anything else is said: ' + k);
    await say(3);
    assert.match(JSON.stringify(await b.state()), /LINEWORD 3/);
    await new Promise((r) => setTimeout(r, 300));
    for (const k of ['ship', 'call']) assert.doesNotMatch(own[k].text.slice(cut[k]), WORDS, 'after it became one: ' + k);
    for (const path of ['/api/ship/state', '/api/call/state']) assert.doesNotMatch((await b.req(path, { cookie: later })).text, WORDS, path);

    // a browser that signs in once more, as a station: the pages it has open under the old sign-in are cut and come back as one
    const third = await signIn(false);
    let ended = 0;
    const heard = {};
    for (const path of ['/call/events', '/ship/events', '/events']) {
      const res = await fetch(b.base + path, { headers: { Cookie: third }, signal: stop.signal });
      heard[path] = '';
      (async () => { try { for await (const c of res.body) heard[path] += Buffer.from(c).toString(); ended++; } catch {} })();
    }
    await fetch(b.base + '/signin', {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: third },
      body: `code=${encodeURIComponent(b.s.app.store.human.signinCode('boss', b.at(), undefined, { station: true }))}`,
    });
    await until(() => ended === 3, 'cut');
    assert.match(heard['/events'], /event: station/, 'an open canvas page is told before it is cut, so it lets go of the canvas at once');

    // over: the station hears that too
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    for (const k of ['ship', 'call']) await until(() => /"station":true,"active":false/.test(before[k].text), 'over: ' + k);
  } finally { stop.abort(); await b.s.close(); canvas.close(); }
});

test('T476: the words of a call about an ask wait as a draft however it ends; any other call leaves nothing', async () => {
  const b = await boot();
  try {
    const end = { off: () => b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } }), gone: async () => b.on(61_000), next: () => b.feed({ callId: 'c9', about: [], lines: [] }) };
    for (const [how, stop] of Object.entries(end)) {
      await b.feed({ callId: `c-${how}`, lines: LINES(b.at()) });
      assert.equal((await b.state()).drafts.length, 0, 'nothing while it is on');
      await stop();
      const c = await b.state();
      assert.equal(c.drafts.length, 1, how);
      assert.deepEqual(c.drafts[0].lines.map((l) => l.text), LINES(0).map((l) => l.text));
      assert.deepEqual(c.lines, [], 'the call itself is wiped as before');
      await b.ok('/api/call/drop', { cookie: b.cookie, body: { draft: c.drafts[0].id } });
      assert.equal((await b.state()).drafts.length, 0);
    }
    // the feed goes quiet for a minute and comes back with the same call: one draft, with all of it
    await b.feed({ callId: 'c2', lines: LINES(b.at()).slice(0, 1) });
    b.on(61_000);
    assert.equal((await b.state()).drafts[0].lines.length, 1);
    await b.feed({ callId: 'c2', lines: LINES(b.at()) });
    await end.off();
    assert.deepEqual((await b.state()).drafts.map((d) => d.lines.length), [3]);
    await b.ok('/api/call/drop', { cookie: b.cookie, body: { draft: (await b.state()).drafts[0].id } });
    // a call about nothing on the board: gone, as it always was
    await b.feed({ about: [], lines: LINES(b.at()) });
    await end.off();
    assert.equal((await b.state()).drafts.length, 0);
    // what was said before the ask came into the call is not part of its draft
    const t = b.at();
    await b.feed({ callId: 'c3', about: [], lines: LINES(t) });
    await b.feed({ callId: 'c3', lines: LINES(t) });
    await b.feed({ callId: 'c3', lines: [...LINES(t), { who: 'Boss', text: 'Now, the colour.', at: t + 9000 }] });
    await end.off();
    assert.deepEqual((await b.state()).drafts[0].lines.map((l) => l.text), ['Now, the colour.']);
    // the desk clearing by hand leaves none
    await b.feed({ callId: 'c4', lines: LINES(b.at()) });
    await b.ok('/api/call/clear', { token: b.tok.desk, body: {} });
    assert.equal((await b.state()).drafts.length, 1);
    // and a day later it is gone by itself
    b.on(DRAFT_TTL_MS + 1000);
    assert.equal((await b.state()).drafts.length, 0);
  } finally { await b.s.close(); }
});

test('T476: he keeps exactly what he picked, marked as a record; nothing else of the call is written anywhere', async () => {
  const b = await boot();
  try {
    await b.feed({ lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    await b.ok('/api/call/summary', { token: b.tok.desk, body: { callId: 'c1', who: 'ann', text: 'Blue fades; red stays.' } });
    assert.equal((await b.req('/api/call/summary', { token: b.tok.desk, body: { callId: 'other', who: 'ann', text: 'x' } })).status, 404);
    const d = (await b.state()).drafts[0];
    assert.deepEqual(d.summary, { who: 'ann', text: 'Blue fades; red stays.' });
    const before = b.notes().length;
    const keep = (body) => b.req('/api/call/keep', { cookie: b.cookie, body: { draft: d.id, about: b.ask, ...body } });
    assert.equal((await keep({ lines: [] })).j.code, 'nothing_picked');
    assert.equal((await keep({ lines: [99] })).status, 400);
    assert.equal((await keep({ lines: [2], about: 'A77' })).status, 400);
    assert.equal(b.notes().length, before);
    assert.equal((await keep({ lines: [2], summary: true })).status, 200);
    const kept = b.notes().at(-1);
    assert.equal(kept.call, true);
    assert.equal(kept.about, b.ask);
    assert.equal(kept.text, `From a call that ended 2026-01-05 12:00Z, kept as a record. Not an answer and not an approval.\n\nSummary by ann: Blue fades; red stays.\n\nann: It fades in the sun.`);
    assert.equal((await b.state()).drafts.length, 0, 'the rest is gone');
    assert.equal((await keep({ lines: [2] })).status, 404, 'a second tap writes nothing');
    assert.equal(b.notes().length, before + 1);
    // the ask still waits for his tap, and what he did not pick is in no event and no log
    assert.equal((await b.req(`/advisors/${b.ask}`, { cookie: b.cookie })).text.includes('id="answer-row"'), true);
    const all = JSON.stringify(b.s.app.store.eventsOf('T1')) + b.logs.join('\n');
    assert.ok(!all.includes('aunt') && !all.includes('Why not blue'));
    // trimmed by hand: his text, and it says so
    await b.feed({ callId: 'c2', lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    const d2 = (await b.state()).drafts[0];
    await b.ok('/api/call/keep', { cookie: b.cookie, body: { draft: d2.id, about: b.ask, lines: [1, 2], text: 'ann: It fades.' } });
    assert.match(b.notes().at(-1).text, /and changed by hand\. Not an answer and not an approval\.\n\nann: It fades\.$/);
  } finally { await b.s.close(); }
});

test('T476: a kept piece never reaches a seat as something he says or decides', async () => {
  const b = await boot();
  try {
    await b.feed({ lines: LINES(b.at()) });
    await b.ok('/api/call/feed', { token: b.tok.desk, body: { active: false } });
    const d = (await b.state()).drafts[0];
    await b.ok('/api/call/keep', { cookie: b.cookie, body: { draft: d.id, about: b.ask, lines: [1] } });
    const told = b.s.app.toldOf('T1');
    const s = JSON.stringify(told);
    assert.ok(!s.includes('Why not blue'), 'the wake does not carry the words');
    const inbox = await b.req('/api/inbox', { token: b.tok.ann });
    assert.ok(!/"kind":"said"/.test(inbox.text), inbox.text.slice(0, 400));
    await b.ok('/api/tickets/T1/note', { cookie: b.cookie, body: { text: 'Try it on the wall first' } });
    assert.match(JSON.stringify(b.s.app.toldOf('T1')), /said/, 'and his own note still arrives as his');
    const ticket = await b.req('/t/T1', { cookie: b.cookie });
    assert.match(ticket.text, /from a call · on /);
  } finally { await b.s.close(); }
});

test('the call page of a shared station has no typing box, and the page script never counts on one', () => {
  assert.ok(callPageHtml({}).includes('id="say-form"'));
  assert.ok(!callPageHtml({ isStation: true }).includes('id="say-form"'));
  const block = CALL_JS.indexOf('if (sayForm && sayInput && saySend) {');
  assert.ok(block > 0, 'the listeners are only set when the box is there');
  const uses = CALL_JS.slice(0, block).split('\n').filter((l) => /\bsay(Form|Input|Send)\./.test(l));
  assert.ok(uses.length >= 4, 'the uses are found');
  for (const l of uses) assert.match(l, /^\s*if \(say(Form|Input|Send)\)/, 'asks first whether the box is there: ' + l.trim());
});
