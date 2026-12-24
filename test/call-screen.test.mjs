import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { makeServer } from '../src/server.mjs';
import { CALL_CSP, parseCallScreenConfig, sanitizeCanvasPanels } from '../src/call.mjs';
import { TOKEN_ROLES } from '../src/store.mjs';
import { exportBackup } from '../src/backup.mjs';

const PUBLIC = 'http://board.example:8150';

async function boot(extraCfg = {}, extraDeps = {}) {
  const logs = [];
  let clientIp = '100.64.0.5'; // CGNAT mesh IP by default
  const s = makeServer(
    { publicUrl: PUBLIC, ...extraCfg },
    {
      log: (m) => logs.push(String(m)),
      clientIp: () => clientIp,
      ...extraDeps,
    },
  );
  const { port } = await s.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const tok = {
    foreman: s.app.store.tokens.mint('foreman', 'foreman'),
    lead: s.app.store.tokens.mint('lead', 'seat'),
    other: s.app.store.tokens.mint('other', 'seat'),
    viewer: s.app.store.tokens.mint('viewer1', 'viewer'),
    collector: s.app.store.tokens.mint('col1', 'collector'),
    reporter: s.app.store.tokens.mint('rep1', 'reporter'),
    callFeed: s.app.store.tokens.mint('desk-call', 'call_feed'),
  };

  async function req(p, { method = 'GET', token, cookie, body, origin, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (cookie) h.Cookie = cookie;
    if (origin) h.Origin = origin;
    let payload;
    if (body !== undefined) {
      if (typeof body === 'string') {
        payload = body;
      } else {
        h['Content-Type'] = h['Content-Type'] || 'application/json';
        payload = JSON.stringify(body);
      }
    }
    return fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
  }

  async function signIn(name = 'boss') {
    const code = s.app.store.human.signinCode(name);
    const r = await req('/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(code)}`,
    });
    assert.equal(r.status, 303);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return { cookie, code };
  }

  return {
    s, base, tok, logs, req, signIn,
    setClientIp: (ip) => { clientIp = ip; },
  };
}

test('T495: parseCallScreenConfig is off by default and rejects typos and unknown keys', () => {
  assert.equal(parseCallScreenConfig({}).enabled, false);
  assert.equal(parseCallScreenConfig({ callScreen: { enabled: true } }).staleTtlMs, 60_000);
  assert.throws(() => parseCallScreenConfig({ call_screen: { enabled: true } }), /spelled callScreen/);
  assert.throws(() => parseCallScreenConfig({ callScreen: { enabled: 'yes' } }), /true or false/);
  assert.throws(() => parseCallScreenConfig({ callScreen: { enabled: true, feedSeats: ['a'] } }), /unknown setting/);
});

test('T495: off by default returns 404 on every call route and hides Call nav', async () => {
  const { s, tok, req, signIn } = await boot();
  try {
    const { cookie } = await signIn();
    for (const p of ['/call', '/call.js', '/call.css', '/call/events', '/api/call/state']) {
      assert.equal((await req(p, { cookie })).status, 404, `expected 404 on ${p}`);
    }
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: { active: true, callId: 'c1' } })).status, 404);
    assert.equal((await req('/api/call/clear', { method: 'POST', token: tok.callFeed, body: {} })).status, 404);
    assert.equal((await req('/api/call/typed', { token: tok.callFeed })).status, 404);
    assert.equal((await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'hi' } })).status, 404);
    const home = await (await req('/', { cookie })).text();
    assert.doesNotMatch(home, /href="\/call"/);
  } finally { await s.close(); }
});

