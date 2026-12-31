import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';
import * as views from '../src/views.mjs';
import { reportsPage } from '../src/reports.mjs';

function req(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const h = { ...headers };
    if (raw !== null && !h['Content-Type']) h['Content-Type'] = 'application/json';
    if (raw !== null) h['Content-Length'] = Buffer.byteLength(raw);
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
    if (raw !== null) r.write(raw);
    r.end();
  });
}

function openSse(port, path, cookie) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buf = '';
    const r = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path,
      headers: cookie ? { Cookie: cookie } : {},
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) events.push({ event: ev, data: dataLines.join('\n') });
        }
      });
      resolve({ status: res.statusCode, events, close: () => { try { r.destroy(); } catch {} } });
    });
    r.on('error', reject);
    r.end();
  });
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

async function signIn(port, srv, name = 'owner1', clock = Date.now(), opts = {}) {
  const code = srv.app.store.human.signinCode(name, clock, undefined, opts);
  const r = await req(port, 'POST', '/signin', {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${encodeURIComponent(code)}`,
  });
  assert.equal(r.status, 303);
  const sc = r.headers['set-cookie'];
  const cookie = (Array.isArray(sc) ? sc[0] : sc).split(';')[0];
  const rawVal = cookie.split('=')[1];
  const info = srv.app.store.human.sessionInfo(rawVal);
  return { cookie, sid: info.sid };
}

test('T516 named screens, tap & voice move ("Show Logs", "Put Engineering on Spare"), locked guard, and voice private-share refusal', async () => {
  assert.equal(RULES, 17);
  let clock = 1798150000000;
  const srv = makeServer({
    stationIdleMs: 2000,
    houseHeartbeatMs: 250,
    callScreen: { enabled: true },
  }, {
    now: () => clock,
    fetchHousePanels: async (room) => (room === 'engineering'
      ? [{ surface: 'engineering', panel: 'eng_wall', by: 'crew1', title: 'Eng Wall', audience: 'house', ts: Math.floor(clock / 1000), widgets: [{ type: 'stat', label: 'Boxes', value: 4 }] }]
      : []),
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const phone = await signIn(port, srv, 'owner1', clock, { station: false });
    const desk = await signIn(port, srv, 'owner1', clock, { station: true });
    const feedTok = srv.app.store.tokens.mint('spin-desk', 'call_feed', clock);
    const seatTok = srv.app.store.tokens.mint('crew1', 'seat', clock);
    const leadTok = srv.app.store.tokens.mint('lead1', 'foreman', clock);
    const viewerTok = srv.app.store.tokens.mint('view1', 'viewer', clock);

    // Pair one House screen named "Spare".
    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Monitor 1' } });
    const ap = await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { code: st.json.code, name: 'Spare', room: 'bridge' },
    });
    assert.equal(ap.status, 200);
    const spareId = ap.json.screen.id;
    const cl = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
    });
    const spareCookie = (Array.isArray(cl.headers['set-cookie']) ? cl.headers['set-cookie'][0] : cl.headers['set-cookie']).split(';')[0];

    // 1. Name His screens ("Desk", "Phone") and rename House screen ("Left screen") -> tokens cannot rename.
    assert.equal((await req(port, 'POST', `/api/screens/${desk.sid}/name`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { name: 'Hacked' },
    })).status, 403);
    assert.equal((await req(port, 'POST', `/api/house-screens/${spareId}/name`, {
      headers: { Authorization: `Bearer ${seatTok}` },
      body: { name: 'Hacked' },
    })).status, 403);

    const renDesk = await req(port, 'POST', `/api/screens/${desk.sid}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Desk' },
    });
    assert.equal(renDesk.status, 200);
    assert.equal(renDesk.json.screenName, 'Desk');

    // Open SSE streams on both Desk (/ship/events) and Spare (/house/events).
    const deskSse = await openSse(port, '/ship/events?room=bridge', desk.cookie);
    const spareSse = await openSse(port, '/house/events', spareCookie);
    assert.equal(deskSse.status, 200);
    assert.equal(spareSse.status, 200);
    assert.ok(await waitFor(() => deskSse.events.some((e) => e.event === 'snapshot')));
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'snapshot')));

    // Rename House screen -> live SSE update reflects new name on wall screen.
    const renSpare = await req(port, 'POST', `/api/house-screens/${spareId}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Left screen' },
    });
    assert.equal(renSpare.status, 200);
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'update' && e.data.includes('"Left screen"'))));

    // 2. GET /api/screens for call_feed returns least-privilege list (names & rooms ONLY: no IPs, no pending, no human name).
    const voiceList = await req(port, 'GET', '/api/screens', { headers: { Authorization: `Bearer ${feedTok}` } });
    assert.equal(voiceList.status, 200);
    assert.equal(voiceList.text.includes('127.0.0.1'), false);
    assert.equal(voiceList.text.includes('owner1'), false);
    assert.equal('pending' in voiceList.json, false);
    assert.ok(voiceList.json.screens.some((s) => s.kind === 'house' && s.name === 'Left screen'));
    assert.ok(voiceList.json.screens.some((s) => s.kind === 'his' && s.name === 'Desk'));

    // Non-allowed roles refused on /api/screens and /api/screens/move.
    for (const [label, hdrs] of [
      ['unauth', {}],
      ['house cookie', { Cookie: spareCookie }],
    ]) {
      assert.equal((await req(port, 'GET', '/api/screens', { headers: hdrs })).status, 401, label);
      assert.equal((await req(port, 'POST', '/api/screens/move', { headers: { ...hdrs, Origin: origin }, body: { room: 'logs' } })).status, 401, label);
    }
    for (const [label, tok] of [['seat', seatTok], ['foreman', leadTok], ['viewer', viewerTok]]) {
      assert.equal((await req(port, 'GET', '/api/screens', { headers: { Authorization: `Bearer ${tok}` } })).status, 403, label);
      assert.equal((await req(port, 'POST', '/api/screens/move', { headers: { Authorization: `Bearer ${tok}` }, body: { room: 'logs' } })).status, 403, label);
    }

    // 3. Voice command "Put Engineering on Left screen" -> moves House screen live to engineering!
    const vMoveWall = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'left screen', room: 'Engineering' },
    });
    assert.equal(vMoveWall.status, 200);
    assert.equal(vMoveWall.json.kind, 'house');
    assert.equal(vMoveWall.json.screen.room, 'engineering');
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'update' && e.data.includes('"Eng Wall"'))));

    // 4. Voice command "Show Logs" (no screen named) -> moves active unlocked His screen (Desk) live!
    const vShowLogs = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'Log Room' },
    });
    assert.equal(vShowLogs.status, 200);
    assert.equal(vShowLogs.json.kind, 'his');
    assert.equal(vShowLogs.json.screen.room, 'logs');
    assert.equal(vShowLogs.json.screen.delivered, 1);
    assert.ok(await waitFor(() => deskSse.events.some((e) => e.event === 'room' && e.data.includes('"logs"'))));

    // 5. Tap from Phone moves named His screen "Desk" to "Crew Quarters".
    const tapDesk = await req(port, 'POST', '/api/screens/move', {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { screen: 'Desk', room: 'Crew Quarters' },
    });
    assert.equal(tapDesk.status, 200);
    assert.equal(tapDesk.json.screen.room, 'crew');
    assert.ok(await waitFor(() => deskSse.events.some((e) => e.event === 'room' && e.data.includes('"crew"'))));

    // 6. Hard server rule: ANY private drawing or content sent by voice is REFUSED with 403 human_tap_required!
    const vShareDirect = await req(port, 'POST', `/api/house-screens/${spareId}/share`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { title: 'Private Call Sketch', html: '<p>Secret</p>' },
    });
    assert.equal(vShareDirect.status, 403);
    assert.equal(vShareDirect.json.code, 'human_tap_required');

    for (const smuggle of [
      { screen: 'Left screen', room: 'bridge', drawing: { title: 'Sneak' } },
      { screen: 'Left screen', room: 'bridge', html: '<p>Sneak</p>' },
      { screen: 'Left screen', room: 'bridge', share: true },
      { screen: 'Left screen', room: 'bridge', widgets: [{ type: 'text', text: 'Sneak' }] },
      { screen: 'Left screen', room: 'bridge', private: true },
    ]) {
      const r = await req(port, 'POST', '/api/screens/move', {
        headers: { Authorization: `Bearer ${feedTok}` },
        body: smuggle,
      });
      assert.equal(r.status, 403, `voice smuggle ${JSON.stringify(smuggle)} must be 403`);
      assert.equal(r.json.code, 'human_tap_required');
    }

    // Same private drawing by tap on Phone succeeds!
    const tapShare = await req(port, 'POST', `/api/house-screens/${spareId}/share`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { title: 'Approved Call Sketch', body: 'Shown by tap' },
    });
    assert.equal(tapShare.status, 200);
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'update' && e.data.includes('Approved Call Sketch'))));

    // 7. Unknown screen -> 404; locked His station -> 409 station_locked (never unlocked by voice!).
    const unk = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Garage', room: 'bridge' },
    });
    assert.equal(unk.status, 404);
    assert.equal(unk.json.code, 'screen_not_found');

    clock += 5000; // Desk station goes idle past stationIdleMs (2000 ms)
    const moveLocked = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Desk', room: 'bridge' },
    });
    assert.equal(moveLocked.status, 409);
    assert.equal(moveLocked.json.code, 'station_locked');

    // Verify JS parses and /screens route works for human cookie.
    const scPage = await req(port, 'GET', '/screens', { headers: { Cookie: phone.cookie } });
    assert.equal(scPage.status, 200);
    const admJs = await req(port, 'GET', '/house-screens.js', { headers: { Cookie: phone.cookie } });
    assert.equal(admJs.status, 200);
    new Function(admJs.text);
    const shJs = await req(port, 'GET', '/ship.js', { headers: { Cookie: phone.cookie } });
    assert.equal(shJs.status, 200);
    new Function(shJs.text);

    deskSse.close();
    spareSse.close();
  } finally {
    await srv.close();
  }
});

test('T516 voice contract 1: both house and his screen moves return delivered (0 when closed, 1 when open)', async () => {
  let clock = 1798151000000;
  const srv = makeServer({ stationIdleMs: 5000, houseHeartbeatMs: 250, callScreen: { enabled: true } }, {
    now: () => clock,
    fetchHousePanels: async () => [],
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const phone = await signIn(port, srv, 'owner1', clock, { station: false });
    const feedTok = srv.app.store.tokens.mint('spin-desk', 'call_feed', clock);
    await req(port, 'POST', `/api/screens/${phone.sid}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Phone' },
    });

    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Spare' } });
    const ap = await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { code: st.json.code, name: 'Spare', room: 'bridge' },
    });
    const cl = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
    });
    const spareCookie = (Array.isArray(cl.headers['set-cookie']) ? cl.headers['set-cookie'][0] : cl.headers['set-cookie']).split(';')[0];

    // House screen dark (nobody has it open): room saves, delivered is 0.
    const moveDark = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Spare', room: 'Log Room' },
    });
    assert.equal(moveDark.status, 200);
    assert.equal(moveDark.json.kind, 'house');
    assert.equal(moveDark.json.screen.room, 'logs');
    assert.equal(moveDark.json.screen.delivered, 0);

    // Also on /api/house-screens/:id/room directly.
    const directDark = await req(port, 'POST', `/api/house-screens/${ap.json.screen.id}/room`, {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'projects' },
    });
    assert.equal(directDark.status, 200);
    assert.equal(directDark.json.screen.delivered, 0);

    // Open Spare's SSE stream: delivered becomes 1.
    const spareSse = await openSse(port, '/house/events', spareCookie);
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'snapshot')));
    const moveLive = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Spare', room: 'Engineering' },
    });
    assert.equal(moveLive.status, 200);
    assert.equal(moveLive.json.screen.delivered, 1);

    // Close Spare's SSE stream: delivered returns to 0.
    spareSse.close();
    await new Promise((r) => setTimeout(r, 80));
    const moveClosed = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Spare', room: 'Bridge' },
    });
    assert.equal(moveClosed.status, 200);
    assert.equal(moveClosed.json.screen.delivered, 0);

    // His screen offline vs open.
    const hisDark = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Phone', room: 'logs' },
    });
    assert.equal(hisDark.status, 200);
    assert.equal(hisDark.json.kind, 'his');
    assert.equal(hisDark.json.screen.delivered, 0);

    const phoneSse = await openSse(port, '/ship/events?room=bridge', phone.cookie);
    assert.ok(await waitFor(() => phoneSse.events.some((e) => e.event === 'snapshot')));
    const hisLive = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Phone', room: 'logs' },
    });
    assert.equal(hisLive.status, 200);
    assert.equal(hisLive.json.screen.delivered, 1);
    phoneSse.close();
  } finally {
    await srv.close();
  }
});

