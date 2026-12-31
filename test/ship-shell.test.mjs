import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeServer } from '../src/server.mjs';
import { sanitizeSeatHtml, seatFrameSrcdoc, SHIP_ROOMS } from '../src/ship.mjs';

function req(port, method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (data != null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (data != null) h['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (data != null) r.write(data);
    r.end();
  });
}

function openSse(port, path, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let closed = false;
    let buf = '';
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers: { Cookie: cookie } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        for (;;) {
          const idx = buf.indexOf('\n\n');
          if (idx < 0) break;
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
          }
          if (data) events.push({ event: ev, data });
        }
      });
      res.on('end', () => { closed = true; });
      res.on('close', () => { closed = true; });
      resolve({
        status: res.statusCode,
        events,
        isClosed: () => closed,
        close: () => r.destroy(),
      });
    });
    r.on('error', reject);
    r.end();
  });
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

async function signIn(port, srv, name, { station = false } = {}) {
  const code = srv.app.store.human.signinCode(name, srv._now(), undefined, { station });
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const setCookie = Array.isArray(r.headers['set-cookie']) ? r.headers['set-cookie'][0] : r.headers['set-cookie'];
  const cookie = setCookie.split(';')[0];
  return { cookie, location: r.headers.location };
}

test('T512 frame: access wall refuses unauthenticated, seat, call_feed, and viewer tokens with explicit reasons', async () => {
  let clock = 1798080000000;
  const srv = makeServer({ callScreen: { enabled: true }, stationIdleMs: 1800000 }, { now: () => clock });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const seatTok = srv.app.store.tokens.mint('worker1', 'seat', clock);
    const feedTok = srv.app.store.tokens.mint('callfeed1', 'call_feed', clock);
    const viewTok = srv.app.store.tokens.mint('spectator1', 'viewer', clock);
    const { cookie, location } = await signIn(port, srv, 'owner1');
    assert.equal(location, '/');

    // Every room path + data + events + assets refuses signed-out requests with 401.
    for (const p of ['/ship', '/ship/bridge', '/ship/logs', '/ship/projects', '/ship/engineering', '/ship/crew', '/ship/events', '/ship.js', '/ship.css', '/api/ship/state']) {
      const r = await req(port, 'GET', p);
      assert.equal(r.status, 401, `expected 401 for signed-out ${p}`);
    }

    // Seat, call_feed, and spectator (viewer) tokens all get 403 naming why.
    const cases = [
      { tok: seatTok, expectRe: /seat/i },
      { tok: feedTok, expectRe: /call_feed/i },
      { tok: viewTok, expectRe: /spectator/i },
    ];
    for (const c of cases) {
      for (const p of ['/ship', '/ship/bridge', '/ship/logs', '/ship/events', '/api/ship/state']) {
        const r = await req(port, 'GET', p, { headers: { Authorization: `Bearer ${c.tok}` } });
        assert.equal(r.status, 403, `expected 403 for ${p}`);
        const msg = (r.json && r.json.message) || r.text;
        assert.match(msg, c.expectRe, `expected role reason in ${p}: ${msg}`);
      }
    }

    // Signed-in human browser gets all 5 rooms + state cleanly.
    for (const rm of SHIP_ROOMS) {
      const r = await req(port, 'GET', rm.path, { headers: { Cookie: cookie } });
      assert.equal(r.status, 200, `expected 200 for ${rm.path}`);
      assert.match(r.text, new RegExp(`data-room="${rm.id}"`));
      assert.doesNotMatch(r.text, /T512|stays at \//i);
    }
    const st = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: cookie } });
    assert.equal(st.status, 200);
    assert.equal(st.json.ok, true);
    assert.equal(st.json.human, 'owner1');
    assert.equal(st.json.isStation, false);
    assert.equal(st.json.rooms.length, 5);
  } finally {
    await srv.close();
  }
});