test('T495: call_feed role isolation: allowed ONLY on feed/clear/typed, refused 403 everywhere else, never a seat or backed up', async () => {
  assert.ok(TOKEN_ROLES.includes('call_feed'), 'TOKEN_ROLES must include call_feed');
  const { s, tok, req, signIn } = await boot({ callScreen: { enabled: true } });
  try {
    const { cookie } = await signIn();
    // Create a project, ticket, and ask so real routes exist to probe
    assert.equal((await req('/api/projects', { method: 'POST', token: tok.foreman, body: { name: 'alpha', lead: 'lead' } })).status, 200);
    assert.equal((await req('/api/tickets', { method: 'POST', token: tok.other, body: { title: 'Test', project: 'alpha', worker: 'other' } })).status, 200);
    assert.equal((await req('/api/tickets/T1/claim', { method: 'POST', token: tok.other, body: {} })).status, 200);

    // --own scope is for seat tokens only
    assert.throws(() => s.app.store.tokens.mint('desk-own', 'call_feed', Date.now(), { scope: 'own' }), /seat/);

    // call_feed works on its 3 routes
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: { active: true, callId: 'c-iso' } })).status, 200);
    assert.equal((await req('/api/call/typed', { token: tok.callFeed })).status, 200);
    assert.equal((await req('/api/call/clear', { method: 'POST', token: tok.callFeed, body: {} })).status, 200);

    // call_feed is refused (403) on EVERY other API route, /mcp, upload, signout, and human pages
    const forbiddenGets = [
      '/api/me', '/api/tickets', '/api/tickets/T1', '/api/projects', '/api/holdings',
      '/api/approvals', '/api/grants', '/api/days', '/api/hub', '/api/usage',
      '/api/watchers', '/api/claude-auth', '/api/intake', '/api/inbox', '/api/seats',
      '/api/exceptions', '/api/stats', '/api/wakes', '/api/backup', '/api/backup/files',
      '/api/call/state', '/api/call/unknown',
      '/', '/call', '/call.js', '/call.css', '/call/events', '/events', '/reports',
      '/reports/2026-12-23/audio', '/reports/2026-12-23/free-audio', '/t/T1', '/advisors', '/theme/style.css',
    ];
    for (const p of forbiddenGets) {
      const r = await req(p, { token: tok.callFeed });
      assert.equal(r.status, 403, `call_feed GET ${p} must be 403 (got ${r.status})`);
    }

    const forbiddenPosts = [
      ['/api/tickets', { title: 'x', project: 'alpha' }],
      ['/api/tickets/T1/note', { text: 'x' }],
      ['/api/tickets/T1/claim', {}],
      ['/api/tickets/T1/attach', { name: 'a.txt', type: 'text/plain', data: 'aGk=' }],
      ['/api/projects', { name: 'beta' }],
      ['/api/holdings', { resource: 'gpu-0', holder: 'other', terms: 'x', lengthMinutes: 10 }],
      ['/api/watchers', { watcher: 'w', box: 'b', ok: true }],
      ['/api/hub', { at: Date.now() }],
      ['/api/usage', { boxes: [] }],
      ['/api/claude-auth', { boxes: [] }],
      ['/api/claude-auth/box1/start', {}],
      ['/api/heartbeat', {}],
      ['/api/inbox/ack', { upTo: 1 }],
      ['/api/drills', { kind: 'restore', pass: true }],
      ['/api/next', { ask: 'A1' }],
      ['/api/signout', {}],
      ['/api/signout-all', {}],
      ['/api/call/say', { text: 'spoof' }],
      ['/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }],
      ['/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }],
      ['/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'muster_me', arguments: {} } }],
    ];
    for (const [p, body] of forbiddenPosts) {
      const r = await req(p, { method: 'POST', token: tok.callFeed, body });
      assert.equal(r.status, 403, `call_feed POST ${p} must be 403 (got ${r.status})`);
    }

    // Raw upload refused (403)
    const upRes = await req('/api/tickets/T1/upload?name=x.bin', {
      method: 'POST',
      token: tok.callFeed,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' },
      body: 'abcd',
    });
    assert.equal(upRes.status, 403, 'call_feed upload must be 403');

    // NO other role and NO human cookie may call feed, clear, or typed
    for (const [label, opts] of [
      ['foreman', { token: tok.foreman }],
      ['lead', { token: tok.lead }],
      ['other', { token: tok.other }],
      ['viewer', { token: tok.viewer }],
      ['collector', { token: tok.collector }],
      ['reporter', { token: tok.reporter }],
      ['human cookie', { cookie, origin: PUBLIC }],
    ]) {
      assert.equal((await req('/api/call/feed', { method: 'POST', ...opts, body: { active: true, callId: 'c1' } })).status, 403, `${label} must not feed`);
      assert.equal((await req('/api/call/clear', { method: 'POST', ...opts, body: {} })).status, 403, `${label} must not clear`);
      assert.equal((await req('/api/call/typed', { ...opts })).status, 403, `${label} must not read typed`);
    }
    assert.equal((await req('/api/call/feed', { method: 'POST', body: { active: true, callId: 'c1' } })).status, 401);
    assert.equal((await req('/api/call/clear', { method: 'POST', body: {} })).status, 401);
    assert.equal((await req('/api/call/typed')).status, 401);

    // call_feed never appears in seats, seatNames, intakeNames, seatView, or backups
    assert.equal(s.app.store.seats.list().some((x) => x.name === 'desk-call'), false);
    assert.equal(s.app.exceptions().seats.some((x) => x.name === 'desk-call'), false);
    assert.equal((await (await req('/api/seats', { token: tok.lead })).json()).seats.some((x) => x.name === 'desk-call'), false);
    assert.equal(s.app.intakeNames().seats.includes('desk-call'), false);
    assert.equal(s.app.seatView('desk-call'), null);
    assert.equal(exportBackup(s.app.store, Date.now()).text.includes('desk-call'), false);
  } finally { await s.close(); }
});