test('T516 voice contract 2: unnamed voice move refuses none open, moves single open, and answers 409 which_screen when two are open', async () => {
  let clock = 1798152000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const desk = await signIn(port, srv, 'owner1', clock, { station: true });
    const phone = await signIn(port, srv, 'owner1', clock, { station: false });
    const feedTok = srv.app.store.tokens.mint('spin-desk', 'call_feed', clock);
    await req(port, 'POST', `/api/screens/${desk.sid}/name`, { headers: { Cookie: phone.cookie, Origin: origin }, body: { name: 'Desk' } });
    await req(port, 'POST', `/api/screens/${phone.sid}/name`, { headers: { Cookie: phone.cookie, Origin: origin }, body: { name: 'Phone' } });

    // None open -> clear refusal (404 no_active_screen), nothing moves.
    const noneOpen = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'Log Room' },
    });
    assert.equal(noneOpen.status, 404);
    assert.equal(noneOpen.json.code, 'no_active_screen');

    // Exactly one open (Desk) -> moves Desk.
    const deskSse = await openSse(port, '/ship/events?room=bridge', desk.cookie);
    assert.ok(await waitFor(() => deskSse.events.some((e) => e.event === 'snapshot')));
    const oneOpen = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'Log Room' },
    });
    assert.equal(oneOpen.status, 200);
    assert.equal(oneOpen.json.screen.name, 'Desk');
    assert.equal(oneOpen.json.screen.delivered, 1);
    assert.ok(await waitFor(() => deskSse.events.some((e) => e.event === 'room' && e.data.includes('"logs"'))));

    // Second screen opens (Phone) -> two open -> 409 which_screen with both names, NEITHER moves.
    const phoneSse = await openSse(port, '/ship/events?room=bridge', phone.cookie);
    assert.ok(await waitFor(() => phoneSse.events.some((e) => e.event === 'snapshot')));
    const deskRoomCountBefore = deskSse.events.filter((e) => e.event === 'room').length;
    const phoneRoomCountBefore = phoneSse.events.filter((e) => e.event === 'room').length;

    const twoOpen = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'Projects' },
    });
    assert.equal(twoOpen.status, 409);
    assert.equal(twoOpen.json.code, 'which_screen');
    assert.deepEqual([...twoOpen.json.available].sort(), ['Desk', 'Phone']);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(deskSse.events.filter((e) => e.event === 'room').length, deskRoomCountBefore);
    assert.equal(phoneSse.events.filter((e) => e.event === 'room').length, phoneRoomCountBefore);

    // Desk goes idle/locked -> only Phone remains open and unlocked -> unnamed move moves Phone.
    clock += 6000;
    const onlyPhone = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { room: 'Projects' },
    });
    assert.equal(onlyPhone.status, 200);
    assert.equal(onlyPhone.json.screen.name, 'Phone');
    assert.equal(onlyPhone.json.screen.room, 'projects');
    assert.equal(onlyPhone.json.screen.delivered, 1);
    assert.ok(await waitFor(() => phoneSse.events.some((e) => e.event === 'room' && e.data.includes('"projects"'))));

    deskSse.close();
    phoneSse.close();
  } finally {
    await srv.close();
  }
});