test('T512 frame: server-enforced station idle lock, non-polling touch, active call protection, and immutability', async () => {
  let clock = 1798080000000;
  const IDLE = 2000;
  const srv = makeServer({ callScreen: { enabled: true }, stationIdleMs: IDLE }, { now: () => clock });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const feedTok = srv.app.store.tokens.mint('callfeed1', 'call_feed', clock);
    const normal = await signIn(port, srv, 'owner1', { station: false });
    const station = await signIn(port, srv, 'owner1', { station: true });
    assert.equal(normal.location, '/');
    assert.equal(station.location, '/ship');

    // Station cannot unmark itself via POST /api/ship/station.
    const unmark = await req(port, 'POST', '/api/ship/station', {
      headers: { Cookie: station.cookie, Origin: origin },
      body: { station: false },
    });
    assert.equal(unmark.status, 403);
    assert.equal(unmark.json.code, 'station_immutable');

    // Open SSE stream on the station session.
    const sse = await openSse(port, '/ship/events', station.cookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot')));

    // Advance 1500 ms and poll /api/ship/state repeatedly: polling MUST NOT reset the idle clock.
    clock += 1500;
    const poll1 = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } });
    assert.equal(poll1.status, 200);
    assert.equal(poll1.json.isStation, true);
    assert.ok(poll1.json.idleRemainingMs <= 500, `expected <=500ms remaining, got ${poll1.json.idleRemainingMs}`);

    // Real tap (/api/ship/touch) DOES reset the idle clock.
    const touch = await req(port, 'POST', '/api/ship/touch', {
      headers: { Cookie: station.cookie, Origin: origin },
      body: {},
    });
    assert.equal(touch.status, 200);
    clock += 1200;
    const poll2 = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } });
    assert.equal(poll2.status, 200);

    // Active call keeps unlocked station alive past idle window.
    const feedStart = await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c1', seats: [{ name: 'worker1', state: 'on' }], talking: false, lines: [] },
    });
    assert.equal(feedStart.status, 200);
    clock += 3000;
    // Keep call alive with another feed update.
    const feedTick = await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c1', seats: [{ name: 'worker1', state: 'on' }], talking: true, lines: [] },
    });
    assert.equal(feedTick.status, 200);
    const duringCall = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } });
    assert.equal(duringCall.status, 200);
    assert.equal(duringCall.json.call.active, true);

    // Hang up call; 2100 ms later without use, station locks on server and SSE closes with event: locked.
    const feedEnd = await req(port, 'POST', '/api/call/clear', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: {},
    });
    assert.equal(feedEnd.status, 200);
    clock += IDLE + 100;

    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'locked') && sse.isClosed(), 2000), 'SSE should send locked event and close');

    // Polling /api/ship/state now gets 401 station_locked with no board data.
    const lockedApi = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } });
    assert.equal(lockedApi.status, 401);
    assert.equal(lockedApi.json.code, 'station_locked');

    // Touching an already-locked station cannot unlock it.
    const lockedTouch = await req(port, 'POST', '/api/ship/touch', {
      headers: { Cookie: station.cookie, Origin: origin },
      body: {},
    });
    assert.equal(lockedTouch.status, 401);
    assert.equal(lockedTouch.json.code, 'station_locked');

    // Starting a new call after the station already locked MUST NOT unlock it.
    await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c2', seats: [{ name: 'worker1', state: 'on' }], talking: false, lines: [] },
    });
    const stillLocked = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: station.cookie } });
    assert.equal(stillLocked.status, 401);
    assert.equal(stillLocked.json.code, 'station_locked');

    // GET /ship on locked station returns 401 locked cover with zero room data.
    const lockedPage = await req(port, 'GET', '/ship', { headers: { Cookie: station.cookie } });
    assert.equal(lockedPage.status, 401);
    assert.match(lockedPage.text, /Station locked/);
    assert.doesNotMatch(lockedPage.text, /data-room-body/);

    // Meanwhile, the normal (non-station) session on / and /call and /ship NEVER idle-locks!
    const normalHome = await req(port, 'GET', '/', { headers: { Cookie: normal.cookie } });
    assert.equal(normalHome.status, 200);
    const normalCall = await req(port, 'GET', '/call', { headers: { Cookie: normal.cookie } });
    assert.equal(normalCall.status, 200);
    const normalShip = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: normal.cookie } });
    assert.equal(normalShip.status, 200);
    assert.equal(normalShip.json.isStation, false);
  } finally {
    await srv.close();
  }
});