test('T495: CLI mints a call_feed token with --role call_feed --out without printing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-callfeed-cli-'));
  try {
    const db = path.join(dir, 'board.sqlite');
    const out = path.join(dir, 'desk-call.tok');
    const cli = path.resolve('bin/muster.mjs');
    const stdout = execFileSync(process.execPath, [cli, 'token', 'mint', 'desk-call', '--role', 'call_feed', '--out', out], {
      env: { ...process.env, MUSTER_DB: db },
      encoding: 'utf8',
    });
    assert.equal(stdout.trim(), '', 'mint with --out prints nothing to stdout');
    const secret = fs.readFileSync(out, 'utf8').trim();
    assert.match(secret, /^mst_/);
    const listOut = execFileSync(process.execPath, [cli, 'token', 'list'], {
      env: { ...process.env, MUSTER_DB: db },
      encoding: 'utf8',
    });
    assert.match(listOut, /desk-call\tcall_feed\tactive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T495: strict feed contract: 30k text, 80 lines, show, cards pinning, 413 oversize, 400 unknown fields, callId wipe', async () => {
  const { s, tok, req, signIn } = await boot({ callScreen: { enabled: true } });
  try {
    const { cookie } = await signIn();
    // Create a project, 4 asks (so A4 is behind showAtOnce=3) and 1 to-do (D5)
    assert.equal((await req('/api/projects', { method: 'POST', token: tok.foreman, body: { name: 'alpha', lead: 'lead' } })).status, 200);
    for (let i = 1; i <= 5; i++) {
      assert.equal((await req('/api/tickets', { method: 'POST', token: tok.other, body: { title: `Task ${i}`, project: 'alpha', worker: 'other' } })).status, 200);
      assert.equal((await req(`/api/tickets/T${i}/claim`, { method: 'POST', token: tok.other, body: {} })).status, 200);
      if (i <= 4) {
        assert.equal((await req(`/api/tickets/T${i}/ask`, {
          method: 'POST', token: tok.other,
          body: { what: `Ask ${i}?`, why: `reason ${i}`, against: 'none', options: ['Yes', 'No'], recommend: 'Yes' },
        })).status, 200);
        assert.equal((await req(`/api/tickets/T${i}/promote`, {
          method: 'POST', token: tok.lead,
          body: { approval: `A${i}`, recommend: 'Yes', against: 'none' },
        })).status, 200);
      } else {
        assert.equal((await req(`/api/tickets/T${i}/ask`, {
          method: 'POST', token: tok.other,
          body: { action: true, what: 'Pair phone now', why: 'needed for call' },
        })).status, 200);
        assert.equal((await req(`/api/tickets/T${i}/promote`, {
          method: 'POST', token: tok.lead,
          body: { approval: 'D5' },
        })).status, 200);
      }
    }

    // 1. Full 30,000-char pending + 16,889-char line + 8,000-char show + cards pinning (A4 behind fold + D5 to-do!)
    const longPending = 'P'.repeat(30_000);
    const longLine = 'W'.repeat(16_889);
    const longShow = 'S'.repeat(8_000);
    const okFeed = await req('/api/call/feed', {
      method: 'POST',
      token: tok.callFeed,
      body: {
        active: true,
        callId: 'call-2026-01',
        seats: [{ name: 'host', state: 'listening' }, { name: 'builder', state: 'speaking' }],
        talking: false,
        speaking: 'builder',
        lastMinute: false,
        endsAt: 1_700_000_600_000,
        pending: { text: longPending, mode: 'held', why: 'key', goesAt: null },
        lines: [{ who: 'boss', text: longLine, at: 1_700_000_000_123 }],
        show: [{ who: 'builder', text: longShow }],
        cards: ['D5', 'A1', 'A999'],
      },
    });
    assert.equal(okFeed.status, 200);

    const st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.call.callId, 'call-2026-01');
    assert.equal(st.call.pending.text.length, 30_000, 'pending.text must NEVER be silently truncated');
    assert.equal(st.call.pending.mode, 'held');
    assert.equal(st.call.pending.why, 'key');
    assert.equal(st.call.lines.length, 1);
    assert.equal(st.call.lines[0].text.length, 16_889, 'line.text must NEVER be silently truncated');
    assert.equal(st.call.show.length, 1);
    assert.equal(st.call.show[0].text.length, 8_000);
    assert.deepEqual(st.call.cards, ['D5', 'A1', 'A999']);
    // cards resolves D5 (to-do) and A1 (oldest ask, behind showAtOnce=3 under T497 newest-first) into pinned, ignores A999
    assert.deepEqual(st.asks.pinned.map((x) => x.id), ['D5', 'A1']);
    assert.equal(st.asks.pinned[0].pinned, true);
    assert.equal(st.asks.waiting.some((x) => x.id === 'A1'), false);
    assert.equal(st.asks.waitingBehind, 0, 'A1 moved from afterThese to pinned must not be double-counted in waitingBehind');

    // 2. Oversize payloads return 413 too_large (never cut or silently dropped) AND preserve existing call state!
    const oversizeCases = [
      ['pending > 30k', { active: true, callId: 'c1', pending: { text: 'x'.repeat(30_001), mode: 'waiting' } }],
      ['line > 30k', { active: true, callId: 'c1', lines: [{ who: 'a', text: 'x'.repeat(30_001) }] }],
      ['lines > 80', { active: true, callId: 'c1', lines: Array.from({ length: 81 }, (_, i) => ({ who: 'a', text: `m${i}` })) }],
      ['show > 8k', { active: true, callId: 'c1', show: [{ who: 'a', text: 'x'.repeat(8_001) }] }],
      ['show > 16', { active: true, callId: 'c1', show: Array.from({ length: 17 }, (_, i) => ({ who: `s${i}`, text: 'hi' })) }],
      ['seats > 16', { active: true, callId: 'c1', seats: Array.from({ length: 17 }, (_, i) => ({ name: `s${i}`, state: 'on' })) }],
      ['cards > 20', { active: true, callId: 'c1', cards: Array.from({ length: 21 }, (_, i) => `A${i + 1}`) }],
      ['callId > 128', { active: true, callId: 'c'.repeat(129) }],
      ['body > 1 MB', { active: true, callId: 'c1', lines: Array.from({ length: 40 }, () => ({ who: 'a', text: 'z'.repeat(29_000) })) }],
    ];
    for (const [label, body] of oversizeCases) {
      const r = await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body });
      assert.equal(r.status, 413, `${label} must return 413 (got ${r.status})`);
      assert.equal((await r.json()).code, 'too_large', `${label} code must be too_large`);
    }

    // 3. Unknown fields return 400 unknown_field; invalid shapes / empty strings / bad cards return 400
    const unknownCases = [
      ['top-level beat', { active: true, callId: 'c1', beat: true }],
      ['top-level typo', { active: true, callId: 'c1', extra: 1 }],
      ['active:false with extra', { active: false, bogus: 1 }],
      ['seat extra', { active: true, callId: 'c1', seats: [{ name: 'a', state: 'on', extra: 1 }] }],
      ['pending extra', { active: true, callId: 'c1', pending: { text: 'hi', mode: 'waiting', bogus: 1 } }],
      ['line extra', { active: true, callId: 'c1', lines: [{ who: 'a', text: 'hi', bogus: 1 }] }],
      ['show extra', { active: true, callId: 'c1', show: [{ who: 'a', text: 'hi', bogus: 1 }] }],
    ];
    for (const [label, body] of unknownCases) {
      const r = await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body });
      assert.equal(r.status, 400, `${label} must return 400`);
      assert.equal((await r.json()).code, 'unknown_field', `${label} must return unknown_field`);
    }
    assert.equal((await (await req('/api/call/clear', { method: 'POST', token: tok.callFeed, body: { force: true } })).json()).code, 'unknown_field');

    const badCases = [
      ['missing callId', { active: true }],
      ['empty line text', { active: true, callId: 'c1', lines: [{ who: 'a', text: '   ' }] }],
      ['empty line who', { active: true, callId: 'c1', lines: [{ who: '', text: 'hi' }] }],
      ['bad pending mode', { active: true, callId: 'c1', pending: { text: 'hi', mode: 'bogus' } }],
      ['why when not held', { active: true, callId: 'c1', pending: { text: 'hi', mode: 'waiting', why: 'limit' } }],
      ['bad pending why', { active: true, callId: 'c1', pending: { text: 'hi', mode: 'held', why: 'alien' } }],
      ['bad card id T1', { active: true, callId: 'c1', cards: ['T1'] }],
      ['bad card id A0', { active: true, callId: 'c1', cards: ['A0'] }],
    ];
    for (const [label, body] of badCases) {
      const r = await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body });
      assert.equal(r.status, 400, `${label} must return 400 (got ${r.status})`);
    }

    // Existing active call state was untouched by all rejected feeds
    const stStill = await (await req('/api/call/state', { cookie })).json();
    assert.equal(stStill.call.callId, 'call-2026-01');
    assert.equal(stStill.call.lines.length, 1);

    // 4. 80 lines (< 1 MB) succeeds; changing callId wipes old lines and typed queue!
    assert.equal((await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'msg in call 1' } })).status, 200);
    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: { active: true, callId: 'call-2026-02', lines: Array.from({ length: 80 }, (_, i) => ({ who: 'a', text: `line ${i}` })) },
    })).status, 200);
    const st2 = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st2.call.callId, 'call-2026-02');
    assert.equal(st2.call.lines.length, 80);
    const typedAfterSwitch = await (await req('/api/call/typed?since=0', { token: tok.callFeed })).json();
    assert.deepEqual(typedAfterSwitch.items, [], 'switching callId must wipe old typed queue');
    assert.equal(typedAfterSwitch.callId, 'call-2026-02');
  } finally { await s.close(); }
});