test('T516 voice contract 3: GET /api/screens exposes online (exact 5 keys) and spoken name matches open screens first', async () => {
  let clock = 1798153000000;
  const srv = makeServer({ stationIdleMs: 5000, houseHeartbeatMs: 250, callScreen: { enabled: true } }, {
    now: () => clock,
    fetchHousePanels: async () => [],
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    // Two browser sessions share the same default label (e.g. "Chrome on Windows").
    const s1 = await signIn(port, srv, 'owner1', clock, { station: false });
    const s2 = await signIn(port, srv, 'owner1', clock, { station: false });
    const feedTok = srv.app.store.tokens.mint('spin-desk', 'call_feed', clock);
    await req(port, 'POST', `/api/screens/${s1.sid}/name`, { headers: { Cookie: s1.cookie, Origin: origin }, body: { name: 'Chrome on Windows' } });
    await req(port, 'POST', `/api/screens/${s2.sid}/name`, { headers: { Cookie: s1.cookie, Origin: origin }, body: { name: 'Chrome on Windows' } });

    const st = await req(port, 'POST', '/house/pair/start', { headers: { Origin: origin }, body: { name: 'Spare' } });
    await req(port, 'POST', `/api/house-screens/pair/${st.json.requestId}/approve`, {
      headers: { Cookie: s1.cookie, Origin: origin },
      body: { code: st.json.code, name: 'Spare', room: 'bridge' },
    });
    const cl = await req(port, 'POST', '/house/pair/claim', {
      headers: { Origin: origin },
      body: { requestId: st.json.requestId, pollSecret: st.json.pollSecret },
    });
    const spareCookie = (Array.isArray(cl.headers['set-cookie']) ? cl.headers['set-cookie'][0] : cl.headers['set-cookie']).split(';')[0];

    // Before any stream opens: all online flags are false, and voice rows have ONLY id, kind, name, room, online.
    const list0 = await req(port, 'GET', '/api/screens', { headers: { Authorization: `Bearer ${feedTok}` } });
    assert.equal(list0.status, 200);
    assert.equal(list0.json.screens.length, 3);
    for (const row of list0.json.screens) {
      assert.deepEqual(Object.keys(row).sort(), ['id', 'kind', 'name', 'online', 'room']);
      assert.equal(row.online, false);
    }

    // Both offline with same name -> ambiguous (409).
    const bothOff = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Chrome on Windows', room: 'logs' },
    });
    assert.equal(bothOff.status, 409);
    assert.equal(bothOff.json.code, 'screen_ambiguous');

    // Open s2 and Spare -> online flips to true for s2 and Spare, false for s1.
    const s2Sse = await openSse(port, '/ship/events?room=bridge', s2.cookie);
    const spareSse = await openSse(port, '/house/events', spareCookie);
    assert.ok(await waitFor(() => s2Sse.events.some((e) => e.event === 'snapshot')));
    assert.ok(await waitFor(() => spareSse.events.some((e) => e.event === 'snapshot')));

    const list1 = await req(port, 'GET', '/api/screens', { headers: { Authorization: `Bearer ${feedTok}` } });
    assert.equal(list1.status, 200);
    const byId = new Map(list1.json.screens.map((r) => [r.id, r]));
    assert.equal(byId.get(s1.sid).online, false);
    assert.equal(byId.get(s2.sid).online, true);
    const spareRow = list1.json.screens.find((r) => r.kind === 'house' && r.name === 'Spare');
    assert.equal(spareRow.online, true);

    // Naming "Chrome on Windows" now resolves to the ONE open screen (s2), not 409 screen_ambiguous.
    const moveOpen = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Chrome on Windows', room: 'Crew Quarters' },
    });
    assert.equal(moveOpen.status, 200);
    assert.equal(moveOpen.json.screen.id, s2.sid);
    assert.equal(moveOpen.json.screen.room, 'crew');
    assert.equal(moveOpen.json.screen.delivered, 1);
    assert.ok(await waitFor(() => s2Sse.events.some((e) => e.event === 'room' && e.data.includes('"crew"'))));

    // When s1 also opens, both matching screens are online -> 409 screen_ambiguous again.
    const s1Sse = await openSse(port, '/ship/events?room=bridge', s1.cookie);
    assert.ok(await waitFor(() => s1Sse.events.some((e) => e.event === 'snapshot')));
    const bothOn = await req(port, 'POST', '/api/screens/move', {
      headers: { Authorization: `Bearer ${feedTok}` },
      body: { screen: 'Chrome on Windows', room: 'Bridge' },
    });
    assert.equal(bothOn.status, 409);
    assert.equal(bothOn.json.code, 'screen_ambiguous');

    s1Sse.close();
    s2Sse.close();
    spareSse.close();
  } finally {
    await srv.close();
  }
});

