import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeServer } from '../src/server.mjs';
import { RULES } from '../src/state.mjs';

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
  assert.equal(RULES, 16);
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