test('T495: typed messages: 409 when no call, 429 queue full (no silent drops), restart-safe epoch-ms IDs, 409 call_changed', async () => {
  let nowMs = 1_700_000_000_000;
  const { s, tok, req, signIn } = await boot(
    { callScreen: { enabled: true } },
    { now: () => nowMs },
  );
  let lastIdFromRun1 = 0;
  try {
    const { cookie } = await signIn();

    // 1. Typing while no call is on -> 409 no_call ("No call is on.")
    const noCall = await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'hello?' } });
    assert.equal(noCall.status, 409);
    const noCallJson = await noCall.json();
    assert.equal(noCallJson.code, 'no_call');
    assert.match(noCallJson.message, /no call is on/i);

    // Unknown field on say -> 400 unknown_field
    assert.equal((await (await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'hi', extra: 1 } })).json()).code, 'unknown_field');

    // Start a call
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: { active: true, callId: 'call-A' } })).status, 200);

    // 30,001 chars -> 413; 30,000 chars -> 200 (not cut!)
    assert.equal((await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'a'.repeat(30_001) } })).status, 413);
    const rBig = await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'a'.repeat(30_000) } });
    assert.equal(rBig.status, 200);
    const bigItem = (await rBig.json()).item;
    assert.equal(bigItem.text.length, 30_000);
    assert.equal(bigItem.via, 'web-typed');
    assert.equal(bigItem.callId, 'call-A');
    assert.ok(bigItem.id >= nowMs, 'typed ID must start from epoch ms');

    // Fill the remaining 19 unread slots (total 20)
    const ids = [bigItem.id];
    for (let i = 2; i <= 20; i++) {
      const r = await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: `msg ${i}` } });
      assert.equal(r.status, 200);
      ids.push((await r.json()).item.id);
    }
    // IDs strictly increasing even at identical clock tick
    for (let i = 1; i < ids.length; i++) assert.ok(ids[i] > ids[i - 1]);

    // 21st unread returns 429 queue_full, NEVER pushes out msg 1!
    const r21 = await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'msg 21' } });
    assert.equal(r21.status, 429);
    assert.equal((await r21.json()).code, 'queue_full');

    // Mismatched callId on GET /api/call/typed -> 409 call_changed WITHOUT pruning!
    const badCid = await req(`/api/call/typed?since=${ids[19]}&callId=wrong-call`, { token: tok.callFeed });
    assert.equal(badCid.status, 409);
    assert.equal((await badCid.json()).code, 'call_changed');

    // Bad since param -> 400
    assert.equal((await req('/api/call/typed?since=-5', { token: tok.callFeed })).status, 400);
    assert.equal((await req('/api/call/typed?since=abc', { token: tok.callFeed })).status, 400);

    // All 20 unread messages are STILL intact!
    const all20 = await (await req('/api/call/typed?since=0&callId=call-A', { token: tok.callFeed })).json();
    assert.equal(all20.items.length, 20);
    assert.equal(all20.items[0].id, ids[0]);
    assert.equal(all20.items[19].text, 'msg 20');

    // Desk acknowledges up to ids[9] -> first 10 pruned, ackedTypedId advances, room opens for new messages!
    const after10 = await (await req(`/api/call/typed?since=${ids[9]}&callId=call-A`, { token: tok.callFeed })).json();
    assert.equal(after10.items.length, 10);
    assert.equal(after10.items[0].id, ids[10]);

    const stAck = await (await req('/api/call/state', { cookie })).json();
    assert.equal(stAck.call.ackedTypedId, ids[9]);

    const r21Ok = await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'msg 21 ok' } });
    assert.equal(r21Ok.status, 200);
    lastIdFromRun1 = (await r21Ok.json()).item.id;
  } finally { await s.close(); }

  // 2. Simulated board restart 5 seconds later: desk still asks with since=lastIdFromRun1, MUST NOT prune new messages!
  nowMs += 5000;
  const run2 = await boot({ callScreen: { enabled: true } }, { now: () => nowMs });
  try {
    const { cookie } = await run2.signIn();
    assert.equal((await run2.req('/api/call/feed', { method: 'POST', token: run2.tok.callFeed, body: { active: true, callId: 'call-B' } })).status, 200);
    const rNew = await run2.req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'after restart' } });
    assert.equal(rNew.status, 200);
    const newId = (await rNew.json()).item.id;
    assert.ok(newId > lastIdFromRun1, 'post-restart typed ID must stay greater than pre-restart ID');

    const polled = await (await run2.req(`/api/call/typed?since=${lastIdFromRun1}`, { token: run2.tok.callFeed })).json();
    assert.equal(polled.items.length, 1, 'pre-restart since= must never prune post-restart messages');
    assert.equal(polled.items[0].text, 'after restart');
  } finally { await run2.s.close(); }
});