test('T516 canvas on shared station: no frame, no canvas address in body or headers, exact message; non-station unchanged', async () => {
  let clock = 1798154000000;
  let canvasFetches = 0;
  const canvasUrl = 'http://canvas.example:8186';
  const srv = makeServer({
    stationIdleMs: 5000,
    canvas_url: canvasUrl,
    nav_links: [{ label: 'Bridge', url: `${canvasUrl}/s/bridge` }],
  }, {
    now: () => clock,
    fetch: async () => {
      canvasFetches += 1;
      return { ok: true, json: async () => ({ surfaces: { house: 2, bridge: 1 } }) };
    },
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const station = await signIn(port, srv, 'owner1', clock, { station: true });
    const own = await signIn(port, srv, 'owner1', clock, { station: false });

    // Shared station: no iframe, no canvas URL/origin in body or CSP, no fetch to canvas server.
    const stRes = await req(port, 'GET', '/canvas?surface=house', { headers: { Cookie: station.cookie } });
    assert.equal(stRes.status, 200);
    assert.equal(canvasFetches, 0);
    assert.ok(stRes.text.includes("The canvas isn't shown on shared screens."));
    assert.equal(stRes.text.includes('<iframe'), false);
    assert.equal(stRes.text.includes('canvas.example'), false);
    assert.equal(stRes.text.includes('8186'), false);
    const stCsp = String(stRes.headers['content-security-policy'] || '');
    assert.equal(stCsp.includes('frame-src'), false);
    assert.equal(stCsp.includes('canvas.example'), false);

    // Owner's own unlocked non-station screen: keeps /canvas frame and CSP as before.
    const ownRes = await req(port, 'GET', '/canvas?surface=house', { headers: { Cookie: own.cookie } });
    assert.equal(ownRes.status, 200);
    assert.ok(canvasFetches >= 1);
    assert.match(ownRes.text, /<iframe class="canvas-frame"[^>]+src="http:\/\/canvas\.example:8186\/s\/house\?embed=1"/);
    assert.match(String(ownRes.headers['content-security-policy'] || ''), /frame-src http:\/\/canvas\.example:8186/);
  } finally {
    await srv.close();
  }
});

test('T516 canvas live wipe: a session becoming a station while /canvas is open emits station event on /events at once', async () => {
  let clock = 1798155000000;
  const canvasUrl = 'http://canvas.example:8186';
  const srv = makeServer({
    stationIdleMs: 5000,
    canvas_url: canvasUrl,
  }, {
    now: () => clock,
    fetch: async () => ({ ok: true, json: async () => ({ surfaces: { house: 1 } }) }),
  });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const desk = await signIn(port, srv, 'owner1', clock, { station: false });
    const before = await req(port, 'GET', '/canvas', { headers: { Cookie: desk.cookie } });
    assert.equal(before.status, 200);
    assert.match(before.text, /<iframe class="canvas-frame"/);
    assert.match(before.text, /data-canvas-guard="1"/);

    // Open /events SSE as /canvas does, then turn this session into a station via POST /api/ship/station.
    const evSse = await openSse(port, '/events', desk.cookie);
    assert.equal(evSse.status, 200);
    assert.ok(await waitFor(() => evSse.events.length >= 1));
    assert.equal(evSse.events.some((e) => e.event === 'station'), false);

    const mk = await req(port, 'POST', '/api/ship/station', {
      headers: { Cookie: desk.cookie, Origin: origin },
      body: { station: true },
    });
    assert.equal(mk.status, 200);
    assert.equal(mk.json.isStation, true);

    assert.ok(await waitFor(() => evSse.events.some((e) => e.event === 'station' && e.data.includes('"isStation":true'))));

    // Subsequent GET /canvas on the same session shows the shared-screen line with no frame or address.
    const after = await req(port, 'GET', '/canvas', { headers: { Cookie: desk.cookie } });
    assert.equal(after.status, 200);
    assert.ok(after.text.includes("The canvas isn't shown on shared screens."));
    assert.equal(after.text.includes('<iframe'), false);
    assert.equal(after.text.includes('canvas.example'), false);

    // Connecting /events after already becoming a station also emits event: station immediately (race guard).
    const lateSse = await openSse(port, '/events', desk.cookie);
    assert.equal(lateSse.status, 200);
    assert.ok(await waitFor(() => lateSse.events.some((e) => e.event === 'station' && e.data.includes('"isStation":true'))));

    // Also test one-time station sign-in link while an old non-station cookie is held on the browser.
    const oldSes = await signIn(port, srv, 'owner1', clock, { station: false });
    const oldSse = await openSse(port, '/events', oldSes.cookie);
    assert.ok(await waitFor(() => oldSse.events.length >= 1));
    const stCode = srv.app.store.human.signinCode('owner1', clock, undefined, { station: true });
    const stLogin = await req(port, 'POST', '/signin', {
      headers: { Cookie: oldSes.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `code=${encodeURIComponent(stCode)}`,
    });
    assert.equal(stLogin.status, 303);
    assert.ok(await waitFor(() => oldSse.events.some((e) => e.event === 'station' && e.data.includes('"isStation":true'))));

    evSse.close();
    lateSse.close();
    oldSse.close();
  } finally {
    await srv.close();
  }
});

test('T516 screens page delivered=0 wording: wall and his screens report honest status and his offline move saves nothing', async () => {
  let clock = 1798156000000;
  const srv = makeServer({ stationIdleMs: 5000, callScreen: { enabled: true } }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  const origin = `http://127.0.0.1:${port}`;
  try {
    const phone = await signIn(port, srv, 'owner1', clock, { station: false });
    const desk = await signIn(port, srv, 'owner1', clock, { station: false });
    await req(port, 'POST', `/api/screens/${desk.sid}/name`, {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { name: 'Desk' },
    });

    // Offline His screen move: delivered is 0 and nothing is saved on the session.
    const beforeSes = srv.app.store.human.listSessions('owner1', clock).find((s) => s.sid === desk.sid);
    const mvOff = await req(port, 'POST', '/api/screens/move', {
      headers: { Cookie: phone.cookie, Origin: origin },
      body: { screen: desk.sid, room: 'logs' },
    });
    assert.equal(mvOff.status, 200);
    assert.equal(mvOff.json.screen.delivered, 0);
    const afterSes = srv.app.store.human.listSessions('owner1', clock).find((s) => s.sid === desk.sid);
    assert.deepEqual(afterSes, beforeSes);
    const listAfter = await req(port, 'GET', '/api/screens', { headers: { Cookie: phone.cookie } });
    const deskRow = listAfter.json.hisScreens.find((s) => s.sid === desk.sid);
    assert.equal(deskRow.online, false);
    assert.equal(deskRow.room, '');

    // Verify /house-screens.js contains both honest delivered===0 messages (wall and his).
    const jsRes = await req(port, 'GET', '/house-screens.js', { headers: { Cookie: phone.cookie } });
    assert.equal(jsRes.status, 200);
    new Function(jsRes.text);
    assert.ok(jsRes.text.includes("isn\\'t open right now. It will show ") || jsRes.text.includes("isn't open right now. It will show "));
    assert.ok(jsRes.text.includes("when it\\'s next on.") || jsRes.text.includes("when it's next on."));
    assert.ok(jsRes.text.includes("isn\\'t in view. Look at it once, then ask again.") || jsRes.text.includes("isn't in view. Look at it once, then ask again."));
  } finally {
    await srv.close();
  }
});

test('T516 shared station hides external nav_links (canvas address) on every board page; non-station keeps them', async () => {
  let clock = 1798157000000;
  const canvasUrl = 'http://canvas.example:8186';
  const srv = makeServer({
    stationIdleMs: 5000,
    canvas_url: canvasUrl,
    nav_links: [{ label: 'Bridge', url: `${canvasUrl}/s/bridge` }],
  }, { now: () => clock });
  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const station = await signIn(port, srv, 'owner1', clock, { station: true });
    const own = await signIn(port, srv, 'owner1', clock, { station: false });

    // Shared station: no canvas URL or external nav_link on /, /p, /crew, /reports, /canvas.
    for (const p of ['/', '/p', '/crew', '/reports', '/canvas']) {
      const r = await req(port, 'GET', p, { headers: { Cookie: station.cookie } });
      assert.equal(r.status, 200, `station GET ${p}`);
      assert.equal(r.text.includes('canvas.example'), false, `station GET ${p} must not contain canvas host`);
      assert.equal(r.text.includes('8186'), false, `station GET ${p} must not contain canvas port`);
    }

    // Owner's own unlocked non-station screen: keeps nav_links on / and /reports.
    for (const p of ['/', '/reports']) {
      const r = await req(port, 'GET', p, { headers: { Cookie: own.cookie } });
      assert.equal(r.status, 200, `own GET ${p}`);
      assert.ok(r.text.includes(`${canvasUrl}/s/bridge`), `own GET ${p} should keep configured nav_links`);
    }
  } finally {
    await srv.close();
  }
});

test('T516 default-off external nav links: off on all page routes, 404s, and error pages for station and signed-out; on only for own unlocked screen', async () => {
  let clock = 1798158000000;
  const markerHost = 'marker-canvas.example';
  const markerUrl = `http://${markerHost}:8186`;
  const markerLink = `${markerUrl}/s/bridge`;
  const srv = makeServer({
    stationIdleMs: 5000,
    callScreen: { enabled: true },
    canvas_url: markerUrl,
    nav_links: [{ label: 'Bridge', url: markerLink }],
  }, {
    now: () => clock,
    fetch: async () => ({ ok: true, json: async () => ({ surfaces: { house: 1 } }) }),
  });
  const app = srv.app;
  const H = { name: 'owner1', role: 'human' };
  const F = { name: 'lead1', role: 'foreman' };
  app.store.tokens.mint('lead1', 'foreman', clock);
  app.store.tokens.mint('crew1', 'seat', clock);
  app.api(H, 'POST', '/api/projects', { name: 'Atlas', lead: 'lead1' });
  const t = app.api(F, 'POST', '/api/tickets', { title: 'Job 1', why: 'w', project: 'Atlas', worker: 'crew1' }).body.ticket;

  const { port } = await srv.listen(0, '127.0.0.1');
  try {
    const station = await signIn(port, srv, 'owner1', clock, { station: true });
    const own = await signIn(port, srv, 'owner1', clock, { station: false });

    // Direct view default-off check: calling views.home or reportsPage without ownScreen:true draws no external nav links.
    views.setNavLinks([{ label: 'Bridge', url: markerLink }]);
    const directHome = views.home(app.exceptions(), { name: 'owner1', role: 'human' }, { transportOk: true });
    assert.equal(directHome.includes(markerHost), false, 'views.home without ownScreen:true must not draw external nav links');
    const directRep = reportsPage(app.reportsView(), { navLinks: [{ label: 'Bridge', url: markerLink }] });
    assert.equal(directRep.includes(markerHost), false, 'reportsPage without ownScreen:true must not draw external nav links');

    const allPageRoutes = [
      '/', '/new', '/p', '/p/Atlas', '/p/NoSuchProject',
      '/crew', '/s/crew1', '/s/NoSuchSeat',
      '/reports', '/reports/2099-01-01', '/reports/log/T99999',
      '/advisors', '/advisors/A99999',
      '/days', '/holdings', '/hub',
      '/canvas', '/canvas?surface=bad!surface',
      '/usage', '/grants', '/sessions',
      '/tickets', `/t/${t.id}`, '/t/T99999', `/t/E${t.id.slice(1)}`,
      '/ship', '/ship/bridge', '/ship/logs', '/ship/projects', '/ship/engineering', '/ship/crew',
      '/screens', '/house-screens', '/house', '/call',
      '/signin?code=bad', '/no-such-page-at-all',
    ];

    // Station and signed-out: marker address appears in NONE of the routes (including 404s and error pages).
    for (const [mode, hdrs] of [['station', { Cookie: station.cookie }], ['signed-out', {}]]) {
      for (const p of allPageRoutes) {
        const r = await req(port, 'GET', p, { headers: hdrs });
        assert.equal(r.text.includes(markerHost), false, `${mode} GET ${p} (status ${r.status}) must not contain ${markerHost}`);
        assert.equal(r.text.includes('8186'), false, `${mode} GET ${p} (status ${r.status}) must not contain 8186`);
      }
    }

    // Owner's own unlocked non-station screen: marker address IS present on the home page (and /reports).
    const ownHome = await req(port, 'GET', '/', { headers: { Cookie: own.cookie } });
    assert.equal(ownHome.status, 200);
    assert.ok(ownHome.text.includes(markerLink), 'own unlocked home page must show configured nav link');
    const ownRep = await req(port, 'GET', '/reports', { headers: { Cookie: own.cookie } });
    assert.equal(ownRep.status, 200);
    assert.ok(ownRep.text.includes(markerLink), 'own unlocked reports page must show configured nav link');
  } finally {
    await srv.close();
  }
});
