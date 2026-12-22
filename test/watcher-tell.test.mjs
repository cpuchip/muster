/* T463: a watcher entry with `tell` sends its news to a seat, never to the human's phone. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeApp } from '../src/app.mjs';
import { makeServer } from '../src/server.mjs';
import { exportBackup } from '../src/backup.mjs';
import { parseWatchersConfig } from '../src/watchers.mjs';
import { wakeText } from '../src/wake.mjs';

const MIN = 60 * 1000;
const NOON = Date.UTC(2026, 11, 22, 20, 0, 0); // 14:00 in Chicago
const TOLD = { box: 'box-a', token: 'col-a', watcher: 'restart-watch', everyMinutes: 60, graceMinutes: 150, tell: 'ann' };
const PAGED = { box: 'box-a', token: 'col-a', everyMinutes: 5, graceMinutes: 15 };

/* a board with a stand-in room: seats in `away` are handed nothing (delivered_to 0), those in `refuse` get a 500 */
function rig(boxes, { startAt = NOON, db = ':memory:', cfg = {} } = {}) {
  const clock = { t: startAt };
  const room = { got: [], tried: [], away: new Set(), refuse: new Set(), says: true };
  const paged = []; const logs = [];
  const fetch = async (url, init = {}) => {
    if (String(url).endsWith('/send')) {
      const m = JSON.parse(init.body);
      room.tried.push({ ...m, at: clock.t });
      if (room.refuse.has(m.to)) return { ok: false, status: 500, text: async () => '' };
      const n = room.away.has(m.to) ? 0 : 1;
      if (n) room.got.push(m);
      return { ok: true, status: 200, text: async () => (room.says ? JSON.stringify({ ok: true, delivered_to: n }) : 'ok') };
    }
    paged.push(String(init.body || ''));
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const app = makeApp({
    db, publicUrl: 'http://board.example', wakeSettleSeconds: 0,
    chillacks: { url: 'http://hub.example', from: 'muster', token: 'x' },
    ntfy: { url: 'http://ntfy.example', topic: 'alerts', token: 'x' },
    watchers: { boxes }, ...cfg,
  }, { now: () => clock.t, fetch, log: (m) => logs.push(String(m)) });
  const col = app.store.tokens.verify(app.store.tokens.mint('col-a', 'collector', clock.t));
  const checkIn = (watcher = 'restart-watch', ok = true) => assert.equal(app.api(col, 'POST', '/api/watchers', { watcher, box: 'box-a', ok }).status, 200);
  const pass = async (min, step = 5) => { for (let m = 0; m < min; m += step) { clock.t += step * MIN; await app.tick(); } };
  return { app, clock, room, paged, logs, checkIn, pass };
}

test('T463 config: tell is optional, must be a seat name, and is shown', () => {
  const parse = (tell) => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'c', ...(tell === undefined ? {} : { tell }) }] } }).entries.get('stall-watch:box-a');
  assert.equal(parse(undefined).tell, null);
  assert.equal(parse('ann').tell, 'ann');
  for (const bad of ['', ' ann', 'Ann', 'a,b', 7, true, ['ann'], {}]) assert.throws(() => parse(bad), /tell/, JSON.stringify(bad));
  const { app } = rig([TOLD]);
  assert.equal(app.api({ name: 'boss', role: 'human' }, 'GET', '/api/watchers').body.watchers[0].tell, 'ann');
});

test('T463 silence and return each reach the seat once, and the phone never', async () => {
  const r = rig([TOLD]);
  r.checkIn(); await r.pass(145);
  assert.equal(r.room.got.length, 0);
  await r.pass(600);
  assert.equal(r.room.got.length, 1);
  assert.equal(r.room.got[0].to, 'ann');
  assert.match(r.room.got[0].text, /^\[muster\] box-a: restart-watch stopped reporting \(last check-in 1\d\d min ago\)\nNo reply needed\.$/);
  r.checkIn(); await r.pass(60);
  assert.equal(r.room.got.length, 2);
  assert.match(r.room.got[1].text, /box-a: restart-watch is reporting again/);
  assert.deepEqual(r.paged, []);
});

test('T463 a box that never reports is told to the seat, day and night, and the phone hears nothing after the quiet hours either', async () => {
  const r = rig([TOLD], { startAt: Date.UTC(2026, 11, 23, 5, 0, 0), cfg: { quietHours: { from: '23:00', to: '07:00', tz: 'America/Chicago' } } });
  await r.pass(200);
  assert.equal(r.room.got.length, 1);
  assert.match(r.room.got[0].text, /restart-watch has never reported/);
  await r.pass(600);
  assert.equal(r.room.got.length, 1);
  assert.deepEqual(r.paged, []);
});

test('T463 a seat that is away: owed for a day, tried every half hour, handed over once when it is back', async () => {
  const r = rig([TOLD]);
  r.checkIn(); r.room.away.add('ann'); await r.pass(155 + 24 * 60);
  assert.equal(r.room.got.length, 0);
  assert.ok(r.room.tried.length >= 46 && r.room.tried.length <= 49, `${r.room.tried.length} tries in 24 h`);
  assert.equal(r.app.store.inbox.undelivered().length, 1);
  r.room.away.clear(); await r.pass(35);
  assert.equal(r.room.got.length, 1);
  await r.pass(120);
  assert.equal(r.room.got.length, 1);
  assert.deepEqual(r.paged, []);
});