test('T495: session-wide mesh guard refuses LAN sign-in, pages, and cookie decide while leaving seat and call_feed tokens on LAN unchanged', async () => {
  const { s, tok, req, signIn, setClientIp } = await boot({ callScreen: { enabled: true } });
  try {
    assert.equal((await req('/api/projects', { method: 'POST', token: tok.foreman, body: { name: 'alpha', lead: 'lead' } })).status, 200);
    assert.equal((await req('/api/tickets', { method: 'POST', token: tok.other, body: { title: 'Test ask', project: 'alpha', worker: 'other' } })).status, 200);
    assert.equal((await req('/api/tickets/T1/claim', { method: 'POST', token: tok.other, body: {} })).status, 200);
    assert.equal((await req('/api/tickets/T1/ask', {
      method: 'POST', token: tok.other,
      body: { what: 'Approve test?', why: 'testing', against: 'none', options: ['Yes', 'No'], recommend: 'Yes' },
    })).status, 200);
    assert.equal((await req('/api/tickets/T1/promote', { method: 'POST', token: tok.lead, body: { approval: 'A1', recommend: 'Yes', against: 'none' } })).status, 200);

    const { cookie } = await signIn();
    setClientIp('192.0.2.50');

    // LAN GET/POST /signin refused (403) and code NOT redeemed
    const lanCode = s.app.store.human.signinCode('boss');
    const getSignin = await req(`/signin?code=${encodeURIComponent(lanCode)}`);
    assert.equal(getSignin.status, 403);
    const getSigninHtml = await getSignin.text();
    assert.match(getSigninHtml, /NetBird mesh or HTTPS/i);
    assert.match(getSigninHtml, /http:\/\/board\.example:8150/);
    assert.doesNotMatch(getSigninHtml, /<form/);

    const postSignin = await req('/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(lanCode)}`,
    });
    assert.equal(postSignin.status, 403);
    assert.equal(postSignin.headers.get('set-cookie'), null);

    // LAN pages with human cookie refused (403) with zero board/call text leaked
    for (const p of ['/', '/call', '/reports', '/t/T1', '/events', '/call/events']) {
      const r = await req(p, { cookie });
      assert.equal(r.status, 403, `LAN GET ${p} must be 403`);
      const txt = await r.text();
      assert.doesNotMatch(txt, /Approve test\?/);
    }

    // LAN cookie writes refused (403 transport_not_encrypted)
    const lanDecide = await req('/api/tickets/T1/decide', {
      method: 'POST', cookie, origin: PUBLIC,
      body: { approval: 'A1', choice: 'Yes', note: '' },
    });
    assert.equal(lanDecide.status, 403);
    assert.equal((await lanDecide.json()).code, 'transport_not_encrypted');

    const lanSay = await req('/api/call/say', {
      method: 'POST', cookie, origin: PUBLIC,
      body: { text: 'hello from lan' },
    });
    assert.equal(lanSay.status, 403);
    assert.equal((await lanSay.json()).code, 'transport_not_encrypted');

    // Seat and call_feed Bearer tokens over LAN stay completely unchanged
    assert.equal((await req('/api/tickets', { token: tok.lead })).status, 200);
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: { active: true, callId: 'lan-1', lines: [{ who: 'lead', text: 'lan feed ok' }] } })).status, 200);
    assert.equal((await req('/mcp', { method: 'POST', token: tok.lead, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } } })).status, 200);

    // Back on mesh: unspent lanCode redeems and decide succeeds (second decide 409)
    setClientIp('100.64.0.5');
    assert.equal((await req('/signin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(lanCode)}`,
    })).status, 303);
    assert.equal((await req('/api/tickets/T1/decide', {
      method: 'POST', cookie, origin: PUBLIC,
      body: { approval: 'A1', choice: 'Yes', note: 'mesh ok' },
    })).status, 200);
    assert.equal((await req('/api/tickets/T1/decide', {
      method: 'POST', cookie, origin: PUBLIC,
      body: { approval: 'A1', choice: 'No', note: '' },
    })).status, 409);
  } finally { await s.close(); }
});