test('T512 frame: sanitizeSeatHtml and seatFrameSrcdoc strip scripts, call-home images, and top-nav links', () => {
  const evil = [
    '<p>Hello crew</p>',
    '<script>fetch("/api/ship/state")</script>',
    '<img src="https://evil.example/ping" onerror="alert(1)">',
    '<a href="https://evil.example/phish" target="_top" onclick="steal()">Click</a>',
    '<iframe src="https://evil.example"></iframe>',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
  ].join('');
  const clean = sanitizeSeatHtml(evil);
  assert.match(clean, /Hello crew/);
  assert.doesNotMatch(clean, /<script|fetch\(|<img|evil\.example|onerror|onclick|target=|href=|<iframe|<meta/i);

  const doc = seatFrameSrcdoc(evil, 'Test');
  assert.match(doc, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'"/);
  assert.doesNotMatch(doc, /evil\.example|<script/i);
});

test('T512 furnished: Bridge asks (why/against/decide/SSE), 1-day statuses (cap 7 + Older), Log Room episodes & reports, and tight CSP', async () => {
  let clock = 1798080000000;
  const HOUR = 60 * 60 * 1000;
  const srv = makeServer({ callScreen: { enabled: true }, stationIdleMs: 1800000 }, { now: () => clock });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const revTok = srv.app.store.tokens.mint('rev1', 'seat', clock);
    const seatToks = [];
    for (let i = 1; i <= 9; i++) {
      seatToks.push({ name: `seat${i}`, tok: srv.app.store.tokens.mint(`seat${i}`, 'seat', clock) });
    }
    const { cookie } = await signIn(port, srv, 'owner1');

    // Create project and 4 waiting human asks (with why and against).
    const mkProj = await req(port, 'POST', '/api/projects', {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { name: 'Alpha', lead: 'lead1' },
    });
    assert.equal(mkProj.status, 200);

    const askTickets = [];
    for (let i = 1; i <= 4; i++) {
      const open = await req(port, 'POST', '/api/tickets', {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: { title: `Question ticket ${i}`, project: 'Alpha', why: `Context ${i}` },
      });
      assert.equal(open.status, 200);
      const tid = open.json.ticket.id;
      await req(port, 'POST', `/api/tickets/${tid}/claim`, {
        headers: { Authorization: `Bearer ${revTok}` },
        body: {},
      });
      const asked = await req(port, 'POST', `/api/tickets/${tid}/ask`, {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: {
          what: `Approve step ${i}?`,
          why: `Because step ${i} saves time`,
          against: `Could break edge case ${i}`,
          options: ['Yes, go', 'Not yet'],
          effects: { 'Yes, go': { check: { kind: 'human', mode: 'ack' } }, 'Not yet': { reviewer: 'seat9' } },
          recommend: 'Yes, go',
          to: 'human',
        },
      });
      assert.equal(asked.status, 200, JSON.stringify(asked.json));
      const aid = asked.json.approval ? asked.json.approval.id : asked.json.ticket.asks.at(-1).id;
      askTickets.push({ tid, aid });
    }

    // Create 9 seat statuses: seat1 is 30 hours old (> 1 day); seat2..seat9 are within last 8 hours (8 fresh -> 7 recent + 1 overflow).
    for (let i = 0; i < 9; i++) {
      const s = seatToks[i];
      const savedClock = clock;
      if (i === 0) clock = savedClock - 30 * HOUR;
      else clock = savedClock - (9 - i) * HOUR;
      const o = await req(port, 'POST', '/api/tickets', {
        headers: { Authorization: `Bearer ${s.tok}` },
        body: { title: `Status work ${s.name}`, project: 'Alpha', why: 'work' },
      });
      assert.equal(o.status, 200);
      const tid = o.json.ticket.id;
      await req(port, 'POST', `/api/tickets/${tid}/claim`, { headers: { Authorization: `Bearer ${s.tok}` }, body: {} });
      await req(port, 'POST', `/api/tickets/${tid}/note`, {
        headers: { Authorization: `Bearer ${s.tok}` },
        body: { text: `Update from ${s.name}` },
      });
      clock = savedClock;
    }

    // Publish one peer-reviewed crew-log episode with audio.
    const epSeatTok = srv.app.store.tokens.mint('epseat', 'seat', clock);
    const epOpen = await req(port, 'POST', '/api/tickets', {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { title: 'Episode 1', project: 'Alpha', why: 'log', labels: ['crew-log'], reviewer: 'rev1', check: { kind: 'review' } },
    });
    assert.equal(epOpen.status, 200);
    const epTid = epOpen.json.ticket.id;
    const epWorker = epSeatTok;
    const epClaim = await req(port, 'POST', `/api/tickets/${epTid}/claim`, { headers: { Authorization: `Bearer ${epWorker}` }, body: {} });
    assert.equal(epClaim.status, 200, JSON.stringify(epClaim.json));
    const fakeMp3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-audio-bytes');
    const mp3Up = await req(port, 'POST', `/api/tickets/${epTid}/attach`, {
      headers: { Authorization: `Bearer ${epWorker}` },
      body: { name: 'ep1.mp3', type: 'audio/mpeg', data: fakeMp3.toString('base64') },
    });
    assert.equal(mp3Up.status, 200);
    const mp3Sha = (mp3Up.json.file || mp3Up.json.ticket.files.at(-1)).sha256;
    const epJson = JSON.stringify({
      kind: 'episode',
      day: '2026-12-24',
      title: 'How the shell came together',
      lines: [{ seat: 'lead1', text: 'First line of the episode.' }],
      audio: { seconds: 153, sha256: mp3Sha },
    });
    const jsonUp = await req(port, 'POST', `/api/tickets/${epTid}/attach`, {
      headers: { Authorization: `Bearer ${epWorker}` },
      body: { name: 'ep1.json', type: 'application/json', data: Buffer.from(epJson, 'utf8').toString('base64') },
    });
    assert.equal(jsonUp.status, 200);
    const jsonSha = (jsonUp.json.file || jsonUp.json.ticket.files.at(-1)).sha256;
    const epDone = await req(port, 'POST', `/api/tickets/${epTid}/done`, {
      headers: { Authorization: `Bearer ${epWorker}` },
      body: { evidence: 'Episode built.', skipped: 'none' },
    });
    assert.equal(epDone.status, 200, JSON.stringify(epDone.json));
    const epPass = await req(port, 'POST', `/api/tickets/${epTid}/check-result`, {
      headers: { Authorization: `Bearer ${revTok}` },
      body: { pass: true, method: 'ran', evidence: `Checked.\ncrew-log-json: ${jsonSha}` },
    });
    assert.equal(epPass.status, 200, JSON.stringify(epPass.json));

    // Publish two peer-reviewed daily reports (two report days) so Log Room lists both current and older days.
    for (const rep of [
      { day: '2026-12-23', title: 'Yesterday report', text: 'Shipped first slice.' },
      { day: '2026-12-24', title: 'Today report', text: 'Shipped second slice.' },
    ]) {
      const rOpen = await req(port, 'POST', '/api/tickets', {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: { title: rep.title, project: 'Alpha', why: 'daily report', labels: ['crew-report'], reviewer: 'rev1', check: { kind: 'review' } },
      });
      assert.equal(rOpen.status, 200);
      const rTid = rOpen.json.ticket.id;
      assert.equal((await req(port, 'POST', `/api/tickets/${rTid}/claim`, { headers: { Authorization: `Bearer ${epWorker}` }, body: {} })).status, 200);
      const repJson = JSON.stringify({
        day: rep.day,
        title: rep.title,
        report: [{ seat: 'lead1', text: rep.text }],
        free: [],
        work: [{ seat: 'lead1', text: rep.text }],
      });
      const rUp = await req(port, 'POST', `/api/tickets/${rTid}/attach`, {
        headers: { Authorization: `Bearer ${epWorker}` },
        body: { name: `${rep.day}.json`, type: 'application/json', data: Buffer.from(repJson, 'utf8').toString('base64') },
      });
      assert.equal(rUp.status, 200);
      const rSha = (rUp.json.file || rUp.json.ticket.files.at(-1)).sha256;
      assert.equal((await req(port, 'POST', `/api/tickets/${rTid}/done`, { headers: { Authorization: `Bearer ${epWorker}` }, body: { evidence: 'Report attached.', skipped: 'none' } })).status, 200);
      const rPass = await req(port, 'POST', `/api/tickets/${rTid}/check-result`, {
        headers: { Authorization: `Bearer ${revTok}` },
        body: { pass: true, method: 'ran', evidence: `Checked.\ncrew-report-json: ${rSha}` },
      });
      assert.equal(rPass.status, 200, JSON.stringify(rPass.json));
    }

    // Check tight CSP on /ship/bridge (zero unsafe-inline) and zero ticket/ask ID wording in ship.js.
    const page = await req(port, 'GET', '/ship/bridge', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    const csp = page.headers['content-security-policy'] || '';
    assert.doesNotMatch(csp, /unsafe-inline/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self'/);
    const js = await req(port, 'GET', '/ship.js', { headers: { Cookie: cookie } });
    assert.equal(js.status, 200);
    assert.match(js.text, /Add a note \(this doesn't answer the question\)/);
    assert.doesNotMatch(js.text, /Note on '|Note saved on '|'Open ' \+/);

    // Check /api/ship/state contents: Bridge uses the board's own asks list (asksAtOnce=3 here, 1 waitingBehind).
    const st = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: cookie } });
    assert.equal(st.status, 200);
    assert.equal(st.json.asks.total, 3);
    assert.equal(st.json.asks.items.length, 3);
    assert.equal(st.json.asks.waitingBehind, 1);
    assert.equal(st.json.asks.items[0].why, 'Because step 1 saves time');
    assert.equal(st.json.asks.items[0].against, 'Could break edge case 1');
    for (let i = 0; i < 3; i++) {
      assert.equal(st.json.asks.items[i].effects['Yes, go'], 'Nobody will check this work', `ask ${i + 1} Yes effect`);
      assert.match(st.json.asks.items[i].effects['Not yet'], /seat9/, `ask ${i + 1} Not yet effect`);
    }
    assert.match(js.text, /opt-eff/);
    assert.match(js.text, /confirm-eff/);
    assert.equal(st.json.statuses.recent.length, 7);
    assert.ok(st.json.statuses.recent.every((s) => s.seat !== 'seat1'), '30h-old status must expire out of 1-day list');
    assert.ok(st.json.statuses.older.some((s) => s.seat === 'seat1'), '30h-old status must appear in Older');
    assert.equal(st.json.logs.episodes.length, 1);
    assert.equal(st.json.logs.episodes[0].title, 'How the shell came together');
    assert.equal(st.json.logs.episodes[0].audioSrc, `/reports/log/${epTid}/audio`);
    assert.equal(st.json.logs.today.day, '2026-12-24');
    assert.equal(st.json.logs.today.title, 'Today report');
    assert.deepEqual(st.json.logs.days.map((d) => d.day), ['2026-12-24', '2026-12-23']);
    assert.deepEqual(st.json.logs.days.map((d) => d.title), ['Today report', 'Yesterday report']);
    assert.deepEqual(st.json.logs.days.map((d) => d.href), ['/reports/2026-12-24', '/reports/2026-12-23']);
    assert.equal(st.json.counts.logs, 3);
    assert.equal(st.json.projects.length, 1);
    assert.equal(st.json.projects[0].name, 'Alpha');

    // Open /ship/events SSE and decide ask #1 -> verify live update event delivers justDecided + updated count.
    const sse = await openSse(port, '/ship/events', cookie);
    assert.equal(sse.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => e.event === 'snapshot')));

    const dec = await req(port, 'POST', `/api/tickets/${askTickets[0].tid}/decide`, {
      headers: { Cookie: cookie, Origin: origin },
      body: { approval: askTickets[0].aid, choice: 'Yes, go', note: 'Ship it' },
    });
    assert.equal(dec.status, 200);
    assert.ok(await waitFor(() => sse.events.some((e) => {
      if (e.event !== 'update') return false;
      try {
        const d = JSON.parse(e.data);
        return d.asks && d.asks.total === 3 && d.asks.waitingBehind === 0 && d.asks.justDecided.some((x) => x.approval === askTickets[0].aid && x.choice === 'Yes, go');
      } catch { return false; }
    })), 'SSE should push live update with decided ask and remaining count');
    sse.close();
  } finally {
    await srv.close();
  }
});