test('T463 a room that refuses or is down: never given up on, never paged', async () => {
  const r = rig([TOLD]);
  r.checkIn(); r.room.refuse.add('ann'); await r.pass(155 + 24 * 60);
  assert.ok(r.room.tried.length > 5 && r.room.tried.length < 200, `${r.room.tried.length} tries`);
  r.room.refuse.clear(); await r.pass(35);
  assert.equal(r.room.got.length, 1);
  assert.deepEqual(r.paged, []);
});

test('T463 still owed after the board restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t463-')); const db = join(dir, 'muster.db');
  try {
    const a = rig([TOLD], { db });
    a.checkIn(); a.room.away.add('ann'); await a.pass(200);
    const at = a.clock.t; a.app.store.close();
    const b = rig([TOLD], { db, startAt: at });
    await b.pass(10);
    assert.equal(b.room.got.length, 1);
    assert.match(b.room.got[0].text, /stopped reporting/);
    assert.ok(!exportBackup(b.app.store, b.clock.t).text.includes('restart-watch'));
    b.app.store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('T463 a longer grace after a restart ends the silence: the seat hears that too, not the phone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'muster-t463-')); const db = join(dir, 'muster.db');
  try {
    const a = rig([TOLD], { db });
    a.checkIn(); await a.pass(200);
    const at = a.clock.t; a.app.store.close();
    const b = rig([{ ...TOLD, graceMinutes: 1000 }], { db, startAt: at });
    await b.pass(10);
    assert.equal(b.room.got.length, 1);
    assert.match(b.room.got[0].text, /is reporting again/);
    assert.deepEqual(b.paged, []);
    b.app.store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('T463 beside a ticket wake: the ticket wake is settled as before, only the news stays owed, and a wake that lands frees it', async () => {
  const r = rig([TOLD]);
  const lead = r.app.store.tokens.verify(r.app.store.tokens.mint('lead', 'foreman', r.clock.t));
  r.app.store.tokens.mint('ann', 'seat', r.clock.t);
  r.app.api(lead, 'POST', '/api/projects', { name: 'alpha', lead: null });
  const open = (title) => assert.equal(r.app.api(lead, 'POST', '/api/tickets', { title, project: 'alpha', worker: 'ann' }).status, 200);
  const watcherOwed = () => r.app.store.inbox.undelivered().filter((i) => i.seat === 'ann').map((i) => i.kind);
  r.checkIn(); r.room.away.add('ann'); await r.pass(145);
  open('first'); await r.pass(10);
  assert.ok(r.room.tried.some((m) => m.text.includes('first')));
  assert.deepEqual(watcherOwed(), ['watcher']);
  assert.deepEqual(r.app.wakeQueue().queued.filter((q) => q.seat === 'ann'), [], 'the queue shows only what goes out next');
  r.room.away.clear(); open('second'); await r.pass(10);
  assert.ok(r.room.got.some((m) => m.text.includes('second')));
  assert.ok(r.room.got.some((m) => m.text.includes('stopped reporting')), 'not kept waiting for the half hour');
  assert.deepEqual(watcherOwed(), []);
});

test('T463 other wakes to a seat that is away do not bring the news round sooner than every half hour', async () => {
  const r = rig([TOLD]);
  const lead = r.app.store.tokens.verify(r.app.store.tokens.mint('lead', 'foreman', r.clock.t));
  r.app.store.tokens.mint('ann', 'seat', r.clock.t);
  r.app.api(lead, 'POST', '/api/projects', { name: 'alpha', lead: null });
  r.checkIn(); r.room.away.add('ann'); await r.pass(155);
  for (let k = 0; k < 18; k++) { // 6 h, another wake every 20 min
    assert.equal(r.app.api(lead, 'POST', '/api/tickets', { title: 'job ' + k, project: 'alpha', worker: 'ann' }).status, 200);
    await r.pass(20);
  }
  assert.ok(r.room.tried.filter((m) => m.text.includes('job ')).length >= 12, 'the other wakes did go out');
  const news = r.room.tried.filter((m) => m.text.includes('stopped reporting')).map((m) => m.at);
  assert.ok(news.length >= 8, 'still tried: ' + news.length);
  for (let k = 1; k < news.length; k++) assert.ok(news[k] - news[k - 1] >= 30 * MIN, `try ${k} came ${(news[k] - news[k - 1]) / MIN} min after the last`);
});

test('T463 news that shares a message with a ticket wake leaves the ticket its link', () => {
  const news = { kind: 'watcher', ticket: null, text: 'box-a: restart-watch stopped reporting' };
  const wake = { kind: 'assigned', ticket: 'T7', text: 'T7 is yours' };
  for (const items of [[news, wake], [wake, news], [news, news, wake]]) assert.match(wakeText(items, 'http://board.example/'), /\(http:\/\/board\.example\/api\/tickets\/T7\)\. No reply needed\.$/);
  assert.ok(!wakeText([news, news], 'http://board.example').includes('/api/tickets/'));
});

test('T463 without tell nothing changes: the phone is paged, no seat is told, and other wakes count as sent to a seat that is away', async () => {
  const r = rig([PAGED]);
  r.checkIn('stall-watch'); await r.pass(20);
  assert.equal(r.paged.length, 1);
  assert.match(r.paged[0], /box-a: stall-watch stopped reporting/);
  r.checkIn('stall-watch'); await r.pass(10);
  assert.equal(r.paged.length, 2);
  assert.equal(r.room.tried.length, 0);
  r.room.away.add('ann');
  r.app.store.inbox.push('ann', { ticket: null, kind: 'liberty', text: 'free time' }, r.clock.t);
  await r.pass(60);
  assert.equal(r.room.tried.length, 1);
});

test('T463 one box, two watchers: only the one with tell is kept off the phone', async () => {
  const r = rig([TOLD, PAGED]);
  r.checkIn(); r.checkIn('stall-watch'); await r.pass(200);
  assert.equal(r.paged.length, 1); assert.match(r.paged[0], /stall-watch/); assert.ok(!r.paged[0].includes('restart-watch'));
  assert.equal(r.room.got.length, 1); assert.match(r.room.got[0].text, /restart-watch/);
});

test('T463 a room that does not say how many it reached counts as handed over', async () => {
  const r = rig([TOLD]); r.room.says = false;
  r.checkIn(); await r.pass(300);
  assert.equal(r.room.got.length, 1);
});

test('T463 no room set up: said in the log, kept in the inbox, not paged', async () => {
  const r = rig([TOLD], { cfg: { chillacks: null } });
  assert.ok(r.logs.some((l) => l.includes('"tell" is set')));
  r.checkIn(); await r.pass(300);
  assert.equal(r.app.store.inbox.pending('ann').length, 1);
  assert.deepEqual(r.paged, []);
});

test('T463 only: over http that token checks in and does nothing else, and a collector without it still posts counts', async () => {
  assert.throws(() => parseWatchersConfig({ watchers: { boxes: [{ box: 'box-a', token: 'c', only: 'yes' }] } }), /only/);
  const s = makeServer({ publicUrl: 'http://board.example', watchers: { boxes: [{ ...TOLD, only: true }, { ...PAGED, box: 'box-b', token: 'col-b' }] } }, { log: () => {} });
  const { port } = await s.listen(0, '127.0.0.1');
  try {
    const mint = (n, role) => s.app.store.tokens.mint(n, role, Date.now());
    const only = mint('col-a', 'collector'); const free = mint('col-b', 'collector'); const lead = mint('lead', 'foreman');
    const call = async (token, method, path, body, type = 'application/json') => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': type }) }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
      return { status: r.status, text: await r.text() };
    };
    await call(lead, 'POST', '/api/projects', { name: 'alpha' });
    await call(lead, 'POST', '/api/tickets', { title: 'one', project: 'alpha' });
    const up = JSON.parse((await call(lead, 'POST', '/api/tickets/T1/upload?name=a.txt', 'secret words', 'text/plain')).text);
    const sha = /[0-9a-f]{64}/.exec(JSON.stringify(up))[0];
    assert.equal((await call(lead, 'GET', `/api/tickets/T1/files/${sha}`)).text, 'secret words');

    const report = { watcher: 'restart-watch', box: 'box-a', ok: true };
    assert.equal((await call(only, 'POST', '/api/watchers', report)).status, 200);
    assert.equal((await call(only, 'POST', '/api/watchers', { ...report, box: 'box-b' })).status, 403);
    for (const [method, path, body, type] of [
      ['GET', '/api/me'], ['GET', '/api/tickets'], ['GET', '/api/tickets/T1'], ['GET', '/api/watchers'], ['GET', '/api/inbox'], ['GET', '/api/backup'],
      ['GET', `/api/tickets/T1/files/${sha}`], ['POST', '/api/tickets/T1/upload?name=b.txt', 'x', 'text/plain'], ['POST', '/api/tickets/T1/note', { text: 'x' }],
      ['POST', '/api/hub', {}], ['POST', '/api/usage', {}], ['POST', '/api/claude-auth', {}], ['POST', '/api/holdings/check', {}], ['POST', '/api/drills', {}],
      ['POST', '/api/watchers/x', report], ['GET', '/'], ['GET', '/t/T1'], ['GET', '/events'],
    ]) assert.equal((await call(only, method, path, body, type)).status, 403, `${method} ${path}`);
    const mcp = (await call(only, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'muster_ticket', arguments: { id: 'T1' } } })).text;
    assert.match(mcp, /only posts watcher check-ins/); assert.ok(!mcp.includes('"title"'));
    for (const path of ['/api/hub', '/api/usage', '/api/claude-auth']) assert.notEqual((await call(free, 'POST', path, {})).status, 403, path);
  } finally { await s.close?.(); }
});