test('T495: Sign out ends only this browser, Sign out everywhere ends all, and both immediately kill open live SSE feeds', async () => {
  const { s, base, tok, req, signIn } = await boot({ callScreen: { enabled: true } });
  try {
    const { cookie: cookieA } = await signIn('boss');
    const { cookie: cookieB } = await signIn('boss');
    const { cookie: cookieC } = await signIn('boss');

    const openSse = async (p, cookie) => {
      const ctrl = new AbortController();
      const res = await fetch(base + p, { headers: { Cookie: cookie }, signal: ctrl.signal });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let ended = false;
      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) { ended = true; break; }
            buf += dec.decode(value, { stream: true });
          }
        } catch {
          ended = true;
        }
      })();
      return { get text() { return buf; }, get ended() { return ended; }, close: () => ctrl.abort(), pump };
    };

    const waitUntil = async (fn, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    const sseA = await openSse('/call/events', cookieA);
    const sseB = await openSse('/call/events', cookieB);
    const evA = await openSse('/events', cookieA);
    assert.equal(await waitUntil(() => sseA.text.includes('event: snapshot') && sseB.text.includes('event: snapshot')), true);

    assert.equal((await req('/api/signout', { method: 'POST', cookie: cookieA, origin: PUBLIC, body: {} })).status, 200);
    assert.equal(await waitUntil(() => sseA.ended && evA.ended), true);
    assert.equal((await req('/call', { cookie: cookieA })).status, 401);
    assert.equal((await req('/call', { cookie: cookieB })).status, 200);
    assert.equal((await req('/call', { cookie: cookieC })).status, 200);

    const secretAfterA = 'WORDS_AFTER_A_SIGNED_OUT_9911';
    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: { active: true, callId: 'sse-1', lines: [{ who: 'boss', text: secretAfterA }] },
    })).status, 200);
    assert.equal(await waitUntil(() => sseB.text.includes(secretAfterA)), true);
    assert.equal(sseA.text.includes(secretAfterA), false);

    assert.equal((await req('/api/signout-all', { method: 'POST', cookie: cookieB, origin: PUBLIC, body: {} })).status, 200);
    assert.equal(await waitUntil(() => sseB.ended), true);
    assert.equal((await req('/call', { cookie: cookieB })).status, 401);
    assert.equal((await req('/call', { cookie: cookieC })).status, 401);

    const secretAfterAll = 'WORDS_AFTER_ALL_SIGNED_OUT_8822';
    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: { active: true, callId: 'sse-1', lines: [{ who: 'boss', text: secretAfterAll }] },
    })).status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sseB.text.includes(secretAfterAll), false);

    const { cookie: cookieD } = await signIn('boss');
    const sseD = await openSse('/call/events', cookieD);
    assert.equal(await waitUntil(() => sseD.text.includes('event: snapshot')), true);
    s.app.store.human.signOutOne(cookieD.slice('muster_session='.length));
    const secretAfterWipe = 'WORDS_AFTER_DB_WIPE_7733';
    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: { active: true, callId: 'sse-1', lines: [{ who: 'boss', text: secretAfterWipe }] },
    })).status, 200);
    assert.equal(await waitUntil(() => sseD.ended), true);
    assert.equal(sseD.text.includes(secretAfterWipe), false);

    sseA.close(); sseB.close(); evA.close(); sseD.close();
  } finally { await s.close(); }
});

test('T495: transcript, pending, show, and typed chat live strictly in memory (never DB, events, logs, or backups)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muster-t495-'));
  const dbPath = path.join(tmp, 'board.sqlite');
  let nowMs = 1_700_000_000_000;
  const { s, tok, logs, req, signIn } = await boot(
    { db: dbPath, callScreen: { enabled: true, staleTtlMs: 60_000 } },
    { now: () => nowMs },
  );
  try {
    const { cookie } = await signIn();
    const sentLine = 'MEMORY_ONLY_TRANSCRIPT_SENTINEL_554433';
    const sentShow = 'MEMORY_ONLY_SHOW_SENTINEL_443322';
    const sentPending = 'MEMORY_ONLY_PENDING_SENTINEL_332211';
    const sentTyped = 'MEMORY_ONLY_TYPED_SENTINEL_665544';

    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: {
        active: true,
        callId: 'mem-1',
        seats: [{ name: 'host', state: 'speaking' }],
        speaking: 'host',
        pending: { text: sentPending, mode: 'held', why: 'silence' },
        show: [{ who: 'host', text: sentShow }],
        lines: [{ who: 'boss', text: sentLine }],
      },
    })).status, 200);
    assert.equal((await req('/api/call/say', {
      method: 'POST', cookie, origin: PUBLIC,
      body: { text: sentTyped },
    })).status, 200);

    const dbBytes = fs.readFileSync(dbPath).toString('latin1');
    const allEvs = JSON.stringify(s.app.store.allEvents());
    const logText = logs.join('\n');
    const backupText = JSON.stringify(exportBackup(s.app.store, nowMs));
    for (const needle of [sentLine, sentShow, sentPending, sentTyped]) {
      assert.equal(dbBytes.includes(needle), false, `${needle} must never appear in SQLite DB`);
      assert.equal(allEvs.includes(needle), false, `${needle} must never appear in events`);
      assert.equal(logText.includes(needle), false, `${needle} must never appear in logs`);
      assert.equal(backupText.includes(needle), false, `${needle} must never appear in backups`);
    }

    assert.equal((await req('/api/call/clear', { method: 'POST', token: tok.callFeed, body: {} })).status, 200);
    const stAfter = await (await req('/api/call/state', { cookie })).json();
    assert.equal(stAfter.call.active, false);
    assert.equal(stAfter.call.callId, null);
    assert.deepEqual(stAfter.call.lines, []);
    assert.deepEqual(stAfter.call.show, []);
    assert.equal(stAfter.call.pending, null);
    assert.deepEqual((await (await req('/api/call/typed?since=0', { token: tok.callFeed })).json()).items, []);
  } finally {
    await s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T495: CALL_CSP (no inline script), cross-origin guard, and quarantined plain-text canvas box', async () => {
  const hostilePanels = [
    { panel: 'call', place: 'talk', title: 'Call', by: 'host', widgets: [{ type: 'text', text: 'SHOULD_BE_DROPPED_TALK' }] },
    {
      panel: 'fake-ask',
      place: 'stage',
      title: '<script>alert(1)</script>' + 'X'.repeat(120),
      by: 'rogue',
      widgets: [
        { type: 'choice', id: 'c1', question: 'Approve transfer? <img src=x onerror=alert(1)>', options: ['Yes', 'No'] },
        { type: 'link', label: 'Click me', href: 'https://evil.example/steal' },
        { type: 'text', text: 'B'.repeat(700) },
      ],
    },
    ...Array.from({ length: 10 }, (_, i) => ({
      panel: `extra-${i}`,
      place: 'cards',
      title: `Card ${i}`,
      by: 'seat',
      widgets: [{ type: 'text', text: `Body ${i}` }],
    })),
  ];

  const mockCanvas = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, panels: hostilePanels }));
  });
  await new Promise((r) => mockCanvas.listen(0, '127.0.0.1', r));
  const canvasUrl = `http://127.0.0.1:${mockCanvas.address().port}`;

  const { s, tok, req, signIn } = await boot({ canvasUrl, callScreen: { enabled: true } });
  try {
    const { cookie } = await signIn();
    assert.equal((await req('/call')).status, 401);
    assert.equal((await req('/call', { token: tok.callFeed })).status, 403);
    assert.equal((await req('/call', { token: tok.viewer })).status, 403);
    assert.equal((await req('/api/call/state')).status, 401);
    assert.equal((await req('/api/call/say', { method: 'POST', cookie, origin: 'http://evil.example', body: { text: 'csrf' } })).status, 403);

    const pageRes = await req('/call', { cookie });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('content-security-policy'), CALL_CSP);
    assert.ok(!CALL_CSP.includes('unsafe-inline'));
    const html = await pageRes.text();
    assert.match(html, /<script src="\/call\.js" defer><\/script>/);
    assert.doesNotMatch(html, /<script(?![^>]*src="\/call\.js")/i);
    assert.doesNotMatch(html, /\son[a-z]+=/i);
    assert.equal((await req('/call.js', { cookie })).status, 200);
    assert.equal((await req('/call.css', { cookie })).status, 200);

    const st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.canvas.length, 8);
    assert.equal(st.canvas.some((p) => p.panel === 'call'), false);
    assert.equal(JSON.stringify(st.canvas).includes('SHOULD_BE_DROPPED_TALK'), false);
    const fake = st.canvas.find((p) => p.panel === 'fake-ask');
    assert.ok(fake);
    assert.ok(fake.title.length <= 80);
    assert.ok(fake.body.length <= 500);
    assert.equal(fake.body.includes('evil.example'), false);
    assert.deepEqual(Object.keys(fake).sort(), ['body', 'by', 'panel', 'place', 'title']);
  } finally {
    await s.close();
    await new Promise((r) => mockCanvas.close(r));
  }
});