test('T512 lock: idle station cannot be revived by a new call (quiet browser or after a call went stale)', async () => {
  let clock = 1798080000000;
  const IDLE = 2000;
  const STALE = 500;
  const srv = makeServer({ callScreen: { enabled: true, staleTtlMs: STALE }, stationIdleMs: IDLE }, { now: () => clock });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const feedTok = srv.app.store.tokens.mint('callfeed1', 'call_feed', clock);

    // Case 1: station browser sits quiet/closed for 1,800x the idle limit with zero requests, then a call starts.
    const quietStation = await signIn(port, srv, 'owner1', { station: true });
    clock += 1800 * IDLE;
    const call1 = await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c-after-quiet', seats: [{ name: 'worker1', state: 'on' }], talking: false, lines: [] },
    });
    assert.equal(call1.status, 200);
    const quietCheck = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: quietStation.cookie } });
    assert.equal(quietCheck.status, 401, 'quiet idle station must stay locked when a new call starts');
    assert.equal(quietCheck.json.code, 'station_locked');

    // End call1 cleanly before Case 2.
    await req(port, 'POST', '/api/call/clear', { headers: { Authorization: `Bearer ${feedTok}` }, body: {} });

    // Case 2: call starts while a fresh station is active, then ends by going STALE (no /api/call/clear),
    // station sits idle past IDLE, and a new call starts -> station MUST lock, not revive.
    const staleStation = await signIn(port, srv, 'owner1', { station: true });
    const call2 = await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c-will-stale', seats: [{ name: 'worker1', state: 'on' }], talking: false, lines: [] },
    });
    assert.equal(call2.status, 200);
    // Advance past both STALE (call2 expires without /clear) and IDLE without touching staleStation.
    clock += STALE + IDLE + 200;
    const call3 = await req(port, 'POST', '/api/call/feed', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { active: true, callId: 'c-after-stale', seats: [{ name: 'worker1', state: 'on' }], talking: false, lines: [] },
    });
    assert.equal(call3.status, 200);
    const staleCheck = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: staleStation.cookie } });
    assert.equal(staleCheck.status, 401, 'station idle after a stale call must lock before a new call touches stations');
    assert.equal(staleCheck.json.code, 'station_locked');

    // Control: a fresh station signed in right before call3 stays unlocked while call3 is active.
    const activeStation = await signIn(port, srv, 'owner1', { station: true });
    clock += 300;
    const activeCheck = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: activeStation.cookie } });
    assert.equal(activeCheck.status, 200);
  } finally {
    await srv.close();
  }
});

test('T512 round 3 bridge checks: call strip omitted when off, real wake queue, pacing, decide guard', async () => {
  let clock = 1798080000000;
  const srv = makeServer({
    callScreen: { enabled: false },
    asksAtOnce: 2,
    wakeSettleSeconds: 300,
    chillacks: { url: 'http://127.0.0.1:9', token: 'fake-room-tok' },
  }, {
    now: () => clock,
    dm: async () => ({ ok: true, delivered_to: 1 }),
  });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const { cookie } = await signIn(port, srv, 'owner1');
    const origin = `http://127.0.0.1:${port}`;
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const workerTok = srv.app.store.tokens.mint('worker1', 'seat', clock);

    // 1. Call screen off in config: no call-strip line at all in /ship HTML.
    const page = await req(port, 'GET', '/ship/bridge', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /id="call-strip"/);
    assert.doesNotMatch(page.text, /No call is on/);
    assert.match(page.text, /id="ship-conn-banner"/);
    assert.match(page.text, /id="bridge-asks-pending"/);
    assert.match(page.text, /id="bridge-asks-orphans"/);
    assert.match(page.text, /id="bridge-asks-behind"/);

    // 2. Real wake queue count: assign a ticket to worker1 so a wake sits in wakeQueue.queued.
    await req(port, 'POST', '/api/projects', { headers: { Cookie: cookie, Origin: origin }, body: { name: 'Alpha', lead: 'lead1' } });
    const tIds = [];
    for (let i = 1; i <= 3; i++) {
      const o = await req(port, 'POST', '/api/tickets', {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: { title: `Work ${i}`, project: 'Alpha', why: 'test', worker: 'worker1' },
      });
      assert.equal(o.status, 200);
      const tid = o.json.ticket.id;
      await req(port, 'POST', `/api/tickets/${tid}/claim`, { headers: { Authorization: `Bearer ${workerTok}` }, body: {} });
      const ask = await req(port, 'POST', `/api/tickets/${tid}/ask`, {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: { what: `Question ${i}?`, why: 'reason', against: 'risk', options: ['Yes', 'No'], recommend: 'Yes' },
      });
      assert.equal(ask.status, 200);
      tIds.push({ tid, aid: ask.json.ticket.approval.id });
    }

    // 3. Pacing matches board's own asksAtOnce (2 shown, 1 waitingBehind), openIds keeps all 3 open ids, and wakeCount reads real wakeQueue.queued.
    const st = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: cookie } });
    assert.equal(st.status, 200);
    assert.equal(st.json.callEnabled, false);
    assert.equal(st.json.asks.items.length, 2);
    assert.equal(st.json.asks.total, 2);
    assert.equal(st.json.asks.waitingBehind, 1);
    assert.deepEqual([...st.json.asks.openIds].sort(), tIds.map((x) => x.aid).sort());
    assert.equal(st.json.counts.bridge, 2);
    const realWakeCount = srv.app.wakeQueue().queued.length;
    assert.ok(realWakeCount >= 1, `expected real wake queued, got ${realWakeCount}`);
    assert.equal(st.json.engineering.wakeCount, realWakeCount);

    // 4. Server refuses decide with mismatched choice or mismatched approval id.
    const badChoice = await req(port, 'POST', `/api/tickets/${tIds[0].tid}/decide`, {
      headers: { Cookie: cookie, Origin: origin },
      body: { approval: tIds[0].aid, choice: 'Delete it', note: '' },
    });
    assert.equal(badChoice.status, 409);
    assert.equal(badChoice.json.code, 'bad_choice');
    const badAsk = await req(port, 'POST', `/api/tickets/${tIds[0].tid}/decide`, {
      headers: { Cookie: cookie, Origin: origin },
      body: { approval: tIds[1].aid, choice: 'Yes', note: '' },
    });
    assert.equal(badAsk.status, 409);
    assert.equal(badAsk.json.code, 'no_approval');

    // 5. Client JS parses cleanly and carries per-card confirm (no global openConfirm), lock wipe, offline wording, orphan wording, and afterThese wording.
    const js = await req(port, 'GET', '/ship.js', { headers: { Cookie: cookie } });
    assert.equal(js.status, 200);
    new Function(js.text);
    assert.doesNotMatch(js.text, /\bopenConfirm\b/);
    assert.match(js.text, /function engageLock[\s\S]*orphanDrafts\.clear\(\);[\s\S]*renderOrphanDrafts\(\);[\s\S]*showPageAlert\(''\);[\s\S]*updatePendingBanner\(0\);/);
    assert.match(js.text, /No connection since /);
    assert.match(js.text, /This question left the list \(answered, withdrawn or put off\)\./);
    assert.match(js.text, /1 more comes after these/);
    assert.match(js.text, / more come after these/);
    assert.match(js.text, / more to come/);
    assert.match(js.text, /Nothing right now/);
    assert.match(js.text, /1 seat waiting/);
    assert.match(js.text, /seats waiting/);
    assert.match(js.text, /1 new question/);
    assert.match(js.text, /window\.ShipUI/);
  } finally {
    await srv.close();
  }
});