test('T495: full-state feed replaces lines idempotently, SSE receives ackedTypedId + cards changes, and 60s stale sweep pushes auto-clear', async () => {
  let nowMs = 1_700_000_000_000;
  const { s, base, tok, req, signIn } = await boot(
    { callScreen: { enabled: true, staleTtlMs: 200 } },
    { now: () => nowMs },
  );
  try {
    const { cookie } = await signIn();
    const ctrl = new AbortController();
    const res = await fetch(base + '/call/events', { headers: { Cookie: cookie }, signal: ctrl.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
        }
      } catch {}
    })();

    const waitUntil = async (fn, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    // Full-state replacement is idempotent (sending twice never doubles lines)
    const payload = { active: true, callId: 'sweep-1', lines: [{ who: 'boss', text: 'Line one' }, { who: 'host', text: 'Line two' }] };
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: payload })).status, 200);
    assert.equal((await req('/api/call/feed', { method: 'POST', token: tok.callFeed, body: payload })).status, 200);
    let st = await (await req('/api/call/state', { cookie })).json();
    assert.deepEqual(st.call.lines.map((l) => l.text), ['Line one', 'Line two']);

    // Resending full state keeps call alive past initial staleTtlMs; omitting a line takes it back
    nowMs += 150;
    assert.equal((await req('/api/call/feed', {
      method: 'POST', token: tok.callFeed,
      body: { active: true, callId: 'sweep-1', lines: [{ who: 'boss', text: 'Line one' }] },
    })).status, 200);
    nowMs += 150;
    st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.call.active, true);
    assert.deepEqual(st.call.lines.map((l) => l.text), ['Line one']);

    // Typing a message and acknowledging it via GET /api/call/typed pushes ackedTypedId over SSE
    const sayR = await (await req('/api/call/say', { method: 'POST', cookie, origin: PUBLIC, body: { text: 'ping' } })).json();
    sseBuf = '';
    assert.equal((await req(`/api/call/typed?since=${sayR.item.id}`, { token: tok.callFeed })).status, 200);
    assert.equal(await waitUntil(() => sseBuf.includes(`"ackedTypedId":${sayR.item.id}`)), true, 'SSE must push updated ackedTypedId');

    // When call host dies past staleTtlMs, active sweep clears memory AND pushes active:false to open SSE
    sseBuf = '';
    nowMs += 300;
    assert.equal(await waitUntil(() => sseBuf.includes('"active":false') && sseBuf.includes('"lines":[]')), true, 'open SSE must receive auto-clear on stale feed');
    st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.call.active, false);
    assert.deepEqual(st.call.lines, []);
    ctrl.abort();
  } finally { await s.close(); }
});

test('T495: sanitizeCanvasPanels handles malformed inputs safely', () => {
  assert.deepEqual(sanitizeCanvasPanels(null), []);
  assert.deepEqual(sanitizeCanvasPanels([null, {}, { panel: 'call-status', widgets: [{ type: 'text', text: 'x' }] }]), []);
});