test('T512 reports warning: logs once at start for unknown project or seat, ignores revoked historical reviewer, and Log Room explains no passed report', async () => {
  let clock = 1798080000000;
  const logs = [];
  const srv = makeServer({
    reports: { project: 'NoSuchProject', reviewers: ['ghostseat'] },
  }, {
    now: () => clock,
    log: (m) => logs.push(String(m)),
  });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const repWarns = logs.filter((l) => l.includes('reports: warning:'));
    assert.equal(repWarns.length, 1, `expected 1 reports warning, got ${JSON.stringify(repWarns)}`);
    assert.match(repWarns[0], /NoSuchProject/);
    assert.match(repWarns[0], /ghostseat/);
    const { cookie } = await signIn(port, srv, 'owner1');
    const js = await req(port, 'GET', '/ship.js', { headers: { Cookie: cookie } });
    assert.equal(js.status, 200);
    assert.match(js.text, /No report has been passed by a reviewer yet\./);
  } finally {
    await srv.close();
  }

  // A reviewer whose token was later revoked (so old passes still count) must NOT trigger an unknown-seat warning.
  const tmpDir = mkdtempSync(join(tmpdir(), 'muster-t539-revoked-'));
  const dbPath = join(tmpDir, 'board.db');
  try {
    const s1 = makeServer({ db: dbPath }, { now: () => clock });
    const h = { name: 'owner1', role: 'human' };
    s1.app.api(h, 'POST', '/api/projects', { name: 'Room', lead: 'lead1' });
    s1.app.store.tokens.mint('lead1', 'foreman', clock);
    s1.app.store.tokens.mint('oldrev', 'seat', clock);
    s1.app.store.tokens.revoke('oldrev', clock + 100);
    await s1.close();

    const logs2 = [];
    const s2 = makeServer({ db: dbPath, reports: { project: 'Room', reviewers: ['oldrev'] } }, {
      now: () => clock + 200,
      log: (m) => logs2.push(String(m)),
    });
    try {
      const warns2 = logs2.filter((l) => l.includes('reports: warning:'));
      assert.equal(warns2.length, 0, `revoked historical reviewer must not warn, got ${JSON.stringify(warns2)}`);
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ship Needs you and Projects ask cards carry attached files and link to the on-board viewer (44 px targets)', async () => {
  let clock = 1798080000000;
  const srv = makeServer({ humanRequireMeshOrHttps: false }, { now: () => clock, log: () => {} });
  srv._now = () => clock;
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const h = { name: 'owner1', role: 'human' };
    assert.equal(srv.app.api(h, 'POST', '/api/projects', { name: 'Atlas', lead: 'lead1' }).status, 200);
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const tRes = await req(port, 'POST', '/api/tickets', {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: { title: 'Review the attached page', project: 'Atlas', worker: 'crew1', check: { kind: 'human', mode: 'ack' } },
    });
    assert.equal(tRes.status, 200);
    const tid = tRes.json.ticket.id;

    // Attach 5 files: an earlier bin, then png, txt, md, and html
    const attach = async (name, type, buf) => {
      const r = await req(port, 'POST', `/api/tickets/${tid}/attach`, {
        headers: { Authorization: `Bearer ${leadTok}` },
        body: { name, type, data: Buffer.from(buf).toString('base64') },
      });
      assert.equal(r.status, 200, `attach ${name} failed`);
      return r.json.file || r.json.ticket.files.at(-1);
    };
    const fBin = await attach('early.bin', 'application/octet-stream', Buffer.from([1, 2, 3, 4]));
    const fPng = await attach('shot.png', 'image/png', Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex'));
    const fTxt = await attach('notes.txt', 'text/plain', 'Plain text notes.');
    const fMd = await attach('plan.md', 'text/markdown', '# Attached Plan\n\nSee details here.');
    const fHtml = await attach('preview.html', 'text/html', '<!doctype html><html><body><h1>Demo</h1></body></html>');

    const claim = await req(port, 'POST', `/api/tickets/${tid}/claim`, {
      headers: { Authorization: `Bearer ${seatTok}` },
      body: {},
    });
    assert.equal(claim.status, 200);
    const ask = await req(port, 'POST', `/api/tickets/${tid}/ask`, {
      headers: { Authorization: `Bearer ${leadTok}` },
      body: {
        what: 'Read the attached page and choose a direction?',
        why: 'The attached page compares both routes.',
        against: 'Waiting another day delays the build.',
        options: ['Go', 'Wait'],
        recommend: 'Go',
        to: 'human',
      },
    });
    assert.equal(ask.status, 200, JSON.stringify(ask.json));

    const { cookie } = await signIn(port, srv, 'owner1');
    const st = await req(port, 'GET', '/api/ship/state', { headers: { Cookie: cookie } });
    assert.equal(st.status, 200);

    // Bridge "Needs you" card carries all 5 attached files
    const bridgeAsk = st.json.asks.items.find((a) => a.ticketId === tid);
    assert.ok(bridgeAsk, 'ask must appear in Bridge Needs you');
    assert.ok(Array.isArray(bridgeAsk.files), 'Bridge ask must include files array');
    assert.deepEqual(bridgeAsk.files.map((f) => f.name), ['early.bin', 'shot.png', 'notes.txt', 'plan.md', 'preview.html']);
    assert.equal(bridgeAsk.files[3].sha256, fMd.sha256);
    assert.equal(bridgeAsk.files[4].sha256, fHtml.sha256);
    assert.equal(bridgeAsk.files[1].type, 'image/png');
    assert.equal(bridgeAsk.files[3].by, 'lead1');
    assert.ok(bridgeAsk.files[0].size === 4 && fBin.sha256 === bridgeAsk.files[0].sha256);

    // Projects room ask card carries the same files
    const proj = st.json.projects.find((p) => p.name === 'Atlas');
    const projAsk = proj && proj.asks.find((a) => a.ticketId === tid);
    assert.ok(projAsk && Array.isArray(projAsk.files), 'Projects ask must include files array');
    assert.deepEqual(projAsk.files.map((f) => f.sha256), [fBin.sha256, fPng.sha256, fTxt.sha256, fMd.sha256, fHtml.sha256]);

    // Ship CSS has >= 44px touch targets for ask file open and download links
    const css = await req(port, 'GET', '/ship.css', { headers: { Cookie: cookie } });
    assert.equal(css.status, 200);
    assert.match(css.text, /\.ask-file-open\{[^}]*min-height:4[48]px/);
    assert.match(css.text, /\.ask-file-dl\{[^}]*min-height:44px/);

    // Ship JS renders ask files under text, routes viewable docs to /t/:id/files/:sha?back=... with data-file-view,
    // and persists ask note drafts in sessionStorage (off-station, cleared on sign-out)
    const js = await req(port, 'GET', '/ship.js', { headers: { Cookie: cookie } });
    assert.equal(js.status, 200);
    assert.match(js.text, /renderAskFiles/);
    assert.match(js.text, /data-file-view/);
    assert.match(js.text, /\/files\//);
    assert.match(js.text, /muster-note-draft:ship\|/);
    assert.match(js.text, /loadShipDrafts/);

    // Following the viewer URL with ?back=/ship opens the attached Markdown page and offers Back to /ship
    const viewMd = await req(port, 'GET', `/t/${tid}/files/${fMd.sha256}?back=${encodeURIComponent('/ship')}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(viewMd.status, 200);
    assert.match(viewMd.text, /Attached Plan/);
    assert.match(viewMd.text, /href="\/ship"/);

    // Following the viewer URL for HTML opens the closed HTML viewer with Back to /ship/bridge
    const viewHtml = await req(port, 'GET', `/t/${tid}/files/${fHtml.sha256}?back=${encodeURIComponent('/ship/bridge')}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(viewHtml.status, 200);
    assert.match(viewHtml.text, /href="\/ship\/bridge"/);
    assert.match(viewHtml.text, new RegExp(`/t/${tid}/files/${fHtml.sha256}/frame`));
  } finally {
    await srv.close();
  }
});