test('T511: /call justDecided reports truthful delivery status and pushes live SSE update when seat is told', async () => {
  let nowMs = 1_700_000_000_000;
  const dmSent = [];
  const { s, base, tok, req, signIn } = await boot(
    { callScreen: { enabled: true }, chillacks: { url: 'http://room.example', from: 'board', token: 'tok-test' }, wakeGapMinutes: 0.01, wakeSettleSeconds: 0 },
    {
      now: () => nowMs,
      fetch: async (url, init) => {
        if (String(url).startsWith('http://room.example')) {
          dmSent.push({ url: String(url), body: JSON.parse(init.body) });
          return { ok: true, status: 200, json: async () => ({ ok: true, delivered_to: 0 }) };
        }
        return globalThis.fetch(url, init);
      },
    },
  );
  try {
    const { cookie } = await signIn();
    assert.equal((await req('/api/projects', {
      method: 'POST', token: tok.foreman, body: { name: 'Ops', lead: 'lead' },
    })).status, 200);
    // Open and claim a ticket, then create a human ask from worker "other"
    const opened = await (await req('/api/tickets', {
      method: 'POST', token: tok.foreman,
      body: { title: 'Keep service running', project: 'Ops', worker: 'other', why: 'watch task' },
    })).json();
    const tid = opened.ticket.id;
    assert.equal((await req(`/api/tickets/${tid}/claim`, {
      method: 'POST', token: tok.other, body: {},
    })).status, 200);
    const asked = await (await req(`/api/tickets/${tid}/ask`, {
      method: 'POST', token: tok.other,
      body: {
        what: 'Keep both programs running?',
        why: 'Same watch task as the other house services.',
        against: 'Can be stopped any time.',
        options: ['Yes, keep them running', 'Not now'],
        recommend: 'Yes, keep them running',
      },
    })).json();
    const aid = asked.ticket.asks[0].id;
    // Promote ask to human
    assert.equal((await req(`/api/tickets/${tid}/promote`, {
      method: 'POST', token: tok.lead,
      body: { approval: aid, recommend: 'Yes, keep them running', against: 'Can be stopped any time.' },
    })).status, 200);

    // Connect /call/events SSE
    const ctrl = new AbortController();
    const sseRes = await fetch(base + '/call/events', { headers: { Cookie: cookie }, signal: ctrl.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = '';
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += dec.decode(value, { stream: true });
        }
      } catch {}
    })();

    const waitUntil = async (fn, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return fn();
    };

    // Human decides the ask via same-origin POST
    const decRes = await req(`/api/tickets/${tid}/decide`, {
      method: 'POST', cookie, origin: PUBLIC,
      body: { approval: aid, choice: 'Yes, keep them running', note: 'looks good' },
    });
    assert.equal(decRes.status, 200);

    // Immediately after deciding (before deliver() runs), told[].sent MUST be null (not yet told!)
    let st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.asks.justDecided.length, 1);
    const jd0 = st.asks.justDecided[0];
    assert.equal(jd0.approval, aid);
    assert.equal(jd0.ticketId, tid);
    assert.equal(jd0.ticketName, tid);
    assert.equal(jd0.choice, 'Yes, keep them running');
    assert.equal(jd0.note, 'looks good');
    assert.equal(jd0.told.length >= 1, true);
    assert.equal(jd0.told[0].seat, 'other');
    assert.equal(jd0.told[0].sent, null);
    assert.equal(jd0.told[0].acked, null);
    assert.equal(jd0.told[0].room, true);

    // Now deliver wakes with delivered_to: 0 (seat away): sent is recorded, acked is still null,
    // pageMark must NOT jump (no spurious '/' reload), and /call/events MUST push updated told[].sent!
    const markBefore = s.app.pageMark();
    sseBuf = '';
    nowMs += 5000;
    await s.app.deliver();
    assert.equal(s.app.pageMark(), markBefore, 'delivering a wake should not bump main-board pageMark');
    assert.equal(dmSent.some((d) => d.body && d.body.to === 'other'), true);
    assert.equal(await waitUntil(() => sseBuf.includes('event: asks') && sseBuf.includes(`"sent":${nowMs}`)), true, 'SSE must push live delivery update to /call');

    st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.asks.justDecided[0].told[0].sent, nowMs);
    assert.equal(st.asks.justDecided[0].told[0].acked, null);

    // Once the seat actually acks its inbox, told[].acked is set and pushed live over SSE without bumping pageMark.
    const inboxList = await (await req('/api/inbox', { token: tok.other })).json();
    assert.equal(inboxList.ok, true);
    assert.equal(inboxList.items.length >= 1, true);
    const maxId = inboxList.items[inboxList.items.length - 1].id;
    sseBuf = '';
    nowMs += 3000;
    const ackRes = await req('/api/inbox/ack', { method: 'POST', token: tok.other, body: { upTo: maxId } });
    assert.equal(ackRes.status, 200);
    assert.equal(s.app.pageMark(), markBefore, 'acking inbox should not bump main-board pageMark');
    assert.equal(await waitUntil(() => sseBuf.includes('event: asks') && sseBuf.includes(`"acked":${nowMs}`)), true, 'SSE must push live ack update to /call');
    st = await (await req('/api/call/state', { cookie })).json();
    assert.equal(st.asks.justDecided[0].told[0].acked, nowMs);

    // A second decide POST (e.g. Retry after a lost reply) returns 409, while /api/call/state still carries
    // the recorded decision in justDecided so /call can recover into the green confirmation card.
    const dupRes = await req(`/api/tickets/${tid}/decide`, {
      method: 'POST', cookie, origin: PUBLIC,
      body: { approval: aid, choice: 'Yes, keep them running', note: 'looks good' },
    });
    assert.equal(dupRes.status, 409);
    const recState = await (await req('/api/call/state', { cookie })).json();
    assert.equal(recState.asks.justDecided.some((d) => d.approval === aid && d.choice === 'Yes, keep them running'), true);

    // Verify /call.js and /call.css contain key T511 behaviors (including acked-only "has it",
    // "was sent it" for sent-without-ack, status 0 / 409 state recovery, and clean error wording).
    const js = await (await req('/call.js', { cookie })).text();
    const css = await (await req('/call.css', { cookie })).text();
    assert.match(js, /btnYes\.textContent = 'Sending'/);
    assert.match(js, /noteBtn\.textContent = 'Sending'/);
    assert.match(js, /It is on its way to /);
    assert.match(js, /if \(w\.acked\) return seat \+ ' has it\.'/);
    assert.match(js, /if \(w\.sent\) return seat \+ ' was sent it'/);
    assert.match(js, /r\.status === 0 \|\| r\.status === 409/);
    assert.match(js, /Note saved on /);
    assert.match(js, /Decided in the last hour/);
    assert.match(js, /Try again/);
    assert.doesNotMatch(js, /Your text is still here; try again\. Your words/);
    assert.match(css, /\.ask-card\.decided-inline/);
    assert.match(css, /\.note-saved/);

    ctrl.abort();
  } finally { await s.close(); }
});
